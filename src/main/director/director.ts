// The director: decides when to help and streams cards. No Electron imports (the sim drives it headlessly).
import type { Part } from '@google/genai'
import type {
  Brief,
  Card,
  CardSection,
  CardSource,
  LiveState,
  Settings,
  Utterance
} from '../../shared/types'
import { errorMessage, isAbort, streamText, type Llm } from '../llm'
import { Deck, type UserActivity } from './cards'
import { parseCue, type CueKind } from './protocol'
import {
  TASKS,
  contextParts,
  deeperTask,
  screenTask,
  systemPrompt,
  type PendingAudio
} from './prompt'

export type TriggerKind = 'auto' | 'ask' | 'screen' | 'deeper'
export type Outcome = CueKind | 'skipped' | 'cancelled' | 'error' | 'deeper'

export interface RunRecord {
  kind: TriggerKind
  startedAt: number // trigger time
  speechEndAt?: number // auto: end of their speech (audio time)
  firstChunkAt?: number // first streamed text from the model
  firstLineAt?: number // first say text on screen
  endedAt?: number
  outcome?: Outcome
  say?: string
  prompt?: string
  points?: string[]
  error?: string
  reason?: string // why skipped/cancelled
  raw?: string // the model's full reply (sim/debug)
  cardId?: string // the card the run created or extended
}

export interface DirectorDeps {
  state: LiveState
  deck: Deck
  llm(): Llm
  settings(): Settings
  context(): {
    summary: string
    tail: Utterance[]
    audio: PendingAudio[]
    audioOmittedMs?: number
  }
  activity(): UserActivity
  changed(): void
  toast(kind: 'info' | 'error', text: string): void
  onRun?(r: RunRecord): void
  now?(): number // clock for records and card times (the replay runs in virtual time); default Date.now
}

const BACKCHANNEL_MS = 700
const YOU_RECENT_MS = 3000
const THINKING_DELAY_MS = 400
const PREVIOUS_MS = 5 * 60_000
const HANG_MS = 550 // the segmenter reports a speech end this long after the speech stopped
const JUST_BEFORE_MS = 1500
const REMARK_MS = 2500 // their speech shorter than this, right after the user's, is a remark until proven a question

/** How much of their segment the user spoke over, judged from the user's latest stretch of speech. */
function spokenOver(a: UserActivity, startedAt: number, endedAt: number): number {
  const from = a.youSpeechStartedAt ?? 0
  if (!from) return 0
  const to = a.youSpeaking || a.lastYouSpeechAt < from ? a.now : a.lastYouSpeechAt - HANG_MS
  return Math.max(0, Math.min(to, endedAt) - Math.max(from, startedAt))
}

interface Gen {
  ctrl: AbortController
  shown: boolean
  /** started at a pause: nothing goes on screen until the pause proves to be the end of their turn */
  hold?: boolean
  release?: () => void
}

export class Director {
  private gens = new Map<TriggerKind, Gen>()
  /** running deep passes, by section id */
  private deeps = new Map<string, { ctrl: AbortController; cardId: string; screen: boolean }>()
  private brief: Brief | null = null
  private briefParts: Part[] = []
  /** an auto answer was dropped unshown because they spoke again; the question it was for is still open */
  private dropped = false
  /** the run started at their latest pause, and the speech it answers */
  private early: { gen: Gen; startedAt: number; endedAt: number } | null = null

  constructor(private d: DirectorDeps) {}

  private now(): number {
    return this.d.now?.() ?? Date.now()
  }

  /** A generation is in flight. */
  get busy(): boolean {
    return this.gens.size > 0
  }

  setBrief(brief: Brief, parts: Part[]): void {
    this.brief = brief
    this.briefParts = parts
  }

  /** They started talking again: drop an auto answer that has not shown anything yet. */
  onThemStart(): void {
    const g = this.gens.get('auto')
    if (g && !g.shown) {
      g.ctrl.abort('they kept talking')
      this.dropped = true
    }
  }

  /** They paused (it may be the end): start the answer now and hold it back until `onThemEnd` confirms.
   *  Returns false when no run was started. */
  onThemPause(startedAt: number, endedAt: number): boolean {
    const g = this.gens.get('auto')
    if (g?.shown) return false // an answer is still being written on screen: let it finish
    this.early = null
    const gen = this.trigger(startedAt, endedAt, true)
    if (gen) this.early = { gen, startedAt, endedAt }
    return !!gen
  }

  /** They spoke again after a pause: what was started for it is void. */
  onThemResume(): void {
    const e = this.early
    this.early = null
    if (e?.gen.hold) e.gen.ctrl.abort('they kept talking (early start)')
  }

  /** They finished a segment. Audio fast path: run now, the segment audio is in the context. */
  onThemEnd(startedAt: number, endedAt: number): void {
    const e = this.early
    this.early = null
    if (e?.gen.hold && !e.gen.ctrl.signal.aborted) {
      // the pause was the end, and the answer to exactly this speech is already on its way: let it show
      if (e.startedAt === startedAt && e.endedAt === endedAt && this.gens.get('auto') === e.gen) {
        this.dropped = false
        e.gen.hold = false
        e.gen.release?.()
        return
      }
      e.gen.ctrl.abort('they kept talking (early start)')
    }
    this.trigger(startedAt, endedAt, false)
  }

  private trigger(startedAt: number, endedAt: number, early: boolean): Gen | undefined {
    const dur = endedAt - startedAt
    if (!this.d.state.autoCue || this.d.state.session !== 'live') return
    const a = this.d.activity()
    // A short sound is a backchannel, unless it cut off the answer to what they said just before it
    // ("...how would you do that?" + "right?"): then the question still needs its run.
    if (
      dur < BACKCHANNEL_MS &&
      !this.dropped &&
      (a.youSpeaking || (a.lastYouSpeechAt && a.now - a.lastYouSpeechAt < YOU_RECENT_MS))
    ) {
      if (early) return // the segment's end reports the skip
      this.d.onRun?.({
        kind: 'auto',
        startedAt: a.now,
        speechEndAt: endedAt,
        endedAt: a.now,
        outcome: 'skipped',
        reason: 'backchannel'
      })
      return
    }
    // Is the user in the middle of an answer, reading the card on screen? Either they talked through most of
    // this, or it is a short remark dropped in right after they spoke. What comes of it must then wait its turn.
    const over = spokenOver(a, startedAt, endedAt) >= dur / 2
    const justAfter =
      a.lastYouSpeechAt > 0 && startedAt - (a.lastYouSpeechAt - HANG_MS) < JUST_BEFORE_MS
    const secs = `${(dur / 1000).toFixed(1)} s`
    const rightNow = over
      ? `RIGHT NOW: they said this (${secs}) while the user was talking. The user is in the middle of an answer; what the user is saying may not be in the transcript yet. A remark made over the user is almost always a reaction: @none unless it asks the user something new or challenges them.`
      : justAfter
        ? `RIGHT NOW: the user was speaking until just before they said this (${secs}) and may be in the middle of an answer or of asking something. If this only reacts to, confirms or answers what the user was saying: @none.`
        : undefined
    const midAnswer = over || (justAfter && dur < REMARK_MS)
    const gen = this.start('auto')
    gen.hold = early
    void this.run('auto', TASKS.auto, { speechEndAt: endedAt, midAnswer, rightNow }, gen)
    return gen
  }

  ask(question: string): Promise<void> {
    const q = question.trim()
    return this.run('ask', q ? TASKS.ask(q) : TASKS.help)
  }

  /** `pressedAt`: when the user asked, before the capture, so the logged latency includes it. */
  screen(jpegBase64: string, pressedAt?: number): Promise<void> {
    return this.run('screen', TASKS.screen, { image: jpegBase64, startedAt: pressedAt })
  }

  cancelAll(): void {
    for (const g of this.gens.values()) g.ctrl.abort('stopped')
    for (const d of this.deeps.values()) d.ctrl.abort('stopped')
  }

  private start(kind: TriggerKind): Gen {
    this.gens.get(kind)?.ctrl.abort('replaced by a newer trigger')
    const gen: Gen = { ctrl: new AbortController(), shown: false }
    this.gens.set(kind, gen)
    setTimeout(() => {
      if (this.gens.get(kind) === gen && !gen.ctrl.signal.aborted) {
        this.d.state.thinking = true
        this.d.changed()
      }
    }, THINKING_DELAY_MS)
    return gen
  }

  private finishQuietly(kind: TriggerKind, gen: Gen): void {
    if (this.gens.get(kind) === gen) this.gens.delete(kind)
    if (!this.gens.size) this.d.state.thinking = false
  }

  private finish(kind: TriggerKind, gen: Gen, rec: RunRecord): void {
    if (this.gens.get(kind) === gen) this.gens.delete(kind)
    if (!this.gens.size) this.d.state.thinking = false
    rec.endedAt = this.now()
    this.d.changed()
    this.d.onRun?.(rec)
  }

  private async run(
    kind: Exclude<TriggerKind, 'deeper'>,
    task: string,
    extra: {
      speechEndAt?: number
      image?: string
      startedAt?: number
      midAnswer?: boolean // the trigger came while the user held the floor
      rightNow?: string
    } = {},
    gen = this.start(kind)
  ): Promise<void> {
    if (!this.brief) return this.finishQuietly(kind, gen)
    if (kind === 'auto' && !gen.hold) this.dropped = false
    const manual = kind !== 'auto'
    const now = this.now()
    const rec: RunRecord = {
      kind,
      startedAt: extra.startedAt ?? now,
      speechEndAt: extra.speechEndAt
    }
    const askedAt = extra.speechEndAt ?? now
    const source: CardSource = kind
    const { deck } = this.d
    const ctx = this.d.context()
    const s = this.d.settings()
    const shownCard = deck.current // what the model sees as CURRENT CARD; @extend refers to it
    let made: CueKind = 'none'
    let target = null as { card: Card; section: CardSection } | null
    let deep = false

    const apply = (text: string, done: boolean): void => {
      if (gen.hold) return // a later chunk, the release or the end of the stream shows it
      const p = parseCue(text, done)
      deep = p.deep
      if (p.kind === 'none' || !p.say) return
      if (!target) {
        // The trigger came mid-answer: if the user is still talking, this must not replace the lines they are
        // reading. No new section on the visible card, and their speech does not count as answering this, so
        // it waits in the queue until they pause. (If they have gone quiet, it shows at once as usual.)
        const held = !!extra.midAnswer && deck.shouldQueue(this.d.activity())
        const a = held ? { ...this.d.activity(), youSpeechStartedAt: 0 } : this.d.activity()
        const visible = shownCard?.id === this.d.state.activeCardId
        const ext =
          p.kind === 'extend' && !(held && visible) ? deck.addSection(askedAt, shownCard?.id) : null
        // A follow-up that does not fit on its card belongs to the answer in progress: show it now, not queued.
        const overflow = p.kind === 'extend' && !ext && !this.d.state.pinned && !held
        if (overflow) rec.reason = 'follow-up on a full card'
        else if (held) rec.reason = 'user mid-answer'
        target = ext ?? deck.addCard(source, askedAt, a, manual || overflow)
        if (held && !ext) deck.heldId = target.card.id
        made = ext ? 'extend' : 'new'
        rec.cardId = target.card.id
        gen.shown = true
        rec.firstLineAt = this.now()
        // a manual trigger takes over: deep passes on other cards are no longer wanted (a second screen capture
        // keeps the first one's detail coming: the user is still on the same task)
        if (manual)
          for (const d of this.deeps.values())
            if (d.cardId !== target.card.id && !(kind === 'screen' && d.screen))
              d.ctrl.abort('replaced by a manual trigger')
      }
      deck.fill(target.section, p)
      target.card.updatedAt = this.now()
      rec.say = p.say
      rec.prompt = p.prompt
      rec.points = p.points
      this.d.changed()
    }

    try {
      const text = await streamText(
        this.d.llm(),
        {
          model: s.models.cue,
          system: systemPrompt(this.brief, s),
          parts: contextParts({
            briefParts: this.briefParts,
            ...ctx,
            card: shownCard,
            task,
            rightNow: extra.rightNow,
            image: extra.image
          }),
          signal: gen.ctrl.signal,
          maxTokens: 1200
        },
        (full) => {
          rec.firstChunkAt ??= this.now()
          rec.raw = full
          gen.release = () => apply(full, false) // released mid-stream: show what has arrived
          if (!gen.ctrl.signal.aborted) apply(full, false)
        }
      )
      // written before their pause was confirmed as the end: wait for that (or for them to speak again)
      if (gen.hold && !gen.ctrl.signal.aborted)
        await new Promise<void>((res) => {
          gen.release = res
          gen.ctrl.signal.addEventListener('abort', () => res(), { once: true })
        })
      if (gen.ctrl.signal.aborted) throw new DOMException('aborted', 'AbortError')
      apply(text, true)
      rec.outcome = made
      if (target) target.card.status = 'done'
      // the cue asked for depth (an architecture, a derivation, a design, code), or the user asked for help with
      // their screen (always wants the exact next steps): the deep model adds it
      if (target && (deep || kind === 'screen') && !deck.deepDetail.has(target.section.id))
        void this.deepen(target.card, target.section, extra.image)
      if (!target && manual) this.d.toast('info', 'Nothing useful to add right now.')
    } catch (e) {
      if (gen.ctrl.signal.aborted || isAbort(e)) {
        rec.outcome = 'cancelled'
        rec.reason = String(gen.ctrl.signal.reason ?? 'aborted')
        if (target) target.card.status = 'done'
      } else {
        const msg = errorMessage(e)
        rec.outcome = 'error'
        rec.error = msg
        if (target) {
          target.card.status = 'error'
          target.card.error = msg
        } else if (manual) deck.addError(source, msg, this.now())
        else this.d.toast('error', `Auto cue failed: ${msg}`)
      }
    } finally {
      this.finish(kind, gen, rec)
    }
  }

  /** Manual "go deeper": the active card's newest section. One deep pass per section; a second press is a no-op. */
  async deeper(): Promise<void> {
    const card = this.d.deck.active
    const section = card?.sections[card.sections.length - 1]
    if (!this.brief || !card || !section) return this.d.toast('info', 'No card to expand yet.')
    if (this.deeps.has(section.id))
      return this.d.toast('info', 'Already adding detail to this card.')
    if (this.d.deck.deepDetail.has(section.id))
      return this.d.toast('info', 'This card already has the in-depth detail.')
    return this.deepen(card, section)
  }

  /** Write a section's detail with the deep model. Runs beside cues (never blocks or cancels them); the cue
   *  still streaming into this section no longer touches its detail. Cancelled or failed: the old detail returns. */
  private async deepen(card: Card, section: CardSection, image?: string): Promise<void> {
    if (!this.brief) return
    const ctrl = new AbortController()
    this.deeps.set(section.id, { ctrl, cardId: card.id, screen: card.source === 'screen' })
    const rec: RunRecord = { kind: 'deeper', startedAt: this.now(), cardId: card.id }
    const s = this.d.settings()
    const before = section.detail
    this.d.deck.deepDetail.add(section.id)
    section.deepening = true
    this.d.changed()
    try {
      const ctx = this.d.context()
      // the card before this one, if recent: the detail must agree with what the user was just shown and said
      const cards = this.d.state.cards
      const prior = cards[cards.indexOf(card) - 1]
      const previous =
        prior && this.now() - (prior.updatedAt ?? prior.createdAt) < PREVIOUS_MS ? prior : undefined
      const final = await streamText(
        this.d.llm(),
        {
          model: s.models.deep,
          system: systemPrompt(this.brief, s),
          parts: contextParts({
            briefParts: this.briefParts,
            summary: ctx.summary,
            tail: ctx.tail,
            audio: [],
            previous,
            fullDetail: true,
            card,
            task: image ? screenTask(section) : deeperTask(section),
            image // a screen card: the deep model needs the problem itself, not just the card
          }),
          signal: ctrl.signal,
          maxTokens: 4000
        },
        (full) => {
          if (ctrl.signal.aborted) return
          rec.firstLineAt ??= this.now()
          section.detail = this.d.deck.correct(section, full.trim(), false)
          card.updatedAt = this.now()
          this.d.changed()
        }
      )
      if (ctrl.signal.aborted) throw new DOMException('aborted', 'AbortError')
      section.detail = this.d.deck.correct(section, final.trim(), true)
      rec.outcome = 'deeper'
      const fixed = section.points.filter((p) => p.was).length + (section.sayWas ? 1 : 0)
      if (fixed || section.note) rec.reason = `corrected ${fixed} line${fixed === 1 ? '' : 's'}`
      rec.raw = section.detail
    } catch (e) {
      section.detail = before
      this.d.deck.deepDetail.delete(section.id)
      if (ctrl.signal.aborted || isAbort(e)) {
        rec.outcome = 'cancelled'
        rec.reason = String(ctrl.signal.reason ?? 'aborted')
      } else {
        rec.outcome = 'error'
        rec.error = errorMessage(e)
        this.d.toast('error', `Could not add detail: ${rec.error}`)
      }
    } finally {
      section.deepening = false
      if (this.deeps.get(section.id)?.ctrl === ctrl) this.deeps.delete(section.id)
      rec.endedAt = this.now()
      this.d.changed()
      this.d.onRun?.(rec)
    }
  }
}

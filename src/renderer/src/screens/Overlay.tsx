import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  AppWindow,
  ArrowDown,
  CircleAlert,
  MessageCircleQuestion,
  Mic,
  Pin,
  TriangleAlert,
  Volume2
} from 'lucide-react'
import { Button } from '@openai/apps-sdk-ui/components/Button'
import { ShimmerText } from '@openai/apps-sdk-ui/components/ShimmerText'
import { OVERLAY_MIN, type Card, type LiveState } from '../../../shared/types'
import { cardHolds } from '../../../shared/hold'
import { demoBackdrop } from '../bridge'
import { CardView } from '../components/CardView'
import { IconButton, Kbd, LiveDot, MiniLevel, Tip } from '../components/ui'
import { clock, toAccelerator, useHotkey, useNow } from '../lib'
import { call, useStore } from '../store'
import { AskBox, cardPrompt } from './Live'

export function Overlay(): ReactNode {
  const live = useStore((s) => s.live)
  const overlay = useStore((s) => s.settings?.overlay)
  const askAcc = useStore((s) => s.settings?.hotkeys.find((h) => h.id === 'ask')?.accelerator)
  const [asking, setAsking] = useState(false)
  // messages reach this window as toasts (kept ~8 s by the store); the overlay shows the latest one inline
  const toast = useStore((s) => s.toasts.at(-1))

  useEffect(() => {
    document.documentElement.classList.add('overlay')
    const onKey = (e: KeyboardEvent): void => {
      if (askAcc && toAccelerator(e) === askAcc) {
        e.preventDefault()
        setAsking(true)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [askAcc])

  const scale = overlay?.fontScale ?? 1

  return (
    <div className="relative h-full overflow-hidden">
      {demoBackdrop && <TestBackdrop kind={demoBackdrop} />}
      {/* Tinted layer over the native HUD vibrancy: keeps contrast over any backdrop. */}
      <div
        className="absolute inset-0 rounded-[12px] border border-[var(--alpha-10)]"
        style={{
          background: `rgb(var(--hud-tint) / var(--hud-alpha))`,
          // In the app the page has nothing behind it (native HUD vibrancy does the blur); this only
          // matters for the demo backdrop, where it stands in for that vibrancy.
          backdropFilter: 'blur(30px) saturate(1.4)'
        }}
      />
      <div className="relative flex h-full flex-col">
        {live ? (
          <>
            <Header
              live={live}
              onAsk={() => {
                call('ui:event', 'ask box', asking ? 'closed' : 'opened')
                setAsking(!asking)
              }}
              asking={asking}
            />
            {live.audio.message && (
              <div className="flex h-6 shrink-0 items-center gap-1.5 border-b border-subtle px-3.5 text-xs text-warning">
                <TriangleAlert className="size-3.5 shrink-0" />
                <span className="truncate">{live.audio.message}</span>
              </div>
            )}
            {toast && !live.audio.message?.includes(toast.text) && (
              <div
                role={toast.kind === 'error' ? 'alert' : 'status'}
                title={toast.text}
                className={`flex h-6 shrink-0 items-center gap-1.5 border-b border-subtle px-3.5 text-xs ${toast.kind === 'error' ? 'text-danger' : 'text-secondary'}`}
              >
                {toast.kind === 'error' && <CircleAlert className="size-3.5 shrink-0" />}
                <span className="selectable truncate">{toast.text}</span>
              </div>
            )}
            <div className="relative flex min-h-0 flex-1 flex-col">
              <Body live={live} scale={scale} />
              <Rail live={live} />
              <Queued live={live} scale={scale} />
            </div>
            {asking && (
              <div className="no-drag shrink-0 border-t border-subtle px-2.5 py-2">
                <AskBox
                  autoFocus
                  placeholder="Ask anything, or press Enter for help with what was just said"
                  onDone={() => setAsking(false)}
                />
              </div>
            )}
          </>
        ) : (
          <div className="drag flex-1" />
        )}
      </div>
      <ResizeHandles />
    </div>
  )
}

/** [position, horizontal pull, vertical pull]: -1 moves the left/top edge, 1 the right/bottom edge. */
const EDGES: [string, number, number][] = [
  ['inset-x-3 top-0 h-1', 0, -1],
  ['inset-x-3 bottom-0 h-1', 0, 1],
  ['inset-y-3 left-0 w-1', -1, 0],
  ['inset-y-3 right-0 w-1', 1, 0],
  ['top-0 left-0 size-3', -1, -1],
  ['top-0 right-0 size-3', 1, -1],
  ['bottom-0 left-0 size-3', -1, 1],
  ['right-0 bottom-0 size-3', 1, 1]
]

/** Drag any edge or corner to resize. The window's native edges are off: they change the mouse pointer, and
 *  the pointer shows up in screen recordings even though the overlay does not. */
function ResizeHandles(): ReactNode {
  const start = useRef({ x: 0, y: 0, left: 0, top: 0, width: 0, height: 0 })
  return EDGES.map(([position, hx, hy]) => (
    <div
      key={position}
      className={`no-drag absolute z-10 ${position}`}
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId)
        start.current = {
          x: e.screenX,
          y: e.screenY,
          left: window.screenX,
          top: window.screenY,
          width: window.outerWidth,
          height: window.outerHeight
        }
      }}
      onPointerMove={(e) => {
        if (!e.currentTarget.hasPointerCapture(e.pointerId)) return
        const s = start.current
        const width = Math.max(OVERLAY_MIN.width, s.width + hx * (e.screenX - s.x))
        const height = Math.max(OVERLAY_MIN.height, s.height + hy * (e.screenY - s.y))
        call('overlay:setBounds', {
          x: hx < 0 ? s.left + s.width - width : s.left,
          y: hy < 0 ? s.top + s.height - height : s.top,
          width,
          height
        })
      }}
    >
      {hx > 0 && hy > 0 && (
        <svg
          viewBox="0 0 8 8"
          className="absolute right-[3px] bottom-[3px] size-2 text-tertiary opacity-50"
        >
          <path d="M7 1 1 7M7 4.5 4.5 7" stroke="currentColor" strokeLinecap="round" fill="none" />
        </svg>
      )}
    </div>
  ))
}

function Header({
  live,
  onAsk,
  asking
}: {
  live: LiveState
  onAsk: () => void
  asking: boolean
}): ReactNode {
  const now = useNow()
  const levels = useStore((s) => s.levels)
  const prev = useHotkey('prevCard')
  const next = useHotkey('nextCard')
  const on = live.session === 'live' || live.session === 'paused'
  const shown = live.cards.filter((c) => c.id !== live.queuedCardId)
  const index = shown.findIndex((c) => c.id === live.activeCardId)
  const status = !on
    ? 'No session'
    : live.session === 'paused'
      ? 'Paused'
      : live.thinking
        ? 'Thinking…'
        : 'Listening'

  return (
    <header className="drag flex h-7 shrink-0 items-center gap-2 border-b border-subtle pr-1 pl-3.5 text-xs text-secondary">
      {on && <LiveDot paused={live.session === 'paused'} />}
      {on && live.startedAt && (
        <span className="font-medium text-default tabular-nums">{clock(now - live.startedAt)}</span>
      )}
      {on && (
        <span className="flex items-center gap-2 px-1">
          <MiniLevel label="You" icon={<Mic />} level={levels.you} />
          <MiniLevel label="Them" icon={<Volume2 />} level={levels.them} />
        </span>
      )}
      {live.thinking && on ? <ShimmerText as="span">{status}</ShimmerText> : <span>{status}</span>}
      <div className="ml-auto flex items-center">
        {index >= 0 && (
          <Tip
            label={
              <span>
                Card {index + 1} of {shown.length} · {prev} previous · {next} next
              </span>
            }
            side="bottom"
          >
            <span className="px-1.5 tabular-nums">
              {index + 1}/{shown.length}
            </span>
          </Tip>
        )}
        <IconButton
          label="Ask"
          hotkey="ask"
          onClick={onAsk}
          selected={asking}
          size="2xs"
          side="bottom"
        >
          <MessageCircleQuestion />
        </IconButton>
        <IconButton
          label={live.pinned ? 'Unpin card' : 'Pin card'}
          hotkey="pin"
          selected={live.pinned}
          onClick={() => call('cue:pin', !live.pinned)}
          size="2xs"
          side="bottom"
        >
          <Pin />
        </IconButton>
        <IconButton
          label="Switch to the app window"
          hotkey="toggleMode"
          onClick={() => call('window:setMode', 'app')}
          size="2xs"
          side="bottom"
        >
          <AppWindow />
        </IconButton>
      </div>
    </header>
  )
}

const STREAM = 8

/** The cards the overlay shows as one column: the latest few, and always back to the active one. */
function streamOf(live: LiveState): Card[] {
  const at = live.cards.findIndex((c) => c.id === live.activeCardId)
  return at < 0 ? [] : live.cards.slice(Math.max(0, Math.min(at, live.cards.length - STREAM)))
}

/** One tick per question down the right edge: where you are, what is waiting, and a click away from any of them. */
function Rail({ live }: { live: LiveState }): ReactNode {
  const stream = streamOf(live)
  if (stream.length < 2) return null
  return (
    <nav className="no-drag absolute top-1/2 right-0 flex -translate-y-1/2 flex-col items-end">
      {stream.map((c) => (
        <button
          key={c.id}
          title={cardPrompt(c)}
          aria-label={cardPrompt(c)}
          aria-current={c.id === live.activeCardId}
          onClick={() => call('cue:show', c.id)}
          className="group flex h-2 w-5 items-center justify-end pr-1"
        >
          <span
            className={`h-0.5 rounded-full group-hover:w-3.5 ${
              c.id === live.activeCardId
                ? 'w-3 bg-[var(--color-text)]'
                : c.id === live.queuedCardId
                  ? 'w-2 bg-accent'
                  : 'w-2 bg-[var(--color-text-tertiary)]'
            }`}
          />
        </button>
      ))}
    </nav>
  )
}

function Body({ live, scale }: { live: LiveState; scale: number }): ReactNode {
  const active = live.cards.find((c) => c.id === live.activeCardId)
  const stream = streamOf(live)
  const ask = useHotkey('ask')
  const screen = useHotkey('screen')
  const lastThem = [...live.utterances].reverse().find((u) => u.speaker === 'them')
  const on = live.session === 'live' || live.session === 'paused'
  // The cards are one scrolling column, oldest on top; the active one sits at the top of the view. A new section
  // lands on top of its card: bring that top back into view so its say line is never scrolled away.
  const ref = useRef<HTMLDivElement>(null)
  const newestId = active?.sections.at(-1)?.id
  // Braces matter: scrollTo returns a Promise in current Chromium, and an effect that returns one crashes React.
  useEffect(() => {
    const box = ref.current
    const el = box?.querySelector<HTMLElement>(`[data-card="${active?.id}"]`)
    if (box && el) {
      box.scrollTo({ top: el.offsetTop })
    }
  }, [active?.id, newestId])
  // Log how far the user scrolled once they stop: it shows whether the detail under a card was read.
  const scrolled = useRef<ReturnType<typeof setTimeout>>(undefined)
  const onScroll = (): void => {
    clearTimeout(scrolled.current)
    scrolled.current = setTimeout(() => {
      const el = ref.current
      if (el)
        call(
          'ui:event',
          'overlay scroll',
          `${Math.round(el.scrollTop)} of ${el.scrollHeight - el.clientHeight}`
        )
    }, 600)
  }

  return (
    <div
      ref={ref}
      onScroll={onScroll}
      className="no-drag relative min-h-0 flex-1 overflow-y-auto pr-5 pl-4"
    >
      {active ? (
        <>
          {stream.map((c) => (
            <div
              key={c.id}
              data-card={c.id}
              className={`border-b border-subtle pt-3 pb-3 ${c.id === active.id ? '' : 'opacity-60 hover:opacity-100'}`}
            >
              <CardView card={c} scale={scale} compact />
            </div>
          ))}
          {/* room for the last card to reach the top of the view */}
          <div className="h-full" />
        </>
      ) : !on ? (
        <div className="flex flex-col items-start gap-3 py-3">
          <p className="text-sm text-secondary">
            Start a session in Sidekick and cards will show up here.
          </p>
          <Button color="primary" size="sm" onClick={() => call('window:setMode', 'app')}>
            <AppWindow />
            Open Sidekick
          </Button>
        </div>
      ) : (
        <div className="py-3" style={{ fontSize: `${14 * scale}px` }}>
          <div className="text-[0.75em] font-semibold tracking-wider text-tertiary uppercase">
            They said
            {live.partial.them && (
              <span className="font-normal tracking-normal normal-case"> · speaking now…</span>
            )}
          </div>
          <p className="selectable mt-1 truncate text-default">
            {lastThem ? (
              caption(lastThem.text)
            ) : (
              <span className="text-secondary">
                Nothing yet. Cards appear when they ask you something.
              </span>
            )}
          </p>
          <div className="mt-4 flex flex-wrap gap-x-5 gap-y-2 text-[0.9em] text-secondary">
            <span className="flex items-center gap-2">
              <Kbd>{ask}</Kbd> Help with what was just said
            </span>
            <span className="flex items-center gap-2">
              <Kbd>{screen}</Kbd> Solve what's on screen
            </span>
          </div>
        </div>
      )}
    </div>
  )
}

/** A live caption reads like subtitles: keep the end of a long utterance, not its start. */
function caption(text: string, max = 80): string {
  if (text.length <= max) return text
  const tail = text.slice(-max)
  return `…${tail.slice(tail.indexOf(' ') + 1)}`
}

function Queued({ live, scale }: { live: LiveState; scale: number }): ReactNode {
  const queued = live.cards.find((c) => c.id === live.queuedCardId)
  const active = live.cards.find((c) => c.id === live.activeCardId)
  const next = useHotkey('nextCard')
  const now = useNow()
  if (!queued) return null
  const label = (
    <>
      <ArrowDown className="size-3.5 shrink-0 text-accent" />
      <span className="min-w-0 flex-1 truncate text-default">{cardPrompt(queued)}</span>
      <Kbd>{next}</Kbd>
    </>
  )
  // The active card holds (code being typed): the answer to the side question shows here instead of replacing it.
  const peek = cardHolds(active, now) ? queued.sections.at(-1) : undefined
  // Otherwise the waiting card is already in the column, just below: this jumps to it.
  if (!peek?.say)
    return (
      <button
        onClick={() => call('cue:step', 1)}
        className="no-drag absolute bottom-2 left-1/2 flex h-7 max-w-[80%] -translate-x-1/2 items-center gap-1.5 rounded-full border border-[var(--alpha-10)] bg-[rgb(var(--hud-tint))] px-3 text-xs shadow-md hover:border-[var(--alpha-20)]"
      >
        {label}
      </button>
    )
  return (
    <button
      onClick={() => call('cue:step', 1)}
      className="no-drag max-h-[40%] shrink-0 overflow-hidden border-t border-subtle px-3.5 pt-1.5 pb-2 text-left hover:bg-[var(--alpha-04)]"
    >
      <div className="flex items-center gap-2 text-xs">{label}</div>
      <p
        className="mt-0.5 line-clamp-3 font-semibold text-default"
        style={{ fontSize: `${13.5 * scale}px`, lineHeight: 1.3 }}
      >
        {peek.say}
      </p>
      {peek.points.length > 0 && (
        <p
          className="mt-0.5 line-clamp-1 text-secondary"
          style={{ fontSize: `${12.5 * scale}px`, lineHeight: 1.4 }}
        >
          {peek.points.map((p) => p.text).join(' · ')}
        </p>
      )}
    </button>
  )
}

/** Demo/screenshot only: a busy backdrop standing in for whatever is behind the overlay. */
function TestBackdrop({ kind }: { kind: string }): ReactNode {
  const dark = kind === 'dark'
  return (
    <div
      className="absolute inset-0 overflow-hidden p-4 font-sans text-[22px] leading-tight font-semibold"
      style={{ background: dark ? '#1b2633' : '#f4efe6', color: dark ? '#e8eef5' : '#1d1d1f' }}
    >
      <div
        className="absolute top-6 right-8 size-40 rounded-full"
        style={{ background: dark ? '#4a6a8a' : '#e0b070' }}
      />
      <div
        className="absolute bottom-0 left-10 h-28 w-64 rounded-t-3xl"
        style={{ background: dark ? '#7a4b3a' : '#7aa0c8' }}
      />
      {Array.from({ length: 10 }, (_, i) => (
        <p key={i}>Shared screen text behind the overlay, line {i + 1}</p>
      ))}
    </div>
  )
}

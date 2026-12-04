// When the active card "holds": the user is working from it (typing out a coding problem, following steps for
// their screen), so a new card must not replace it on its own. A snippet that only illustrates a concept does not hold. Pure; main (card policy) and the overlay (the "Next" peek) both use it.
import type { Card } from './types'

export const HOLD_MS = 10 * 60_000

const DIAGRAM = /^(text|txt|plaintext|ascii|diagram)$/i

/** Diagrams are fenced as ```text; any other fenced block (tagged with a language or untagged) is code. */
export function hasCode(markdown: string): boolean {
  let inFence = false
  for (const line of markdown.split('\n')) {
    const m = /^\s*```\s*(\S*)/.exec(line)
    if (!m) continue
    if (!inFence && !DIAGRAM.test(m[1])) return true
    inFence = !inFence
  }
  return false
}

/** A line that is drawn, not written: box-drawing or arrow glyphs, ASCII boxes, "-->" edges, table rules. */
const DRAWN =
  /[\u2500-\u257f\u2190-\u21ff\u25b2-\u25c4]|\+-{2,}\+|-{2,}>|<-{2,}|={2,}>|^\s*\|.*\|\s*$/

/** Diagrams are drawn to fit a narrow panel (the prompt caps them at 50 columns); prose in a fence runs far longer. */
const PROSE_LINE = 60

/**
 * A fenced block whose columns carry meaning, so it must keep its line breaks and scroll sideways rather than
 * wrap. Code tagged with a language wraps. An untagged or ```text block keeps its columns unless it is prose
 * the model put in a fence (a paste-ready answer, a script to say): some line too long for any diagram, and
 * nothing drawn. A one-column flow of "[Box]", "|" and "v" lines has no arrows to detect, so shape decides.
 */
export function isDiagram(code: string, language = ''): boolean {
  if (language && !DIAGRAM.test(language)) return false
  const lines = code.split('\n')
  if (lines.every((l) => l.length <= PROSE_LINE)) return true
  return lines.some((l) => DRAWN.test(l))
}

export function cardHolds(card: Card | undefined, now: number): boolean {
  if (!card || card.status === 'error') return false
  if (now - (card.updatedAt ?? card.createdAt) >= HOLD_MS) return false
  return card.source === 'screen' || card.sections.some((s) => s.coding)
}

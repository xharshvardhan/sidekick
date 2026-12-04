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

/** Lines that are drawn, not written: box-drawing or arrow glyphs, ASCII boxes, "[A] --> [B]" edges, table rules. */
const DRAWN =
  /[\u2500-\u257f\u2190-\u21ff\u25b2-\u25c4]|\+-{2,}\+|-{2,}>|<-{2,}|={2,}>|^\s*\|.*\|\s*$/

/**
 * A fenced block whose columns carry meaning, so it must keep its line breaks and scroll sideways rather than
 * wrap. Only untagged or ```text blocks can be diagrams; two drawn lines (or one box-drawing glyph) decide it.
 * Everything else (code, and prose the model put in a fence) wraps to the card's width.
 */
export function isDiagram(code: string, language = ''): boolean {
  if (language && !DIAGRAM.test(language)) return false
  if (/[\u2500-\u257f]/.test(code)) return true
  let drawn = 0
  for (const line of code.split('\n')) if (DRAWN.test(line) && ++drawn >= 2) return true
  return false
}

export function cardHolds(card: Card | undefined, now: number): boolean {
  if (!card || card.status === 'error') return false
  if (now - (card.updatedAt ?? card.createdAt) >= HOLD_MS) return false
  return card.source === 'screen' || card.sections.some((s) => s.coding)
}

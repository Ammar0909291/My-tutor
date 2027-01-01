/**
 * PUT THE KEPT SENTENCES BACK THE WAY THEY WERE LAID OUT (2027-01-01, live batch, eng.vocab.idioms and chem.found.stoichiometry).
 *
 * A dozen reply clean-ups split a paragraph into sentences, drop one, and glued the rest together with a single space. A numbered list
 * in the same paragraph as the dropped sentence came out as one run-on line:
 *
 *   "1. **Touch base** – … It means to briefly check in or make contact. 2. **Think outside the box** – …"
 *
 * The text between two kept sentences is now copied from the source: a line break or blank line stays one, and a plain space stays a
 * space. When several sentences between them were dropped, the strongest break wins. A list marker ("3.") left without its sentence goes too.
 *
 * Pure and total.
 */

const BARE_MARKER_RE = /^(?:\d{1,2}[.)]|[-*•])$/
const breaks = (gap: string): number => (gap.match(/\n/g) ?? []).length

/** `outputs[i]` is what becomes of `pieces[i]`: itself, a repaired version, or '' to drop it. `pieces` must come from `source`, in order. */
export function rejoinSentences(source: string, pieces: readonly string[], outputs: readonly string[]): string {
  let out = ''
  let pending = ''
  let at = 0
  for (let i = 0; i < pieces.length; i++) {
    const piece = pieces[i].trim()
    const start = piece ? source.indexOf(piece, at) : -1
    const gap = start >= 0 ? source.slice(at, start) : ' '
    if (start >= 0) at = start + piece.length
    if (breaks(gap) >= breaks(pending) && gap) pending = gap
    let kept = (outputs[i] ?? '').trim()
    if (BARE_MARKER_RE.test(kept) && !(outputs[i + 1] ?? '').trim()) kept = ''
    if (!kept) continue
    out += out ? (/\s/.test(pending) ? (breaks(pending) ? pending : ' ') : ' ') + kept : kept
    pending = ''
  }
  return out.trim()
}

/** The common case: keep the pieces that pass the test. */
export function keepSentences(source: string, pieces: readonly string[], keep: (sentence: string, index: number) => boolean): string {
  return rejoinSentences(source, pieces, pieces.map((p, i) => (keep(p, i) ? p : '')))
}

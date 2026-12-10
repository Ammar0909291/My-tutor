/**
 * A REWORDED REPEAT IS STILL A REPEAT (2026-12-10, live batch 10).
 *
 * `dropRepeatedParagraphs` only catches a paragraph served word for word. Live
 * transcripts showed the model re-teaching the SAME example in new words: four
 * Baeyer–Villiger replies about cyclohexanone / pinacolone, five replies on
 * open circulation in one biology lesson, the same box and cone in a surface-
 * area lesson. "Another example" then gave the learner nothing new.
 *
 * Content-word overlap of a reply with each earlier tutor message (the lesson's
 * own title words removed, since every reply shares them). A reply that shares
 * most of the SMALLER vocabulary and at least MIN_SHARED words with an earlier
 * message is a repeat. Calibrated on the batch-10 transcripts: it flags the
 * reworded repeats above and leaves the first-time replies alone. The route
 * regenerates once with the earlier text named and keeps the retry only when
 * it is no longer a repeat; otherwise the original reply stands (never worse).
 */

export const REPEAT_MIN_CHARS = 300
export const REPEAT_MIN_SHARED = 16
export const REPEAT_MIN_OVERLAP = 0.6

const STOP = new Set(('about above after again also another because before being below between both could does doing down during each from further have having here into itself just like make more most ' +
  'much must only other over same should since some such than that their them then there these they this those through under until very want what when where which while whom will with would your ' +
  'yours yourself learn lesson example imagine look take think picture figure shown simple first next step things thing every even still well really').split(' '))

/** Words that carry the content of a reply: 5+ letters or any number, minus stopwords and the given title words. */
export function contentTokens(text: string, dropTitle: string | null = null): Set<string> {
  const norm = (t: string) => (t.toLowerCase().match(/[a-z0-9À-ɏ][a-z0-9À-ɏ.]*/g) ?? []).map((w) => w.replace(/\.+$/, ''))
  const out = new Set(norm(text ?? '').filter((w) => (w.length >= 5 || /\d/.test(w)) && !STOP.has(w)))
  if (dropTitle) for (const w of norm(dropTitle)) out.delete(w)
  return out
}

export interface RepeatMatch { index: number; shared: number; overlap: number }

export function similarity(a: Set<string>, b: Set<string>): { shared: number; overlap: number } {
  let shared = 0
  for (const w of a) if (b.has(w)) shared++
  return { shared, overlap: shared / Math.max(1, Math.min(a.size, b.size)) }
}

/** The earlier tutor message this reply re-teaches, or null. `prior` is every earlier tutor message in any order. */
export function findRepeatedTutorMessage(reply: string, prior: readonly string[], conceptTitle: string | null = null): RepeatMatch | null {
  if ((reply ?? '').trim().length < REPEAT_MIN_CHARS) return null
  const a = contentTokens(reply, conceptTitle)
  let best: RepeatMatch | null = null
  prior.forEach((p, index) => {
    if ((p ?? '').trim().length < 200) return
    const s = similarity(a, contentTokens(p, conceptTitle))
    if (s.shared >= REPEAT_MIN_SHARED && s.overlap >= REPEAT_MIN_OVERLAP && (!best || s.overlap > best.overlap)) best = { index, ...s }
  })
  return best
}

/** The one instruction a regeneration needs: name what was already taught and ask for something different. */
export function buildFreshContentAppendix(repeatedText: string): string {
  const excerpt = (repeatedText ?? '').replace(/\s+/g, ' ').trim().slice(0, 260)
  return (
    '\n\nREPEAT CORRECTION: your draft re-teaches something the learner has ALREADY read in this lesson: "' + excerpt + '…". ' +
    'Do NOT reuse that example, its scenario, its objects or its numbers, even in new words. ' +
    'If the learner asked for an example, give ONE genuinely different one (a different substance, system, situation and numbers). ' +
    'Otherwise teach the next distinct idea of this lesson. Reply with teaching only: no question, no "is that right?".'
  )
}

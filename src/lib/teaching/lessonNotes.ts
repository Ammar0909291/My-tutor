/**
 * THE TUTOR WRITES WITH THE REVIEWED EXPLANATION IN FRONT OF IT (2027-01-01).
 *
 * Replies were written from the model's memory and only checked afterwards. After the check pass was widened, the live re-run still said:
 *
 *   physics   MA below 1 is "a lever where the effort arm is longer than the load arm" (it is shorter; the lesson's own text says so);
 *   maths     a problem "is no longer stiff" once the fast term has died out, the very belief the reviewed explanation corrects.
 *
 * In both lessons the right statement was already in the authored explanation, which the prompt never contained. It is now given as
 * facts the reply must agree with. It is not a script: authored text is dense and is written for reference.
 *
 * Only explanations go to the tutor. The same source list also holds graded cards with their correct answers, for the checker; those
 * must never be in a prompt that writes to the learner (`isCardNote`).
 *
 * Pure except for the timer in `notesWithin`.
 */

import { lowerEmphasis } from './authoredProseForLearner'

export const LESSON_NOTES_MAX_CHARS = 4500
export const LESSON_NOTES_WAIT_MS = 3000

/** `loadConceptSourceTexts` writes a card as "Question: … Correct answer: …". */
export const isCardNote = (note: string): boolean => /^Question:\s/.test(note) || /\bCorrect answer:/.test(note)

function cutAtSentence(text: string, max: number): string {
  if (text.length <= max) return text
  const head = text.slice(0, max)
  const end = Math.max(head.lastIndexOf('. '), head.lastIndexOf('.\n'), head.lastIndexOf('? '))
  return end > max * 0.5 ? head.slice(0, end + 1) : ''
}

export function buildLessonNotesBlock(sources: readonly string[]): string {
  let left = LESSON_NOTES_MAX_CHARS
  const kept: string[] = []
  for (const raw of sources) {
    const note = (raw ?? '').trim()
    if (!note || isCardNote(note)) continue
    const cut = cutAtSentence(lowerEmphasis(note), left)
    if (!cut) continue
    kept.push(cut)
    left -= cut.length
    if (left < 200) break
  }
  if (kept.length === 0) return ''
  return '\n\nREVIEWED LESSON NOTES (written and checked by a human for this concept). Everything you say about this concept must agree with '
    + 'them: which quantity is larger, which way something changes, what happens first, and the numbers. If your own recollection differs, the '
    + 'notes are right. When you need an example, prefer one from the notes. They are facts, not a script: explain in your own simple words, '
    + 'only the part this reply needs, in normal sentence case, and never mention that notes exist.\n<<<\n'
    + kept.join('\n\n') + '\n>>>'
}

/** The notes, or none when they are slow: a lesson never waits long for them. */
export async function notesWithin(promise: Promise<string[]> | null, ms: number = LESSON_NOTES_WAIT_MS): Promise<string[]> {
  if (!promise) return []
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([promise, new Promise<string[]>((resolve) => { timer = setTimeout(() => resolve([]), ms) })])
  } catch {
    return []
  } finally {
    if (timer) clearTimeout(timer)
  }
}

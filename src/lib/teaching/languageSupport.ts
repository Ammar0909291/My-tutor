/**
 * A LEARNER WHO SAYS THEIR ENGLISH IS WEAK GETS PLAIN ENGLISH (2026-12-13, batch with a broken-English student).
 *
 * Measured on five lessons driven as an average student with bad English ("i not understand good", "can you use more easy words pls", "too fast for me, slowly pls", "sorry my english is not
 * good"): the replies that followed such requests were NOT simpler — 21.0 words per sentence against 21.3 for other replies, and longer (104 words against 75). "Can you use more easy words"
 * was once answered with the question "Which part would you like me to put into simpler words?".
 * This detects the signal (once seen it holds for the rest of the lesson) and supplies one prompt block. Pure; the route appends the block.
 */

const WEAK_ENGLISH_RE = /\b(?:my\s+english\s+(?:is\s+)?(?:not\s+good|bad|weak|poor|very\s+bad|little)|english\s+(?:is\s+)?(?:not\s+good|bad|weak|difficult|hard)|i\s+(?:not|dont|don't|do\s+not)\s+understand\s+(?:good|well|english)|not\s+understand\s+(?:good|well)|(?:more\s+|very\s+)?(?:easy|easier|simple|simpler)\s+(?:words?|english|language)|(?:use|say|explain)\s+(?:it\s+)?(?:more\s+)?(?:easy|easier|simple|simpler)\b|(?:too\s+)?(?:fast|quick)\s+for\s+me|(?:slowly|slow\s+down)\s*(?:pls|please|plz)?|what\s+(?:is\s+)?(?:the\s+)?mean(?:ing)?\b|what\s+does\s+.{1,30}\s+mean|(?:too|very)\s+(?:hard|difficult)\s+(?:for\s+me|words?))\b/i

/** One message that signals the learner needs simpler English. */
export function signalsWeakEnglish(message: string): boolean {
  const m = (message ?? '').trim()
  return m.length > 0 && m.length < 200 && WEAK_ENGLISH_RE.test(m)
}

/** An explicit request to say it again in simpler words (the reply must simplify, not ask which part). */
export function isSimplifyRequest(message: string): boolean {
  const m = (message ?? '').trim()
  return m.length > 0 && m.length < 200 && /\b(?:(?:more\s+|very\s+)?(?:easy|easier|simple|simpler)\s+(?:words?|english|language)|(?:use|say|explain)\s+(?:it\s+)?(?:more\s+)?(?:easy|easier|simple|simpler)|explain\s+again|say\s+again|(?:too\s+)?fast\s+for\s+me|slowly|i\s+confuse)\b/i.test(m)
}

/** Sticky: the current message or any of the learner's last `window` messages signalled it. */
export function needsPlainEnglish(currentMessage: string, previousLearnerMessages: readonly string[], window = 10): boolean {
  if (signalsWeakEnglish(currentMessage)) return true
  return previousLearnerMessages.slice(-window).some(signalsWeakEnglish)
}

export const PLAIN_ENGLISH_BLOCK =
  '\n\nPLAIN ENGLISH (this learner has said their English is weak or asked for easier words): write every reply in very simple English. ' +
  'Sentences of at most 12 words. Common everyday words only. One idea per reply, at most 60 words. ' +
  'When you must use a technical word, say it once and explain it right away in a few simple words. ' +
  'No idioms, no long chains of clauses. If they ask for easier words or say they do not understand, say the SAME idea again in simpler words and with one small example; ' +
  'never answer with the question "which part?". Be warm and calm; do not say they are frustrated.'

/** Average words per sentence of a reply (for tests and diagnostics). */
export function wordsPerSentence(text: string): number {
  const clean = (text ?? '').replace(/\*\*|\\\(|\\\)/g, '')
  const sentences = clean.split(/(?<=[.!?])\s+/).filter((s) => s.trim().length > 3)
  const words = clean.split(/\s+/).filter(Boolean).length
  return sentences.length ? words / sentences.length : words
}

/**
 * THE CHECK PASS — OWNER DECISION 2026-10-07.
 *
 * About fifty logged defects were the model stating wrong facts or numbers in
 * its own worked examples: "4x − 7 = 9 … subtract 7 … x = 0.5" (MATH-007), a
 * coupon added to a price (MATH-008), "C₆H₅OH + 2 Na → C₆H₅ONa + H₂" (CHEM-053),
 * sodium IE₂ "10 000 kJ/mol" (CHEM-059), a 95 %-effective vaccine read as "950
 * of 1,000 protected" (BIO-041) … The deterministic numeric checker
 * (factCheckNumericShadow.ts, N1/N2/N3) was closed on 2026-10-04 at 6.3 %
 * precision; the owner chose a different instrument on 2026-10-07: before a
 * reply that carries numbers, equations or a worked example is sent, a SECOND
 * model call recomputes it and corrects clear errors, changing nothing else.
 *
 * This module is pure apart from the injected `ask` call: the route supplies
 * its provider chain. Every failure — timeout, provider error, an answer that
 * does not look like a corrected reply — keeps the original text. The pass can
 * only replace a reply with a corrected copy of itself; it never adds a card,
 * a question or a new topic.
 */

/** Does this reply carry anything the check pass can verify? */
export function needsFactCheck(text: string): boolean {
  const t = (text ?? '').trim()
  if (t.length < 80) return false
  // Arithmetic or an equation with numbers on it.
  if (/\d\s*[=×x*/÷+−-]\s*[\d(]|[=→⇌]\s*[-−]?\d/.test(t)) return true
  // A chemical formula or equation.
  if (/\b(?:[A-Z][a-z]?[₀-₉\d]+){1,}[A-Z]?[a-z]?/.test(t) && /[→⇌=+]/.test(t)) return true
  // A number with a unit or a percentage — a stated quantity.
  if (/\d(?:[.,]\d+)?\s*(?:%|kJ|J\b|kPa|Pa\b|mol\b|M\b|g\/mol|g\b|kg\b|mL\b|L\b|°C|K\b|V\b|nm\b|pm\b|m\/s|mmHg|atm\b|Hz\b|dB\b|cm²|m²)/.test(t)) return true
  // A worked example.
  if (/\b(?:step\s*1|worked example|for example|let'?s (?:solve|calculate|compute|work through))\b/i.test(t) && /\d/.test(t)) return true
  return false
}

/**
 * A CLAIM ABOUT DIRECTION IS CHECKED TOO (2027-01-01, live one-concept-per-subject run).
 *
 * The trigger above needs a number or a formula, so these reached a learner unchecked:
 *   physics   "the biceps pushes with a smaller force than the weight you're lifting" (MA below 1 means a LARGER one),
 *             said in reply to a learner who had just stated it correctly;
 *   maths     implicit Euler stays "on the lower side of the true solution" (it stays above).
 * Both say which of two things is bigger, higher, faster … in plain words. Such a reply is checked when it compares two things, and
 * always when it explains a graded answer or answers a learner who pushes back. Plain encouragement and definitions stay unchecked.
 *
 * 2027-01-02: and always when it answers the learner's own question. Sent unchecked that day: "the long-i sound in gym", "graph starts with
 * the f sound", and "x ~ y if both are odd" offered as an equivalence relation (no even number is related to itself).
 */
const DIRECTION_RE = /\b(?:(?:small|larg|great|high|low|fast|slow|strong|weak|short|long|heavi|light|bigg|few)er|more|less)\b[^.!?\n]{0,80}\bthan\b|\b(?:increas|decreas|reduc|releas|absorb|ris|fall|gain|los)(?:e|es|ed|ing|s)\b|\b(?:above|below|lower side|upper side|opposite|reverses?)\b|\b(?:small(?:er)?|larger?|great(?:er)?|low(?:er)?|high(?:er)?)\s+(?:force|energy|pressure|speed|distance|charge|current|voltage|rate|temperature)\b/i
export const DIRECTION_CHECK_MIN_CHARS = 120

export function needsReasoningCheck(text: string, ctx: { gradedTurn: boolean; learnerChallenges: boolean; learnerAsked?: boolean }): boolean {
  const t = (text ?? '').trim()
  if (t.length < DIRECTION_CHECK_MIN_CHARS) return false
  return ctx.gradedTurn || ctx.learnerChallenges || ctx.learnerAsked === true || DIRECTION_RE.test(t)
}

export const FACT_CHECK_SYSTEM_PROMPT = [
  'You are a meticulous checker for a tutoring app. You receive one reply a tutor is about to send to a learner.',
  'Check it for clear errors only:',
  '- recompute every calculation and every unit conversion;',
  '- check every algebra step (the inverse operation, signs, the final answer substituted back);',
  '- check every chemical equation is balanced and every formula/name is right;',
  '- check every stated fact, constant and order of magnitude against standard textbook values;',
  '- check that a word problem\'s equation matches its story (a discount is subtracted, etc.);',
  '- check every statement about direction (bigger/smaller, above/below, gains/loses, releases/absorbs, cause/effect): work it',
  '  out from the definitions, and for a ratio below or above 1 say to yourself which quantity is the larger one;',
  '- check a formula written in words multiplies and divides the right quantities;',
  '- if LESSON NOTES are given, they are reviewed and correct: the reply must agree with them;',
  '- if the LESSON NOTES name a wrong idea learners have, the reply must not state that idea, even softly ("it only looks that way"',
  '  for an effect the notes call real or measured);',
  '- if the LEARNER\'S MESSAGE is given and the learner is right, the reply must agree with the learner and not say the opposite;',
  '- test every example against the property it is given for: say a word aloud for a sound or spelling rule (where in the word the sound',
  '  comes, and which sound it is), and try a definition on a case it might fail (for a relation, test every kind of element against itself);',
  '- check the reply does not contradict itself.',
  'If there is NO clear error, answer with exactly: OK',
  'If there ARE errors, answer with the FULL corrected reply and nothing else: same language, same tone, same length and',
  'formatting, same example — change only what is wrong (and the steps that follow from it). Only when the example itself shows',
  'something the LESSON NOTES say is false, replace that example with the one from the notes. Do not add a preamble,',
  'notes, headings, apologies or a question. Do not mention that anything was checked or corrected.',
].join('\n')

export const FACT_CHECK_NOTES_MAX_CHARS = 6000

export interface FactCheckContext { notes?: readonly string[]; learnerMessage?: string | null }

export function buildFactCheckRequest(reply: string, conceptTitle: string | null, ctx: FactCheckContext = {}): string {
  const notes = (ctx.notes ?? []).map((n) => n.trim()).filter(Boolean).join('\n').slice(0, FACT_CHECK_NOTES_MAX_CHARS)
  const learner = (ctx.learnerMessage ?? '').trim().slice(0, 600)
  return `${conceptTitle ? `Lesson topic: ${conceptTitle}\n\n` : ''}${notes ? `LESSON NOTES:\n${notes}\n\n` : ''}${learner ? `LEARNER'S MESSAGE:\n${learner}\n\n` : ''}Reply to check:\n<<<\n${reply.trim()}\n>>>`
}

/**
 * Read the checker's answer. Null = keep the original (no error found, or the
 * answer cannot be trusted as a corrected copy of the reply).
 */
/** With reviewed notes the checker may replace a wrong example, so its copy may share fewer words with the reply. */
export const KEPT_WORDS_MIN = 0.6
export const KEPT_WORDS_MIN_WITH_NOTES = 0.4

const readsAsOk = (answer: string): boolean => /^ok\b/i.test(answer.trim()) && answer.trim().length < 40

/**
 * DID THE CHECK SETTLE A DISPUTE? (2027-01-01, live batch, phys.qm.wkb-approximation)
 *
 * A learner's "I thought it gets bigger where the particle is slow" was right, and the tutor agreed, without an apology phrase. The
 * lesson was marked "claim unresolved", a mark that never comes off, and could not be mastered even with every question correct.
 * With reviewed notes in hand, a clean OK or a corrected copy answers the question the mark stands for: is what was said right? A
 * timeout, an unusable answer, or no notes settles nothing, and the mark stays.
 */
export function checkSettlesDispute(result: { checked: boolean; corrected: boolean; reason: string }, notes: readonly string[]): boolean {
  return result.checked && notes.some((n) => n.trim().length > 0) && (result.corrected || result.reason === 'ok')
}

export function readFactCheckAnswer(original: string, answer: string | null | undefined, keptWordsMin: number = KEPT_WORDS_MIN): string | null {
  const a = (answer ?? '').trim()
  if (!a) return null
  if (readsAsOk(a)) return null
  let corrected = a.replace(/^<<<\s*/, '').replace(/\s*>>>$/, '').trim()
  // A preamble line about the check is dropped; anything else meta = distrust.
  corrected = corrected.replace(/^(?:here is|here's) the corrected (?:reply|version)[^\n]*\n+/i, '').trim()
  if (/\b(?:i (?:have )?corrected|the (?:original|above) reply|correction:|errors? (?:found|fixed)|as a checker)\b/i.test(corrected)) return null
  const ratio = corrected.length / Math.max(1, original.trim().length)
  if (ratio < 0.6 || ratio > 1.6) return null
  if (corrected === original.trim()) return null
  // A corrected COPY keeps most of the original's words; an answer that
  // shares few of them is a different reply (or the checker answering the
  // learner), never a correction.
  const wordsOf = (t: string): Set<string> => new Set((t.toLowerCase().match(/[a-z]{3,}/g) ?? []))
  const orig = wordsOf(original)
  if (orig.size > 0) {
    const kept = Array.from(orig).filter((w) => wordsOf(corrected).has(w)).length
    if (kept / orig.size < keptWordsMin) return null
  }
  return corrected
}

/** Run the pass. `ask` is the route's provider call; `timeoutMs` bounds the added latency. */
export async function runFactCheckPass(input: {
  text: string
  conceptTitle: string | null
  ask: (system: string, user: string) => Promise<string | null>
  timeoutMs?: number
  /** The caller's own reason to check a reply with no numbers in it (`needsReasoningCheck`). */
  force?: boolean
  context?: FactCheckContext | (() => Promise<FactCheckContext>)
  /** Text the dispute check went over this turn: the same words are not checked twice. */
  alreadyChecked?: string | null
}): Promise<{ text: string; checked: boolean; corrected: boolean; reason: string }> {
  const flat = (t: string): string => t.replace(/\s+/g, ' ').trim()
  if (input.alreadyChecked && flat(input.alreadyChecked) === flat(input.text)) return { text: input.text, checked: true, corrected: false, reason: 'checked-in-dispute' }
  if (!input.force && !needsFactCheck(input.text)) return { text: input.text, checked: false, corrected: false, reason: 'nothing-to-check' }
  try {
    // Read before the clock starts: a slow notes read must not use up the checker's own time and leave the reply unchecked.
    const ctx: FactCheckContext = (typeof input.context === 'function' ? await input.context().catch(() => ({})) : input.context) ?? {}
    const answer = await Promise.race([
      input.ask(FACT_CHECK_SYSTEM_PROMPT, buildFactCheckRequest(input.text, input.conceptTitle, ctx)),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), input.timeoutMs ?? 7000)),
    ])
    if (answer === null) return { text: input.text, checked: false, corrected: false, reason: 'timeout-or-no-answer' }
    const corrected = readFactCheckAnswer(input.text, answer, (ctx.notes?.length ?? 0) > 0 ? KEPT_WORDS_MIN_WITH_NOTES : KEPT_WORDS_MIN)
    return corrected
      ? { text: corrected, checked: true, corrected: true, reason: 'corrected' }
      : { text: input.text, checked: true, corrected: false, reason: /^["'*\s]*ok["'*.!\s]*$/i.test(answer) ? 'ok' : 'untrusted' }
  } catch {
    return { text: input.text, checked: false, corrected: false, reason: 'error' }
  }
}

/** Prompt rules for every model-written reply (the first line of defence). */
export const WORKED_EXAMPLE_RULES =
  '\n\nWORKED EXAMPLES AND NUMBERS (mandatory): compute every number before you write it; in an algebra example '
  + 'use the correct inverse operation and end with a one-line check that substitutes the answer back; balance every '
  + 'chemical equation; use standard textbook values for constants and measured quantities, and never invent precise '
  + 'data — say "about" for a rough value; make a word problem\'s equation match its story (a discount or coupon is '
  + 'subtracted); keep the same example from the first step to the last; never contradict a number you gave earlier; '
  // PHYS-010: fringe width β with screen distance D, later y = λL/d.
  + 'keep the same symbol for the same quantity for the whole lesson. When the learner points out that something you said earlier was '
  + 'wrong and they are right, start by saying so plainly ("You\'re right, I said that wrongly") and give the correct statement; '
  + 'never present your own earlier mistake as a common slip that learners make. A learner who asks for a "sum", "sums" or a "numerical" '
  + 'wants a worked problem with numbers on THIS lesson\'s topic, not an addition (unless the lesson itself is about adding).'

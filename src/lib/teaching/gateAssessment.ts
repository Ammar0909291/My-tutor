/**
 * THE SERVER OWNS THE ASSESSMENT AT A MASTERY GATE.
 *
 * ── THE DEFECT THIS CLOSES ──────────────────────────────────────────────────
 * Measured by the parallel engine sweep (`scripts/audit/engine-sweep.ts`) over
 * six physics topics, real production, real learner account: **E6 × 17** — a
 * question asked at CHECK or PRACTICE carrying no MCQ tag — and **0 of 6 topics
 * reached `verified`**. It is the single blocker in front of every topic in the
 * corpus audit, so it blocks all moat production behind it.
 *
 * The mechanism is a contradiction the runtime had been living with:
 *
 *   · CHECK and PRACTICE advance ONLY on graded correctness
 *     (`correctAtCheck` / `correctAtPractice` in conversationState.ts).
 *   · The only deterministic grader is `gradeMcqAnswer`, which needs the
 *     previous turn to have declared its own answer key — i.e. an MCQ tag.
 *   · Producing that tag was delegated to the LLM, which is under no
 *     obligation to emit one.
 *
 * So the server REQUIRED machine-readable evidence and DELEGATED its production
 * to a component that could decline. When the component declined — routinely —
 * the learner answered a perfectly good prose question, the answer could not be
 * recorded, and the gate stayed shut however well they did.
 *
 * ── WHY THIS IS NOT ANOTHER PROMPT RULE ─────────────────────────────────────
 * It was tried. `buildMcqInstruction({ atMasteryGate: true })` states the
 * requirement in capitals and explains the consequence ("cannot be recorded",
 * "cannot advance"). Commit 09a25296. The sweep afterwards still found E6 × 17.
 * A format the ladder's correctness depends on cannot be a request.
 *
 * ── THE LEVER ───────────────────────────────────────────────────────────────
 * The assessment already exists, reviewed, in the moat. `AUTHORED_PROBES`
 * carries 1,652 authored probes — physics covers all 238 concepts — each with
 * distractor-mapped `choices[].isCorrect` and a `misconceptionId` on the wrong
 * options. `findBestProbe` has been able to retrieve them all along; the only
 * thing missing was that nothing ever turned one into the turn's ACTUAL
 * question. `assembleLesson` rendered it as prose ("**Quick check:** …\nA. …"),
 * which is unreadable to the grader for exactly the same reason a prose LLM
 * question is.
 *
 * So at a gate the server selects the authored probe, attaches it as the turn's
 * MCQ itself, and tells the model the question is already chosen. The model
 * writes the lead-in; the assessment is not its decision. That is ADR 14's
 * stated endgame — the LLM as voice-renderer, not content-generator — arriving
 * at the one place where the difference is measurable.
 *
 * ── WHAT THIS DOES NOT DO ───────────────────────────────────────────────────
 * It does not lower the bar, and it fabricates nothing. The learner still has
 * to choose the right option, and `gradeMcqAnswer` still grades against the
 * authored key. It makes a correct answer RECORDABLE; it does not make one.
 *
 * When no authored probe converts, this returns null and the turn behaves
 * exactly as it did before — the prompt clause remains as the fallback. A
 * concept with no authored probe is a CONTENT gap, and it is honest for it to
 * read as one rather than be papered over with a server-invented question.
 */

import { keepSentences } from '@/lib/text/rejoinSentences'
import { lowerEmphasis } from './authoredProseForLearner'
import { stripAuthoringLabel, containsOptionList, OPTION_LINE_RE } from './gateProbeContract'
import { hasProseMultipleChoice } from './proseMcqGuard'
import { askedAnswerableQuestion } from './answerableTurn'
import type { TutorMCQ } from './mcq'

/** The two phases whose advancement is gated on graded correctness.
 *
 *  UNCHANGED, and deliberately so: this is the mastery boundary. It decides
 *  where `correctAtCheck` / `correctAtPractice` may move and where a bare
 *  "ready?" must not buy a stored explanation. Widening it would move the
 *  mastery bar. Probe ATTACHMENT is a different question — see below. */
export function isMasteryGatePhase(phase: unknown): boolean {
  return phase === 'CHECK' || phase === 'PRACTICE'
}

/**
 * Phases where the server may ATTACH an authored probe as the turn's question.
 *
 * ── THE CIRCULAR DEPENDENCY THIS BREAKS (A1) ────────────────────────────────
 * Attachment used to be gated on `isMasteryGatePhase`, i.e. CHECK|PRACTICE. But
 * GUIDE→CHECK advances only on a SUCCESS while in GUIDE, and the only reliable
 * source of correctness is a gradeable widget probe. So the machinery that
 * produces trustworthy correctness was switched off in exactly the phase that
 * needed it to advance, and the only correctness available at GUIDE was the
 * model's self-reported SIGNAL tag.
 *
 * Measured on a real beginner Mathematics session (math.arith.fractions,
 * 8 turns, no concept churn, `demonstrated` true): both deterministically
 * graded answers were spent on the lower rungs, the one answer given while IN
 * GUIDE was a model-written PROSE-ONLY question with no widget, and the ladder
 * sat at GUIDE with correctAtCheck 0. The learner answered correctly, was told
 * "that is correct", and nothing moved.
 *
 * ── WHY THIS DOES NOT LOWER THE MASTERY BAR ─────────────────────────────────
 * It changes WHERE A QUESTION MAY COME FROM, never what a correct answer buys.
 * `correctAtCheck` / `correctAtPractice` still increment only in CHECK /
 * PRACTICE (conversationState's own switch, which does not consult this
 * function). A correct answer at GUIDE advances GUIDE→CHECK exactly as it
 * always did — the difference is that it can now be graded deterministically
 * against a reviewed authored key instead of resting on the model's word.
 * That is a HIGHER bar at that rung, not a lower one.
 *
 * Kept as its own predicate rather than widening `isMasteryGatePhase` because
 * that function has a second caller — the readiness guard that stops a bare
 * "ready?" being answered with a stored explanation — and those two questions
 * must be free to have different answers.
 */
export function isProbeAttachablePhase(phase: unknown): boolean {
  return phase === 'GUIDE' || isMasteryGatePhase(phase)
}

/** The shape `findBestProbe` returns, narrowed to what conversion needs. */
export interface ConvertibleProbe {
  stem: string
  choices: Array<{ text: string; isCorrect: boolean }> | null
  /** PHASE F: the authored asset's id, carried onto the converted TutorMCQ so
   *  next turn's PROBE_OUTCOME can name what it scored. Optional because the
   *  narrowed shape is also satisfied by callers that do not have one; absent
   *  produces exactly the previous output. */
  assetId?: string
  /** The concept the probe belongs to, when the caller has it. Used only to
   *  scope the physics per-option head split (task #2); absent → unchanged. */
  conceptId?: string
}

/**
 * Two authored options are the same option when they match with whitespace
 * folded. CASE IS KEPT: it used to be folded too, which refused the one
 * authored probe whose options differ ONLY by case — the capitalisation
 * question "Which of the following correctly writes a scientific name?"
 * (Homo sapiens / homo sapiens / Homo Sapiens / HOMO SAPIENS,
 * bio.found.binomial-nomenclature). MEASURED live (2026-09-28): never served,
 * so the concept's third authored probe was unreachable and the lesson could
 * not reach verified mastery; the PRACTICE turns that should have asked it
 * were spent on content-free fallback text instead. The grader tells such
 * options apart the same way (mcq.ts `verbatimOption`).
 */
const norm = (s: string) => s.trim().replace(/\s+/g, ' ')

/**
 * Authored probe → the turn's MCQ, or null when the probe cannot be served as
 * one.
 *
 * REFUSAL IS THE POINT. Every rule below mirrors one `parseMcqTag` already
 * enforces on a model-emitted tag, so a server-selected question can never be
 * admitted on weaker terms than a generated one:
 *
 *   · 2–4 options. Fewer is not a choice; more cannot be rendered by the tag
 *     vocabulary, and silently dropping the fifth option risks dropping the
 *     correct one.
 *   · Exactly one correct choice. Zero means the authored key is missing and
 *     every answer would grade wrong; more than one means the item is
 *     unanswerable and the learner would be marked wrong for a right answer.
 *   · No empty option text, and no two options that are the same text —
 *     `parseMcqTag`'s dedup rule, for the same reason (assessment/03:
 *     distractors must be discriminable), except that letter case counts as
 *     a difference here: an author may ask about case itself (see `norm`).
 *
 * `correctValue` is deliberately NOT consulted. In the authored corpus it holds
 * a short form ("kelvin") while the choice reads "kelvin (K)", so matching on it
 * would be a string-similarity guess about which option is right — precisely
 * the class of silent mis-grade this pipeline exists to avoid. `isCorrect` is
 * the authored key and is unambiguous.
 */
export function probeToMcq(probe: ConvertibleProbe): TutorMCQ | null {
  // Authoring labels are stripped HERE because this is the single choke point
  // where an authored stem becomes learner-facing. The corpus genuinely carries
  // them (`stem: 'DIAGNOSTIC: A car travels at 60 km/h…'`), and a learner met
  // "DIAGNOSTIC:" as the first word of their practice question in the
  // end-user smoke test. Presentation-only: selection, grading, evidence and
  // the stored asset are all untouched.
  const question = stripAuthoringLabel(probe.stem ?? '')
  if (!question) return null

  const choices = probe.choices
  if (!Array.isArray(choices) || choices.length < 2 || choices.length > 4) return null

  const options = choices.map((c) => (typeof c?.text === 'string' ? c.text.trim() : ''))
  if (options.some((o) => o.length === 0)) return null
  if (new Set(options.map(norm)).size !== options.length) return null

  const correctIndexes = choices
    .map((c, i) => (c?.isCorrect === true ? i : -1))
    .filter((i) => i >= 0)
  if (correctIndexes.length !== 1) return null

  // PRESENTATION ORDER (2026-09-27). The authored corpus lists the correct
  // choice FIRST in 6,280 of 6,281 items across every subject, and this was
  // the order served — so "always tap the first option" passed every gate.
  // The order is now a deterministic permutation keyed on the question text:
  // the same question always shows the same order (a reload, a restored turn
  // and the grade all agree), while the correct answer's position is spread
  // across the slots. A re-ask arrives with its choices already rotated
  // (findBestProbe), so its order still differs from the first asking.
  // The key travels with each choice; grading reads the stored correctIndex.
  const order = presentationOrder(question, options.length)
  // ANSWER HEADS (task #2, 2026-09-30): serve "Four", not "Four — l can be 0
  // or 1 …", when every option has that shape — see `splitAnswerHeads` and
  // TutorMCQ.rationales. The order is still keyed on the question alone, so it
  // is identical to what the full-text options would have been given.
  const split = splitAnswerHeads(options)
    ?? (typeof probe.conceptId === 'string' && PER_OPTION_SPLIT_PREFIXES.some((p) => probe.conceptId!.startsWith(p)) ? splitAnswerHeadsPerOption(options, correctIndexes[0]) : null)
  const shownOptions = order.map((i) => (split ? split.heads[i] : options[i]))
  const shownCorrect = order.indexOf(correctIndexes[0])

  // PHASE F: carry the authored identity forward. This is the ONLY writer of
  // TutorMCQ.assetId — a model-parsed tag has no asset and must stay anonymous.
  // Presentation, selection, the answer key and grading are all untouched;
  // what this adds is the ability for next turn's PROBE_OUTCOME to name which
  // authored probe it scored. Spread last and conditionally so a probe without
  // an assetId produces a byte-identical object to the previous behaviour.
  // CHEM-003 (live re-drive 2026-10-05, #68): authored card text keeps the
  // author's capitals ("No. The EQUIVALENCE point is chemical…"). Capitals
  // only — lowerEmphasis is fingerprint-neutral (memoryFingerprint lower-cases),
  // so the asked-question ledger and the re-ask rule are unaffected; the order
  // above stays keyed on the authored question.
  return {
    question: lowerEmphasis(question),
    options: shownOptions.map(lowerEmphasis),
    correctIndex: shownCorrect,
    ...(probe.assetId ? { assetId: probe.assetId } : {}),
    ...(split ? { rationales: order.map((i) => lowerEmphasis(split.rationales[i])) } : {}),
  }
}

/**
 * THE LENGTH GIVEAWAY (task #2, measured 2026-09-30 with
 * scripts/assets/length-cue-audit.ts): the correct option was the uniquely
 * longest on 79% of biology, 79% chemistry, 78% cs, 96% english, 94%
 * mathematics and 81% physics items, because it carried its own working
 * ("Four — l can be 0 or 1. The l=0 (2s) subshell contributes 1 …") while the
 * distractors were short. Serving only the answer head removes most of that
 * cue (english 96% → 18%, chemistry → 45%, physics → 54%, biology → 56%,
 * cs → 48%) with no change to stored content.
 *
 * Splits only when it is unambiguous: EVERY option has a head before a spaced
 * em/en dash and a non-empty working after it, the heads are distinct once
 * normalised, and no head is a bare option letter (which would read as "tap
 * B"). Otherwise returns null and the full text is served exactly as before.
 * A hyphen never splits — "x - 2" is an answer, not an annotation.
 */
/**
 * Words that qualify an answer without changing it. A head that differs from
 * another only by these says the same thing, so the difference that decided
 * the item must have been in the working the cut removed.
 */
const HEDGE_WORDS = new Set([
  'here', 'there', 'now', 'then', 'still', 'just', 'really', 'indeed', 'though',
  'anyway', 'again', 'too', 'also', 'so', 'this', 'case', 'time',
])

const headWords = (h: string) =>
  new Set(h.toLowerCase().replace(/[^\p{L}\p{N}\s']/gu, ' ').split(/\s+/).filter(Boolean))

/**
 * Do the heads still tell the options apart? MEASURED 2026-09-30 (learner
 * baseline, chem.elect.galvanic-cell): "Yes here — but the reason is the
 * COMPARISON …" and "Yes — copper is more reactive …" were served as "Yes"
 * and "Yes here", an unanswerable pair; everything that discriminated them was
 * after the dash. When one head is another plus only hedge words, the split is
 * refused and the full text is served as before.
 */
/**
 * BIO-007 (2026-10-05, bio.found.what-is-biology #1, #81): an option
 * authored as "Correct — biology is more than memorising names" was served as
 * its head alone, so the card read "Wrong" / "Correct" — and a weak reader
 * cannot tell whether "Correct" means the claim or their choice. A head that is
 * only a verdict word is served as a plain answer ("Yes, that is correct" /
 * "No, that is wrong") — still short, so the length cue stays removed.
 */
const VERDICT_HEAD_RE = /^(?:correct|incorrect|wrong|right|not\s+(?:necessarily|quite|really|always)|partly|partially(?:\s+(?:right|correct))?)[\s.!,:;]*$/i
export function isVerdictHead(head: string): boolean {
  return VERDICT_HEAD_RE.test((head ?? '').trim())
}
/** A verdict head said as an answer a weak reader cannot misread. Keeps the head
 *  short, so the length cue the split removes does not come back. */
export function plainVerdictHead(head: string): string {
  const h = (head ?? '').trim().toLowerCase().replace(/[\s.!,:;]+$/, '')
  if (/^(?:correct|right)$/.test(h)) return 'Yes, that is correct'
  if (/^(?:incorrect|wrong)$/.test(h)) return 'No, that is wrong'
  if (/^not\s+(?:necessarily|always)$/.test(h)) return 'Not always, it depends'
  if (/^not\s+(?:quite|really)$/.test(h)) return 'No, not quite'
  if (/^partly|^partially/.test(h)) return 'Partly'
  return head
}

function headsDiscriminate(heads: string[]): boolean {
  const sets = heads.map(headWords)
  for (let i = 0; i < sets.length; i++) {
    for (let j = 0; j < sets.length; j++) {
      if (i === j || ![...sets[i]].every((w) => sets[j].has(w))) continue
      const extra = [...sets[j]].filter((w) => !sets[i].has(w))
      if (extra.length > 0 && extra.every((w) => HEDGE_WORDS.has(w))) return false
    }
  }
  return true
}

export function splitAnswerHeads(options: string[]): { heads: string[]; rationales: string[] } | null {
  const heads: string[] = []
  const rationales: string[] = []
  for (const o of options) {
    const m = o.match(/^([\s\S]+?)\s[—–]\s([\s\S]+)$/)
    if (!m) return null
    const head = m[1].trim(), why = m[2].trim()
    if (!head || !why || /^[A-Da-d][.)]?$/.test(head)) return null
    heads.push(head)
    rationales.push(why)
  }
  if (new Set(heads.map((h) => norm(h).toLowerCase())).size !== heads.length) return null
  if (heads.some((h) => norm(h).length === 0)) return null
  if (!headsDiscriminate(heads)) return null
  const plain = heads.map((h) => (isVerdictHead(h) ? plainVerdictHead(h) : h))
  if (new Set(plain.map((h) => norm(h).toLowerCase())).size !== plain.length) return null
  return { heads: plain, rationales }
}

/**
 * PHYSICS ONLY, PER OPTION (task #2 part b, 2026-09-30). After the all-or-
 * nothing split above, 351 of physics' 734 remaining length-cue items still
 * had authored working on SOME options only — 247 on the correct option alone
 * ("Equal — gravity pays out by height drop alone; the path does not matter"
 * against "The steep slide gives a higher exit speed"), 104 on a mix. Here each
 * option that has the spaced-dash shape is served as its head and keeps its
 * working in `rationales`; an option without it is served whole with an empty
 * rationale. The same safety rules hold: at least one option splits, no head
 * is a bare letter, and every served option stays distinct case-insensitively.
 * Scoped to physics (the only subject in scope for this change); every other
 * subject keeps the all-or-nothing rule.
 */
/**
 * Subjects served with per-option answer heads. Chemistry added 2026-10-01:
 * the learner baseline served "6.02 × 10²³ — one Avogadro number regardless of
 * the amount" and "1.20 × 10²⁴ — dividing by 0.500 instead of multiplying"
 * beside a bare correct "3.01 × 10²³" (chem.found.mole-concept, live) — the
 * distractors carried their own error. 200 of 931 chemistry items change; the
 * correct option is the uniquely longest on 368 instead of 418.
 */
const PER_OPTION_SPLIT_PREFIXES = ['phys.', 'chem.'] as const

/** A tail that names its own mistake ("… instead of multiplying") must never be shown with its option. */
const SELF_LABELLED_TAIL_RE = /\b(?:instead of|forgot|forgets|forgetting|mistake|incorrectly|wrongly|when it should)\b/i

/**
 * Cutting only the DISTRACTORS hands over the answer (live, 2027-01-01, phys.mech.simple-machines: "It is useless" and "It must be
 * faulty" beside a full-sentence key; 88 physics and chemistry cards). When the key cannot be cut and would be more than twice as long
 * as every distractor shown, all options are served whole, unless a distractor's working names its own mistake.
 */
function cutLeavesKeyAsTell(heads: string[], rationales: string[], correctIndex: number | undefined): boolean {
  if (correctIndex === undefined || rationales[correctIndex]) return false
  const others = heads.filter((_, i) => i !== correctIndex).map((h) => h.length)
  if (heads[correctIndex].length <= 2 * Math.max(...others)) return false
  return !rationales.some((r) => SELF_LABELLED_TAIL_RE.test(r))
}

export function splitAnswerHeadsPerOption(options: string[], correctIndex?: number): { heads: string[]; rationales: string[] } | null {
  const heads: string[] = []
  const rationales: string[] = []
  let splitAny = false
  for (const o of options) {
    const m = o.match(/^([\s\S]+?)\s[—–]\s([\s\S]+)$/)
    const head = m ? m[1].trim() : '', why = m ? m[2].trim() : ''
    if (m && head && why && !/^[A-Da-d][.)]?$/.test(head)) {
      heads.push(head); rationales.push(why); splitAny = true
    } else if (m && head && why) {
      // A bare-letter head ("B — H = nI depends only on the free current…")
      // cannot be served alone (it reads as "tap B"), so this option would be
      // served WITH its working while the others lose theirs — and when it is
      // the correct option that hands over the answer. Measured live
      // 2026-10-04, phys.em.fields-in-matter: served as ["B — H = nI …",
      // "Both by the same factor", "H"]. Serve every option whole instead.
      return null
    } else {
      heads.push(o); rationales.push('')
    }
  }
  if (!splitAny) return null
  if (cutLeavesKeyAsTell(heads, rationales, correctIndex)) return null
  if (new Set(heads.map((h) => norm(h).toLowerCase())).size !== heads.length) return null
  if (heads.some((h) => norm(h).length === 0)) return null
  if (!headsDiscriminate(heads)) return null
  const plain = heads.map((h) => (isVerdictHead(h) ? plainVerdictHead(h) : h))
  if (new Set(plain.map((h) => norm(h).toLowerCase())).size !== plain.length) return null
  return { heads: plain, rationales }
}

/**
 * A stable permutation of `[0, n)` derived from `key` (FNV-1a seed, then a
 * Fisher–Yates shuffle driven by mulberry32). Pure: identical input, identical
 * order. Exported for the regression test's distribution check.
 */
export function presentationOrder(key: string, n: number): number[] {
  let h = 0x811c9dc5
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  let s = h >>> 0
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const order = Array.from({ length: n }, (_, i) => i)
  for (let i = n - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1))
    ;[order[i], order[j]] = [order[j], order[i]]
  }
  return order
}

/**
 * The prompt block that accompanies a server-selected assessment.
 *
 * The model is told the question EXISTS and is already on the learner's screen,
 * so its job is the lead-in only. This is the same shape of instruction the
 * model demonstrably DOES follow: `buildMcqInstruction`'s "do NOT also re-type
 * the question" is obeyed so reliably that turns came back with empty prose
 * (which is why the route has an `!text.trim() && mcq` branch at all).
 *
 * The question text is quoted so the lead-in can be about THIS question rather
 * than a generic "here's a check" — but it is quoted as context, never as
 * something to reproduce, because the learner is already reading it.
 */
export function buildGateAssessmentBlock(_mcq: TutorMCQ, opts: { answerLearnerFirst?: boolean } = {}): string {
  // THE QUESTION IS NOT SHOWN TO THE MODEL (owner-approved, G2, 2026-09-24).
  // It used to be quoted here "as context", and on a real account the model
  // used it to work the exact problem first — "3.0 mol H₂ × (2/2) = 3.0 mol
  // H₂O … you can produce 3.0 mol of water" — then the learner was asked
  // "how many moles of water form from 3.0 mol of hydrogen?". A model that
  // never sees the question cannot solve it for the learner. The lead-in is
  // still about the concept just taught; `dropAnswerLeaks` backs this up.
  //
  // ANSWER-FIRST VARIANT (2026-09-26, live QA): probe-starvation relief lets
  // this probe ride on a turn the learner's own question/request owns. The
  // lead-in-only wording then told the model not to explain anything, so the
  // learner's question went unanswered. Here the answer comes first; the
  // question stays hidden and the leak guard still applies.
  if (opts.answerLearnerFirst) {
    return (
      '\n\nASSESSMENT ALREADY SELECTED (do not write a question this turn). ' +
      'A graded question on this concept will appear beneath your message as ' +
      'tappable buttons, chosen by the teaching engine from reviewed course ' +
      'material. The learner has just asked you something: ANSWER IT FIRST, ' +
      'fully, exactly as you otherwise would. Then end with one short ' +
      'sentence that bridges to the question beneath. Do NOT ask any other ' +
      'question, and do NOT emit an MCQ tag of your own. Never mention that ' +
      'the question was selected for you.'
    )
  }
  return (
    '\n\nASSESSMENT ALREADY SELECTED (do not write a question this turn). ' +
    'A graded question on this concept will appear beneath your message as ' +
    'tappable buttons. It was chosen by the teaching engine from reviewed ' +
    'course material, and it is what their progress will be graded on. Your ' +
    'job this turn is the LEAD-IN ONLY: one or two sentences that bridge from ' +
    'what you just taught. Do NOT work a new example or give a new ' +
    'definition this turn — the learner must answer from their own ' +
    'understanding. Do NOT ask any other question, and do NOT emit an MCQ ' +
    'tag of your own. Never mention that the question was selected for you. ' +
    'The learner has not answered anything yet: do NOT say "correct", "right" or "well done", and do not say what they have understood or linked.'
  )
}

// ── NO GRADEABLE PROBE ⇒ NO MASTERY QUESTION ────────────────────────────────
//
// ── THE DEFECT THIS EXISTS FOR ──────────────────────────────────────────────
// Measured end to end on `math.found.logic`, 2026-08-18. The concept holds two
// authored closed-choice probes; mastery needs three graded answers and the
// gate never re-asks a spent probe. So the pool ran dry at PRACTICE and the
// turn was handed to the model, exactly as `findBestProbe`'s call site intends.
//
// The model then asked in PROSE — a real, well-formed question with A/B/C/D
// options and no `<!--MCQ-->` tag. Three times. The learner answered all three
// correctly and was told "That's correct" each time, and `correctAtPractice`
// never moved, because `shouldSuppressSignalCorrectness` refuses to record
// correctness for a question with no server answer key. That refusal is right:
// the alternative is the model grading its own memory of an answer it never
// declared, which is how a wrong "C" was once recorded as correct.
//
// So the evidence layer was behaving correctly and the learner still lost. The
// error is upstream: a question that COUNTS TOWARD MASTERY was asked when
// nothing existed to grade it with.
//
// ── WHY NOT A PROMPT RULE ───────────────────────────────────────────────────
// `buildMcqInstruction({ atMasteryGate: true })` already states it in capitals,
// and it is correctly wired — `gatePhaseNow` is read from the pre-turn phase,
// so the clause WAS in the prompt on every failing turn. The prose-MCQ guard
// then told the model, on the following turn, to re-issue the question with the
// tag; it wrote prose again. Two advisory layers, both present, both ignored.
// Measured compliance across the two Phase-B lessons: 3 of 7 opportunities.
//
// ── WHAT THIS DOES, AND WHAT IT DELIBERATELY DOES NOT ───────────────────────
// It withholds the QUESTION and keeps the TEACHING. The turn stops being an
// ungradeable assessment and becomes what it should have been — an explanation
// — and the ladder waits for a turn that can actually carry evidence.
//
// It does NOT grade prose, invent an answer key, convert a short_answer probe,
// lower the bar, or make a second provider call. It cannot manufacture the
// probe that was missing; only the asset contract can do that
// (`assetContract.ts`: >= 3 closed-choice probes per band). This is the
// backstop for a concept below contract, not the cure. Once a concept meets
// the contract this should never fire, and a rising fire rate is the signal
// that the corpus, not the runtime, needs attention.
//
// Scoped to CHECK and PRACTICE by default — the phases whose counters only a
// graded answer can move — PLUS any turn the caller flags via
// `gateSoughtThisTurn`, below. That field exists for GUIDE: the docblock this
// replaces claimed "GUIDE may still ask freely: it advances on a give," which
// was true before the A1 fix (`isProbeAttachablePhase`'s docblock above) made
// GUIDE→CHECK advance on a graded PROBE SUCCESS, not a bare give. A GUIDE turn
// where the gate went looking for a probe and found none is exactly as
// unverifiable as an ungraded CHECK/PRACTICE turn, and left unchecked here it
// silently withholds nothing — the chemistry sweep's actual defect
// (2026-08-21): 4 concepts advanced GUIDE→CHECK off a self-reported SIGNAL on
// an ungradeable prose question, with zero `[gate-contract]` withholding,
// because this function's phase check never even looked at GUIDE turns.
export interface UngradedGateQuestionInput {
  /**
   * WILL THE LEARNER ACTUALLY SEE A TAPPABLE QUESTION ON THIS TURN?
   *
   * Distinct from `hasStructuredMcq`, which means "the gate attached a probe
   * THIS turn". `mcqToServe` also serves a PENDING probe carried forward from
   * an earlier turn when nothing was attached and nothing was graded — so the
   * learner can be looking at a question while `hasStructuredMcq` is false.
   *
   * MEASURED live (phys.opt.mirrors, 2026-09-01, deployed app, diagram probe):
   *   T6  mcq=yes   text: "Let's stay with this idea for a moment."
   * The content-free hold shipped in FRONT of a tappable question, which is
   * the exact situation the hand-off sentence exists to prevent.
   *
   * Read ONLY to choose the replacement sentence. The withhold DECISION is
   * unchanged: a stray ungradeable question is still stripped, because no
   * probe was attached this turn and the branch that compares against an
   * attached question would have nothing to compare with.
   *
   * Optional and defaulting to false, so a caller that omits it behaves
   * exactly as before.
   */
  questionOnScreen?: boolean
  /** The outgoing text, tags already stripped. */
  text: string
  /** The phase this turn was BUILT at (pre-fold), same value the gate read. */
  phase: unknown
  /** Does the turn carry a structured MCQ the server can grade? */
  hasStructuredMcq: boolean
  /**
   * Did THIS turn's phase+move combination make it eligible for the gate to
   * attach an authored probe — the exact `phaseAllowsProbe` boolean computed
   * where the gate looks for one (`isMasteryGatePhase(phase) ||
   * (phase === 'GUIDE' && move === 'ask')`)? Optional and
   * backward-compatible: omitting it reproduces the exact prior
   * `isMasteryGatePhase`-only scope, so the pre-existing CHECK/PRACTICE
   * "must NOT touch" tests are unaffected by this field's existence.
   */
  gateSoughtThisTurn?: boolean
  /**
   * The phase this turn's OWN fold will advance TO, if known — lets the guard
   * recognize a GUIDE turn that is about to become CHECK/PRACTICE even when
   * the engine's decided `move` for the turn is not literally `'ask'`, which
   * is exactly what `gateSoughtThisTurn` above requires. Optional and
   * backward-compatible: omitting it (or passing the pre-fold phase
   * unchanged) reproduces the exact prior behaviour.
   *
   * ── THE DEFECT THIS CLOSES (math.func.function-concept, 2026-08-21) ───────
   * A GUIDE turn whose graded signal succeeds folds straight to CHECK
   * (`conversationState.ts`'s `case 'GUIDE': if (next.demonstrated) next.phase
   * = 'CHECK'`) regardless of this turn's decided move — reacting to a just-
   * graded answer is routinely a `'teach'` move, not `'ask'`. Measured live,
   * twice, on the current deployment: `[ladder] { phaseBefore: 'GUIDE',
   * phaseAfter: 'CHECK', move: 'teach' }`, with no `[gate-assessment]` log at
   * all for that request — `gateSoughtThisTurn` was correctly `false` (the
   * move genuinely was not `'ask'`), so this exact transition shape was the
   * one case neither `isMasteryGatePhase(phase)` nor `gateSoughtThisTurn`
   * covered, and an ungradeable question survived unstripped in production.
   *
   * Only ever changes `gateActive` when `phase === 'GUIDE'` — it is inert for
   * every other phase, so CHECK/PRACTICE's own unconditional coverage and the
   * `move === 'ask'` GUIDE case are both untouched.
   */
  phaseAfter?: unknown
  /**
   * The question text of the structured MCQ actually attached this turn (the
   * server-selected probe's question, `gateMcqHoisted.question` at the call
   * site), when one is attached. Optional and backward-compatible: omitting
   * it (or `hasStructuredMcq: false`) reproduces the exact prior behaviour —
   * see the "second question alongside an attached MCQ" note below for why
   * it exists.
   *
   * ── THE DEFECT THIS CLOSES (chemistry CHECK-phase sweep, 2026-08-21) ──────
   * `buildGateAssessmentBlock` tells the model "do NOT ask any other
   * question" once a probe is attached, and — same lesson as this whole
   * file — a prompt rule is not an enforcement. Measured on
   * `chem.found.matter`/`chem.found.measurement`: an authored MCQ WAS
   * attached (`hasStructuredMcq: true`), and the model wrote its own
   * separate, unrelated open-ended "Stage 2 Recognition" question anyway
   * (`src/lib/ai/client.ts`'s QUESTION STAGE POLICY, which every turn's
   * prompt carries regardless of the gate). Because `hasStructuredMcq` was
   * true, the ONLY existing guard skipped entirely — it was built for "no
   * probe was found," not "a probe was found and the model asked ANOTHER
   * question besides it." The learner was shown two questions at once: the
   * graded widget and an ungraded prose one with no answer key.
   *
   * The repair below is narrow: it only fires when the offending trailing
   * question is DEMONSTRABLY NOT the attached MCQ restated (normalised
   * substring match against `attachedMcqQuestion`) — a model that quotes the
   * same authored question back in prose (the pre-existing "must NOT touch"
   * test's scenario) is left alone exactly as before.
   */
  attachedMcqQuestion?: string
  /**
   * True when this lesson's attempt is already `COMPLETED` (the same
   * `lessonCompletedHoisted` flag route.ts reads from the persisted
   * LessonAttempt at the top of the turn — not a second source of truth).
   *
   * ── THE DEFECT THIS CLOSES ("got it" after completion, 2026-08-22) ────────
   * This function decides whether a mastery gate is active from `phase` /
   * `gateSoughtThisTurn` alone. Mastery is reached, and a lesson is
   * finalised, WHILE `phase` is CHECK or PRACTICE — and nothing ever moves
   * the persisted `conversationState.phase` off that value afterwards, since
   * no further concept is being taught. So on EVERY turn after completion,
   * `isMasteryGatePhase(phase)` kept reading true, and this function kept
   * treating the mastery gate as active on a lesson that had already closed.
   *
   * Measured live: after genuine completion, "got it" (a bare
   * acknowledgement, correctly told by `buildLessonCompleteBlock()` to
   * receive only a brief confirmation and STOP) reached the model, which —
   * despite the instruction — wrote a trailing question. Because the gate
   * was (wrongly) still "active", that stray question was withheld and
   * replaced with `WITHHELD_QUESTION_CONTINUATION`, "Let's stay with this
   * idea for a moment." — a sentence that flatly contradicts the completion
   * lock and reads as the lesson still being taught.
   *
   * A completed lesson has no mastery gate left to guard, so this input,
   * when true, short-circuits `gateActive` to false and the text is
   * returned untouched — the same "nothing to withhold" behaviour as any
   * other non-gate turn. Optional and defaulting to false/undefined, so
   * every existing caller (which has never had a completed lesson in scope)
   * keeps its exact prior behaviour.
   */
  lessonCompleted?: boolean
  /**
   * This turn's server-side grade of the PENDING question, when the learner
   * answered one — `mcqGradeHoisted.correct` plus the pending MCQ's own
   * correct option, both already computed by the route.
   *
   * Read ONLY on the path that would otherwise emit the bare placeholder (see
   * `withheldContinuation`). Omitting it reproduces the exact prior behaviour,
   * which is what every pre-existing caller and test gets.
   *
   * This function does not grade and does not change grading: it is told the
   * result and decides one sentence.
   */
  justGraded?: GradedThisTurn | null
  /**
   * Was the gate blocked THIS TURN because an excursion is active
   * (`gateTerms.notExcursion === false`)?
   *
   * ── R4 · THE GATE NEVER LOOKED, SO THERE IS NOTHING TO WITHHOLD ───────────
   * `gateSoughtThisTurn` is `phaseAllowsProbeHoisted`, computed from phase and
   * move ALONE. It answers "would this phase have allowed a probe?", and the
   * withhold below reads it as "the gate looked for a probe and found none."
   * Those differ whenever another term blocked the gate first.
   *
   * MEASURED (2026-09-02, deployed app, two sessions): with an excursion open,
   * every GUIDE turn logged `blockedBy:["notExcursion"]` — the selector never
   * ran — while `phaseAllowsProbe` stayed true. So a perfectly good Socratic
   * question was stripped on the belief that the probe pool was dry, and the
   * turn shipped as the bare content-free hold. In phys.mech.newtons-second-law
   * that happened three times in five turns.
   *
   * Safe because an excursion turn cannot fabricate mastery even if the
   * learner answers: the ConversationState fold is a NO-OP while an excursion
   * is active (route.ts, "paused means paused — no phase advance, no mastery
   * credit, no counters moved"), and an unauthored key still cannot certify.
   * So keeping the model's own question costs no evidence integrity and
   * restores the teaching the learner actually asked for.
   *
   * DELIBERATELY NARROW. This is NOT `gateRefusedOnPolicy`, which is true when
   * any term but `hasMemoryState` is false — including `notClosingTurn` and
   * `arbitrationAllowsProbe`, terms that exist precisely to STOP questions.
   * Using that would ship a question on a closing turn and undo
   * `closingTurnWithholdsQuestion`. Only the excursion term is read here.
   *
   * Probe STARVATION is deliberately NOT covered: when the gate ran and found
   * nothing, withholding the ungradeable question is this function's whole
   * purpose and stays exactly as it was.
   *
   * Optional and defaulting to false, so every existing caller and test keeps
   * its exact prior behaviour.
   */
  gateBlockedByExcursion?: boolean
  /**
   * Did the LEARNER'S OWN message this turn ask a genuine, substantive
   * question (`detectLearnerQuestion(message)`, the same signal route.ts
   * already computes to drop a stray self-reported correctness claim — see
   * the sibling guard around `teachingSignal.correctness` a few hundred
   * lines up in route.ts)?
   *
   * ── THE DEFECT THIS CLOSES (real-student session, 2026-09, live account)──
   * A learner asked a genuine follow-up ("so if I say 'if I study hard, I
   * would pass exam' this is second conditional right? because I use
   * would?") during a mastery-gate-active turn. The model's entire reply was
   * apparently nothing but its own Socratic follow-up question — paragraph-
   * scoped AND sentence-scoped salvage both came back empty — so the whole
   * visible reply was `WITHHELD_QUESTION_CONTINUATION`, "Let's stay with
   * this idea for a moment.", answering nothing. A direct question met with
   * a content-free stall is a worse failure than any of the ones this file's
   * other fields already fixed (a just-graded answer met with silence, a
   * stray question beside a real MCQ) — the learner did not even get
   * acknowledged as having asked something.
   *
   * ── WHY "LEAVE IT ALONE" IS SAFE HERE, NOT A NEW HOLE ─────────────────────
   * `dontKnowCeiling.ts`'s own final fallback, for the identical dead end (no
   * teaching to keep, no key to reveal), already leaves the turn's original
   * text untouched rather than inventing a hold sentence — this generalizes
   * that established precedent to a second trigger, it does not introduce a
   * new one. Evidence integrity is unaffected: `correctAtCheck`/
   * `correctAtPractice`'s VERIFIED counters move only from
   * `mcqGradeHoisted` (a real server grade of an attached/pending MCQ), never
   * from prose; and the route already drops a self-reported correctness
   * claim on any turn where `detectLearnerQuestion(message)` is true (see
   * the guard above `teachingSignal.correctness !== undefined`), so a raw
   * Socratic follow-up surviving on screen cannot itself manufacture
   * evidence for the turn that produced it.
   *
   * Only read when BOTH paragraph- and sentence-level salvage leave nothing,
   * AND no grade fact is available to report instead (`justGraded` is
   * null/absent) — every other path (real teaching survives, or the turn
   * just graded an answer) is completely unaffected, including the existing
   * `'What is the ratio of 6 to 10?'` regression test, which omits this
   * field and must keep getting the plain placeholder. Optional and
   * defaulting to false, so every existing caller keeps its exact prior
   * behaviour.
   */
  learnerAskedDirectQuestion?: boolean
  /**
   * Did the learner explicitly ask to be quizzed this turn ("quiz me", "give
   * me a practice question")? Read ONLY below GUIDE (OBSERVE/DEMONSTRATE),
   * where the surplus rule may keep a bare-contract pool in reserve and a
   * model-written question cannot reach the mastery record (see
   * inventedProbeGuard's 'phase-does-not-count'). There, withholding the
   * model's question left a learner who asked for one with none — physics
   * unit-1 certification, 2026-09-28. Optional; absent keeps prior behaviour.
   */
  learnerRequestedPractice?: boolean
  /**
   * Was the LEARNER'S OWN message this turn a bare acknowledgement — "yes",
   * "ok", "got it", "okay", … (`isBareAcknowledgement`, `masteryGate.ts`'s
   * own established whole-message detector, reused here rather than
   * re-derived — see its own doc comment for why detection is whole-message,
   * never substring, so "ok, but why does X happen?" is never caught)?
   *
   * ── THE DEFECT THIS CLOSES (real-student session, 2026-09, live account) ──
   * A learner replied "yes" / "ok" / "got it" to genuine teaching — not a
   * question, not a substantive answer, just an acknowledgement. The model's
   * entire reply reduced, after both salvage passes, to nothing: it had
   * asked its OWN follow-up confirmation question ("So you're saying the
   * picture shows the descriptive steps a linguist takes. Is that right?")
   * with no MCQ behind it, which this function correctly strips (an
   * ungradeable question at a mastery gate must not ship — that half is
   * untouched). What was wrong is the FALLBACK WORDING: the bare learner ack
   * got back `WITHHELD_QUESTION_CONTINUATION`, "Let's stay with this idea
   * for a moment." — a sentence that reads as ignoring what they just said,
   * or as still holding on the OLD idea the instant after they signalled
   * they were ready to move on.
   *
   * ── WHY THIS IS SAFE, NOT A WEAKENING OF THE WITHHOLD ─────────────────────
   * This changes ONLY which of two claim-nothing tail sentences is chosen
   * when NOTHING is being reported (`justGraded` is null/absent) and no MCQ
   * follows — it never suppresses the withhold, never fabricates a grade,
   * never touches `correctAtCheck`/`correctAtPractice`, and never applies
   * when a real grade or a following MCQ IS present (those branches read
   * this field not at all — see `withheldContinuation`). A bare-ack message
   * can also be the genuine ANSWER to a pending true/false-shaped MCQ (e.g.
   * "yes"/"no"); that case already produces a non-null `justGraded` upstream
   * and is completely unaffected by this field.
   *
   * Optional and defaulting to false, so every existing caller and test
   * keeps its exact prior behaviour.
   */
  learnerAcknowledged?: boolean
  /**
   * What to say instead of the content-free continuation when the withheld
   * question leaves nothing (see conceptFallback.ts). Absent -> the original
   * behaviour, byte-for-byte.
   */
  conceptFallback?: string
}

/** The route's own grade of the pending question, passed in, never derived. */
export interface GradedThisTurn {
  correct: boolean
  /** The correct option's text, when the pending MCQ is still in scope. */
  correctOptionText?: string | null
}

export interface UngradedGateQuestionResult {
  text: string
  withheld: boolean
  reason:
    | 'ok'
    | 'no-gradeable-probe'
    | 'stray-question-alongside-mcq'
    | 'left-for-direct-question'
    | 'left-for-practice-request'
    | 'announced-question-never-delivered'
}

/**
 * The one sentence used when the ENTIRE turn was the ungradeable question and
 * no teaching survived the cut.
 *
 * Deliberately claims nothing and promises nothing: not that the learner did
 * well, not that a question is coming, not that anything was understood. It
 * exists so the repair can never emit an empty turn, which would be a worse
 * failure than the one being repaired. Same stance as
 * `gateProbeContract`'s FALLBACK_LEAD_IN.
 */
const WITHHELD_QUESTION_CONTINUATION = "Let's stay with this idea for a moment."
/** The same sentence, exported for the final-response contract enforcement in
 *  route.ts — one string, so the two repairs cannot drift into saying
 *  different things about the same situation. */
export const WITHHELD_QUESTION_CONTINUATION_TEXT = WITHHELD_QUESTION_CONTINUATION

/**
 * The lead-in used when the stripped question is being REPLACED by a tappable
 * MCQ that follows immediately beneath the text.
 *
 * ── WHY A SECOND SENTENCE ──────────────────────────────────────────────────
 * `WITHHELD_QUESTION_CONTINUATION` was written for the case where NOTHING
 * follows — a genuine hold. But on the `stray-question-alongside-mcq` path a
 * real question DOES follow (the authored MCQ, rendered as buttons), and the
 * hold sentence then reads as a content-free stall in front of a quiz.
 *
 * Measured live (phys.mech.collisions-inelastic and eng.vocab.word-recognition,
 * real account, 2026-08-28): a learner who had just stated a misconception, and
 * a learner who had just answered, each received ONLY "Let's stay with this
 * idea for a moment." with an MCQ beside it — the exact dead-loop the brief
 * names. Orienting to the question that is actually there removes the stall
 * without claiming anything about how the learner did.
 */
const WITHHELD_QUESTION_HANDS_OFF_TO_MCQ = 'Let me check your thinking with this.'

/**
 * The tail used when there is nothing to report AND nothing follows, but the
 * LEARNER'S OWN message this turn was a bare acknowledgement ("yes", "ok",
 * "got it", …) — see `learnerAcknowledged`'s doc comment on
 * `UngradedGateQuestionInput`. Claims nothing `WITHHELD_QUESTION_CONTINUATION`
 * doesn't already claim — no grade, no promise — it only answers plainly
 * that the ack was heard, instead of reading as still holding the learner on
 * the idea they just said they were ready to leave.
 */
const WITHHELD_QUESTION_ACK_CONTINUATION = "Good — let's keep going."

/**
 * The same sentence, told what the server already knows about THIS turn.
 *
 * ── THE DEFECT THIS CLOSES (measured, phys.mech.rotational-dynamics,
 * session cmtaiddvd…, 2026-08-26) ───────────────────────────────────────────
 * The learner answered a torque MCQ with "A. but sir i not fully sure". Option
 * A was correct; `evidence_events` carries `PROBE_OUTCOME pass|conf=high`
 * strength 1 for that turn. The entire message they received back was
 * `WITHHELD_QUESTION_CONTINUATION` — 39 characters that acknowledge nothing.
 *
 * Not an anecdote: 119 production turns consist of ONLY that sentence, and
 * joining each to the PROBE_OUTCOME within ±4s shows 52 of them landed on a
 * turn the server had just graded — 51 of those CORRECT. The dominant real
 * shape is a RIGHT answer met with silence.
 *
 * The withhold itself is right and is untouched: a mastery question with no
 * server answer key must not be asked. What was wrong is the fallback, which
 * was written for the "no probe existed" case and so was chosen to claim
 * nothing — sound when the server knows nothing, dishonest by omission when it
 * knows the learner just got it right.
 *
 * ── WHAT IT MAY AND MAY NOT SAY ─────────────────────────────────────────────
 * It reports the grade the server already computed and, on a miss, the correct
 * option the server already holds. It never derives a grade, never explains
 * reasoning it does not have, and never manufactures a correct option it was
 * not given — an unknown key yields "Not quite." and nothing more. The probe
 * is spent by this point (`excludeProbeStem` never re-asks it), so naming the
 * answer forfeits no future assessment.
 */
function withheldContinuation(
  justGraded: GradedThisTurn | null | undefined,
  /** True when a tappable MCQ is being rendered immediately below this text,
   *  so the fallback should hand off to it rather than stall in front of it. */
  questionFollows = false,
  /** See `learnerAcknowledged`'s doc comment. Read ONLY on the no-grade
   *  branch below — a real grade already reports the outcome and must not
   *  have its wording second-guessed by what the ack detector also thinks. */
  learnerAcknowledged = false,
  /** The concept's own words (conceptFallback.ts). When given, it replaces the
   *  content-free continuation; after a real grade the grade stands alone. */
  conceptFallback?: string,
): string {
  const fallback = conceptFallback && conceptFallback.trim().length > 0 ? conceptFallback.trim() : null
  if (!justGraded || typeof justGraded.correct !== 'boolean') {
    if (questionFollows) return WITHHELD_QUESTION_HANDS_OFF_TO_MCQ
    if (learnerAcknowledged) return WITHHELD_QUESTION_ACK_CONTINUATION
    return fallback ?? WITHHELD_QUESTION_CONTINUATION
  }
  // Learner pilot, 2026-09-24: "That's right. Let's stay with this idea for a
  // moment." — the grade is the content; the hollow tail is dropped when the
  // caller supplied the concept (and kept otherwise, unchanged).
  const tail = questionFollows ? WITHHELD_QUESTION_HANDS_OFF_TO_MCQ : (fallback ? '' : WITHHELD_QUESTION_CONTINUATION)
  if (justGraded.correct) {
    return tail ? `That's right. ${tail}` : "That's right."
  }
  const key = typeof justGraded.correctOptionText === 'string'
    ? justGraded.correctOptionText.trim()
    : ''
  // The trailing '?' the caller stripped must not come back in through the
  // answer key, so a key that is itself a question is reported without it.
  //
  // AND THE KEY MAY ALREADY END IN A FULL STOP. MEASURED live
  // (phys.mech.friction, 2026-09-01, disposable account, driven as a
  // confidently-wrong learner). The authored option text ended in a period,
  // and this template appended another:
  //
  //   "Not quite — the answer was: It doubles because the normal force
  //    doubles.. Let me check your thinking with this."
  //
  // The sibling case one line up — a key that is itself a question — was
  // already handled; terminal punctuation is the same class and was missed.
  // Authored option texts are written by hand across six subjects, so whether
  // one ends in a stop is not something this template can assume either way.
  return (key.length > 0 && !key.includes('?')
    ? `Not quite — the answer was: ${endStopped(key)} ${tail}`
    : `Not quite. ${tail}`).trim()
}

/** The key with exactly one terminal stop, never two and never none. */
export function endStopped(key: string): string {
  return /[.!…]$/.test(key) ? key : `${key}.`
}

/**
 * Drop trailing lines that only ANNOUNCE the question just removed.
 *
 * ── THE DEFECT THIS CLOSES (chem.bond.polar-molecules, session cmtapm78v…,
 * 2026-08-26) ───────────────────────────────────────────────────────────────
 * The entire stored assistant message was 37 characters — "Please answer the
 * following question:" — with no question and no widget beneath it. Sixteen
 * production turns carry that shape ("Here is a question to check your
 * understanding:" ×7, "Quick question:", "Try this quick practice question:",
 * …), 9 of them since 2026-08-19.
 *
 * `dropAnswerableContent` was right to remove the question and
 * `askedAnswerableQuestion` is right that this sentence is not one — it asks
 * nothing. So the introduction outlived the thing it introduced, and the turn
 * shipped a promise it could not keep, which is strictly worse than the
 * placeholder it displaced.
 *
 * A line ending in a colon is, by construction, an introduction to what
 * follows; here nothing follows. Scoped to the TRAILING LINE rather than the
 * paragraph, because real teaching routinely shares a paragraph with the
 * lead-in ("That's right — the cross product is zero.\nNow, here's a quick
 * check for you:") and must survive. Never reached when a structured MCQ is
 * attached: that branch returns above, and there the widget really does follow.
 */
function dropOrphanedLeadIn(kept: string): string {
  let out = kept.trimEnd()
  // Repeat: a model that wrote two lead-in lines leaves two orphans.
  for (let i = 0; i < 4 && out.endsWith(':'); i += 1) {
    const cut = out.lastIndexOf('\n')
    out = (cut === -1 ? '' : out.slice(0, cut)).trimEnd()
  }
  return out
}

/**
 * WHAT SURVIVES WHEN THE QUESTIONS ARE CUT AWAY.
 *
 * The composition `withholdUngradedGateQuestion` already uses on its
 * no-gradeable-probe path, named and exported so a second caller can ask the
 * same question of a turn without re-deriving it. Nothing about the withhold
 * changes — this IS the expression from that branch, one binding earlier.
 *
 * Added for the H3 remediation output floor, whose whole test is "is there any
 * teaching left in this turn at all". Reusing this composition rather than
 * writing a second one is what keeps the two callers agreeing about what
 * counts as a question — including the exclusions this pair already encodes: a
 * confirmation tail ("does that make sense?") is not an answerable question and
 * survives the cut, and an option list takes everything after it.
 *
 * Returns '' when the entire turn was a question and its introduction.
 */
export function cutBackToTeaching(text: string): string {
  try {
    return dropOrphanedLeadIn(dropAnswerableContent(typeof text === 'string' ? text : '')).trim()
  } catch {
    // Same stance as every repair here: on failure report that teaching
    // survived, so no caller acts on a parse accident.
    return typeof text === 'string' ? text.trim() : ''
  }
}

/**
 * IS THE REPLY NOTHING BUT A QUESTION? (2026-09-26, live QA)
 *
 * The withhold's own "nothing survived either salvage pass" condition, asked
 * one step earlier: `cutBackToTeaching` and `salvageNonQuestionSentences` both
 * return '' — the whole reply was a question and its introduction. Used by the
 * route so a probe-starvation-relief probe steps aside for one turn when the
 * model answered a learner's question with a clarifying question, instead of
 * the withhold deleting that clarification and leaving only a hand-off line
 * in front of the quiz. Hidden tags are ignored.
 */
export function replyIsOnlyAQuestion(text: string): boolean {
  try {
    const t = (typeof text === 'string' ? text : '').replace(/<!--[\s\S]*?-->/g, ' ').trim()
    if (t.length === 0) return false
    if (!(askedAnswerableQuestion(t) || containsOptionList(t))) return false
    return cutBackToTeaching(t).length === 0 && salvageNonQuestionSentences(t).length === 0
  } catch {
    return false
  }
}

const LIST_OPENER_RE = /^(?:[-*•]|\d{1,2}[.)]|\(?[A-D][).])\s+\S/
/** A whole sentence in italics ("*She decided to **bite the bullet** and finish the exam.*"): material for the question, not teaching. */
const QUOTED_EXAMPLE_RE = /^\*(?!\*)[^\n]+(?<!\*)\*$|^_[^\n]+_$/

/**
 * SENTENCE-LEVEL SALVAGE: keep the statements when the question shares a
 * paragraph with real teaching.
 *
 * `dropAnswerableContent` (used above) is paragraph-scoped, and a model
 * routinely writes the explanation and its question in ONE paragraph — this
 * throws the explanation away with the question. Originally written local to
 * `dontKnowCeiling.ts` for the repeated-"I don't know" ceiling; promoted here
 * once `withholdUngradedGateQuestion` needed the identical technique for a
 * second trigger (a genuine direct learner question — see
 * `learnerAskedDirectQuestion` below), so both callers share one
 * implementation rather than drifting.
 *
 * Only worth keeping if real teaching survived (>= 60 chars), not a stray
 * lead-in fragment.
 */
export function salvageNonQuestionSentences(text: string): string {
  const sentences = text.split(/(?<=[.!?])\s+/)
  // An option list left behind by its question ("… which label marks the turning points? - “V(x)” - “turning points”") goes with it, and so
  // does an example sentence that was only there to be asked about ("*She decided to bite the bullet.*") — live batch, 2027-01-01.
  const isQuestion = (x: string): boolean => /\?["'”’)\]*_]*$/.test(x.trim())
  const keep = sentences.map((x) => x.trim().length > 0 && !isQuestion(x))
  for (let i = 1; i < sentences.length; i++) {
    if (isQuestion(sentences[i - 1]) && LIST_OPENER_RE.test(sentences[i].trim()) && !/[.!]["'”’)\]*_]*$/.test(sentences[i].trim())) keep[i] = false
  }
  if (sentences.some(isQuestion)) {
    for (let i = sentences.length - 1; i > 0; i--) {
      if (!keep[i]) continue
      if (!QUOTED_EXAMPLE_RE.test(sentences[i].trim())) break
      keep[i] = false
    }
  }
  const rebuilt = keepSentences(text, sentences, (_, i) => keep[i])
  return rebuilt.length >= 60 ? rebuilt : ''
}

export function withholdUngradedGateQuestion(
  input: UngradedGateQuestionInput,
): UngradedGateQuestionResult {
  try {
    const gateActive =
      !input.lessonCompleted &&
      // R4: the gate was blocked before it looked. Nothing was sought, so
      // nothing may be withheld on the strength of it having been sought.
      !input.gateBlockedByExcursion &&
      (isMasteryGatePhase(input.phase) ||
      input.gateSoughtThisTurn === true ||
      (input.phase === 'GUIDE' && isMasteryGatePhase(input.phaseAfter)))
    if (!gateActive) return { text: input.text, withheld: false, reason: 'ok' }

    const text = typeof input.text === 'string' ? input.text : ''

    if (input.hasStructuredMcq) {
      // No known attached question to compare against: reproduce the exact
      // prior behaviour (untouched) rather than guess.
      const attached = typeof input.attachedMcqQuestion === 'string' ? input.attachedMcqQuestion.trim() : ''
      if (!attached) return { text: input.text, withheld: false, reason: 'ok' }

      const poses = askedAnswerableQuestion(text) || containsOptionList(text) || hasInlineOptionRun(text)
      if (!poses) return { text: input.text, withheld: false, reason: 'ok' }

      // The model restating the SAME authored question in prose (harmless,
      // and the pre-existing contract this function must not break) is
      // distinguished from a genuinely DIFFERENT, unauthorized question by a
      // normalised substring check.
      if (norm(text).includes(norm(attached))) {
        return { text: input.text, withheld: false, reason: 'ok' }
      }

      const kept = dropAnswerableContent(text)
      return {
        // A tappable MCQ follows this text, so the fallback hands off to it
        // instead of stalling with the content-free hold sentence.
        text: kept.length > 0 ? kept : withheldContinuation(input.justGraded, true, false, input.conceptFallback),
        withheld: true,
        reason: 'stray-question-alongside-mcq',
      }
    }

    /**
     * ── AN ANNOUNCEMENT IS A PROMISE, AND A BROKEN ONE IS A DEAD LESSON ──────
     *
     * THE P0 THIS CLOSES (phys.mech.torque T13-T14, production audit). The
     * tutor said, on two consecutive turns:
     *
     *     "Here's a quick question for you:"
     *     "Here's the question:"
     *
     * and attached nothing. `mcq: null`. The learner, cooperative and waiting
     * to answer, sat at CHECK forever.
     *
     * Every repair below was skipped, and the reason is the `poses` test that
     * used to sit here alone: this whole function assumed the failure mode is
     * "the model asked a question the server cannot grade", so it only ever
     * ran when a question WAS asked. A turn that ANNOUNCES a question and then
     * asks none poses nothing, so `poses` was false and the text returned
     * untouched with reason 'ok' — the guard reported success over the exact
     * string that stranded the learner. Reproduced against this function
     * before the fix: both strings above, `withheld: false, reason: 'ok'`.
     *
     * The detector is structural, not a phrase list. Text that ends on a colon
     * has introduced something it did not then deliver — which is what a
     * truncated turn also looks like, and is why this closes the truncation
     * case in the same place rather than by raising an output limit.
     *
     * It fires ONLY when no artifact will reach the learner. With a structured
     * MCQ attached, or a probe carried forward and rendered below, "Here's the
     * question:" is TRUE and must survive — that branch is above and untouched.
     */
    const promisesSomethingUndelivered =
      input.questionOnScreen !== true && /:\s*$/.test(text.trimEnd())
    if (promisesSomethingUndelivered) {
      const teaching = dropOrphanedLeadIn(dropAnswerableContent(text))
      return {
        // Recovery is deterministic and in the SAME turn: keep whatever
        // teaching preceded the broken promise, and otherwise fall back to the
        // established continuation sentence. Never a second announcement, and
        // never a claim about how the learner did.
        text: teaching.length > 0 ? teaching : withheldContinuation(input.justGraded, false, false, input.conceptFallback),
        withheld: true,
        reason: 'announced-question-never-delivered',
      }
    }

    // A turn that asks nothing gradeable is already fine. `askedAnswerableQuestion`
    // is reused rather than re-derived precisely because it ALREADY excludes
    // confirmation tails — "does that make sense?" and "shall we carry on?" are
    // not mastery questions and must survive untouched.
    const poses = askedAnswerableQuestion(text) || containsOptionList(text) || hasInlineOptionRun(text)
    if (!poses) return { text: input.text, withheld: false, reason: 'ok' }

    // The learner asked for a question, below GUIDE, with nothing on screen:
    // the model's question is the only one they will get this turn, and it
    // cannot move the mastery record here. See `learnerRequestedPractice`.
    if (input.learnerRequestedPractice === true && input.questionOnScreen !== true
      && (input.phase === 'OBSERVE' || input.phase === 'DEMONSTRATE')) {
      return { text: input.text, withheld: false, reason: 'left-for-practice-request' }
    }

    // An introduction has nothing left to introduce — see `dropOrphanedLeadIn`.
    const paragraphKept = dropOrphanedLeadIn(dropAnswerableContent(text))
    // Paragraph scope throws real teaching away with the question whenever a
    // model writes both in ONE paragraph (the common case). Try sentence
    // scope before giving up — see `salvageNonQuestionSentences`.
    // Salvage never keeps option sentences: an inline "A) … B) …" run is not teaching.
    const kept = paragraphKept.length > 0 ? paragraphKept
      : salvageNonQuestionSentences(text.split('\n').filter((l) => !INLINE_OPTION_RUN_LINE.test(l)).join('\n'))
    if (kept.length > 0) {
      return { text: kept, withheld: true, reason: 'no-gradeable-probe' }
    }

    // NOTHING survived either salvage pass: the turn really was just a bare
    // question. When the LEARNER's own message this turn was a genuine
    // direct question and there is no grade fact to report instead, leaving
    // the model's original text on screen is a better outcome than the
    // content-free placeholder — see `learnerAskedDirectQuestion`'s doc
    // comment for why this is safe and not a new evidence-integrity hole.
    // Not for a practice request with a quiz already on screen: the quiz IS the
    // practice question, and a second one beside it is what the learner then
    // answers the quiz against (phys.mech.work-energy-theorem r1 s11-s12,
    // 2026-09-28: "Correct — well done … but it doesn't address what the
    // friction force does"). The hand-off sentence points at the quiz instead.
    const practiceWithQuizShown = input.learnerRequestedPractice === true && input.questionOnScreen === true
    if (input.learnerAskedDirectQuestion === true && !input.justGraded && !practiceWithQuizShown) {
      return { text: input.text, withheld: false, reason: 'left-for-direct-question' }
    }

    return {
      // `questionOnScreen`, not `hasStructuredMcq`: a probe carried forward
      // from an earlier turn is on the learner's screen even though the gate
      // attached nothing here, and stalling in front of it is the defect this
      // sentence choice exists to avoid.
      text: withheldContinuation(
        input.justGraded,
        input.questionOnScreen === true,
        input.learnerAcknowledged === true,
        input.conceptFallback,
      ),
      withheld: true,
      reason: 'no-gradeable-probe',
    }
  } catch {
    // A repair must never break a turn. Unchanged text is the safe outcome.
    return { text: input.text, withheld: false, reason: 'ok' }
  }
}

/**
 * Cut the turn back to its teaching: drop an enumerated option list and
 * everything after it, then drop every paragraph that itself poses an
 * answerable question or task — wherever it sits, not only at the end.
 *
 * ── THE DEFECT THIS CLOSES (math.arith.column-addition,
 * math.nt.extended-euclidean-algorithm — 2026-08-21/22 sweep) ───────────────
 * `poses`, above, decides WHETHER to attempt a repair by scanning the WHOLE
 * text. The removal function this replaced (`dropTrailingQuestion`) only ever
 * examined the TRAILING paragraph, and gave up — returning the text
 * completely unchanged — the instant that paragraph itself wasn't
 * answerable, even when an earlier paragraph plainly was ("Find integers x
 * and y such that 35x + 12y = gcd(35,12).\n\n(You can also think of it as
 * finding the modular inverse...)" — the practice problem is paragraph 1, the
 * harmless aside is the trailing paragraph, so nothing was ever cut). The
 * function still reported `withheld: true` while the served text was, in
 * fact, unchanged — the exact metadata-lies-about-the-text shape this file's
 * `SELF_ANSWERED_HEAD` fix (2026-08-21) closed for ONE trigger; this closes
 * the general case: detection scope must equal removal scope.
 *
 * Paragraph-wise, not sentence-wise, for the reason the prior version already
 * recorded: cutting one sentence strands the question's setup ("A car drives
 * 60 km east in 1 hour.") in front of nothing, and half a question is still a
 * question — when a genuine question's setup and its ask share ONE paragraph,
 * removing that whole paragraph is correct; a setup living in its OWN
 * (non-answerable) paragraph is left alone, orphaned but harmless, exactly as
 * this file's own worked design already intends (see the module docblock's
 * CASE 1/2 examples). `askedAnswerableQuestion` is the single arbiter of
 * "answerable," at both decision points — a paragraph survives here if and
 * only if the whole-text scan above would not itself have flagged it, so
 * ordinary explanatory prose that merely contains a word like "write" or
 * "find" mid-narrative (never at the start of a line, so `TASK_IMPERATIVE`
 * does not match it) is never touched.
 */
export function dropAnswerableContent(text: string): string {
  // AN INLINE OPTION RUN IS AN OPTION LIST TOO (phys.therm.third-law r2,
  // 2026-09-28): "A) Each cooling step always removes … B) As the temperature
  // approaches zero … C) …" on ONE line survived after its question was cut,
  // two turns running, so the learner saw answers to no question. A line that
  // opens with "A)" and carries a "B)" later is dropped with the question.
  text = text.split('\n').filter((l) => !INLINE_OPTION_RUN_LINE.test(l)).join('\n')
  const lines = text.split('\n')
  const firstOptionLine = lines.findIndex((l) => OPTION_LINE_RE.test(l))
  const scoped = firstOptionLine >= 0 ? lines.slice(0, firstOptionLine).join('\n').trim() : text.trim()
  if (scoped.length === 0) return scoped

  const kept = scoped
    .split(/\n{2,}/)
    .map((p) => trimTrailingQuestions(p.trim()))
    .filter((p) => p.length > 0)

  return kept.join('\n\n').trim()
}

const hasInlineOptionRun = (text: string): boolean => text.split('\n').some((l) => INLINE_OPTION_RUN_LINE.test(l))
const INLINE_OPTION_RUN_LINE = /^\s*(?:[-*•]\s+)?(?:\*\*)?\(?A[).](?:\*\*)?\s+\S.*\s(?:\*\*)?\(?B[).](?:\*\*)?\s+\S/

/**
 * KEEP THE TEACHING, DROP THE QUESTION — EVEN WHEN THEY SHARE A PARAGRAPH.
 *
 * This filter used to work at PARAGRAPH granularity: any paragraph containing
 * an answerable question was discarded whole. Models routinely put the
 * explanation and its question in ONE paragraph, so the explanation went with
 * it. That is the "PARAGRAPH-scoped withhold" limitation recorded as an open
 * item since Phase 3.
 *
 * MEASURED on four turns captured from live runs this session (physics,
 * deployed app) — THREE lost every word of their teaching:
 *
 *   "The figure on your screen shows a block on a horizontal surface. A
 *    downward arrow labeled mg represents the block's weight. Now, looking
 *    at the diagram, which arrow is the friction force?"      -> "" (187ch)
 *   "A concave mirror bulges away from you, so parallel rays converge at the
 *    focus. What is the focal length of that mirror?"         -> "" (119ch)
 *   "When you push the book gently... Which force acts first?"-> "" (210ch)
 *
 * Only the fourth, which put the question in its own paragraph, survived.
 *
 * The repair is the same shape already applied to the walk-back earlier in
 * this session: trim TRAILING question sentences instead of dropping the whole
 * unit. Trailing only — a question in the MIDDLE of a paragraph cannot be
 * removed without risking prose that no longer reads ("Consider this: what
 * happens? The answer is..."), so if anything answerable survives the trim the
 * paragraph is discarded exactly as before. Conservative by construction: this
 * can only ever keep MORE teaching than the previous behaviour, never less.
 */
const SCENARIO_OPENER = /^(?:(?:now|so|okay|ok|next)[,\s]+)?(?:imagine|suppose|picture|pretend|let(?:'|’)s say|say that|consider this)\b/i

function trimTrailingQuestions(paragraph: string): string {
  if (paragraph.length === 0 || !askedAnswerableQuestion(paragraph)) return paragraph

  const sentences = paragraph.split(/(?<=[.!?])\s+/).filter((x) => x.trim() !== '')
  if (sentences.length <= 1) return ''

  const kept = [...sentences]
  while (kept.length > 0 && askedAnswerableQuestion(kept[kept.length - 1])) kept.pop()

  // ── WHY TWO SENTENCES AND NOT ONE ───────────────────────────────────────
  //
  // A first version kept ANY remainder. The suite caught the regression it
  // introduced: a content-free lead-in survived as the entire turn.
  //
  //   "Let me ask you something. What is the focal length of that mirror?"
  //     -> "Let me ask you something."          (the whole turn, no question)
  //   "Here's a quick check for you. Which force acts first?"
  //     -> "Here's a quick check for you."
  //
  // `dropOrphanedLeadIn` does not catch these: it drops trailing lines ending
  // in a COLON, and an announcement ending in a full stop slips past. Before
  // this change they were removed for the wrong reason — the whole paragraph
  // went — and the hand-off sentence took the turn instead, which was right.
  //
  // Telling ONE teaching sentence from ONE announcement needs a classifier
  // ("let me ask", "here's a quick check", "now, looking at the diagram") and
  // this session has repeatedly measured that inventing one on thin evidence
  // does more harm than the gap it closes. Two or more surviving sentences is
  // the discriminator that needs no vocabulary: an announcement is one
  // sentence, teaching that shares a paragraph with its question is more.
  //
  // KNOWN COST, stated rather than discovered later: a SINGLE teaching
  // sentence before a question is still dropped —
  //   "A concave mirror bulges away from you, so parallel rays converge at
  //    the focus. What is the focal length?"  -> ''
  // That is 1 of the 3 measured live turns still unfixed, and it is the
  // honest price of not regressing the lead-in case.
  if (kept.length < 2) return ''

  // A SCENARIO LEFT WITHOUT ITS QUESTION. MEASURED (synthetic run 2026-09-25,
  // phys.mech.newtons-third-law, `[gate-contract]` log): "…Let's look at
  // another everyday situation. Imagine you are standing on a skateboard and
  // you throw a heavy medicine ball forward. What happens to you on the
  // skateboard?" lost only its question, and the learner was left with a
  // set-up that led nowhere, above an unrelated authored question. A scenario
  // opener that ENDS the paragraph (nothing explained after it) existed only
  // to pose the removed question, so it goes too. A scenario followed by an
  // explanation is teaching and is untouched.
  const lastIsBareScenario = () => kept.length > 0 && SCENARIO_OPENER.test(kept[kept.length - 1].trim())
  const beforeScenario = kept.length
  while (lastIsBareScenario()) kept.pop()
  // Same two-sentence floor as above: a lone lead-in ("Let's look at another
  // everyday situation.") is not teaching once its scenario is gone.
  if (kept.length !== beforeScenario && kept.length < 2) return ''

  const remainder = keepSentences(paragraph, sentences, (_, i) => i < kept.length)
  // Anything answerable still in there means the question was not merely
  // trailing; fall back to the original all-or-nothing behaviour.
  if (remainder.length === 0 || askedAnswerableQuestion(remainder)) return ''
  return remainder
}

/**
 * A CLOSING episode withholds every question this turn — the authored gate
 * probe and a model-emitted MCQ tag alike.
 *
 * FIFTH ROOT-CAUSE FIX of one recurring shape (live-reproduced 2026-08-23,
 * real-student acceptance run, physics / Newton's First Law). The learner
 * typed "i'm done for today, thanks" and received a graded multiple-choice
 * question: "What would happen to a ball that rolls on a perfectly smooth
 * surface with no friction?" with four tappable options.
 *
 * Everything upstream was correct and none of it was enough.
 * `detectExplicitFinishRequest` matched, `forceClosing` set the episode to
 * CLOSING, and `buildAffectCloseBlock` was injected — a block whose first
 * clause is literally "do NOT introduce new content, new questions, or another
 * attempt". The question was then attached BELOW all of that, by a stage that
 * had never been told the session was ending: `gateEligible` excluded
 * recovery turns, first lessons, excursions and an unanswered probe, but not a
 * close.
 *
 * This is the same defect the filler repair had twice and the recovery guard
 * had once: the server orders a close, and a later stage — obeying its own
 * perfectly good local rule — undoes it. The close block cannot fix it,
 * because the gate probe is not model output; it is server-attached, so no
 * prompt instruction could have prevented it.
 *
 * Applied at BOTH question sources, because either one alone leaves the defect
 * reachable: withholding only the gate probe lets the model's own MCQ tag
 * through, and dropping only the tag still spends an authored probe (which
 * `excludeProbeStem` then never re-asks) on a turn nobody will answer.
 *
 * Scope is deliberately the whole CLOSING phase, not just an explicit stop:
 * the affect-budget close carries the identical "no new questions" contract,
 * so a question is wrong there for the same reason.
 */
export function closingTurnWithholdsQuestion(episodePhase: unknown): boolean {
  return episodePhase === 'CLOSING'
}

export interface ClosingProseQuestionResult {
  text: string
  withheld: boolean
  reason: 'ok' | 'not-closing' | 'prose-question-withheld' | 'nothing-would-survive'
}

/**
 * PHASE 3 — the THIRD question source on a closing turn: the model's own prose.
 *
 * `closingTurnWithholdsQuestion` already covers the two STRUCTURED sources (the
 * server-attached authored probe, and the model's `<!--MCQ-->` tag). Phase 2
 * measured the remaining hole exactly: "C2 CLOSING -> new question: MCQ
 * BLOCKED, prose question REACHABLE". A tappable four-option widget was
 * stripped while the same question written as a sentence went straight through.
 *
 * The prompt-side cause is closed upstream — the TURN DIRECTIVE no longer
 * orders a move or a question when it does not own the turn — so this is
 * VALIDATION, not the fix: the last check that the contract the close block
 * states was actually honoured. It withholds; it never rewrites a teaching
 * decision, never grades, never invents a question, and makes no provider call.
 *
 * TWO DELIBERATE LIMITS, both of which make it withhold LESS:
 *
 *  1. It reuses `askedAnswerableQuestion`/`dropAnswerableContent` rather than
 *     matching '?'. Those already exclude confirmation tails — "does that make
 *     sense?", "shall we carry on?" — which is essential here, because the
 *     close block's own script ends warmly and invites the learner back. A
 *     naive question-mark strip would mutilate exactly the sentence the close
 *     is for.
 *
 *  2. If nothing meaningful would survive the cut it returns the text
 *     UNTOUCHED and says so (`nothing-would-survive`), instead of substituting
 *     a continuation line. `withholdUngradedGateQuestion` can safely fall back
 *     to "Let's stay with this idea for a moment" because its turn continues;
 *     on a closing turn that sentence would promise the opposite of what the
 *     learner asked for. A withhold must never produce a worse turn than the
 *     one it was repairing.
 */
export function withholdClosingProseQuestion(input: {
  text: string
  /** The episode phase for THIS turn — the same value both other sources read. */
  episodePhase: unknown
  /** True when a structured MCQ survived; then this turn has an authorised
   *  question and prose restating it is not a second question. */
  hasStructuredMcq: boolean
}): ClosingProseQuestionResult {
  try {
    if (!closingTurnWithholdsQuestion(input.episodePhase)) {
      return { text: input.text, withheld: false, reason: 'not-closing' }
    }
    // Defensive: the two structured sources are already stripped on a closing
    // turn, so this should be unreachable. If one ever survives, the turn has
    // an authorised question and removing its prose would orphan the widget.
    if (input.hasStructuredMcq) return { text: input.text, withheld: false, reason: 'ok' }

    const text = typeof input.text === 'string' ? input.text : ''
    if (!(askedAnswerableQuestion(text) || containsOptionList(text))) {
      return { text: input.text, withheld: false, reason: 'ok' }
    }
    const kept = dropAnswerableContent(text)
    if (kept.trim().length === 0) {
      return { text: input.text, withheld: false, reason: 'nothing-would-survive' }
    }
    return { text: kept, withheld: true, reason: 'prose-question-withheld' }
  } catch {
    // Total, like every other guard on this path: a failure here must never
    // cost the learner their turn.
    return { text: input.text, withheld: false, reason: 'ok' }
  }
}

/**
 * THE QUESTION DELIVERY CONTRACT — an ANNOUNCEMENT may not outlive its ARTIFACT.
 *
 * `withholdUngradedGateQuestion` above closes this at the mastery gate, which
 * is where the Torque P0 happened (phase CHECK). But the invariant is not a
 * property of the gate — a turn that promises the learner a question and ships
 * none is broken in ANY phase, and measured through the real route it happens
 * in one the gate does not cover:
 *
 *   GUIDE, phaseAllowsProbe:false  ->  the gate is inactive, so nothing repairs
 *   [turn-progress] released-pending-probe  ->  liveness rung 1 spends the probe
 *   response: "…Here's the question:"  with  mcq: null
 *
 * Two correct mechanisms disagreeing about whether a question exists, with the
 * learner left holding the announcement. So the contract is enforced once more
 * at the ONE place the artifact decision is final — after every release, every
 * repair and every prepend — rather than by teaching each of them about the
 * others.
 *
 * Call ONLY when no artifact will be served. Pure; never throws; returns a
 * non-empty turn or the caller's own fallback.
 */
/**
 * A SENTENCE THAT POINTS AT OPTIONS THE LEARNER CANNOT SEE.
 *
 * MEASURED (production, 2026-09-24, real account, no widget served on either
 * turn):
 *   phys.em.lc-circuits      "…pick the best answer: Let me know which option
 *                             you choose when you're ready."
 *   phys.qm.particle-in-box  "…which of the following statements is correct,
 *                             and why? Take a look at the labelled figure…"
 * Neither ends in a colon, so the structural check below never saw them, and
 * the learner was asked to choose from a list that does not exist.
 *
 * Phrase-based ON PURPOSE and narrow: each phrase only makes sense when a list
 * of options is on screen. Only consulted when no MCQ is served AND the text
 * carries no lettered option list of its own (a prose list is a separate case,
 * owned by proseMcqGuard).
 */
// "your turn to pick the answer" added 2026-10-17 from a live measurement (2026-09-27,
// bio.gen.mendelian-genetics, PRACTICE, no widget): "Your turn to pick the answer!" closed a reply that
// offered nothing to pick from. Deliberately ONLY the "your turn to …" form: the broader "pick an option" /
// "choose the option" (38609b7f) can be ordinary teaching prose this function would delete, so it stays out.
const POINTS_AT_MISSING_OPTIONS =
  /\b(which of the following|of the (?:options|choices) (?:below|above|shown)|(?:pick|choose|select|tap) (?:the )?(?:best|correct|right) (?:answer|option|choice)|which (?:option|choice|answer) you (?:choose|pick|select)|from the (?:options|choices|list) (?:below|above)|the options below|your turn to (?:pick|choose|select) (?:the |an? )?(?:(?:best|correct|right) )?(?:answer|option|choice))\b/i

/**
 * "Let me know when you'd like another practice problem" — said beside a quiz
 * card that is already on screen. MEASURED LIVE 2026-10-02 (chem.found.
 * concentration, twice; stoichiometry once): the learner is told to ask for a
 * problem while one is waiting under the message. Only a closing OFFER of
 * future practice is dropped, and only when a card is attached; teaching is
 * never touched, and nothing is dropped if it would leave the reply empty.
 */
// Redrive 2026-10-06 (production, card on screen): "When you feel ready, just
// let me know and we'll move on to a short multiple‑choice quiz…", "…and I'll
// give you the first question." — "feel ready", "the first", and a non-ASCII
// hyphen inside "multiple‑choice" were outside the phrase list.
const DEFERS_PRACTICE =
  /^(?:(?:and|so|now)\s+)?(?:(?:just|please|feel free to)\s+)?(?:let me know|tell me|whenever you(?:'|’)re ready|when you(?:'|’)re ready|when you feel ready|if you(?:'|’)d like|if you want)\b[^.!?]{0,90}\b(?:another|more|next|a|the first|the next)\s+(?:[\p{L}\p{Pd}‑-]+\s+){0,2}(?:problem|question|quiz|check|one)\b[^.!?]{0,80}[.!]?$/iu
// "Let's pause the quiz for a moment so…" with the quiz card attached.
const PAUSES_THE_QUIZ = /^let(?:'|’)s\s+(?:pause|hold off on|put aside)\s+the\s+(?:quiz|questions?|check)\b[^.!?]{0,160}[.!]?$/i
// CHEM-021 (2026-10-05, #77): "Whenever you're ready, we can try a short
// practice problem… or we can move on to the next idea. Let me know what you'd
// like to do next." with a True/False card attached — a choice AND a card.
const ASKS_WHAT_NEXT =
  /^(?:(?:and|so|just|please)\s+)?(?:let me know|tell me)\s+(?:what|how)\s+you(?:'|’)d\s+like\s+to\s+(?:do|go|continue)(?:\s+next)?[.!]?$/i

export function dropDeferredPracticeOffer(text: string, cardAttached: boolean): string {
  const t = typeof text === 'string' ? text : ''
  if (!cardAttached || !t.trim()) return t
  const paragraphs = t.split(/\n{2,}/)
  const out = paragraphs.map((para) => {
    const sentences = para.split(/(?<=[.!?])\s+/)
    return keepSentences(para, sentences, (s) => !DEFERS_PRACTICE.test(s.trim()) && !ASKS_WHAT_NEXT.test(s.trim()) && !PAUSES_THE_QUIZ.test(s.trim()))
  }).filter((p) => p.trim().length > 0).join('\n\n').trim()
  return out.length > 0 ? out : t
}

export function dropSentencesPointingAtMissingOptions(text: string): string {
  const t = typeof text === 'string' ? text : ''
  if (!POINTS_AT_MISSING_OPTIONS.test(t) || containsOptionList(t) || hasProseMultipleChoice(t)) return t
  // Split on sentence ends AND on a colon that introduces a new sentence, so
  // "…behaves, pick the best answer: Let me know…" loses both halves of the
  // promise but keeps the teaching before it.
  const parts = t.split(/(?<=[.!?])\s+|(?<=:)\s+(?=[A-Z])/)
  return keepSentences(t, parts, (part) => !POINTS_AT_MISSING_OPTIONS.test(part)).replace(/\s+([.!?])/g, '$1').trim()
}

/**
 * A sentence that ANNOUNCES a check ("Sure, let's check your understanding with
 * a quick multiple-choice question.", "I hear you—let's do a quick check.",
 * "Here's a quick check to see how well you can blend…") in a reply that then
 * asks nothing. Pilot, 2026-09-24: four consecutive turns of exactly this while
 * the question itself had been withheld. Judged only when the reply contains no
 * question mark at all and no options list — the one condition under which the
 * announcement is certainly unkept.
 */
// Tail cap 80 -> 160 (2026-09-27, live, bio.cell.mitosis, PRACTICE, no widget):
// "Great, let’s check how the steps of mitosis guarantee that each new cell
// ends up with the same genetic blueprint as the original." was the whole
// reply — a 95-character tail slipped past.
const ANNOUNCES_A_CHECK =
  /^(?:(?:sure|great|ok(?:ay)?|alright|got it|understood|no problem|absolutely|of course|i hear you|that(?:'|’)s great)[^.!?]{0,30}[,—–-]\s*)?(?:let(?:'|’)s|let me|here(?:'|’)s|here is)\b[^.!?]{0,80}\b(?:check|test|quiz|question)\b[^.!?:]{0,160}[.!]?$/i

// The same promise ending in a COLON. MEASURED (synthetic run, 2026-09-25,
// phys.mech.acceleration, strong student "can you quiz me?"): "Sure! Here's a
// quick check on acceleration:" shipped with no question after it. The
// trailing-colon rule in `enforceQuestionDeliveryContract` would have caught
// it, but the figure pointer (`ensureVisualAcknowledged`, appended earlier in
// the route) followed the colon, so the colon was no longer trailing. Noun form
// only ("here's a/your/another/the next … check/quiz/question/test:") so a verb
// lead-in to content ("Let's check the formula:") is never touched; and the
// function still returns early whenever the text asks anything.
// "Pick the statement that best captures it." with nothing to pick
// (phys.therm.third-law r2 s11, 2026-09-28) — an instruction to choose is a
// promise of options.
// CHEM-020 (2026-10-05, #151): "Here's a quick check—pick the statement that
// best explains why phenol is a stronger acid than ethanol." with no card.
const INSTRUCTS_A_CHOICE =
  /^(?:(?:now|ok(?:ay)?|alright|so)[,\s]+|here(?:'|’)s\s+(?:a\s+)?(?:quick\s+)?(?:check|question|quiz)\s*[—–:,-]\s*)?(?:pick|choose|select|tap)\s+(?:the\s+)?(?:one|option|statement|answer|choice|best)\b[^.!?]{0,80}[.!]?$/i

const ANNOUNCES_A_CHECK_COLON = /^(?:[^.!?]{0,30}[,—–-]\s*)?here(?:(?:'|’)s| is)\b/i
const ANNOUNCED_CHECK_NOUN_COLON = /\b(?:a|your|another|the next)\b[^.!?:]{0,40}\b(?:check|quiz|question|test)\b[^.!?:]{0,60}:$/i
// BIO-005 / BIO-011 / BIO-006 (2026-10-05, biology run): promises with nothing
// after them — "Let's make it easier with a quick choice." (#101, no card),
// "When you feel set, just let me know and I'll present the next question for
// you." (#1), "I'll have the next question ready… Just let me know when you'd
// like to move on" (#121), "let's see if you can pick out one" (#61, no card),
// "Sure, let's walk through the figure together, focusing on one part at a
// time." and nothing else (#82).
const PROMISES_A_CHOICE = /^(?:[^.!?]{0,30}[,—–-]\s*)?let(?:'|’)s\b[^.!?]{0,60}\b(?:quick\s+choice|choice|pick\s+out|choose\s+(?:one|the|between))\b[^.!?]{0,60}[.!]?$/i
const PROMISES_A_LATER_QUESTION = /\b(?:i(?:'|’)ll|i\s+will)\s+(?:present|give|show|have|send|ask|bring)\b[^.!?]{0,40}\b(?:next\s+)?(?:question|check|quiz)\b|\blet\s+me\s+know\s+when\s+you(?:'|’)d\s+like\s+to\s+move\s+on\b/i
const PROMISES_A_WALKTHROUGH = /^(?:(?:sure|ok(?:ay)?|alright|great)[,\s—–-]*)?let(?:'|’)s\s+(?:walk|go)\s+through\b[^.!?]{0,90}(?:one\s+(?:part|step)\s+at\s+a\s+time|together|step\s+by\s+step)[^.!?]{0,30}[.!]?$/i
// CHEM-061 (2026-10-05, #21, "quiz me"): "Let's see if you can apply that
// reasoning." then a figure caption and no question.
const PROMISES_A_TRY = /^(?:[^.!?]{0,30}[,—–-]\s*)?let(?:'|’)s\s+see\s+(?:if|whether)\s+you\s+can\b[^.!?:]{0,60}[.!]?$/i
// CHEM-078 (2026-10-05, #154, "ok"): the whole reply was "test0, this is
// genuinely tricky — let me try a completely different angle." A lead-in to an
// explanation; with nothing after it, a dead end (the fallback teaches instead).
const PROMISES_A_NEW_ANGLE = /\blet\s+me\s+(?:try|take|give\s+you)\s+(?:a\s+|an\s+)?(?:completely\s+|totally\s+|whole\s+)?(?:different|new|another|fresh)\s+(?:angle|way|approach|explanation)\b[^.!?]{0,30}[.!]?$/i
const announcesACheck = (sentence: string): boolean =>
  PROMISES_A_CHOICE.test(sentence)
  || PROMISES_A_TRY.test(sentence)
  || PROMISES_A_NEW_ANGLE.test(sentence)
  || PROMISES_A_LATER_QUESTION.test(sentence)
  || PROMISES_A_WALKTHROUGH.test(sentence)
  || ANNOUNCES_A_CHECK.test(sentence)
  || INSTRUCTS_A_CHOICE.test(sentence)
  || (ANNOUNCES_A_CHECK_COLON.test(sentence) && ANNOUNCED_CHECK_NOUN_COLON.test(sentence))

export function dropUndeliveredCheckAnnouncements(text: string): string {
  const t = typeof text === 'string' ? text : ''
  if (t.includes('?') || containsOptionList(t) || hasProseMultipleChoice(t)) return t
  let dropped = false
  const paragraphs = t.split(/\n{2,}/).map((p) => {
    const sentences = p.split(/(?<=[.!])\s+/)
    const kept = sentences.filter((s) => !announcesACheck(s.trim()))
    if (kept.length === sentences.length) return p
    dropped = true
    return keepSentences(p, sentences, (s) => !announcesACheck(s.trim()))
  })
  // Untouched text is returned byte-identical — paragraph breaks included.
  if (!dropped) return t
  return paragraphs.filter((p) => p.trim().length > 0).join('\n\n').trim()
}

export function enforceQuestionDeliveryContract(text: string, fallback: string): string {
  try {
    const raw = typeof text === 'string' ? text : ''
    const t0 = dropUndeliveredCheckAnnouncements(raw)
    if (t0 !== raw) return t0.length > 0 ? t0 : fallback
    const t = dropSentencesPointingAtMissingOptions(t0)
    if (t !== t0 && !/:\s*$/.test(t.trimEnd())) return t.length > 0 ? t : fallback
    // A trailing colon is a promise of something that should follow. Nothing
    // does. Structural, so it needs no phrase list and catches a turn the
    // provider truncated at its own lead-in for free.
    if (!/:\s*$/.test(t.trimEnd())) return t
    const kept = cutBackToTeaching(t)
    return kept.length > 0 ? kept : fallback
  } catch {
    // A repair must never break a turn.
    return typeof text === 'string' ? text : fallback
  }
}

// ── A GRADED QUESTION IS NOT ANSWERED IN THE SENTENCES ABOVE IT ─────────────
//
// Owner-approved (G2, 2026-09-24), from a real-account session on
// chem.found.stoichiometry. Twice in one lesson the reply answered the graded
// question it was about to ask:
//
//   "So, from 3.0 mol of hydrogen you can produce **3.0 mol of water** …"
//     -> "how many moles of water form from 3.0 mol of hydrogen?"  [3.0 mol]
//   "… is called the **limiting reactant** – it's the one that would be
//    completely consumed first …"
//     -> "The reactant that runs out first … is called the ______ reactant."
//                                                               [limiting]
//
// The question is no longer shown to the model (`buildGateAssessmentBlock`),
// which removes the first cause. The second is the model teaching the answer
// on its own, so the served question is checked against the text: a sentence
// that states the CORRECT option more often than the question itself does is
// removed. "More often than the question" is what keeps the setup: "Start with
// 3.0 mol H₂" repeats the question's own quantity (once, as the question
// does) and stays; "3.0 mol H₂ × … = 3.0 mol H₂O" states it a second time and
// goes. An option also named inside a distractor, or too short to be
// distinctive ("H₂", "Yes"), is never used.
//
// Pure. Returns the text unchanged, paragraph for paragraph, when nothing
// matches.

const leakNorm = (s: string) =>
  s.normalize('NFKC').toLowerCase()
    .replace(/(\d)[ ,\u00a0\u202f](?=\d{3}\b)/g, '$1')
    .replace(/[^\p{L}\p{N}.]+/gu, ' ')
    .replace(/(?<!\d)\.|\.(?!\d)/g, ' ')
    .replace(/\s+/g, ' ').trim()

/** The option's answer, without an authored "— because …" annotation. */
const optionCore = (o: string) => leakNorm(o.split(/\s[—–]\s|\s-\s/)[0] ?? '')

function occurrences(haystack: string, needle: string): number {
  const esc = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return (haystack.match(new RegExp(`(?<![\\p{L}\\p{N}])${esc}(?![\\p{L}\\p{N}])`, 'gu')) ?? []).length
}

export function dropAnswerLeaks(text: string, mcq: TutorMCQ, conceptTitle?: string | null): { text: string; dropped: string[] } {
  const correct = optionCore(mcq.options[mcq.correctIndex] ?? '')
  if (correct.replace(/[^\p{L}\p{N}]/gu, '').length < 3) return { text, dropped: [] }
  // An answer that IS the lesson's own concept name ("Displacement" in
  // "Displacement and Distance") is named by every teaching sentence; removing
  // those would remove the lesson. Synthetic-student after-run 2, 2026-09-24:
  // "…is the displacement: nowhere, zero." above "What type of quantity is
  // this?" — teaching, not a leak.
  if (conceptTitle && occurrences(leakNorm(conceptTitle), correct) > 0) return { text, dropped: [] }
  const others = mcq.options.filter((_, i) => i !== mcq.correctIndex).map(optionCore)
  if (others.some((o) => occurrences(o, correct) > 0)) return { text, dropped: [] }
  const inQuestion = occurrences(leakNorm(mcq.question), correct)
  const dropped: string[] = []
  const paragraphs = text.split(/\n{2,}/).map((para) => {
    const lines = para.split('\n').map((line) => {
      const sentences = line.split(/(?<=[.!?])\s+/)
      const kept = sentences.filter((sentence) => {
        const leaks = occurrences(leakNorm(sentence), correct) > inQuestion
        if (leaks) dropped.push(sentence)
        return !leaks
      })
      if (kept.length === sentences.length) return line
      const rest = kept.join(' ').trim()
      // A list marker left on its own ("3.") is not content.
      return /^(?:\d+[.)]|[-*•])?$/.test(rest) ? '' : rest
    })
    const keptLines = lines.filter((l, i) => l.length > 0 || para.split('\n')[i].length === 0)
    return keptLines.join('\n').trim()
  })
  if (dropped.length === 0) return { text, dropped }
  return { text: dropEmptiedDisplayMath(paragraphs.filter((p) => p.length > 0).join('\n\n'), dropped), dropped }
}

// A display block whose only line was the answer is left as "\[ \]", and the
// sentence that introduced it ends mid-thought. Measured (production QA,
// 2026-10-03, math.de.separable): "…the equation becomes\n\n\[\n\]\n\nNow we
// integrate each side." above "Separating dy/dx = x/y gives which equation?".
// The emptied block goes, and so does an introducing sentence that has no
// end punctuation of its own ("…becomes", "…is:").
const EMPTY_DISPLAY_MATH = /\\\[\s*\\\]|\$\$\s*\$\$/

function dropEmptiedDisplayMath(text: string, dropped: string[]): string {
  let out = text
  for (let m = EMPTY_DISPLAY_MATH.exec(out); m; m = EMPTY_DISPLAY_MATH.exec(out)) {
    let before = out.slice(0, m.index).trimEnd()
    const after = out.slice(m.index + m[0].length).replace(/^[ \t]*\n?/, '')
    if (before && !/[.!?]["”’)*]*$/.test(before)) {
      const start = Math.max(before.lastIndexOf('\n'), ...[...before.matchAll(/[.!?]["”’)*]*\s+/g)].map((s) => s.index! + s[0].length - 1)) + 1
      dropped.push(before.slice(start).trim())
      before = before.slice(0, start).trimEnd()
    }
    out = before && after.trim() ? `${before}\n\n${after.trimStart()}` : (before || after.trimStart())
  }
  return out.replace(/\n{3,}/g, '\n\n').trim()
}

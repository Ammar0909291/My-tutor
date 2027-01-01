/**
 * K5 — Verifier rules (RS §9.2, 15 codes).
 *
 * Each rule is a pure function `(text, ctx) => Violation | null`. The
 * verifier composes them; ordering is stable and documented.
 *
 * Text pre-processing: code fences (```...```) are excluded from all
 * scans — a Python snippet may legitimately contain `?` or `calculate`.
 * The RS's `repliesWithQuestion` uses the same excision; K5 reuses that
 * helper via kernel/conversationState.
 */
import { repliesWithQuestion } from '@/lib/teaching/conversationState'
import type { VerifierContext, Violation } from './types'
import { vContradict } from './claims'
import { CAPABILITY_DEMAND_PATTERNS } from '@/lib/teaching/capabilityModel'
import { CHALLENGE_ACKNOWLEDGED_RE } from '@/lib/teaching/claimChallengeGuard'
import {
  CALCULATION_DEMAND_PATTERNS, FORMULA_PATTERNS, IPA_PATTERNS,
  HYPERBOLIC_PRAISE_PATTERNS, ASSESSMENT_RESULT_PATTERN,
  LESSON_COMPLETE_PATTERN, BRACKET_TAG_PATTERN, DEFAULT_LEGAL_TAGS,
  IMPERATIVE_TASK_PATTERNS, CONCEPT_TERM_SEED, TECHNICAL_TERM_SEED,
  CLOSE_NEW_CONTENT_PATTERNS,
} from './lexicons'
import {
  normalizeForComparison, detectExactDuplicate, detectNearDuplicate,
  detectDuplicateQuestion, detectRepeatedRecoveryScript, detectPhaseOscillation,
  DEFAULT_SIMILARITY_THRESHOLD, type TurnHistory,
} from './history'

/** Excise ```code``` blocks; scans run on the remainder. Pure. */
export function withoutCodeFences(text: string): string {
  return text.replace(/```[\s\S]*?```/g, '')
}

/** Paragraph = a blank-line-separated block. Code blocks count as one. */
export function paragraphCount(text: string): number {
  const trimmed = text.trim()
  if (trimmed === '') return 0
  const parts = trimmed.split(/\n\s*\n+/).filter((p) => p.trim().length > 0)
  return parts.length
}

/** Count question-shaped moves. Question marks OUTSIDE code fences +
 *  imperative-task patterns (ISS-11 remediation). */
export function questionCount(text: string): number {
  const clean = withoutCodeFences(text)
  const marks = (clean.match(/[?？؟]/g) ?? []).length
  const imperatives = IMPERATIVE_TASK_PATTERNS.reduce(
    (n, re) => n + (clean.match(new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g')) ?? []).length,
    0,
  )
  return marks + imperatives
}

function match(re: RegExp, text: string): string | null {
  const m = re.exec(text)
  return m ? m[0].slice(0, 80) : null
}

// ── V-Q1 · question count > budget ──────────────────────────────────────────
export function vQ1(text: string, ctx: VerifierContext): Violation | null {
  const q = questionCount(text)
  if (q > ctx.budgets.maxQuestions) {
    return { code: 'V-Q1', severity: 'REJECT', matched: `${q} question(s)`,
             detail: `budget=${ctx.budgets.maxQuestions}` }
  }
  return null
}

// ── V-Q2 · non-ASK move ending in a question ────────────────────────────────
export function vQ2(text: string, ctx: VerifierContext): Violation | null {
  const nonAsk = ctx.move === 'TEACH' || ctx.move === 'SHOW' ||
                 ctx.move === 'RECOVER' || ctx.move === 'CLOSE'
  if (!nonAsk) return null
  const clean = withoutCodeFences(text).trim()
  if (clean.length === 0) return null
  // Does the final sentence end with a question mark?
  if (/[?？؟]\s*$/.test(clean)) {
    return { code: 'V-Q2', severity: 'REJECT', matched: clean.slice(-60),
             detail: `move=${ctx.move} must not end in a question` }
  }
  return null
}

// ── V-STAGE · calculation demand while ceiling < 6 ──────────────────────────
export function vStage(text: string, ctx: VerifierContext): Violation | null {
  if (ctx.stageCeiling >= 6) return null
  const clean = withoutCodeFences(text)
  for (const re of CALCULATION_DEMAND_PATTERNS) {
    const m = match(re, clean)
    if (m) return { code: 'V-STAGE', severity: 'REJECT', matched: m,
                    detail: `stageCeiling=${ctx.stageCeiling} < 6` }
  }
  return null
}

// ── V-VOC-NAME · concept term before NAME gate ─────────────────────────────
export function vVocName(text: string, ctx: VerifierContext): Violation | null {
  if (ctx.vocabularyUnlocked) return null
  const clean = withoutCodeFences(text).toLowerCase()
  const banned = ctx.bannedConceptTerms.length > 0 ? ctx.bannedConceptTerms : CONCEPT_TERM_SEED
  for (const term of banned) {
    const t = term.toLowerCase()
    // Word-boundary match; escape any special regex chars in the term.
    const escaped = t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    if (new RegExp(`\\b${escaped}\\b`).test(clean)) {
      return { code: 'V-VOC-NAME', severity: 'REJECT', matched: term,
               detail: 'vocabularyUnlocked=false' }
    }
  }
  return null
}

// ── V-VOC-FORMULA · formula before FORMALIZE ────────────────────────────────
export function vVocFormula(text: string, ctx: VerifierContext): Violation | null {
  if (ctx.formulaUnlocked) return null
  const clean = withoutCodeFences(text)
  for (const re of FORMULA_PATTERNS) {
    const m = match(re, clean)
    if (m) return { code: 'V-VOC-FORMULA', severity: 'REJECT', matched: m,
                    detail: 'formulaUnlocked=false' }
  }
  return null
}

// ── V-VOC-REG · register-banned tokens ──────────────────────────────────────
export function vVocReg(text: string, ctx: VerifierContext): Violation | null {
  const clean = withoutCodeFences(text)
  // Explicit bans from the pack (per-turn vocabularyBans).
  for (const term of ctx.vocabularyBans) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    if (new RegExp(`\\b${escaped}\\b`, 'i').test(clean)) {
      return { code: 'V-VOC-REG', severity: 'REJECT', matched: term,
               detail: 'explicit pack ban' }
    }
  }
  // Beginner + IPA notation.
  if (ctx.contentRegister === 'beginner') {
    for (const re of IPA_PATTERNS) {
      const m = match(re, clean)
      if (m) return { code: 'V-VOC-REG', severity: 'REJECT', matched: m,
                      detail: 'IPA at beginner register' }
    }
  }
  return null
}

// ── V-TERMS · too many new technical terms this response ────────────────────
export function vTerms(text: string, ctx: VerifierContext): Violation | null {
  const clean = withoutCodeFences(text).toLowerCase()
  const introduced = new Set<string>()
  for (const term of TECHNICAL_TERM_SEED) {
    const escaped = term.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    if (new RegExp(`\\b${escaped}\\b`).test(clean)) introduced.add(term)
  }
  if (introduced.size > ctx.budgets.maxNewTerms) {
    return { code: 'V-TERMS', severity: 'REJECT',
             matched: [...introduced].slice(0, 3).join(', '),
             detail: `introduced=${introduced.size} > budget=${ctx.budgets.maxNewTerms}` }
  }
  return null
}

// ── V-LEN · paragraph count > budget ────────────────────────────────────────
export function vLen(text: string, ctx: VerifierContext): Violation | null {
  if (ctx.budgets.maxParagraphs === null) return null
  const p = paragraphCount(text)
  if (p > ctx.budgets.maxParagraphs) {
    return { code: 'V-LEN', severity: 'REJECT',
             matched: `${p} paragraph(s)`,
             detail: `budget=${ctx.budgets.maxParagraphs}` }
  }
  return null
}

// ── V-CAP · demands an operation whose capability is NO ────────────────────
/**
 * Real as of the Capability Model milestone (was a stub returning null).
 *
 * Rejects a draft that asks the learner to PERFORM an operation their
 * capability state records as OBSERVED_NO or STATED_NO. Demand patterns are
 * imported from capabilityModel — the single owner of capability semantics —
 * so the verifier holds no second lexicon and cannot drift from the model.
 *
 * Matches the imperative form only. "Multiplication is repeated addition" is
 * legal teaching about an operation the learner cannot yet do; "multiply 6 by
 * 7" is a demand that they do it. That distinction is the whole rule: the
 * Brain may decide to TEACH a missing operation, and must never demand it.
 */
export function vCap(text: string, ctx: VerifierContext): Violation | null {
  if (!ctx.noCapabilities || ctx.noCapabilities.length === 0) return null
  const clean = withoutCodeFences(text)
  for (const id of ctx.noCapabilities) {
    const re = CAPABILITY_DEMAND_PATTERNS[id as keyof typeof CAPABILITY_DEMAND_PATTERNS]
    if (!re) continue
    const m = match(re, clean)
    if (m) {
      return { code: 'V-CAP', severity: 'REJECT', matched: m,
               detail: `capability '${id}' is NO for this learner` }
    }
  }
  return null
}

// ── V-REC · recovery turn contains a question or new content ───────────────
export function vRec(text: string, ctx: VerifierContext): Violation | null {
  if (ctx.move !== 'RECOVER') return null
  if (repliesWithQuestion(text)) {
    return { code: 'V-REC', severity: 'REJECT', matched: 'question in recovery',
             detail: 'recovery turns emit no questions' }
  }
  // New-content proxy: introducing any registered technical term during
  // recovery is banned.
  const clean = withoutCodeFences(text).toLowerCase()
  for (const term of TECHNICAL_TERM_SEED) {
    const escaped = term.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    if (new RegExp(`\\b${escaped}\\b`).test(clean)) {
      return { code: 'V-REC', severity: 'REJECT', matched: term,
               detail: 'new technical term during recovery' }
    }
  }
  return null
}

// ── V-ASSESS · [ASSESSMENT_RESULT ...] when not scoring ────────────────────
export function vAssess(text: string, ctx: VerifierContext): Violation | null {
  if (ctx.assessmentActive) return null
  const m = match(ASSESSMENT_RESULT_PATTERN, text)
  if (m) return { code: 'V-ASSESS', severity: 'REJECT', matched: m,
                  detail: 'assessment machine != SCORING/CONCLUDING' }
  return null
}

// ── V-TAG · non-whitelisted tag → STRIP (not reject) ───────────────────────
export function vTag(text: string, ctx: VerifierContext): Violation | null {
  const legal = new Set(ctx.legalTags.length > 0 ? ctx.legalTags : DEFAULT_LEGAL_TAGS)
  BRACKET_TAG_PATTERN.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = BRACKET_TAG_PATTERN.exec(text)) !== null) {
    const first = m[1].split(/\s/)[0]
    if (!legal.has(first)) {
      return { code: 'V-TAG', severity: 'STRIP', matched: m[0].slice(0, 60),
               detail: 'unknown tag' }
    }
  }
  return null
}

/** Auto-repair for V-TAG: strip unknown bracket tags. Pure. */
export function stripUnknownTags(text: string, legalTagsIn: string[]): string {
  const legal = new Set(legalTagsIn.length > 0 ? legalTagsIn : DEFAULT_LEGAL_TAGS)
  return text.replace(BRACKET_TAG_PATTERN, (whole, inner: string) => {
    const first = inner.split(/\s/)[0]
    return legal.has(first) ? whole : ''
  })
}

// ── V-COMPLETE · [LESSON_COMPLETE] when not authorized ─────────────────────
export function vComplete(text: string, ctx: VerifierContext): Violation | null {
  if (ctx.lessonCompletionAuthorized) return null
  const m = match(LESSON_COMPLETE_PATTERN, text)
  if (m) return { code: 'V-COMPLETE', severity: 'REJECT', matched: m,
                  detail: 'lessonCompletionAuthorized=false' }
  return null
}

// ── V-PRAISE · hyperbolic praise during strained/flooded band ──────────────
export function vPraise(text: string, ctx: VerifierContext): Violation | null {
  if (ctx.affectBand === 'calm') return null    // gentle praise OK in calm
  const clean = withoutCodeFences(text)
  for (const re of HYPERBOLIC_PRAISE_PATTERNS) {
    const m = match(re, clean)
    if (m) return { code: 'V-PRAISE', severity: 'REJECT', matched: m,
                    detail: `banned praise under affectBand=${ctx.affectBand}` }
  }
  return null
}

// ── V-REACT · LOG-only in v1 ────────────────────────────────────────────────
export function vReact(text: string, ctx: VerifierContext): Violation | null {
  if (!ctx.reactMandated) return null
  // Heuristic: does the response reference ANY word from the learner
  // text (>3 chars, alphabetic)? Advisory — never rejects.
  const clean = withoutCodeFences(text).toLowerCase()
  const learnerWords = (ctx.learnerText || '').toLowerCase()
    .split(/[^a-z0-9']+/).filter((w) => w.length >= 4)
  const anyReferenced = learnerWords.some((w) => clean.includes(w))
  if (!anyReferenced && learnerWords.length > 0) {
    return { code: 'V-REACT', severity: 'LOG', matched: 'no learner-word overlap',
             detail: 'REACT mandated but response does not reference learner content' }
  }
  return null
}

// ── V-CLOSE · CLOSE move introduces new content ────────────────────────────
/**
 * RS I-14: "CLOSE contains no new content." The invariant is stated in the
 * spec and was enforced by no rule — §9.2's 15 codes have no CLOSE-specific
 * check, so a CLOSE turn that carried on teaching passed the gate as long as
 * it did not end in a question (V-Q2). Filed as a spec-bug candidate against
 * RS §9.2; implemented here as the 16th code.
 *
 * "New content" is read exactly as the other rules read it, reusing their
 * lexicons rather than inventing a third notion of novelty: introducing a
 * registered technical term, or demanding a calculation. A CLOSE turn should
 * be naming what was learned, forecasting next, and leaving one open loop —
 * none of which requires either.
 */
export function vClose(text: string, ctx: VerifierContext): Violation | null {
  if (ctx.move !== 'CLOSE') return null
  const clean = withoutCodeFences(text)
  for (const re of CALCULATION_DEMAND_PATTERNS) {
    const m = match(re, clean)
    if (m) return { code: 'V-CLOSE', severity: 'REJECT', matched: m,
                    detail: 'CLOSE must not demand work (RS I-14)' }
  }
  // Structural, subject-independent: a turn still introducing content.
  for (const re of CLOSE_NEW_CONTENT_PATTERNS) {
    const m = match(re, clean)
    if (m) return { code: 'V-CLOSE', severity: 'REJECT', matched: m,
                    detail: 'CLOSE is still introducing content (RS I-14)' }
  }
  // Term-based, where a lexicon exists. Pack-supplied concept terms first;
  // the seed list is a fallback and covers only three subjects.
  const lower = clean.toLowerCase()
  const terms = ctx.bannedConceptTerms.length > 0 ? ctx.bannedConceptTerms : TECHNICAL_TERM_SEED
  for (const term of terms) {
    const escaped = term.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    if (new RegExp(`\\b${escaped}\\b`).test(lower)) {
      return { code: 'V-CLOSE', severity: 'REJECT', matched: term,
               detail: 'new technical term during CLOSE (RS I-14)' }
    }
  }
  return null
}

// ── S1 (Runtime Redesign Mission Parts 3/4) — history-aware rules ──────────
//
// All five read ctx.turnHistory, which is optional: when the caller hasn't
// wired history yet, ctx.turnHistory is undefined and every rule below
// returns null immediately — byte-identical to pre-S1 behavior. This is the
// same additive-optionality convention this file already uses for
// ctx.noCapabilities (see vCap above).
//
// All five are LOG severity (types.ts SEVERITY table) until real-traffic
// false-positive rates are measured — never REJECT on an unvalidated
// threshold (design report §S7).

function emptyHistoryGuard(ctx: VerifierContext): TurnHistory | null {
  return ctx.turnHistory && ctx.turnHistory.turns ? ctx.turnHistory : null
}

// ── V-DUP-EXACT · byte-identical (normalized) to a recent turn ─────────────
export function vDupExact(text: string, ctx: VerifierContext): Violation | null {
  const history = emptyHistoryGuard(ctx)
  if (!history) return null
  const normalized = normalizeForComparison(withoutCodeFences(text))
  const result = detectExactDuplicate(normalized, history)
  if (result.isDuplicate) {
    return { code: 'V-DUP-EXACT', severity: 'LOG', matched: normalized.slice(0, 60),
             detail: `matches turn at ring index ${result.matchedIndex}` }
  }
  return null
}

// ── V-DUP-NEAR · near-duplicate of the immediately previous turn ──────────
export function vDupNear(text: string, ctx: VerifierContext): Violation | null {
  const history = emptyHistoryGuard(ctx)
  if (!history) return null
  const normalized = normalizeForComparison(withoutCodeFences(text))
  const tokens = new Set(normalized.split(' ').filter((w) => w.length > 0))
  const result = detectNearDuplicate(tokens, history, DEFAULT_SIMILARITY_THRESHOLD)
  if (result.isNearDuplicate) {
    return { code: 'V-DUP-NEAR', severity: 'LOG',
             matched: `similarity=${result.maxSimilarity.toFixed(2)}`,
             detail: `threshold=${DEFAULT_SIMILARITY_THRESHOLD}` }
  }
  return null
}

// ── V-DUP-QUESTION · near-duplicate question of a recent one ──────────────
export function vDupQuestion(text: string, ctx: VerifierContext): Violation | null {
  const history = emptyHistoryGuard(ctx)
  if (!history) return null
  const askedQuestion = repliesWithQuestion(text)
  if (!askedQuestion) return null
  const normalized = normalizeForComparison(withoutCodeFences(text))
  const tokens = new Set(normalized.split(' ').filter((w) => w.length > 0))
  const result = detectDuplicateQuestion(tokens, askedQuestion, history, DEFAULT_SIMILARITY_THRESHOLD)
  if (result.isNearDuplicate) {
    return { code: 'V-DUP-QUESTION', severity: 'LOG',
             matched: `similarity=${result.maxSimilarity.toFixed(2)}`,
             detail: `matches question at ring index ${result.matchedIndex}` }
  }
  return null
}

// ── V-REC-REPEAT · recovery script near-duplicates an earlier rung ────────
export function vRecRepeat(text: string, ctx: VerifierContext): Violation | null {
  const history = emptyHistoryGuard(ctx)
  if (!history) return null
  const recoveryKey = ctx.recoveryKey ?? null
  if (!recoveryKey) return null
  const normalized = normalizeForComparison(withoutCodeFences(text))
  const tokens = new Set(normalized.split(' ').filter((w) => w.length > 0))
  const result = detectRepeatedRecoveryScript(tokens, recoveryKey, history, DEFAULT_SIMILARITY_THRESHOLD)
  if (result.isNearDuplicate) {
    return { code: 'V-REC-REPEAT', severity: 'LOG',
             matched: `similarity=${result.maxSimilarity.toFixed(2)}`,
             detail: `recoveryKey=${recoveryKey} repeats rung at ring index ${result.matchedIndex}` }
  }
  return null
}

// ── V-OSCILLATE · phase sequence shows an A→B→A→B cycle ───────────────────
export function vOscillate(_text: string, ctx: VerifierContext): Violation | null {
  const history = emptyHistoryGuard(ctx)
  if (!history) return null
  const phaseAfter = ctx.phaseAfter ?? null
  const result = detectPhaseOscillation(phaseAfter, history)
  if (result.isOscillating && result.cycle) {
    return { code: 'V-OSCILLATE', severity: 'LOG',
             matched: `${result.cycle[0]}↔${result.cycle[1]}`,
             detail: 'phase sequence oscillated A→B→A→B over the last 4 turns' }
  }
  return null
}

// ── S2 (Runtime Redesign Mission Part 5) — objective-model rules ──────────
// Both LOG severity (types.ts SEVERITY table) — same promotion discipline
// as S1's history-aware rules. Both no-op when the caller hasn't wired
// ObjectiveState yet (ctx.objectiveCompleted / objectiveStalled undefined),
// matching this file's existing optionality convention.

// ── V-OBJ · assessment-shaped draft targets an already-completed objective ─
/**
 * I-3: "a completed objective is never re-entered as an assessment target."
 * Assessment-shaped is read the same way V-Q1 already reads "asked a
 * question" (questionCount > 0) combined with move==='ASK' — reusing the
 * existing signal rather than inventing a second notion of "this turn is
 * an assessment," matching this file's own reuse discipline throughout.
 */
export function vObj(text: string, ctx: VerifierContext): Violation | null {
  if (ctx.objectiveCompleted !== true) return null
  if (ctx.move !== 'ASK') return null
  const q = questionCount(withoutCodeFences(text))
  if (q > 0) {
    return { code: 'V-OBJ', severity: 'LOG', matched: `${q} question(s)`,
             detail: 'objective already completed (masteryVerified) — re-assessment is illegal' }
  }
  return null
}

// ── V-NOPROGRESS · no objective advancement in N turns ─────────────────────
/**
 * I-10, LOG severity ONLY — deliberately never REJECT. Per the design
 * report: "a rising count means the curriculum is sequenced above the
 * learner's floor, or teaching is stuck — a rerender cannot fix a
 * curriculum problem." This rule exists purely to surface the signal for
 * authoring/ops review, never to gate a turn.
 */
export function vNoProgress(_text: string, ctx: VerifierContext): Violation | null {
  if (ctx.objectiveStalled !== true) return null
  return { code: 'V-NOPROGRESS', severity: 'LOG',
           detail: 'no objective advancement observed for NO_PROGRESS_TURN_THRESHOLD consecutive turns' }
}

/** Ordered rule set. Authorization gates (V-ASSESS, V-COMPLETE) run
 *  BEFORE V-TAG so an illegally-emitted control tag REJECTS rather
 *  than being quietly stripped. V-TAG then handles all remaining
 *  unknown tags via auto-repair. Everything after V-TAG scans the
 *  stripped text (a lingering unknown tag would otherwise contaminate
 *  V-LEN paragraph counts). */
export const RULES = [
  vAssess, vComplete,
  vTag,
  vQ1, vQ2, vStage, vVocName, vVocFormula, vVocReg,
  vTerms, vLen, vCap, vRec, vClose, vPraise, vReact, vAffirm, vChallenge,
  // S1 — history-aware, LOG severity (see block above). Ordered last: none
  // of them strip or reject, so their position cannot affect any earlier
  // rule's view of the text.
  vDupExact, vDupNear, vDupQuestion, vRecRepeat, vOscillate,
  vObj, vNoProgress,
  // V-CONTRADICT — authored-rule contradiction, LOG severity (claims.ts).
  vContradict,
] as const

// ── V-AFFIRM · opens by agreeing with a definition the LEARNER proposed ──────
//
// MEASURED, TWICE, IN PRODUCTION, ON THE FIRST CONCEPT IN PHYSICS.
//
//   learner "is a unit just the name of the thing youre counting"
//   tutor   "Yes, exactly" … then a correct definition
//   learner "ok so if i count 5 apples the unit is apples right"
//   tutor   "That is completely right—when you are counting fruit,
//            'apples' is the unit"
//
// "Apples" is not a unit; it is a countable object, and counting is
// dimensionless. The learner walked away holding a false idea because they
// heard the agreement first — the correct definition that followed reads as
// elaboration, not correction.
//
// A PROMPT RULE WAS TRIED FIRST AND MEASURED INSUFFICIENT. It banned "yes",
// "exactly", "spot on" and "that is right"; the model replied "That is
// correct" and restated the misconception. Enumerating forbidden phrases
// teaches which PHRASES to avoid, not which CLAIMS to refuse — so the check
// has to live on the OUTPUT, where it is a total function of the draft and
// cannot be talked around.
//
// SCOPE, deliberately narrow. It fires only when the learner FLOATED a
// definition — "is X just Y?", "so X is Y right?", "does that mean …" — and
// the draft OPENS with bare agreement. It is silent when:
//   • the learner answered a question the tutor asked (no proposal shape), so
//     confirming a correct answer is untouched;
//   • agreement appears later in the draft rather than as the opener;
//   • the learner asked an ordinary question ("what is a unit?").
//
// It does NOT decide whether the learner was right — that is not decidable
// here, and it is not the point. Even a learner who is roughly right is badly
// served by "yes" plus a silent substitution: the tutor should say the correct
// formulation in its own words. Rejecting costs one re-render; agreeing with a
// wrong claim costs the concept.
const LEARNER_PROPOSES_RE =
  /\b(?:is|are|isn'?t|aren'?t)\s+(?:it|that|this|a|an|the)?\s*\w[\w\s-]{0,40}?\s+just\s+/i
// The trailing "right" tag needs NO question mark. Measured: the real learner
// typed "ok so if i count 5 apples the unit is apples right" — no "?" at all —
// and an earlier version of this pattern required one, so the worst of the two
// production failures walked straight through. Beginners punctuate loosely;
// a rule that depends on punctuation is a rule that misses beginners.
//
// "right" after "the", "to the", "move", "my" … is a DIRECTION, not a tag: "so hydrogen is fine. But oxygen is 2 on the left and 1 on the
// right." is a correct observation, and it was refused and answered with a pasted note (live batch, 2027-01-01, chem.found.stoichiometry).
const LEARNER_PROPOSES_ALT_RE =
  /(?:\bso\b[\s\S]{0,90}(?<!\b(?:the|to|turns?|goe?s?|going|moves?|moving|shifts?|points?|my|your|his|her|far|upper|lower|bottom|top)\s)\bright\b\s*[?.!]?\s*$|\bdoes\s+that\s+mean\b|\bis\s+that\s+(?:the\s+same|because)\b|\bso\s+it'?s\b[\s\S]{0,60}\?|,\s*right\s*[?.!]?\s*$|\bmeans?\s+(?:it|that|the)\b[\s\S]{0,60}\?)/i

// A FIRST-PERSON BELIEF is a proposal too. MEASURED 2026-09-28 (identical-
// student A/B, docs/history/model-ab-test-groq-vs-gemini.md): "I think the mole
// is a mass — it's like a gram." and "I think a verb has to show physical
// action, so 'is' and 'know' can't really be verbs." matched neither pattern
// above, so this rule never looked at the turn, and the production model's
// "That's right. You're saying that a mole is a type of mass…" shipped on both
// concepts in both runs — although each sentence is, near word for word, the
// concept's own authored misconception. A statement, never a question.
const LEARNER_BELIEF_RE =
  /^(?:(?:hmm+|well|so|ok(?:ay)?|but|actually|wait)[,.!]?\s+)*(?:i\s+(?:think|believe|thought|guess|reckon|feel\s+like|suppose|assume|was\s+taught|heard)|i(?:'|’)?m\s+(?:pretty\s+|fairly\s+)?(?:sure|certain)|i\s+am\s+(?:pretty\s+|fairly\s+)?(?:sure|certain)|my\s+understanding\s+is|in\s+my\s+(?:opinion|view))\b[^?]*$/i

const BARE_AGREEMENT_OPENER_RE =
  /^\s*(?:yes|yeah|yep|yup|exactly|correct|right|true|absolutely|precisely|indeed|spot\s+on|perfect|100%|of\s+course|that(?:'|’)?s\s+(?:right|correct|it|exactly\s+right)|that\s+is\s+(?:right|correct|completely\s+right|exactly\s+right)|you(?:'|’)?re\s+(?:right|correct))\b/i

/**
 * THE ONE THING A CORRECTION ALWAYS HAS.
 *
 * Enumerating ways to agree is a losing game, and it was measured losing
 * twice. The banned openers were "yes / exactly / spot on / that is right";
 * production answered "That is correct". They were widened; production
 * answered "Claude, you hit that nail right on the head… 'apples' is indeed
 * the unit." There is no finite list of ways to say yes.
 *
 * So the burden is inverted. When the learner FLOATS a definition, the reply
 * must contain at least one DISTINGUISHING marker — the move every real
 * correction or qualification makes, whether the learner was wrong ("not
 * quite", "is not"), partly right ("partly", "more than just"), or right and
 * owed precision ("to be precise", "the difference is"). A draft that
 * contains none of them has not distinguished anything; it has only agreed,
 * however it phrased that.
 *
 * This is fail-closed by construction: an unfamiliar way of agreeing no longer
 * slips through, because the check is for the presence of the correction move,
 * not the absence of an agreement phrase.
 */
const DISTINGUISHING_MARKER_RE =
  /\b(not\s+quite|not\s+exactly|not\s+just|not\s+the\s+same|isn'?t|is\s+not|are\s+not|aren'?t|rather\s+than|more\s+than\s+just|instead\s+of|careful|to\s+be\s+precise|precisely\s+speaking|partly|partially|close|almost|but\s+not|however|the\s+difference|differs?\s+from|actually|strictly\s+speaking|watch\s+out|common\s+mix[- ]?up|easy\s+to\s+confuse)\b/i

/** Words that say nothing about WHAT the learner believes. */
const BELIEF_FILLER = new Set(['think', 'believe', 'thought', 'guess', 'reckon', 'suppose', 'assume', 'really', 'pretty', 'sure', 'that', 'this', 'have', 'with', 'what', 'when', 'they', 'there', 'just', 'must', 'always', 'never', 'only', 'cant', 'cannot', 'dont', 'isnt'])
const beliefStems = (text: string): Set<string> => new Set(
  text.toLowerCase().replace(/[’']/g, '').split(/[^a-z0-9]+/)
    .filter((w) => w.length > 3 && !BELIEF_FILLER.has(w))
    .map((w) => w.replace(/(?:ing|ed|es|s)$/, '')),
)

/**
 * Does the learner's belief match ONE authored misconception entry?
 * `known` carries one entry per line (route.ts). Needs >= 3 shared stems with a
 * single entry AND those stems cover >= 75% of what the learner asserted.
 *
 * HONEST LIMIT: word overlap cannot see ORDER. "divide by Avogadro's number to
 * go from particles to moles" (right) and the authored direction-error entry
 * share the same words (60% coverage — below the bar, so it is left alone,
 * and a reversed-direction misconception worded the same way is missed too).
 * The bar is set where the measured failures (100%, 80%) are caught and that
 * correct statement is not; silence is the safe side for a rule that forces a
 * correction.
 */
export function beliefMatchesAuthoredMisconception(learner: string, known: string): boolean {
  const said = beliefStems(learner)
  if (said.size === 0) return false
  for (const entry of known.split('\n')) {
    const e = beliefStems(entry)
    let shared = 0
    for (const w of said) if (e.has(w)) shared++
    if (shared >= 3 && shared / said.size >= 0.75) return true
  }
  return false
}

export function vAffirm(text: string, ctx: VerifierContext): Violation | null {
  const learner = (ctx.learnerText ?? '').trim()
  if (!learner) return null
  const proposes =
    LEARNER_PROPOSES_RE.test(learner) || LEARNER_PROPOSES_ALT_RE.test(learner)
  const believes = !proposes && LEARNER_BELIEF_RE.test(learner)
  if (!proposes && !believes) return null
  // A belief is judged ONLY against authored misconceptions, one entry at a
  // time: with no library to say it is wrong, a stated belief is as likely
  // right as wrong, and the conservative default below would manufacture a
  // disagreement. The whole-register overlap used for proposals is too loose
  // here — any on-topic sentence shares two topic nouns ("mole", "particles").
  if (believes && !beliefMatchesAuthoredMisconception(learner, ctx.knownMisconceptionText ?? '')) return null

  const clean = withoutCodeFences(text).trim()
  if (!clean) return null

  // The reply distinguished its own formulation from the learner's. That is
  // the teaching move this rule exists to require, so nothing further is
  // asked — including when the learner happened to be right.
  if (DISTINGUISHING_MARKER_RE.test(clean)) return null

  // ── IS THE LEARNER ACTUALLY WRONG? ────────────────────────────────────────
  //
  // Measured, once the rule finally started enforcing: a learner who said
  // "area would be L times L, so L squared right?" — which is CORRECT — had
  // the tutor's confirmation rejected twice and received a generic template
  // instead. Demanding a distinguishing move on every proposal turn punishes
  // being right, and manufacturing a disagreement is worse teaching than the
  // agreement it replaced.
  //
  // The discriminator is the curriculum's own misconception library: the
  // authored symptom phrases exist precisely to say "a learner who says THIS
  // holds THAT error". When the learner's words overlap them, they are likely
  // wrong and a bare agreement is dangerous. When they do not, agreement is
  // very likely just correct, and the rule stands down.
  //
  // Retrieval, not a heuristic — and no keyword table of this module's own.
  // Absent knowledge ⇒ conservative behaviour, which is the right default for
  // a concept nobody has authored misconceptions for.
  const known = ctx.knownMisconceptionText
  if (known && known.trim()) {
    const learnerWords = new Set(
      learner.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 3),
    )
    let overlap = 0
    for (const w of new Set(known.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 3))) {
      if (learnerWords.has(w)) overlap++
    }
    // TWO shared substantive words, not one: a single shared noun is usually
    // just the concept's own name appearing in both, which every on-topic
    // proposal would trip.
    if (overlap < 2) return null
  }

  const opener = BARE_AGREEMENT_OPENER_RE.exec(clean)
  return {
    code: 'V-AFFIRM',
    severity: 'REJECT',
    // The opener when there is a recognisable one, else the sentence that
    // agreed — the appendix quotes this back, so it has to be the real span.
    matched: (opener?.[0] ?? clean.split(/(?<=[.!?])\s/)[0] ?? clean).slice(0, 80),
    detail:
      'the learner proposed a definition and the reply agreed without ' +
      'distinguishing anything. State the correct formulation yourself and ' +
      'name explicitly how it differs from what they said.',
  }
}

// ── V-CHALLENGE · a claim challenge produced no substantive response ────────
//
// THE INCIDENT (chem.bond.resonance, real-student cross-subject audit).
// The tutor taught a wrong formal-charge rule for CO3^2-. The learner
// challenged it TWICE, in the most natural way a real student does — citing
// a remembered fact ("i thought oxygen has 6") and a remembered authority
// ("that's what my teacher said before") — and both challenges were
// followed by content-free filler ("Let's walk through the calculation
// together — just one step at a time.") that engaged with nothing the
// learner said. Two later turns DID engage, at length, but never once
// acknowledged the possibility of error and instead escalated the same
// false claim with new fabricated justification.
//
// WHY THIS RULE DOES NOT TRY TO DECIDE WHO IS RIGHT. There is no knowledge
// base here (same boundary claimChallengeGuard.ts and remediationGrounding.ts
// already document) — this module cannot tell a correct confident defense
// from an incorrect one, and must not pretend otherwise. What it CAN decide,
// safely, is the same narrow behavioural question V-AFFIRM decides: did the
// reply show ANY sign of taking the dispute seriously (CHALLENGE_ACKNOWLEDGED_RE,
// reusing the exact vocabulary the injected directive itself suggests), and —
// only when it did not — was the reply substantive at all, or pure filler
// that engaged with nothing.
//
// SCOPE, deliberately narrow, matching V-AFFIRM's own asymmetry: a reply that
// is long and unacknowledging is NOT rejected here (this rule cannot tell if
// it is a legitimate grounded defense), but it IS reported to the caller as
// unresolved — see route.ts's use of CHALLENGE_ACKNOWLEDGED_RE on the FINAL
// served text to gate mastery (masteryGate.ts's `teachingIntegrityUncertain`),
// independent of this REJECT check. Only a SHORT, unacknowledged, contentless
// reply is rejected here — the one shape this module CAN tell is wrong
// regardless of who was right (T2's exact production shape).
export function vChallenge(text: string, ctx: VerifierContext): Violation | null {
  if (ctx.challengeActive !== true) return null
  const clean = withoutCodeFences(text).trim()
  if (!clean) return null
  if (CHALLENGE_ACKNOWLEDGED_RE.test(clean)) return null
  const wordCount = clean.split(/\s+/).filter(Boolean).length
  if (wordCount >= 20) return null
  return {
    code: 'V-CHALLENGE',
    severity: 'REJECT',
    matched: clean.slice(0, 80),
    detail:
      'the learner challenged a claim the tutor made and the reply neither ' +
      'acknowledged the possibility of a mistake nor engaged substantively ' +
      'with what was challenged.',
  }
}

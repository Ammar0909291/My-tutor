/**
 * THE TUTOR TOLD THE LEARNER WHAT THEY HAD SAID, AND IT WAS NOT TRUE.
 *
 * ── THE MEASURED FAILURE ────────────────────────────────────────────────────
 * Production, `phys.mech.friction`, 2026-09-01, real account, studied as a
 * learner. Turn one. The learner's ENTIRE message was:
 *
 *   "harder"
 *
 * The reply, in full:
 *
 *   "So you're saying the book is harder to slide when you press it down
 *    BECAUSE THE NORMAL FORCE INCREASES. Is that right?"
 *
 * The learner had not said that, could not have said it, and had in fact
 * never heard the term — one turn later they wrote "i dont really know what
 * normal force means". The tutor supplied the reasoning, attributed it to the
 * learner, and asked them to confirm it.
 *
 * ── WHY THIS IS WORSE THAN AN EMPTY TURN ────────────────────────────────────
 * A learner who says yes has now "demonstrated" an understanding they do not
 * have, and every downstream reader — the SIGNAL, the ladder, the misconception
 * ledger — records it as theirs. It is hollow advancement manufactured by the
 * tutor rather than claimed by the learner, and the product's whole stance is
 * defined against it. It also lands at OBSERVE, the rung whose entire job is to
 * find out what the learner actually thinks.
 *
 * ── WHAT THIS DOES, AND THE ONE THING IT REFUSES TO DO ──────────────────────
 * It removes the unsupported causal clause and nothing else. It never writes a
 * replacement, never rewrites the tutor's sentence, and never touches a turn
 * that attributes nothing. Deleting an invented clause is safe; composing a
 * corrected one would be the same fabrication with better manners.
 *
 * After the strip the reply above becomes:
 *
 *   "So you're saying the book is harder to slide when you press it down.
 *    Is that right?"
 *
 * — still a mirror, still a weak turn, and now at least an honest one. The
 * mirroring itself is a SEMANTIC problem with no deterministic lever (see the
 * note at the end of this file); this closes the falsifiable half.
 *
 * ── SCOPED SO IT CANNOT FIRE ON TEACHING ────────────────────────────────────
 * Three conditions, all required:
 *   1. the sentence opens with an ATTRIBUTION FRAME — the tutor is reporting
 *      the learner's own words back at them, not stating a fact;
 *   2. that sentence carries a trailing causal clause;
 *   3. the clause's CONTENT WORDS are absent from what the learner actually
 *      wrote.
 *
 * A tutor explaining "friction grows because the normal force increases" has
 * no attribution frame and is untouched. A tutor correctly restating a reason
 * the learner DID give is untouched, because condition 3 fails.
 */
import { keepSentences } from '@/lib/text/rejoinSentences'
import { endStopped } from './gateAssessment'

/** The tutor reporting the learner's own position back to them. */
const ATTRIBUTION_FRAME_RE =
  /\b(?:so\s+)?(?:you(?:'re| are)\s+saying|you(?:'re| are)\s+thinking|you\s+think|it\s+sounds\s+like\s+you(?:'re| are)\s+saying|if\s+i\s+understand\s+you|what\s+i\s+hear\s+you\s+saying\s+is)\b/i

/**
 * The causal tail. `because` / `since` / `as` are deliberately NOT all
 * included: "as" is a preposition far more often than a conjunction and would
 * eat ordinary clauses. Only unambiguous causal markers.
 */
const CAUSAL_CLAUSE_RE = /[,\s]*\b(because|since|due to the fact that|on the grounds that)\b\s+([^.!?]+)/i

/** Words that carry no evidence of what the learner meant. */
const FUNCTION_WORDS = new Set([
  'the', 'a', 'an', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'it', 'its',
  'to', 'of', 'in', 'on', 'at', 'by', 'for', 'with', 'and', 'or', 'but', 'not',
  'that', 'this', 'these', 'those', 'there', 'then', 'than', 'so', 'as', 'if',
  'you', 'your', 'i', 'my', 'me', 'we', 'our', 'they', 'their', 'he', 'she',
  'do', 'does', 'did', 'have', 'has', 'had', 'will', 'would', 'can', 'could',
  'more', 'less', 'much', 'very', 'when', 'what', 'how', 'why', 'because',
  'increases', 'decreases', 'increase', 'decrease', 'gets', 'get', 'becomes',
])

const contentWords = (s: string): string[] =>
  s.toLowerCase()
    .replace(/[^a-z0-9\s]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !FUNCTION_WORDS.has(w))

/** Crude stem so "pushing"/"push" and "force"/"forces" count as the same word. */
const stem = (w: string): string => w.replace(/(ing|ed|es|s)$/, '')

export interface AttributionResult {
  text: string
  /** The clause that was removed, for telemetry. Null when nothing changed. */
  removed: string | null
}

/**
 * Strip a causal clause the tutor attributed to the learner but the learner
 * never gave. Returns the text unchanged whenever anything is uncertain.
 */
export function stripFabricatedAttribution(
  tutorText: string,
  learnerMessage: string,
): AttributionResult {
  if (typeof tutorText !== 'string' || typeof learnerMessage !== 'string') {
    return { text: tutorText, removed: null }
  }
  if (!ATTRIBUTION_FRAME_RE.test(tutorText)) return { text: tutorText, removed: null }

  const learnerStems = new Set(contentWords(learnerMessage).map(stem))

  const sentences = tutorText.split(/(?<=[.!?])(\s+)/)
  let removed: string | null = null
  const rebuilt = sentences.map((chunk) => {
    if (removed !== null) return chunk
    if (!ATTRIBUTION_FRAME_RE.test(chunk)) return chunk
    const m = CAUSAL_CLAUSE_RE.exec(chunk)
    if (!m) return chunk

    const claimWords = contentWords(m[2]).map(stem)
    // Too short to judge — a two-word clause could be a fair paraphrase.
    if (claimWords.length < 2) return chunk
    // SUPPORTED if the learner used ANY of the clause's content words. A
    // single shared content word is enough to make this a paraphrase rather
    // than an invention, and the cost of being wrong here is deleting a
    // learner's actual reasoning — much worse than leaving one through.
    if (claimWords.some((w) => learnerStems.has(w))) return chunk

    const stripped = chunk.slice(0, m.index).trimEnd()
    // Never leave a fragment: the sentence must still stand on its own.
    if (contentWords(stripped).length < 2) return chunk
    removed = m[0].trim()
    return /[.!?]$/.test(stripped) ? stripped : `${stripped}.`
  }).join('')

  if (removed === null) return { text: tutorText, removed: null }
  return { text: rebuilt.replace(/\s+\n/g, '\n').trim(), removed }
}

/**
 * NOT SOLVED HERE, and recorded so the next session does not mistake this for
 * a fix to the whole problem.
 *
 * The MIRROR ITSELF — "So you're saying <restatement>. Is that right?" as an
 * entire turn — remains. In the measured session it consumed two of the first
 * three turns, and a learner who had answered correctly with correct reasoning
 * was not told they were right until turn SIX, after demanding a verdict twice.
 *
 * Every deterministic lever examined was lexical and the failure is semantic:
 *   · the anti-repetition ledger is a PROMPT block ("DO NOT REPEAT
 *     (mandatory)") and the model ignored it;
 *   · the re-asked question was a reworded paraphrase, not a string repeat, so
 *     no ledger match would have caught it;
 *   · the filler-turn repair requires the turn to contain no "?" — every mirror
 *     ends in one — and its own history records real damage from over-firing;
 *   · there is no server-side ground truth for a free-response answer, so no
 *     verdict can be synthesised without inventing one.
 *
 * Closing it needs a mechanism this codebase does not have yet, not a wider
 * regex.
 */

// ── THE MIRROR: THE OTHER TAIL OF THE SAME MEASUREMENT ──────────────────────
//
// `stripFabricatedAttribution` above catches an attribution whose reasoning
// the learner NEVER gave — the LOW-overlap tail. This catches the HIGH-overlap
// tail: an attribution made of nothing BUT the learner's own words, ending in
// a request to confirm it, as the entire turn.
//
// ── FOUR VERBATIM INSTANCES, THREE LESSONS, ONE DAY ─────────────────────────
// All 2026-09-01, real account, studied as a learner:
//
//   friction r1 T1   learner: "harder"
//     "So you're saying the book is harder to slide when you press it down
//      because the normal force increases. Is that right?"
//
//   friction r1 T3   learner gave the answer AND the reason
//     "You're thinking the normal force would be smaller when you lift the
//      book because your hand isn't pushing on it anymore. Is that right?"
//
//   friction r3 T4   learner: "like i said, 10 kg times 10 = 100 N…"
//     "So you're saying the normal force is 100 N because the book's weight
//      (10 kg × 10 m/s²) equals 100 N, and on a flat table the normal force
//      balances that weight—did I get that right?"
//
//   damped T1        learner: "it slows down because of air and friction…"
//     "So you're saying the swing slows because of air resistance and
//      friction, and its swings get smaller each time—am I right?"
//
// COST, MEASURED: in friction r1 the learner answered correctly with correct
// reasoning at T3 and was not told they were right until T6, after demanding a
// verdict twice. The turn teaches nothing, asks nothing new, and hands the
// learner back their own sentence to ratify.
//
// ── WHAT THIS DOES, AND THE REPAIR IT DELIBERATELY DOES NOT ATTEMPT ─────────
// It DETECTS and it DIRECTS the next turn. It does not rewrite the mirror,
// because there is nothing honest to rewrite it into: the mirror is the whole
// turn, so stripping it leaves an empty message, and composing a verdict would
// mean inventing one — for a free-response answer the server has no ground
// truth for. Regenerating is not available either: one model call per turn is
// a standing rule (Permanent Rule 9).
//
// So the deterministic half is the NEXT turn, using the same conditional
// one-line directive shape `buildProseMcqReplyDirective` already establishes.
// A prompt lever has been measured ignored in this codebase before, and this
// one is no different in kind — which is why the detector is pure and logged:
// the rate is now measurable, and a future session can act on real numbers
// instead of four transcripts.

/** "Is that right?", "am I right?", "did I get that right?", "correct?" */
const CONFIRMATION_REQUEST_RE =
  /(?:is\s+that\s+(?:right|correct)|am\s+i\s+right|did\s+i\s+(?:get|understand)\s+(?:that|it|you)\s+right|is\s+that\s+what\s+you\s+(?:meant|mean)|have\s+i\s+got\s+that\s+right)\s*\??\s*$/i

/** Words a mirror adds that are not the learner's and not content. */
const MIRROR_FILLER = new Set(['saying', 'thinking', 'think', 'right', 'correct', 'meant', 'mean', 'got'])

export interface MirrorResult {
  isMirror: boolean
  /** Share of the turn's content words that came from the learner. */
  overlap: number
}

/**
 * Is this turn a restatement of the learner's own answer, ending in a request
 * to confirm it, and nothing else?
 *
 * Three conditions, all required — the same restraint as the fabrication half:
 *   1. an ATTRIBUTION FRAME (the tutor reporting the learner's words back);
 *   2. the turn ENDS in a request to confirm;
 *   3. almost every content word is the learner's — nothing new was added.
 *
 * Condition 3 is what separates a mirror from a legitimate paraphrase-then-
 * teach turn: a tutor who restates and then adds something has added content
 * words the learner never used, and the overlap falls.
 */
export function isMirrorTurn(tutorText: string, learnerMessage: string): MirrorResult {
  const miss = { isMirror: false, overlap: 0 }
  if (typeof tutorText !== 'string' || typeof learnerMessage !== 'string') return miss
  const text = tutorText.trim()
  if (!text) return miss
  if (!ATTRIBUTION_FRAME_RE.test(text)) return miss
  if (!CONFIRMATION_REQUEST_RE.test(text)) return miss

  const learnerStems = new Set(contentWords(learnerMessage).map(stem))
  const own = contentWords(text).map(stem).filter((w) => !MIRROR_FILLER.has(w))
  const shared = own.filter((w) => learnerStems.has(w)).length
  const overlap = own.length > 0 ? shared / own.length : 0

  // OVERLAP IS REPORTED, NOT GATED — and measuring is what settled that.
  // Calibrated against the four real mirrors and six controls, the overlap
  // ranged 0.00 to 0.79 ACROSS THE MIRRORS: r1 T1 scores 0.00 because the
  // learner's whole answer was the single word "harder", so every other word
  // in the restatement is necessarily the tutor's. A 0.6 gate rejected half
  // the real instances.
  //
  // The work is done by conditions 1 and 2, and the END ANCHOR on the
  // confirmation request is what carries the specificity: every control that
  // restates and then TEACHES puts the confirm mid-turn, so it never reaches
  // here. Condition 3 is therefore brevity — a turn that restates and then
  // teaches has more to say than two sentences.
  const sentences = text.split(/(?<=[.!?])\s+/).filter((x) => x.trim() !== '')
  if (sentences.length > 2) return { isMirror: false, overlap }
  return { isMirror: true, overlap }
}

/**
 * The one-line directive for the turn AFTER a mirror. Empty when not needed,
 * so it costs nothing on the ordinary path.
 */
export function buildMirrorReplyDirective(active: boolean): string {
  if (!active) return ''
  return (
    '\n\nYOU ALREADY RESTATED THEIR ANSWER. Your previous turn repeated the ' +
    "learner's own words back to them and asked them to confirm it, which they " +
    'have now done. Do NOT restate it again, and do NOT ask them to confirm ' +
    'anything. Say plainly whether the answer is right or wrong, in your first ' +
    'sentence, and then teach the next thing. If you genuinely cannot tell ' +
    'whether it is right, say that instead — but do not ask them to tell you.'
  )
}


/**
 * A MIRROR THAT FOLLOWS A GRADED ANSWER CAN BE REPAIRED — WITH GROUND TRUTH.
 *
 * route.ts records, correctly, why the mirror was detection-only: "composing a
 * verdict would mean inventing one for a FREE-RESPONSE answer the server has
 * no ground truth for." That reasoning is exact, and it is also SCOPED — it
 * does not hold when the turn being mirrored was an MCQ the server graded
 * against an authored key.
 *
 * MEASURED live (phys.mech.friction, 2026-09-01, disposable account, deployed
 * app), on a session parked mid-struggle. The learner picked a wrong option
 * and the whole reply was:
 *
 *   learner: "40 N — friction always equals μ_s × N"
 *   tutor:   "So you're saying the friction force is 40 N. Is that right?"
 *
 *   isMirrorTurn -> true, overlap 0.33
 *   [mcq-grade]  -> correct: false, and the authored key was in hand
 *
 * The learner gave a WRONG answer and was asked to confirm it. The server knew
 * it was wrong and knew the right one, and said neither.
 *
 * WHAT THIS DOES AND DOES NOT INVENT. It states the verdict the server already
 * computed and, on a wrong answer, the option text it already holds — the same
 * sentence `withheldContinuation` builds elsewhere, through the same
 * `endStopped` helper so the punctuation cannot drift between them. With NO
 * grade it returns the text untouched, which is the free-response case the
 * route's note describes and where its conclusion still stands.
 *
 * It replaces the turn rather than prefixing it, deliberately: a mirror IS the
 * whole turn (the detector requires <= 2 sentences ending on a confirmation
 * request), so there is no teaching to preserve — that is what made it
 * unrepairable in place before ground truth was available.
 */
export interface MirrorVerdictInput {
  /** The outgoing turn, after other repairs. */
  text: string
  /** The learner message this turn is replying to. */
  learnerMessage: string
  /** The server's own grade for that message, when it graded one. */
  graded?: { correct: boolean | null; correctOptionText?: string | null } | null
}

export interface MirrorVerdictResult {
  text: string
  repaired: boolean
  reason: 'not-a-mirror' | 'no-server-grade' | 'confirmed-correct' | 'revealed-answer'
}

export function repairMirrorWithVerdict(input: MirrorVerdictInput): MirrorVerdictResult {
  const text = typeof input.text === 'string' ? input.text : ''
  if (!isMirrorTurn(text, input.learnerMessage ?? '').isMirror) {
    return { text, repaired: false, reason: 'not-a-mirror' }
  }
  const correct = input.graded?.correct
  if (correct !== true && correct !== false) {
    // The documented free-response case: no ground truth, no honest repair.
    return { text, repaired: false, reason: 'no-server-grade' }
  }
  if (correct) {
    return {
      text: "That's right.",
      repaired: true,
      reason: 'confirmed-correct',
    }
  }
  const key = typeof input.graded?.correctOptionText === 'string'
    ? input.graded.correctOptionText.trim()
    : ''
  // A key that is itself a question is not revealed, exactly as the gate's
  // own reveal refuses it.
  const revealable = key.length > 0 && !key.includes('?')
  return {
    text: revealable
      ? `Not quite — the answer was: ${endStopped(key)}`
      : 'Not quite.',
    repaired: true,
    reason: 'revealed-answer',
  }
}

// ── THE CONFIRM-BACK, WHEREVER IT SITS (2026-09-28) ─────────────────────────
//
// `isMirrorTurn` only recognises a WHOLE-turn mirror of at most two sentences
// that ENDS on the confirmation request. Physics Unit-1 certification (pass 1,
// production, disposable accounts) measured the shapes it cannot see:
//   "That's right. You said that 0.00420 has three significant figures … Is
//    that right?"                       (3 sentences — the server's prefix)
//   "That's right. So you're saying … Is that right? When we talk about
//    acceleration …"                    (teaching follows the request)
//   learner "continue" -> "So you'd like to keep moving forward with the
//    lesson—have I got that right? Let me know if that's correct."
//   learner "½ M R²" -> "So you selected option A, ½ M R², as the moment of
//    inertia … Is that right?"   (unit 2, phys.mech.moment-of-inertia)
// NO_MIRROR_CLAUSE already forbids asking the learner to confirm the tutor's
// paraphrase. This removes the request sentence, and the attribution sentence
// that feeds it, wherever they sit — and keeps everything that teaches.

const CONFIRM_REQUEST_ANY_RE =
  /(?:is\s+that\s+(?:right|correct)|am\s+i\s+right|did\s+i\s+(?:get|understand)\s+(?:that|it|you|this)\s+(?:right|correctly)|is\s+that\s+what\s+you\s+(?:meant|mean)|does\s+that\s+sound\s+(?:right|correct|accurate)(?:\s+to\s+you)?|have\s+i\s+got\s+that\s+right|have\s+i\s+understood\s+(?:you|that|this|it)\s+(?:correctly|right)|do\s+i\s+have\s+that\s+right|,\s*(?:right|correct)\s*\?|is\s+that\s+an?\s+(?:accurate|fair|correct)\s+(?:summary|description|reading)\b[^?]*\?|does\s+that\s+(?:sound\s+right|capture\s+(?:it|what\s+you\s+mean))\b[^?]*\?)\s*[?.!]*\s*$/i
const LET_ME_KNOW_RE =
  /^(?:(?:could|can|would|will)\s+you\s+)?(?:please\s+)?(?:let\s+me\s+know|tell\s+me)\s+if\s+(?:(?:that(?:'|’)?s|that\s+is|this\s+is|i(?:'|’)?ve\s+got\s+(?:it|that))\s+(?:right|correct|what\s+you\s+meant)|(?:that|this|it)\s+(?:matches|captures|fits)\s+(?:what\s+you\s+(?:meant|mean|understand|understood|think|were\s+(?:thinking|asking))|your\s+(?:thinking|question|understanding)))\b/i
const FRAME_START_RE =
  /^(?:just\s+to\s+(?:be\s+sure|check|confirm)\W+)?i\s+think\s+you\b|^just\s+to\s+(?:be\s+sure|check|confirm)\b|^so\s+you\b|^it\s+sounds\s+like\b|^(?:(?:ok(?:ay)?|great|got\s+it|alright)[,!]?\s+)?(?:so\s+)?(?:you(?:'|’)?re\s+saying|you\s+are\s+saying|you(?:'|’)?re\s+thinking|you\s+said|you\s+think|you\s+(?:selected|chose|picked|answered|went\s+with|opted\s+for)|you(?:'|’)?re\s+indicating|you\s+are\s+indicating|i\s+hear\s+(?:that\s+)?you(?:'|’)?re|i\s+hear\s+you\s+(?:saying|say)|i\s+take\s+it\s+you|it\s+sounds\s+like\s+you|you(?:'|’)?d\s+like\s+(?:me\s+)?to|you\s+would\s+like\s+(?:me\s+)?to|you\s+want\s+(?:me\s+)?to|if\s+i\s+understand\s+you|you(?:'ve|\s+have)?\s+(?:understood|understand|followed|grasped|learned|finished|spotted|noticed|identified|realized|realised|figured|picked|seen|got|gotten|caught|worked)|you(?:'re|\s+are)\s+ready)\b/i

const flatApos = (s: string) => s.replace(/[’ʼ]/g, "'")

// More tutor paraphrase openers ("So I take it that …", "It seems …", "If I understand correctly …"; live batch 13, biology, "So I take it that the earlier
// explanation clicked for you—have I got that right?" reached a learner whole) and the first-person check requests, which are only ever the tutor
// checking ITSELF against the learner ("have I got that right?") and so need no paraphrase frame — an authored quiz stem never says them.
const FRAME_EXTRA_RE = /^(?:so\s+)?(?:i(?:'m|\s+am)\s+(?:hearing|gathering|understanding|getting)\b|i\s+(?:take|gather)\s+it\b|i\s+(?:understand|hear)\s+(?:that\s+)?you\b|if\s+i\s+(?:understand|hear)\b|it\s+(?:seems|looks|appears)\b)/i
const FIRST_PERSON_CHECK_RE = /\b(?:have\s+i\s+(?:got|understood|gotten)\b|did\s+i\s+(?:get|understand)\b|am\s+i\s+(?:right|correct)\b|do\s+i\s+have\s+(?:that|it|this)\s+right\b)/i
const isFrame = (s: string) => FRAME_START_RE.test(s) || FRAME_EXTRA_RE.test(s)
/** A framed paraphrase that ends in a tag question ("…, correct?", "… — right?"). */
/** A framed paraphrase that IS the question ("So you understand X and would like me to move on?"; live loop batch 16, chemistry). */
const FRAMED_QUESTION_RE = /\b(?:understand|understood|followed|got\s+it|clicked|makes?\s+sense|ready|would\s+like\s+me\s+to|want\s+me\s+to|move\s+on|continue)\b[^?]*\?\s*$/i
/** "Are you ready for the next part?" right after a framed progress report (live loop batch 17, physics), or as the whole reply: a check on the learner, not teaching. */
const READY_CHECK_RE = /^(?:are\s+you\s+ready|shall\s+we|ready\s+(?:to|for)|would\s+you\s+like\s+(?:me\s+)?to|do\s+you\s+want\s+(?:me\s+)?to|want\s+me\s+to)\b[^?]*\?\s*$/i
const TAG_CHECK_RE = /(?:,|—|–|-)\s*(?:correct|right|yes|true)\s*\?\s*$/i

/**
 * Remove confirm-back requests and the paraphrase that feeds them. Returns the
 * text unchanged when there is none. May return '' when the turn was nothing
 * but a confirm-back — the caller supplies the fallback.
 */
export function stripConfirmBack(text: string): { text: string; stripped: boolean } {
  const t = typeof text === 'string' ? text : ''
  if (!t.trim()) return { text: t, stripped: false }
  const paragraphs = t.split(/\n{2,}/)
  let stripped = false
  const out = paragraphs.map((para) => {
    const sentences = para.split(/(?<=[.!?])\s+/)
    // A request is a confirm-BACK only in paraphrase context: the sentence is
    // itself the paraphrase, or follows one, or follows a dropped request. An
    // authored quiz stem that ends "… Is that right?" has no such frame and
    // is left alone — it is a question TO the learner, not a check on them.
    const drop: boolean[] = sentences.map(() => false)
    for (let i = 0; i < sentences.length; i++) {
      const f = flatApos(sentences[i].trim())
      const readyCheck = READY_CHECK_RE.test(f) && (sentences.length === 1 || (i > 0 && isFrame(flatApos(sentences[i - 1].trim()))))
      if (!(CONFIRM_REQUEST_ANY_RE.test(f) || LET_ME_KNOW_RE.test(f) || readyCheck || (isFrame(f) && (TAG_CHECK_RE.test(f) || FRAMED_QUESTION_RE.test(f))))) continue
      // "Let me know if that matches what you meant." is a request to confirm on its own: it needs no paraphrase before it.
      const selfFramed = isFrame(f) || LET_ME_KNOW_RE.test(f) || FIRST_PERSON_CHECK_RE.test(f) || readyCheck
      const prevFramed = i > 0 && isFrame(flatApos(sentences[i - 1].trim()))
      const prevDropped = i > 0 && drop[i - 1]
      if (!(selfFramed || prevFramed || prevDropped)) continue
      drop[i] = true
      if (prevFramed) drop[i - 1] = true
    }
    // A bare restatement opening the reply ("So you understood the previous example about ...") with no request after it: the tutor
    // reporting the learner's progress back instead of teaching (live 2026-10-19, "please continue"). Dropped when teaching follows.
    if (sentences.length > 1 && /^so\s+(?:you\s+(?:understood|understand|followed|got|have)|i\s+take\s+it)\b/i.test(flatApos(sentences[0].trim())) && !drop[0]) drop[0] = true
    // The same restatement as the WHOLE reply is a stub: nothing is taught, so the caller regenerates ("So I take it …" and "So you understand/understood/followed/got …"; since an emptied reply is regenerated rather than replaced by the KG intro line, a lone progress report is a stub).
    if (sentences.length === 1 && /^so\s+(?:i\s+take\s+it|you\s+(?:understood|understand|followed|got))\b/i.test(flatApos(sentences[0].trim())) && !drop[0]) drop[0] = true
    // "I'm glad the lever example clicked for you." as the whole reply: acknowledgement, nothing taught (live batch 26, physics) — the caller regenerates.
    if (sentences.length === 1 && /^(?:great[,!]?\s+)?(?:i(?:'m|\s+am)\s+glad|glad\s+(?:to\s+hear|that))\b/i.test(flatApos(sentences[0].trim())) && !drop[0]) drop[0] = true
    if (!drop.some(Boolean)) return para
    stripped = true
    return keepSentences(para, sentences, (_, i) => !drop[i])
  })
  if (!stripped) return { text: t, stripped: false }
  return { text: out.filter((p) => p.trim().length > 0).join('\n\n').trim(), stripped: true }
}

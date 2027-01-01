/**
 * DETERMINISTIC GATE-ASSESSMENT LEAD-IN — Phase 2 of LLM dependency reduction.
 *
 * ── WHAT THIS REPLACES, AND WHAT IT DOES NOT ────────────────────────────────
 * At a mastery gate the server ALREADY owns the assessment: `findBestProbe`
 * selects a reviewed authored probe, `probeToMcq` converts it (refusing
 * anything not unambiguously gradeable), the choices and `correctIndex` are
 * the authored key, and `gradeMcqAnswer` grades against that key. The model's
 * entire remaining job is stated in `buildGateAssessmentBlock`: "Your job this
 * turn is the LEAD-IN ONLY: one or two sentences."
 *
 * So this module writes those one or two sentences, and NOTHING else changes:
 * same probe, same question, same choices, same order, same correctIndex, same
 * grading path, same evidence, same ladder transition. The MCQ payload is
 * already assembled by the caller before this is reached — this only supplies
 * the sentence above it.
 *
 * ── WHY IT REFUSES MORE OFTEN THAN THE GATE ITSELF FIRES ────────────────────
 * A gate turn is not always ONLY a lead-in, and rendering it as though it were
 * would silently drop teaching the learner is owed. Three refusals, each for a
 * defect that would otherwise reach a learner:
 *
 *   1. AN ANSWER IS WAITING TO BE REACTED TO. CHECK and PRACTICE are exactly
 *      the phases where the learner has usually just answered something. The
 *      LLM turn reacts to that answer and THEN leads in. A lead-in alone would
 *      drop the reaction — the learner answers, and the tutor acts as if they
 *      had not. Composing a reaction is a different and much riskier piece of
 *      work; it is deliberately not attempted here.
 *
 *   2. A FIGURE IS ON SCREEN. When a figure is attached this turn, the visual
 *      contract governs how the tutor's words relate to it. Text that never
 *      mentions a diagram the learner can plainly see is worse than no
 *      diagram, so the figure keeps the model.
 *
 *   3. THE LEARNER ASKED FOR SOMETHING. Measured live on
 *      chem.found.pure-substances, a concept with no visual binding, twice in
 *      one seven-turn beginner journey:
 *
 *          learner  "can you show me a picture?"
 *          tutor    "A question about Pure Substances and Mixtures now — read
 *                    it carefully first."      [a graded question, no figure]
 *
 *      The request was not declined. It was DISCARDED: a rendered lead-in
 *      means the provider is never called, so nothing in the turn ever saw
 *      what the learner typed. The two refusals above model "is teaching
 *      owed?" as exactly two things — a pending answer and an attached figure
 *      — and a direct request from the learner is a third.
 *
 *      This is not visual-specific and the fix deliberately is not either: on
 *      a gate turn, "what does that word mean?" was being overwritten by the
 *      same mechanism. The signal consumed is the one the route already
 *      computes for this exact purpose, `detectLearnerRequest` — whose own
 *      docblock records the previous, closely related defect of a picture
 *      request being silenced. No new detector, no widened pattern list.
 *
 *      NOTE WHAT THIS DOES NOT DO. The gate still fires, the same authored
 *      probe is still selected and still attached, and grading is untouched:
 *      `buildGateAssessmentBlock` is added to the prompt either way. Only the
 *      SENTENCE above the question returns to the model, so it can answer the
 *      learner and then lead in. A request does not outrank teaching; it stops
 *      being thrown away.
 *
 *   4. THE LESSON IS NOT IN ENGLISH. These templates are English. The tutor
 *      teaches in en/hi/ru, and a Hindi learner must not receive an English
 *      sentence stapled to an authored question. Translating them is authoring
 *      work with a review requirement, not a string table, so a non-English
 *      lesson keeps the model.
 *
 * Refusal returns null and the caller falls back to the existing LLM path
 * unchanged. An assessment is never silently degraded.
 *
 * ── ON REPETITION ───────────────────────────────────────────────────────────
 * The instruction to avoid robotic repetition is why the templates are keyed
 * to the CONCEPT rather than being interchangeable filler: the server knows
 * the concept's real title, so the sentence can name what is being checked
 * instead of saying "here is a question". Rotation is derived from the
 * question text itself, so two consecutive gates in one lesson cannot draw the
 * same frame, and the same probe always renders identically (a re-read of the
 * transcript must not change).
 */

/**
 * Lead-in frames. Each is a complete one-or-two-sentence bridge that works
 * WITHOUT knowing the learner's previous answer — which is the whole premise
 * of the pre-answer gate turn.
 *
 * They deliberately do not praise, do not claim the learner has understood
 * anything, and do not restate the question: the question renders as tappable
 * buttons directly beneath, and repeating it reads as a stutter.
 */
const FRAMES_WITH_CONCEPT: ReadonlyArray<(concept: string) => string> = [
  (c) => `Let's check one thing about ${c} before we go further.`,
  (c) => `Here's a question on ${c} — take your time with it.`,
  (c) => `Quick check on ${c}. Think it through before you choose.`,
  (c) => `One to try, on ${c}. There's no rush.`,
  (c) => `Let's see how ${c} is sitting. Pick the one you think is right.`,
  (c) => `A question about ${c} now — read it carefully first.`,
]

/**
 * Used only when the concept has no usable title. Still never hollow: it says
 * what is about to happen and gives the learner permission to take time.
 */
const FRAMES_WITHOUT_CONCEPT: ReadonlyArray<string> = [
  'Let\'s check this one before we go further.',
  'Here\'s a question — take your time with it.',
  'Quick check. Think it through before you choose.',
  'One to try. There\'s no rush.',
]

/**
 * Stable, well-distributed index from the question text. Same probe → same
 * frame forever (a reloaded transcript must read identically), different
 * probes → different frames, which is what stops two consecutive gates in a
 * lesson from opening the same way.
 */
function frameIndex(question: string, modulo: number): number {
  let h = 0
  for (let i = 0; i < question.length; i++) h = (h * 31 + question.charCodeAt(i)) | 0
  return Math.abs(h) % modulo
}

export interface GateLeadInInput {
  /** The question the server already selected. Used for rotation only. */
  question: string
  /** Human-readable concept title, when the KG has one. */
  conceptTitle: string | null
  /** The learner's teaching language. Anything but 'en' refuses. */
  teachingLanguage: string
  /** True when this turn is reacting to an answer the learner just gave. */
  hasPendingAnswerToReactTo: boolean
  /** True when a figure is attached to this turn. */
  hasAttachedFigure: boolean
  /**
   * True when the learner's message THIS turn was an explicit request —
   * a diagram, a real-life example, or "explain it differently".
   *
   * The caller passes `detectLearnerRequest(message) !== null`; that function
   * is already computed earlier in the same turn for the teaching-action
   * dispatch, so this consumes an existing decision rather than re-deciding
   * it. See refusal 3 above for the measured failure.
   */
  learnerMadeARequest: boolean
}

/**
 * The deterministic lead-in, or null when the model should keep this turn.
 *
 * Null is a normal, expected outcome — see the three refusals above. The
 * caller must treat null as "use the existing LLM path", never as "send an
 * empty turn".
 */
export function renderGateLeadIn(input: GateLeadInInput): string | null {
  if (input.hasPendingAnswerToReactTo) return null
  if (input.hasAttachedFigure) return null
  // The learner asked for something. Answering it is the model's, and a
  // rendered lead-in would mean nothing in this turn ever read the request.
  if (input.learnerMadeARequest) return null
  if (input.teachingLanguage !== 'en') return null

  const question = typeof input.question === 'string' ? input.question.trim() : ''
  if (question.length === 0) return null

  const title = typeof input.conceptTitle === 'string' ? input.conceptTitle.trim() : ''
  // A title is only useful if it reads as a phrase in a sentence. An id-looking
  // or absurdly long string would produce "Let's check one thing about
  // phys.mech.newtons-first-law", which is worse than the neutral frame.
  const usableTitle = title.length > 0 && title.length <= 60 && !title.includes('.')
    ? title
    : null

  if (usableTitle) {
    const i = frameIndex(question, FRAMES_WITH_CONCEPT.length)
    return FRAMES_WITH_CONCEPT[i](usableTitle)
  }
  const i = frameIndex(question, FRAMES_WITHOUT_CONCEPT.length)
  return FRAMES_WITHOUT_CONCEPT[i]
}

/** "now", "next", "let's", "you'll" … — the sentence points at what comes next. */
const POINTS_FORWARD = /\b(?:now|next|let'?s|let me|you'?ll|below|beneath|coming up|time to|follows|following|upcoming|here'?s|here is)\b/i
/** A short send-off after the announcement. */
const READY_FILLER = /^(?:take a (?:look|moment)|give it a (?:try|go|shot)|have a (?:look|go)|take your time|good luck|ready)\b[^.!?]{0,60}[.!]+$/i
/** … and what comes next is an assessment. */
const ANNOUNCES_ASSESSMENT =
  /\b(?:question|check|quiz|test(?:s|ed|ing)?|try|problem|exercise|see (?:if|whether|how well)|your turn|put (?:it|this) to)\b/i

/**
 * Replace a closing sentence that announces the attached question.
 *
 * The model never sees the gate-selected question (owner decision, G2,
 * 2026-09-24, see buildGateAssessmentBlock), so a lead-in that says what the
 * question checks is a guess. MEASURED live (2026-10-02, chemistry): "Now
 * you'll see a short question that checks whether this multiplication rule
 * has landed." above a card on trailing zeros. Only the reply's last sentence
 * is considered, and only one that both points forward and announces an
 * assessment. It becomes the neutral frame the deterministic lead-in uses for
 * the same question, which names no topic.
 */
export function neutraliseBlindLeadIn(text: string, question: string): string {
  if (typeof text !== 'string' || !text.trim()) return text
  const body = text.trimEnd()
  // A closing quote or bracket belongs to the sentence before it: `… “on the same page.” Now I'll ask …` lost its ” and the space
  // (live batch, 2027-01-01, eng.vocab.idioms).
  const sentences = body.match(/[^.!?]+(?:[.!?]+["'\u201d\u2019)\]*_]*|$)/g)
  if (!sentences || sentences.length === 0) return text
  // "… a question that lets you apply the update we just saw. Take a look and give it a try." — the filler after the announcement goes
  // with it, or the guess about the topic stays (live batch, 2027-01-01: the card was about something else).
  let from = sentences.length - 1
  while (from > 0 && READY_FILLER.test(sentences[from].trim())) from--
  const last = sentences.slice(from).join('')
  const lastTrimmed = last.trim()
  if (lastTrimmed.includes('?') || lastTrimmed.length > 260) return text
  // Models write "let’s" (U+2019) as often as "let's"; read both the same.
  const plain = lastTrimmed.replace(/[\u2018\u2019]/g, "'")
  if (!POINTS_FORWARD.test(plain) || !ANNOUNCES_ASSESSMENT.test(plain)) return text
  const frame = neutralLeadInFor(question)
  const head = body.slice(0, body.length - last.length)
  const lead = last.slice(0, last.length - last.trimStart().length)
  return head + (lead || (head ? ' ' : '')) + frame
}

/** The neutral, topic-free bridge for a question: same question → same frame. */
export function neutralLeadInFor(question: string): string {
  return FRAMES_WITHOUT_CONCEPT[frameIndex(question ?? '', FRAMES_WITHOUT_CONCEPT.length)]
}

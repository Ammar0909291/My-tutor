/**
 * Visual continuity — the active visualization session.
 *
 * THE BUG THIS EXISTS TO KILL (observed in production):
 *
 *   Tutor:   "What tells us the magnitude?"          [vector figure on screen]
 *   Student: "The starting point."
 *   → the visual switched from the 3D Vector visualization to Geometry Shapes.
 *
 * The student was ANSWERING A QUESTION ABOUT VECTORS. They were not requesting
 * a lesson on points. But per-turn concept resolution re-ran on their reply,
 * matched the KG title "Point", and swapped the figure mid-explanation — while
 * the tutor was still correcting a misconception about the vector.
 *
 * A visualization is not a per-turn output. It is a STANDING TEACHING SURFACE
 * that persists across turns until the topic genuinely changes. This module
 * holds that surface steady.
 *
 * THE CONTINUITY LAW: once a visualization is active, it stays until the
 * learner EXPLICITLY asks for something else, EXPLICITLY asks to go back, or
 * the lesson itself changes underneath it. An incidental concept mention inside
 * an answer, a follow-up question, or a correction NEVER switches the figure.
 *
 * Pure data + pure predicates. No LLM, no I/O.
 */

import type { Representation, RendererKind } from './types'

/** The standing visualization surface, persisted in contextSnapshot. */
export interface VisualSession {
  /** The concept the on-screen figure depicts. */
  conceptId: string
  /** Its teaching-language representation. */
  representation: Representation
  /** Which renderer is drawing it. */
  renderer: RendererKind
  /**
   * The lesson concept to return to once an excursion finishes, or null when
   * the active visual IS the lesson's own concept (no excursion in progress).
   */
  returnToConceptId: string | null
  /** Turns this figure has been continuously on screen (safety valve). */
  turns: number
  /**
   * The topic's own words, for a figure of something the curriculum does not
   * contain.
   *
   * A KG figure is restored by RE-DERIVING it: `resolveVisual` is deterministic,
   * so the concept id alone is enough and the payload never needs storing. A
   * runtime topic has no curriculum entry to re-derive from, and its id is a
   * hash of its title — which cannot be turned back into words. Without this,
   * a generated figure survived every follow-up turn and then vanished on
   * refresh, mid-explanation, with the tutor still talking about it.
   *
   * Present ONLY for runtime topics. It is not trusted on sight: the id is
   * re-derived from this title and must match, so a hand-edited snapshot cannot
   * attach an arbitrary description to a cached figure.
   */
  topic?: { title: string; description: string }
}

/**
 * Hard ceiling on a single excursion. Not a teaching rule — a safety valve, so
 * a missed return signal can never strand a learner on the wrong figure for a
 * whole session. Read by BOTH consumers of a detour: the visual session here
 * and the teaching excursion (`excursion.ts`), which are two views of the same
 * detour and are bounded together on purpose.
 *
 * ── R2 · 40 -> 6 (2026-09-02) ───────────────────────────────────────────────
 * 40 is longer than most whole lessons, so in both deadlocks measured on
 * 2026-09-02 the valve sat ~35 turns away and played no part. While a detour
 * runs, `notExcursion:false` blocks every authored probe and
 * `turnCountsForLesson` freezes the lesson ladder — so the ceiling is also the
 * worst case for any defect in this seam, INCLUDING ones not yet found. That
 * is the whole value of lowering it: it classifies nothing and diagnoses
 * nothing, it just caps the blast radius.
 *
 * Why 6 and not lower: below ~4 this would start truncating ordinary
 * two-or-three-turn clarifications, and the longest legitimate detour observed
 * was 5 turns (phys.mech.newtons-second-law). 6 leaves one turn of headroom.
 * Why 6 and not higher: the cost of closing early is small and recoverable —
 * the excursion closes by RETURNING TO THE LESSON, its anchor throughout, and
 * the learner re-opens a fresh detour by asking again.
 * One constant, no behavioural coupling beyond the two readers named above,
 * instantly revertible.
 */
export const MAX_EXCURSION_TURNS = 6

// ── request detection ────────────────────────────────────────────────────────
// A concept only takes over the screen when the learner ASKS for it. These
// patterns are the difference between "teach me vectors" (a request) and
// "the starting point" (an answer). Deterministic, no scoring, no model.

// PHASE 5 (Case G, item 2): "I need to learn X first" named a topic exactly
// like "I want to learn X" does — same modal request, different auxiliary —
// but only the "want" form was in this set, so an explicit prerequisite
// request phrased with "need" matched nothing here (or in
// isExplicitTopicRequest, which is this same regex) and could not open an
// excursion. Added as a synonym of the existing "want to learn" alternative,
// not a new clause shape — same measured-extension discipline the
// QUESTION_FORM_RE comment below documents for this file.
const TOPIC_REQUEST_RE =
  /\b(teach|show|explain|describe|demonstrate|illustrate|draw|visuali[sz]e|what\s+(?:is|are|was|were)|what'?s|tell\s+me\s+about|help\s+me\s+(?:with|understand)|move\s+on\s+to|switch\s+to|change\s+to|let'?s\s+(?:do|try|learn|study)|now\s+(?:do|teach|explain)|i\s+(?:want|need)\s+to\s+learn|can\s+you\s+(?:teach|show|explain))\b/i

/**
 * QUESTION FORMS — weaker than a request to be taught, and deliberately kept
 * separate from it.
 *
 * A 40-topic production run showed six ordinary phrasings were invisible to
 * TOPIC_REQUEST_RE: "What happens during electrolysis?", "Why does light bend
 * when it enters water?", "How does a catalyst work?", "What causes friction?"
 * and friends. Every guard built on "did the learner name a topic" was
 * therefore skipped for them — including the one that stops the LESSON's
 * figure being served for somebody else's topic.
 *
 * WHY THEY ARE NOT SIMPLY ADDED TO THE LIST ABOVE. Measured: doing that broke
 * `visualSessionRestore` — "why does temperature change it?", a follow-up
 * ABOUT the viscosity figure on screen, became a topic request and released
 * the figure the learner was reading. The strong forms mean "teach me
 * something"; these mean "I have a question", and a question is very often
 * about what is already in front of them.
 *
 * So: these NEVER move the teaching target and NEVER evict a figure. They are
 * consulted only where the question is whether a NEW figure may claim to be
 * what the learner asked about.
 *
 * Each requires something to follow the verb, so "Why?", "Why is that?",
 * "How come?" and "why not?" stay out; and each matches as a LOOKAHEAD past
 * the verb, so the topic's own first word is never consumed.
 */
const QUESTION_FORM_RE =
  /\b(?:what\s+happens\s+(?:to|during|when|if|in|after)\s+|what\s+causes\s+|why\s+(?:does|do|did|is|are|was|were)\s+(?!(?:that|this|it|there|they|he|she|we|you)\b)|how\s+(?:does|do|did)\s+(?!(?:that|this|it|they|we|you)\b))/i

/**
 * Did the learner ask a QUESTION ABOUT a topic, in the weaker sense above?
 * True for the strong request forms too, so callers get one answer.
 */
export function isTopicQuestion(message: string): boolean {
  return TOPIC_REQUEST_RE.test(message ?? '') || QUESTION_FORM_RE.test(message ?? '')
}

/** The question phrase and where it ends — the weak family's counterpart. */
export function matchTopicQuestion(message: string): { phrase: string; end: number } | null {
  const strong = matchTopicRequest(message ?? '')
  if (strong) return strong
  const m = QUESTION_FORM_RE.exec(message ?? '')
  return m ? { phrase: m[0], end: m.index + m[0].length } : null
}

const RETURN_REQUEST_RE =
  /\b(back\s+to|go\s+back|return\s+to|resume|carry\s+on\s+with|continue\s+(?:with|the\s+lesson)|finish\s+the\s+lesson|done\s+with\s+(?:this|that)|got\s+it,?\s+(?:back|continue)|let'?s\s+get\s+back)\b/i

/**
 * F3 fix — the learner explicitly NEGATES the topic currently being taught
 * ("I meant the book and table thing, not cesium"; "that's not what I
 * meant"; "no wait, I meant X").
 *
 * PRODUCTION EVIDENCE (real black-box session, physics): mid an off-lesson
 * cesium excursion, "the table push it up? can you explain again" and then
 * the explicit correction "no wait I meant the book and table thing, not
 * cesium. why doesnt the book fall through the table" both got answered
 * about cesium — the excursion never budged. The correction named nothing
 * `isExplicitTopicRequest`/`isReturnRequest` recognize (no "explain/teach/
 * what is", no "back to/go back"), so it fell through every branch to the
 * "stay on whatever is currently active" default. Only a third, blunter
 * message ("stop cesium. lets go back to newtons first law lesson" —
 * itself an ordinary `isReturnRequest` match) finally recovered it.
 *
 * This is a DIFFERENT, stronger speech act than an ordinary follow-up or a
 * request to be taught something: the learner is asserting that what is
 * currently being taught is NOT what they meant. Deliberately requires the
 * word "not" near "meant" (or one of two fixed phrases) rather than a bare
 * "not X" — a bare "not" is far too common in ordinary answers ("I do not
 * know", "not really") to use safely as a signal on its own.
 *
 * Consulted only at the excursion-return tier (alongside `isReturnRequest`,
 * never inside `looksLikeAnswer`/`decideContinuity`'s hold-by-default
 * path): this module's own continuity law — "an incidental concept
 * mention inside an answer... never switches the figure" — is unaffected.
 * An explicit correction is exactly the opposite of incidental.
 */
const EXPLICIT_CORRECTION_RE =
  /\bi\s+meant\b[^.!?]{0,60}\bnot\b|\bnot\b[^.!?]{0,60}\bi\s+meant\b|\b(?:that'?s|this\s+is)\s+not\s+what\s+i\s+(?:meant|asked|said)\b|\bdidn'?t\s+mean\b(?!\s+to\b)/i
// ── THE GAP THIS CLOSES (P1, 2026-08-22) ────────────────────────────────────
// "I didn't mean cesium; I meant viscosity." was previously invisible: the
// old 4th alternative required "didn't mean" to be followed by exactly
// "that"/"this"/"it" ("I didn't mean that") and could not see a NAMED topic
// ("I didn't mean cesium"). Widened to accept any object after "didn't
// mean" — except an infinitive ("didn't mean TO ..."), which is a different
// speech act (apologising for a tone/intent, e.g. "I didn't mean to be
// rude") and must NOT be read as a topic correction; the negative lookahead
// keeps that shape excluded exactly as the negative-control requirement
// asks ("I meant to ask, is cesium radioactive?" must not close the
// excursion merely because "I meant" appears — unaffected here since it
// never contains "didn't mean" at all, but the same principle applies).

/**
 * Did the learner actually ASK to be taught something? Only a true here may
 * move the visualization to a different concept.
 */
export function isExplicitTopicRequest(message: string): boolean {
  return TOPIC_REQUEST_RE.test(message ?? '')
}

/**
 * E4 · THE WRONG-SUBJECT CORRECTION — a different speech act from "I meant X,
 * not Y", and the reason a learner could not escape a cross-subject detour.
 *
 * MEASURED, production, 2026-09-05, physics `phys.wave.beats`. A bogus
 * knowledge gap had opened a detour onto `eng.speaking.asking-and-answering-
 * questions`. The learner wrote:
 *
 *   "sir this is wrong. i am studying physics beats lesson not english.
 *    why you are teaching me about asking questions"
 *
 * and the detour STAYED OPEN (`transition: 'continued'`) for two more turns.
 * `isExplicitCorrection` returned FALSE: every alternative above is built
 * around "I meant"/"didn't mean", which corrects the TOPIC. This learner is
 * correcting the SUBJECT, and said so as plainly as it can be said.
 *
 * The shape is a statement about what they are studying, carrying an explicit
 * contrastive negation. It is NOT a sentiment detector and deliberately does
 * not fire on "this is wrong" alone — a learner says that about an ANSWER far
 * more often than about a lesson, and the studying verb is what separates the
 * two. No subject names appear here; a list of subjects would be a list about
 * the curriculum, which this file does not keep.
 *
 * The negative lookahead exists because "i am studying this but i do not
 * understand" would otherwise match: a negated VERB is a report of difficulty,
 * not a contrast between two subjects. Only a negated OBJECT is a correction.
 */
const WRONG_SUBJECT_CORRECTION_RE =
  /\bi(?:\s+am|'?m)\b[^.!?]{0,60}\b(?:studying|study|learning|doing)\b[^.!?]{0,60}\bnot\b(?!\s+(?:understand|understanding|know|knowing|knew|sure|get|getting|able|really|very|clear|clearly|going|good|ok|okay|done|finished))|\bi(?:\s+am|'?m)\s+not\s+(?:studying|study|learning|doing)\b/i

/** Did the learner explicitly say the current topic is not what they meant? */
export function isExplicitCorrection(message: string): boolean {
  const text = message ?? ''
  return EXPLICIT_CORRECTION_RE.test(text) || WRONG_SUBJECT_CORRECTION_RE.test(text)
}

/**
 * The request phrase itself — "explain", "teach me", "what is" — and where it
 * ends.
 *
 * Exported so that naming the requested TOPIC uses the same rule that decides
 * a request happened at all. Two rules would eventually disagree about what a
 * request is, and then the engine could name a topic from an utterance it does
 * not consider a request, or refuse to name one from an utterance it does.
 */
export function matchTopicRequest(message: string): { phrase: string; end: number } | null {
  const m = TOPIC_REQUEST_RE.exec(message ?? '')
  return m ? { phrase: m[0], end: m.index + m[0].length } : null
}

/** Did the learner ask to go back to what they were doing before? */
export function isReturnRequest(message: string): boolean {
  return RETURN_REQUEST_RE.test(message ?? '')
}

/**
 * The learner REFUSES the side topic, without naming where to go back to.
 *
 * MEASURED (real-learner run 2, production, 2026-09-30): "stop chair please",
 * "I DONT WANT CHAIR", "chair? i ask about atom colour light" (Bohr model,
 * held on an angular-momentum detour for three turns) and "too hard math. i
 * only want gas" (Gas Laws, held on a hyperbola detour). None says "back to",
 * so the detour held. Only consulted while a detour is open, so "stop" or
 * "don't want" in ordinary lesson talk is never read this way.
 */
const SIDE_TOPIC_REJECTION_RE = new RegExp([
  String.raw`^\s*(?:please\s+)?stop\b`,
  String.raw`\bstop\s+(?:the\s+|this\s+|that\s+|talking\s+about\s+)?\w+\s*(?:please|pls|now|!)`,
  String.raw`\bi\s*(?:don'?t|do\s+not|dont)\s+want\s+(?:this|that|it|the\s+\w+|\w+)\b`,
  String.raw`\bno\s+(?:more\s+)?\w+\s*(?:please|pls|!)`,
  String.raw`\bi\s+only\s+want\b`,
  String.raw`\bi\s+(?:ask|asked)\s+(?:about|for)\b`,
  // 2027-01-01, math.stats.bayesian-inference, held on a number line: "why are we talking about a number line? my lesson is …".
  String.raw`\bwhy\s+(?:are|r)\s+(?:we|you|u)\s+(?:talking|teaching|learning|doing|asking|showing)\b`,
  String.raw`\bmy\s+(?:lesson|topic)\s+is\b`,
  String.raw`\b(?:this|that|it)(?:'s|\s+is)\s+not\s+(?:about\s+)?(?:my|what\s+i|the)\s+(?:lesson|topic|ask\w*|question)\b`,
].join('|'), 'i')

/** Did the learner refuse the side topic currently being taught? */
export function isSideTopicRejection(message: string): boolean {
  return SIDE_TOPIC_REJECTION_RE.test(message ?? '')
}

/**
 * Is this message a reply to the tutor rather than a new request?
 *
 * Short, verb-less messages arriving straight after a tutor question are
 * answers — the single most common turn in a real lesson, and the exact shape
 * that caused the production switch. Treated conservatively: when in doubt,
 * HOLD the current figure. Showing the right figure for one turn too long is a
 * far smaller failure than swapping it mid-correction.
 */
export function looksLikeAnswer(
  message: string,
  lastAssistantAskedQuestion: boolean,
  /**
   * The options the server is CURRENTLY offering (`pendingMcq.options`), when
   * a question is on the learner's screen. Optional: omitting it reproduces
   * this function's previous behaviour byte-for-byte, which is what keeps
   * every message that is not one of these options on exactly its old path.
   *
   * ── THE DEFECT THIS CLOSES ────────────────────────────────────────────────
   * `LessonScreen.tsx` sends the FULL option text (`sendMessage(sessionId,
   * option)`), and the length rule below was calibrated for TYPED replies.
   * Authored options are long precisely because distractor-rich options make
   * a good assessment, so the guard that exists to stop an ANSWER being read
   * as a topic REQUEST failed on exactly the corpus it matters most for.
   *
   * Measured live: 3,098 of 4,280 ACTIVE authored options exceed 12 words
   * (chemistry 87.0%, english 72.3%, physics 64.5%, mathematics 36.6%).
   * Observed consequence, phys.mech.generalized-coordinates 2026-08-27: the
   * learner tapped an option mentioning the normal force and was shown a
   * normal-force diagram while being taught generalized coordinates
   * (`FIGURE_CONCEPT_MISMATCH`).
   */
  offeredMcqOptions?: readonly string[] | null,
): boolean {
  const text = (message ?? '').trim()
  if (!text) return true
  // THE STRONGEST EVIDENCE THERE IS: this message is, character for character,
  // a string the server put on the screen a moment ago. It is an answer, and
  // its length says nothing about that. Checked FIRST because a learner who
  // tapped a button did not type a request, whatever the option happens to
  // say — an authored option may legitimately contain "explain", "show" or a
  // concept name and still be a tap.
  //
  // Exact equality after trimming, and nothing else. No case folding, no
  // punctuation stripping, no similarity: any of those could let unrelated
  // prose match an option and silently reclassify a real request. Trimming
  // alone cannot.
  if (offeredMcqOptions?.some((o) => typeof o === 'string' && o.trim().length > 0
    && o.trim() === text)) {
    return true
  }
  if (isExplicitTopicRequest(text) || isReturnRequest(text)) return false
  if (!lastAssistantAskedQuestion) return false
  // A reply to a question, with no request of its own, in few words.
  return text.split(/\s+/).length <= 12
}

// ── session transitions ──────────────────────────────────────────────────────

export type ContinuityAction =
  /** Keep the on-screen figure exactly as it is. */
  | { kind: 'hold'; session: VisualSession; reason: string }
  /** Resolve a new figure for this concept, ending any excursion. */
  | { kind: 'switch'; targetConceptId: string | null; reason: string }

/**
 * Decide whether the active visualization survives this turn.
 *
 * Ordered, deterministic, and biased toward holding. Every branch names itself
 * so the reason lands in the logs alongside the decision.
 */
export function decideContinuity(input: {
  session: VisualSession | null
  message: string
  lessonConceptId: string | null
  requestedConceptId: string | null
  lastAssistantAskedQuestion: boolean
  /**
   * The options currently offered to the learner (`pendingMcq.options`). A
   * message that IS one of them is a tap, not a request — see
   * `looksLikeAnswer`. Optional; omitting it is the previous behaviour.
   */
  offeredMcqOptions?: readonly string[] | null
  /** True when the turn is an explicit visual request ("show me a graph"). */
  visualRequested?: boolean
  /**
   * True when the learner named a topic that shares no vocabulary with the
   * figure currently on screen — see `requestLeavesActiveFigure`.
   *
   * Passed in rather than computed here for two reasons. This module is pure
   * predicates over its inputs and knows nothing of the Knowledge Graph, and
   * the words of the on-screen figure live with the caller; and naming a topic
   * is already defined once, in `requestedTopic`, which imports from this file
   * — deriving it here would close that loop.
   */
  requestLeftActiveFigure?: boolean
}): ContinuityAction {
  const {
    session, message, lessonConceptId, requestedConceptId, lastAssistantAskedQuestion,
    offeredMcqOptions,
  } = input

  // Nothing on screen yet — resolve freshly.
  if (!session) return { kind: 'switch', targetConceptId: requestedConceptId ?? lessonConceptId, reason: 'no-active-session' }

  // The lesson itself moved on (learner navigated to a different lesson), so
  // the figure on screen belongs to a lesson nobody is in any more.
  //
  // This used to require `session.returnToConceptId`, which quietly limited it
  // to EXCURSION figures. An anchor is only set when a figure is introduced for
  // a concept that is NOT the lesson's own (see resolveVisual: "an excursion
  // begins when the new figure is NOT the lesson's own concept"), so a plain
  // LESSON figure has none — and when the lesson moved on, nothing released it.
  //
  // PRODUCTION DEFECT this fixes (measured 2026-08-16, real learner account):
  // the learner left `chem.found.states-of-matter` for
  // `chem.found.pure-substances` and the States-of-Matter process flow stayed
  // on screen for every turn of the new lesson —
  //   [visual-v2] concept: 'chem.found.states-of-matter'
  //               provenance: 'generated:chem.found.states-of-matter:cached'
  //               continuity: 'continuity'
  // while `resolvedConceptId` was `chem.found.pure-substances`. It reached the
  // catch-all hold at the bottom of this function, which exists for follow-ups
  // and corrections, not for a lesson change. The tutor narrates whatever is on
  // screen ("Let's look at the figure on your screen showing…"), so this is the
  // same mis-narration failure the two defects recorded below already describe,
  // arriving by a third route.
  //
  // Testing the anchor by VALUE rather than existence keeps every excursion
  // case identical: an open excursion anchored to the current lesson still
  // holds (its returnTo IS lessonConceptId), and an excursion whose lesson
  // changed underneath it still releases, exactly as before.
  if (
    lessonConceptId &&
    lessonConceptId !== session.conceptId &&
    lessonConceptId !== session.returnToConceptId
  ) {
    return { kind: 'switch', targetConceptId: lessonConceptId, reason: 'lesson-changed' }
  }

  // Safety valve — a ceiling on a DETOUR (`MAX_EXCURSION_TURNS`), so it applies to a figure that is NOT the lesson's own concept.
  //
  // CHEMISTRY LEARNER RUN, 2026-10-14 (deployed app, 5 lessons): the lesson's OWN figure was introduced on turn 1, held through turns 2-7, and on turn 8 this
  // valve released it and the resolver "re-introduced" the very same figure as a new one (`session.turns === 0`), which the route then attached to that reply —
  // whatever the reply was about (a sodium shell diagram under an Fe2+ answer; the Na/Cl figure under a quick-check verdict). It happened at turn 8 in 4 of the 5
  // lessons, exactly 6 held turns after turn 1. A lesson figure is not a detour: nothing here can strand a learner on the wrong figure, because it IS the lesson's.
  const holdingLessonOwnFigure = Boolean(lessonConceptId) && session.conceptId === lessonConceptId
  if (session.turns >= MAX_EXCURSION_TURNS && !holdingLessonOwnFigure) {
    return { kind: 'switch', targetConceptId: lessonConceptId, reason: 'excursion-turn-limit' }
  }

  // The learner asked to go back.
  if (isReturnRequest(message)) {
    return {
      kind: 'switch',
      targetConceptId: session.returnToConceptId ?? lessonConceptId,
      reason: 'learner-requested-return',
    }
  }

  // F3 fix: the learner explicitly said the on-screen topic is NOT what they
  // meant ("I meant the book and table thing, not cesium") — the same signal
  // `decideExcursion` now honors for the teaching target. Without this, a
  // correction could return the TEACHING to the lesson while the FIGURE stays
  // on the topic just disowned — the tutor's words and the screen disagreeing,
  // which is the exact mis-narration failure this module's own header
  // documents for two other routes into it. Only fires when the correction did
  // not also name a different concept this turn; the branch just below
  // already redirects there via the same `isExplicitCorrection` OR.
  if (isExplicitCorrection(message) && !(requestedConceptId && requestedConceptId !== session.conceptId)) {
    return {
      kind: 'switch',
      targetConceptId: session.returnToConceptId ?? lessonConceptId,
      reason: 'learner-corrected-away-from-topic',
    }
  }

  // The learner is answering the tutor, not asking for a new topic. THE FIX.
  if (looksLikeAnswer(message, lastAssistantAskedQuestion, offeredMcqOptions)) {
    return { kind: 'hold', session, reason: 'learner-answering-not-requesting' }
  }

  // A different concept may take the screen on an explicit request, OR on an
  // explicit correction that names one ("I meant viscosity, not cesium") —
  // the same negation signal checked above, paired here with a concept the
  // correction itself named.
  if (
    requestedConceptId && requestedConceptId !== session.conceptId
    && (isExplicitTopicRequest(message) || isExplicitCorrection(message))
  ) {
    return { kind: 'switch', targetConceptId: requestedConceptId, reason: 'explicit-new-topic-request' }
  }

  // A visual request that names NO concept means "draw what we are studying".
  //
  // PRODUCTION DEFECT this fixes (observed 17:42:23Z, session cmsj5569t): the
  // learner was in a Calorimetry lesson with a vector excursion still open
  // from three turns earlier, typed "Show me graph", and the screen kept the
  // 3D vector figure — heldTurns 2 — while the tutor talked about thermal
  // exchange. Three things disagreed at once: the request, the figure and the
  // lesson.
  //
  // Cause: once medium words stopped resolving to concepts (they used to
  // hijack to graph THEORY), `requestedConceptId` for "show me a graph" is
  // correctly null — and a null request fell through to the catch-all hold,
  // which silently extended an unrelated excursion. Asking for a picture is
  // an ACTIVE request, not a passive turn: it targets the lesson, and it ends
  // the excursion. Only fires when the figure is actually somewhere else, so
  // a request while already on the lesson concept still holds.
  if (
    input.visualRequested &&
    !requestedConceptId &&
    lessonConceptId &&
    session.conceptId !== lessonConceptId
  ) {
    return { kind: 'switch', targetConceptId: lessonConceptId, reason: 'visual-request-returns-to-lesson' }
  }

  // THE LEARNER ASKED ABOUT SOMETHING THIS FIGURE IS NOT.
  //
  // The switch branch above can only fire when the curriculum can NAME what
  // they asked for. When it cannot — "What are SI units and why do we need
  // them?" sits below the excursion confidence floor — the turn used to fall
  // into the catch-all hold below and keep an unrelated figure on screen,
  // which the tutor then narrated as though it depicted the new topic.
  // Measured in production: a kinetic-energy graph explained, over three
  // consecutive turns, as a figure about base units.
  //
  // A hold is for follow-ups, answers and corrections. A request to be taught
  // a different subject is none of those, so the figure is RELEASED — to the
  // concept they named if one is known, and otherwise to nothing at all. An
  // empty screen with a correct explanation is this engine's preferred
  // outcome; a confidently mis-narrated figure is the failure it exists to
  // prevent.
  if (input.requestLeftActiveFigure) {
    return {
      kind: 'switch',
      targetConceptId: requestedConceptId,
      reason: 'named-topic-left-the-figure',
    }
  }

  // Everything else — follow-ups, corrections, "why?", "I don't get it",
  // incidental concept mentions — keeps the current figure on screen.
  return { kind: 'hold', session, reason: 'continuity' }
}

/** Advance the turn counter on a held session. */
export function tickSession(session: VisualSession): VisualSession {
  return { ...session, turns: session.turns + 1 }
}

/** Narrow unknown JSONB back into a VisualSession, or null. */
/**
 * PHASE 7K TRACK D — a remembered figure is not a rendered figure.
 *
 * THE PHANTOM, reproduced live (2026-08-25, phys.opt.total-internal-reflection).
 * The learner opened the lesson and the tutor wrote, on a turn that carried NO
 * figure of any kind:
 *
 *   "Key points from the figure you're looking at: … the labels 'θ < θc',
 *    'θ = θc', and 'θ > θc' show what happens as the angle changes"
 *
 * and when told no figure was visible, answered:
 *
 *   "I'm sorry—there's a figure already attached to this message… Please look
 *    at the screen next to this text… try refreshing the page or switching
 *    your browser window."
 *
 * The server was not hallucinating. It was reading `contextSnapshot.
 * visualSession`, whose load site describes it as "the figure already on the
 * learner's screen", and deciding to HOLD rather than re-send:
 *
 *   [visual-v2] { provenance: 'generator:…:concept-authored',
 *                 continuity: 'continuity', heldTurns: 5 }   (then 6, then 7)
 *
 * heldTurns had been climbing since a session hours earlier. The figure was on
 * a screen that no longer existed. So a confused beginner was told the fault
 * was their browser.
 *
 * THE PRINCIPLE, and why this is not a phrase filter: persisted continuity
 * INTENT is not evidence that a client is currently rendering anything. A view
 * that has just been opened is showing nothing, whatever the server remembers.
 * Clearing the session makes the next turn re-derive and re-SEND the figure —
 * continuity is not lost, it is re-established against a client that really has
 * it.
 *
 * Scope is deliberately narrow: this fires only when a lesson is opened, so
 * hold-and-carry across uninterrupted turns — the behaviour that stops an
 * answer swapping a vector figure for a geometry one mid-correction — is
 * completely untouched.
 */
export function clearVisualSessionForNewClientView(): Record<string, unknown> {
  // A DELTA for writeSnapshotDelta, which merges: the key is retired with an
  // explicit null, and `parseVisualSession` already reads a non-object as
  // "no active session", so no reader changes.
  return { visualSession: null }
}

export function parseVisualSession(raw: unknown): VisualSession | null {
  if (!raw || typeof raw !== 'object') return null
  const v = raw as Record<string, unknown>
  if (typeof v.conceptId !== 'string' || !v.conceptId) return null
  if (typeof v.representation !== 'string') return null
  if (typeof v.renderer !== 'string') return null
  return {
    conceptId: v.conceptId,
    representation: v.representation as Representation,
    renderer: v.renderer as RendererKind,
    returnToConceptId: typeof v.returnToConceptId === 'string' ? v.returnToConceptId : null,
    // Clamped at 0: a negative count (corrupt snapshot, hand-edited row) would
    // push the MAX_EXCURSION_TURNS safety valve further away instead of nearer.
    turns:
      typeof v.turns === 'number' && Number.isFinite(v.turns) && v.turns > 0
        ? Math.floor(v.turns)
        : 0,
    ...parseTopic(v.topic),
  }
}

/** The runtime topic's words, when the snapshot carries a usable pair. */
function parseTopic(raw: unknown): { topic?: { title: string; description: string } } {
  if (!raw || typeof raw !== 'object') return {}
  const t = raw as Record<string, unknown>
  if (typeof t.title !== 'string' || !t.title.trim()) return {}
  if (typeof t.description !== 'string' || !t.description.trim()) return {}
  return { topic: { title: t.title, description: t.description } }
}

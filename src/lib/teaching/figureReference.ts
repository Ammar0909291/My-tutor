/**
 * A TUTOR MAY NOT POINT AT A FIGURE THAT IS NOT THERE.
 *
 * ── THE DEFECT THIS EXISTS FOR ──────────────────────────────────────────────
 * Captured by the certification harness on a real lesson, math.nt.prime-number,
 * 2026-08-18. The turn carried no visual, no visualSpec and no sceneSpec, and
 * read:
 *
 *     "Look at the number line displayed on your screen, which highlights the
 *      numbers 2, 3, 5, 7, 11, and 13.
 *
 *      Notice how these specific numbers cannot be formed by multiplying
 *      smaller whole numbers together…
 *
 *      claudeTest, look at the highlighted points on the number line — why
 *      can't the number 2 be divided evenly into any smaller equal groups
 *      other than 1 and 2?"
 *
 * The learner was told twice to read something that did not exist, and then
 * asked a question about it. There is no recovery available to them: they
 * cannot answer, and they cannot tell whether the fault is theirs or the app's.
 *
 * ── WHY THE RUNTIME AND NOT THE PROMPT ──────────────────────────────────────
 * The same reason `gateProbeContract` and `withholdUngradedGateQuestion` are
 * enforced here: a prompt instruction is advisory, and this repo has now
 * measured three separate advisory rules being ignored. The visual pipeline
 * cannot help either — whether a figure is attached is decided AFTER the text is
 * generated, so the model is writing about a figure whose existence is not yet
 * settled.
 *
 * ── WHAT IT DOES ────────────────────────────────────────────────────────────
 * Removes the REFERENCE and keeps the TEACHING, in two shapes only:
 *
 *   1. a sentence that exists solely to point at the figure
 *      ("Look at the diagram on your screen.") — dropped whole;
 *   2. a leading clause that points at the figure before the real content
 *      ("look at the highlighted points — why can't 2 be divided…?",
 *      "In the picture on your screen you can see gravity pulling…—those
 *      two are action-reaction partners…") — the clause is dropped and the
 *      content kept, re-capitalised.
 *
 * The clause a sentence opens with earns removal in either of two
 * independent ways: a POINTING_VERB (look at/see/notice/…) next to a figure
 * noun, or a PREPOSED LOCATOR — "In/On/From/Within the/this/that <figure
 * noun> <on-screen locator>" — which needs no verb at all, since the
 * preposition alone is already the claim ("in the diagram on your screen"
 * presupposes the diagram is there). See PREPOSED_LOCATOR_RE below for the
 * production shape that required it.
 *
 * A QUESTION IS NEVER REMOVED. In the captured turn the question survives intact
 * and stands perfectly well on its own, which is the general case: the figure
 * was decoration the model added, not the substance of what was asked.
 *
 * It fires ONLY when no figure is attached. With a figure present the reference
 * is true and is left exactly as written.
 */
import { keepSentences, rejoinSentences } from '@/lib/text/rejoinSentences'
import { conceptFallbackText } from './conceptFallback'
import { isCountAxis } from '@/lib/visuals/graphAxis'

/** Words that place the thing on screen rather than in the prose. */
const ON_SCREEN =
  /\b(on (?:your|the) screen|displayed|shown (?:above|below|here)?|above|below|to the (?:right|left)|highlighted|on screen|pictured)\b/i

/**
 * Things a tutor can point at, in two tiers.
 *
 * STRONG names a rendered artefact and nothing else, so it counts on its own.
 *
 * WEAK is a word that can equally name something written in the prose itself —
 * "look at this example — 3 + 4 × 2" points at the very next characters, not at
 * a picture — so it counts ONLY alongside an on-screen locator. Measured on a
 * real lesson: "Let's look at a complete worked example on your screen using the
 * expression (2 + 3)² ÷ 5 − 1" slipped through when the list was strong-only,
 * because "worked example" is not a diagram and the turn carried no figure.
 *
 * "layout" is WEAK, not STRONG, deliberately: "circuit layout", "page layout",
 * "the layout of the periodic table", "sentence layout" are all ordinary
 * non-visual vocabulary across several subjects this platform teaches, unlike
 * "diagram"/"sketch"/"figure", which essentially never occur outside a real
 * reference to a rendered artefact. See DIRECT_POINTER_RE below for the one
 * shape where "layout" IS treated unconditionally — a live-reproduced defect
 * that on-screen-gating alone cannot close.
 */
const STRONG_FIGURE_NOUN =
  /\b(diagram|figure|graph|picture|image|chart|number ?line|animation|illustration|visual|simulation|plot|sketch)\b/i

const WEAK_FIGURE_NOUN =
  /\b(worked example|example|table|steps?|solution|board|canvas|panel|screen|layout)\b/i

/** Does this fragment name something the learner is being told to look AT? */
function namesAFigure(fragment: string): boolean {
  if (STRONG_FIGURE_NOUN.test(fragment)) return true
  return WEAK_FIGURE_NOUN.test(fragment) && ON_SCREEN.test(fragment)
}

/** Verbs that direct the learner's eyes somewhere. */
const POINTING_VERB = /\b(look at|looking at|see|notice|observe|study|examine|consider)\b/i

/**
 * A PREPOSED LOCATING CLAUSE — "In the picture on your screen you can see…",
 * "In the diagram on your screen, gravity is shown…", "In the figure shown
 * above—…".
 *
 * Captured live on a Newton's Third Law turn, 2026-08-22, with no visual, no
 * visualSpec and no sceneSpec attached: "In the picture on your screen you
 * can see gravity pulling on an object and the normal force pushing upward
 * on that same object—those two are action-reaction partners…". The old
 * clause test — `POINTING_VERB.test(head) && namesAFigure(head)` — requires
 * a verb from POINTING_VERB (look at/see/notice/observe/study/examine/
 * consider) to occur INSIDE the head. That happened to hold for this exact
 * sentence ("you can see" sits before the em-dash), which is why it looked
 * caught in isolation — but the shape it was built for is narrower than the
 * shape actually being produced: "shown above", "is shown", and any other
 * passive or verbless construction name nothing on this list, so
 * "In the diagram on your screen, gravity is shown pulling…" and
 * "In the figure shown above—gravity pulls down…" sailed straight through,
 * unit-verified as real misses (see figureReference.test.ts).
 *
 * The generalisation: a clause opening with "In/On/From/Within the/this/that"
 * is ALREADY the claim, independent of whatever verb (if any) follows it —
 * "in the diagram on your screen" presupposes a diagram is there to be in.
 * Gated on BOTH a figure noun and an on-screen locator being present in the
 * same fragment (never on the prefix alone) so ordinary prose openers —
 * "On the other hand, …", "In the meantime, …" — are structurally incapable
 * of matching: neither names a figure, so `namesAFigure` fails regardless of
 * how the sentence begins.
 */
const PREPOSED_LOCATOR_RE = /^(?:in|on|from|within)\s+(?:the|this|that)\s+/i

/** Does this fragment claim, all by itself, that a specific figure is present? */
function isPreposedLocatorClaim(fragment: string): boolean {
  return PREPOSED_LOCATOR_RE.test(fragment.trim()) && namesAFigure(fragment) && ON_SCREEN.test(fragment)
}

/**
 * "Look at the diagram" — no locator, and still a false claim.
 *
 * Captured on math.found.problem-solving-strategies, 2026-08-22: "When you
 * look at the diagram, you can count rows, columns, and even spot missing
 * pieces…", on a turn with no figure attached. `isPointer` below required
 * ON_SCREEN even for a STRONG noun, which `namesAFigure` does NOT — a strong
 * noun already stands on its own there. The gap is that determiner + verb +
 * noun sitting right next to each other IS the pointer, whether or not the
 * model also bothers to say "on your screen".
 *
 * Deliberately narrower than "verb ... anywhere-in-sentence noun": this
 * concept's own lesson is ABOUT diagrams as a strategy, so ordinary prose
 * like "when learners draw a diagram, they can see relationships more
 * clearly" must NOT be caught — and it is not, because "see" and "diagram"
 * are not adjacent through a determiner here. Requiring VERB + (the/this/
 * that) + NOUN immediately adjacent is the shape that is always a pointer at
 * a specific, present thing, never a general statement about the noun.
 *
 * ── "USE THIS <NOUN> TO …" AND "LAYOUT" (bio.plant.photosynthesis, 2026-09-23) ──
 * Reproduced live on the deployed app, no visual/visualSpec/sceneSpec attached:
 *
 *   "Use this sketch to see how light captured in the thylakoid membrane
 *    produces ATP and NADPH, which then power the Calvin cycle…"
 *   "Use this layout to see how light energy moves electrons from water to
 *    NADPH while generating a proton gradient that powers ATP synthesis."
 *
 * Two independent misses in one shape. First, "sketch" is already a STRONG
 * noun everywhere else in this file, but the sentence carries no ON_SCREEN
 * locator, so `isPointer`'s locator-gated branch never fired; and the verb is
 * "use", which was on no verb list anywhere, so DIRECT_POINTER_RE's own
 * locator-free adjacency shape — the one path that needs no on-screen
 * corroboration — never fired either. Second, "layout" named no figure noun
 * at all before this change (see STRONG_FIGURE_NOUN/WEAK_FIGURE_NOUN above),
 * so even a recognised verb would not have helped it.
 *
 * "use" joins this rule's own verb list, not the general POINTING_VERB list
 * used elsewhere in this file: POINTING_VERB feeds branches that DON'T
 * require on-screen corroboration on a dash boundary (`findPointerClauseHead`),
 * and "use" is common with ordinary non-visual objects ("use the formula",
 * "use this method") that would false-positive there. DIRECT_POINTER_RE's own
 * VERB + (the/this/that) + NOUN adjacency is what makes it safe regardless —
 * "use the formula" never matches this list's nouns, and "use this diagram"/
 * "use this layout" already presuppose a specific, present artefact exactly
 * as "look at this diagram" does.
 *
 * "layout" is added to THIS list specifically (not to STRONG_FIGURE_NOUN),
 * so it is caught ONLY through the same rigid, low-risk adjacency this whole
 * rule already relies on — never through the looser locator-optional paths
 * that consult STRONG_FIGURE_NOUN directly. A declarative, non-pointing
 * sentence like "The layout of the periodic table reflects electron
 * configuration trends." has no verb from this list adjacent to a
 * determiner + "layout", so it does not match and is left untouched — see
 * figureReference.test.ts's negative controls for the checked cases.
 */
const DIRECT_POINTER_RE =
  /\b(?:look at|looking at|see|notice|observe|study|examine|consider|use)\s+(?:the|this|that)\s+(?:diagram|figure|graph|picture|image|chart|number ?line|animation|illustration|visual|simulation|plot|sketch|layout)\b/i

/**
 * A single boundary character — em/en dash, a whitespace-bounded hyphen, or a
 * comma — with any trailing whitespace. Matched globally so the caller can
 * walk EVERY candidate boundary in the sentence, not just the first.
 */
/**
 * EXPLICIT VISIBILITY ASSERTIONS — "here you see…", "as you can see…",
 * "you can see here/above/below…" — that claim a figure is being VIEWED RIGHT
 * NOW even though they name no figure noun of their own.
 *
 * ── THE DEFECT THIS EXISTS FOR ─────────────────────────────
 * chem.bond.resonance, real account, 2026-08-28. The learner asked "can you
 * draw it for me?"; resonance has no faithful figure (its binding is retired
 * because the only card available depicted the misconception) and generation
 * is off in production, so the turn carried NO figure — and the tutor answered
 * "Here you see a central nitrogen atom bonded to three oxygens…", describing a
 * drawing that was never attached. The figure-noun test does not catch it
 * because the sentence names no diagram/figure/picture, only atoms.
 *
 * ── WHY THIS IS SAFE ─────────────────────────────────────
 * These phrases are nearly absent from real teaching prose — measured at ONE
 * occurrence across all of src/, because a tutor writing text says "notice
 * that", "the pattern is", "we get" — not "here you see", which presupposes a
 * thing on screen. The false-positive surface is tiny, and it fires ONLY when
 * no figure is attached (the whole function's precondition). Anchored to the
 * START of a fragment: "here you see" mid-sentence is not this shape.
 */
const VISIBILITY_DEIXIS_RE =
  /^(?:here\s+(?:you|we)\s+(?:can\s+|will\s+|'ll\s+)?see\b|as\s+(?:you|we)\s+can\s+see\b|you\s+can\s+see\s+(?:here|above|below)\b)[,:]?\s*/i

/**
 * A FIGURE NOUN IN SUBJECT POSITION, ASSERTING THE FIGURE IS PRESENT.
 *
 * "The diagram shows nitrogen in the centre…", "This figure illustrates…",
 * "Here's the picture of the two structures". The pointer tests above all key
 * on a POINTING VERB (look/see/notice) or a PREPOSITION (in/on the figure);
 * this shape has neither — the figure noun is the grammatical subject and a
 * presentation verb (shows/depicts/illustrates/…) follows it.
 *
 * chem.bond.resonance, real account, 2026-08-28: the learner asked for a
 * diagram of the resonance structures, none could be shown, and the tutor
 * answered "The diagram shows nitrogen in the center with three oxygens around
 * it…" — narrating a figure that was never attached.
 *
 * STRONG artefact nouns only (diagram/figure/picture/…), deliberately NOT
 * graph/plot/chart/number line, which also name ABSTRACT mathematical objects a
 * lesson may legitimately discuss without a rendered figure ("this graph is a
 * parabola"). Fires only when no figure is attached (the whole function's
 * precondition), so a turn that really carries a diagram is never touched.
 */
const FIGURE_SUBJECT_CLAIM_RE =
  /^(?:the|this|that|here(?:'s| is))\s+(?:the\s+|a\s+|an\s+)?(?:diagram|figure|picture|image|illustration|sketch|drawing|animation)\b[^.!?]{0,60}?\b(?:shows?|shown|depicts?|depicted|illustrates?|illustrated|displays?|displayed|represents?|pictures?|presents?|highlights?|indicates?)\b/i

/**
 * A SHORT LEADING LABEL WITH NO TERMINAL PUNCTUATION AT ALL — "Light ↓ This
 * diagram shows…", "Energy This figure illustrates…" — bio.plant.
 * photosynthesis, reproduced live on the deployed app, 2026-09-23/24.
 *
 * `stripUnbackedFigureReferences` splits on `(?<=[.!?])\s+` — a sentence
 * boundary REQUIRES a terminal punctuation mark before it. The model's own
 * "diagram-caption" habit produces a bare, unpunctuated one- or two-word
 * label ("Light", "Energy", "Sunlight" — never itself a claim, and never a
 * complete sentence) immediately followed by a genuine `FIGURE_SUBJECT_
 * CLAIM_RE`-shaped claim, with nothing but whitespace (and sometimes an
 * arrow glyph the model used as an ad hoc separator) between them. The
 * splitter sees no boundary at all, so the whole run — label AND claim —
 * arrives at `FIGURE_SUBJECT_CLAIM_RE` as ONE "sentence" whose first
 * characters are the label, not "the/this/that/here's" — so the `^` anchor
 * never reaches the claim, and the false claim ships unstripped.
 *
 * ── WHY THIS IS NOT "REMOVE THE ANCHOR" ─────────────────────────────────
 * The anchor stays exactly as strict as it always was: this constant finds
 * a CANDIDATE cut point ahead of it, and `FIGURE_SUBJECT_CLAIM_RE` — wholly
 * unmodified — is what decides, on the text AFTER that cut, whether a claim
 * is actually there. A bad or overly eager cut can only ever produce a
 * remainder `FIGURE_SUBJECT_CLAIM_RE` was already willing to accept as
 * sentence-initial; it can never make the claim test itself more permissive
 * for text that reaches it any other way (every other call site, and every
 * pre-existing behaviour of this regex, is untouched).
 *
 * ── WHY A LABEL IS SAFE TO ASSUME, RATHER THAN ORDINARY PROSE ───────────
 * Deliberately narrow, on both ends:
 *   - Exactly ONE capitalised word (never two-plus): ordinary sentence-
 *     initial text capitalises only its own first word ("Consider how
 *     this diagram shows…" breaks at "how", lowercase) — a caption-style
 *     label is the one shape that puts a bare capitalised word directly
 *     before what reads like a fresh sentence, with nothing grammatical
 *     joining them.
 *   - The lookahead requires the very next token to be literally "the/
 *     this/that/here's/here is" — not merely a figure noun, not merely
 *     capitalised — so an ordinary label-like opener followed by anything
 *     else ("Sunlight Follow the arrows…", captured on the same lesson)
 *     never even reaches the cut, and `FIGURE_SUBJECT_CLAIM_RE` on the
 *     remainder is the real, unrelaxed gate regardless.
 * A three-word proper noun run ("New York City This diagram shows…") is
 * therefore NOT treated as a label — checked, not assumed — because this
 * repo's own tutoring prose has no evidenced case of one, and admitting it
 * would widen the surface with no observed need.
 *
 * ── THE REGRESSION THE EXCLUSION LIST CLOSES ────────────────────────────
 * The lookahead alone is not enough: "In the diagram shown above—gravity
 * pulls down…" ALSO has exactly one capitalised word ("In") directly before
 * literal "the" — but "In" is an ordinary sentence-initial PREPOSITION
 * genuinely governing "the diagram shown above" as one grammatical phrase
 * (already correctly handled, in full, by `PREPOSED_LOCATOR_RE`/
 * `findPointerClauseHead`'s Shape 2 — which trims only the leading clause
 * and KEEPS "gravity pulls down… these are action-reaction partners").
 * Treating "In" as a label made `hasFigureSubjectClaim` match the ENTIRE
 * run-on sentence via `FIGURE_SUBJECT_CLAIM_RE` on "the diagram shown
 * above…", so Shape 0b dropped the whole sentence — including the real
 * content Shape 2 already correctly preserves — a measured regression
 * against this file's own existing `figureReference.test.ts` fixtures,
 * caught before shipping by running the full suite, not assumed safe.
 * `LEADING_LABEL_RE` therefore excludes the closed class of English
 * function words (determiners, prepositions, conjunctions, pronouns,
 * auxiliaries, wh-words) from ever counting as a label: every evidenced
 * TRUE label ("Light", "Sunlight", "Energy") is a content noun with no
 * grammatical tie to what follows, and every false positive found while
 * building this fix was exactly one of these closed-class words instead.
 */
const LABEL_EXCLUSION_RE =
  /^(?:In|On|At|For|With|To|Of|By|From|As|Into|Onto|Upon|The|This|That|These|Those|It|He|She|They|We|You|I|Is|Are|Was|Were|Be|Been|Being|And|Or|But|So|Because|Since|If|When|While|Although|Though|Unless|Until|After|Before|During|Once|Whenever|Whether|Why|How|What|Where|Who|Which|There|Here|Not|No|Yes|A|An)\b/

const LEADING_LABEL_RE =
  /^[A-Z][a-zA-Z]*\s*[↓↑→←⇒⇐⇓⇑↔]?\s+(?=[Tt]he\b|[Tt]his\b|[Tt]hat\b|[Hh]ere(?:'s| is))/

/**
 * `FIGURE_SUBJECT_CLAIM_RE`, tried first exactly as written (so every
 * existing sentence-initial match is byte-for-byte unchanged), then — only
 * on failure — tried again against whatever follows a `LEADING_LABEL_RE`
 * cut, if one exists. See `LEADING_LABEL_RE`'s own comment for why this
 * composition cannot make the underlying claim test any more permissive.
 */
function hasFigureSubjectClaim(sentence: string): boolean {
  if (FIGURE_SUBJECT_CLAIM_RE.test(sentence)) return true
  const label = LEADING_LABEL_RE.exec(sentence)
  if (!label || LABEL_EXCLUSION_RE.test(label[0])) return false
  return FIGURE_SUBJECT_CLAIM_RE.test(sentence.slice(label[0].length))
}

/**
 * AN EMBEDDED LOCATOR — "the histogram IN THE FIGURE".
 *
 * Owner-reported from a live second-law lesson, 2026-08-30. Two turns read:
 *
 *   "Which part of the histogram in the figure shows which outcome is most
 *    likely?"
 *   "What do you notice about the shape of the histogram in the figure?"
 *
 * and no figure was attached. The third turn — "In the figure you can see one
 * bar that stands out…" — WAS caught, by VISIBILITY_DEIXIS_RE. These two were
 * not, for a reason this file states deliberately: A QUESTION IS NEVER REMOVED.
 * That rule is right and stays. But it was written for a pointing CLAUSE that
 * sits beside the question ("look at the highlighted points — why can't 2 be
 * divided…?"), where dropping the clause leaves a question that stands alone.
 * Here the claim is a prepositional phrase INSIDE the question's own noun
 * phrase, so clause-scoped removal never reaches it and the false claim ships.
 *
 * Removing just the phrase keeps the question and deletes the untrue part —
 * exactly this file's contract ("removes the REFERENCE and keeps the
 * TEACHING"). It does not make the question a good one: a histogram the
 * learner cannot see is still being asked about, and that is a visual-coverage
 * problem this file cannot fix. It does stop the tutor asserting a figure
 * exists when it does not.
 *
 * Narrow on purpose: only "in/on the <figure noun>" directly after a noun, only
 * when nothing is attached. "In the figure below, note that…" is already handled
 * by the preposed locator; a fenced code block is untouched.
 *
 * The lookbehind is load-bearing and was added after a regression the check
 * caught immediately: without it, the SENTENCE-INITIAL "In the figure you can
 * see one bar that stands out" matched too, and removing the opening left
 * "you can see one bar…" — which is worse than the input, because
 * VISIBILITY_DEIXIS_RE is anchored per sentence and no longer recognised the
 * mutilated remainder. Requiring a word character immediately before the
 * preposition confines this to a locator hanging off a noun INSIDE a sentence
 * and leaves every sentence-opening locator to the rules that already handle
 * it.
 *
 * The trailing exclusion is load-bearing too, and the tests caught the need
 * for it: "Draw the forces in the diagram you are about to make." names a
 * figure that does not exist YET and is not claiming one is on screen —
 * stripping it produced "Draw the forces you are about to make", which is
 * worse than the input. A relative clause opening on a pronoun is the reliable
 * signal for that reading, so a locator followed by one is left alone.
 */
/**
 * SHAPE OFFER — "HERE'S A DIAGRAM OF X:" WITH NOTHING RENDERED BEHIND IT.
 *
 * ── THE DEFECT THIS EXISTS FOR ─────────────────────────────────────────────
 * Distinct from every shape above: those catch a claim that a figure IS
 * being shown ("The diagram shows…", "look at the diagram…"). This one
 * catches an OFFER to show one — "Here's a diagram of the parts of a drama
 * script:" — immediately followed by nothing but an ASCII/text sketch. No
 * verb like "shows"/"depicts" appears (so FIGURE_SUBJECT_CLAIM_RE correctly
 * does not match), and no on-screen locator is present (so the pointer rules
 * do not match either) — the false claim is the word "diagram" itself,
 * offered as if a real rendered artefact were about to appear.
 *
 * ── REPLACE, NOT DELETE (the one shape in this file that does) ─────────────
 * Every other shape here deletes the claim and lets the surrounding prose
 * carry the teaching, because the claim was decoration on content that
 * stands without it. Here the offer IS the transition into the ASCII/text
 * content the tutor is about to give — deleting it would leave that content
 * with no introduction at all, worse than the false claim it replaces. So
 * this rewrites the opening into the SAME honest framing this codebase's own
 * prompt guidance already asks for elsewhere ("Build the picture in text…"),
 * rather than removing it.
 *
 * ── WHAT IS DELIBERATELY LEFT ALONE ─────────────────────────────────────
 * A tutor that ALREADY says "quick text diagram" / "ASCII diagram" / "a
 * mental picture" is already being honest — rewriting it would be pointless
 * churn on correct output, so the qualifier words are checked for and skip
 * this rule entirely.
 */
const FIGURE_OFFER_OPENING_RE =
  /^(?:here'?s|here is)\s+(?:a|the|your)\s+(?:quick\s+|simple\s+|rough\s+)?(diagram|figure|picture|image|chart|number ?line|animation|illustration|visual|simulation|plot|sketch)\b/i

/** Words that, if already present in the opening, mean the tutor is already
 *  being honest about the medium — leave it alone. */
const ALREADY_HONEST_RE = /\b(text|ascii|mental|imagine|picture in your mind|ascii[- ]art)\b/i

export const HONEST_FIGURE_OFFER_LEAD_IN = "I can't show you a rendered image right now, but here's a text version"

/**
 * Rewrite a false "here's a diagram" OFFER into an honest one, preserving
 * whatever comes after it on the same sentence (the colon, or the rest of
 * the clause). Returns null when the sentence does not match this shape.
 */
function honestifyFigureOffer(sentence: string): string | null {
  const m = FIGURE_OFFER_OPENING_RE.exec(sentence)
  if (!m) return null
  const opening = m[0]
  if (ALREADY_HONEST_RE.test(sentence.slice(0, opening.length + 20))) return null
  const rest = sentence.slice(opening.length)
  // Keep a trailing colon/dash if present (the natural lead-in punctuation);
  // otherwise just append what follows as-is.
  return HONEST_FIGURE_OFFER_LEAD_IN + rest
}

// PHYS-005/PHYS-015 (2026-10-05, phys.rel.time-dilation opening): "Looking at
// the two watches in the car-and-kitchen picture, …" opened a lesson with no
// figure. The locator only allowed the figure noun straight after the
// determiner; up to two modifier words (a hyphenated compound counts as one)
// are now allowed between them.
const EMBEDDED_LOCATOR_RE =
  /(?<=[A-Za-z0-9])\s+(?:in|on)\s+(?:the|this|that)\s+(?:[A-Za-z][\w-]*\s+){0,2}?(?:figure|diagram|picture|image|graph|chart|illustration)\b(?!\s+(?:you|we|i|they|that|which)\b)/gi

const CLAUSE_BOUNDARY_RE = /(?:[—–]|(?<=\s)-(?=\s)|,)\s*/g

/**
 * The leading pointer clause, if the sentence opens with one — tried against
 * EVERY boundary in the sentence (up to a length cap), in order, and returns
 * the first head that actually qualifies as a pointer clause.
 *
 * NOT "the text up to the first boundary character". A sentence often opens
 * with something else entirely before the pointer clause — most commonly a
 * vocative ("claudeTest, look at the highlighted points on the number line —
 * why can't…?") — and taking only the first boundary would stop at
 * "claudeTest," (which names no figure) and give up, leaving the REAL
 * pointer clause after the em-dash untouched. Trying every boundary in turn
 * is what makes the comma addition above safe to combine with an existing
 * vocative-prefixed sentence.
 *
 * A COMMA IS A WEAKER SIGNAL THAN A DASH. A dash is rare enough in ordinary
 * prose that POINTING_VERB + a figure noun before one is already good
 * evidence of a real pointer clause (the original, permissive shape-2 rule).
 * A comma is not — "So, drawing a diagram lets you see the structure of a
 * problem at a glance, revealing patterns…" has "see" and "diagram" both
 * inside the span up to its second comma, and is ordinary teaching prose
 * about diagrams as a strategy, not a claim that one is on screen. Measured
 * as a real regression while building this: adding comma as a boundary type
 * made that exact sentence (from the existing PUZZLE_TURN fixture) match.
 * So a comma-terminated head additionally requires ON_SCREEN evidence,
 * exactly as shape 1's whole-sentence test already does; a dash-terminated
 * head keeps the original, more permissive bar.
 */
/**
 * A leading clause that IS a direct pointer, ending at a comma: "Looking at
 * this diagram, what do you notice…", "**Question:** Looking at the sketch,
 * what do you notice…". MEASURED (real-learner run 2, production 2026-09-30,
 * phys.opt.refraction): the model drew a text sketch, the ASCII guard removed
 * it, and both of these questions survived the post-diagram reference pass —
 * the comma boundary above demands an on-screen locator, which a direct
 * "looking at the sketch" never carries. The pointer alone is a claim that a
 * figure is visible; only the clause is removed, the question is kept.
 */
const DIRECT_POINTER_HEAD_RE = new RegExp(
  String.raw`^\s*(?:\*\*[^*]{1,30}\*\*\s*)?(?:` + DIRECT_POINTER_RE.source.replace(/^\\b/, '') + String.raw`)\s*,\s*$`,
  'i',
)

function findPointerClauseHead(s: string): string | null {
  CLAUSE_BOUNDARY_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = CLAUSE_BOUNDARY_RE.exec(s))) {
    const end = m.index + m[0].length
    if (end > 140) break
    if (end >= s.length) continue // nothing follows — not a leading clause
    const head = s.slice(0, end)
    const boundaryIsComma = m[0].trim() === ','
    const pointingVerbQualifies =
      POINTING_VERB.test(head) && namesAFigure(head) && (!boundaryIsComma || ON_SCREEN.test(head))
    if (pointingVerbQualifies || isPreposedLocatorClaim(head) || DIRECT_POINTER_HEAD_RE.test(head)) {
      return head
    }
  }
  return null
}

/**
 * THREE REMNANT SHAPES that survive once a text diagram is taken out of a
 * no-figure turn (production, 2026-09-24 — every one after the honest
 * "I don't have a picture" line, so the learner was told there is no picture
 * and then pointed at one):
 *
 *   "Follow the arrows from light energy to the production of glucose."
 *   "This layout shows the sequence of events from the promoter region…"
 *   "*P = phosphate, C = deoxyribose sugar; the two backbones run…"
 *
 * Each carries real teaching after the false pointer, so each is REWRITTEN to
 * keep it (the honestifyFigureOffer precedent), never simply deleted:
 * arrows -> "Trace the steps", "this layout shows" -> "Here is", and a symbol
 * legend is removed from the front of the sentence it prefixes.
 */
const ARROW_FOLLOW_RE = /^(?:[A-Z][a-z]+\s+(?=[FfTt]))?(?:follow|trace)\s+(?:the|these|those)\s+arrows?\b\s*/i
// Up to two words before the noun: "This simple layout shows…" (pilot, eng.grammar.pronouns).
const LAYOUT_SUBJECT_RE = /^(?:this|the)\s+(?:[a-z-]+\s+){0,2}(?:layout|arrangement)\s+shows\s+/i
/** "The arrow highlights **barks**…" — a claim about a drawn arrow; dropped whole. */
const ARROW_SUBJECT_RE = /^the\s+arrows?\s+(?:highlights?|shows?|points?|leads?|marks?|indicates?)\b/i
const LEGEND_PREFIX_RE = /^\*?\s*(?:[A-Z][a-z]?\s*=\s*[^,;=\n]{2,40},\s*)+[A-Z][a-z]?\s*=\s*[^,;=\n]{2,40};\s*/
const REMNANT_ANYWHERE_RE = /(?:^|[\n.!?]\s*)(?:(?:[A-Z][a-z]+\s+)?(?:follow|trace)\s+(?:the|these|those)\s+arrows?\b|(?:this|the)\s+(?:[a-z-]+\s+){0,2}(?:layout|arrangement)\s+shows\b|the\s+arrows?\s+(?:highlights?|shows?|points?|leads?|marks?|indicates?)\b|\*?\s*[A-Z][a-z]?\s*=\s*[^,;=\n]{2,40},)/i

/** Rewrite a remnant sentence, or null when it is not one. `''` means drop it. */
function repairRemnant(s: string): string | null {
  const cap = (x: string) => x.charAt(0).toUpperCase() + x.slice(1)
  const arrow = s.match(ARROW_FOLLOW_RE)
  if (arrow) {
    const rest = s.slice(arrow[0].length).trim()
    // The layout words that only mean something beside a drawing go with it.
    const unplaced = rest.replace(/\s+(?:on|at)\s+the\s+(?:left|right|top|bottom)\b/gi, '')
    return /[A-Za-z]{3,}/.test(unplaced) ? `Trace the steps ${unplaced}` : ''
  }
  if (ARROW_SUBJECT_RE.test(s)) return ''
  const layout = s.match(LAYOUT_SUBJECT_RE)
  if (layout) {
    const rest = s.slice(layout[0].length).trim()
    return /[A-Za-z]{3,}/.test(rest) ? `Here is ${rest}` : ''
  }
  const legend = s.match(LEGEND_PREFIX_RE)
  if (legend) {
    const rest = s.slice(legend[0].length).trim()
    return /[A-Za-z]{3,}/.test(rest) ? cap(rest) : ''
  }
  return null
}

/** A leftover drawing label: one to three words, no sentence punctuation, no markdown. */
function isOrphanLabelParagraph(p: string): boolean {
  const t = p.trim()
  if (t.length === 0 || /[.!?:;,)]$/.test(t) || /^[#*>\-|`\d]/.test(t) || /[*_`]/.test(t)) return false
  return t.split(/\s+/).length <= 3
}

export interface FigureReferenceResult {
  text: string
  stripped: boolean
  /** The exact fragments removed, for the log — never guessed at after the fact. */
  removed: string[]
  /**
   * The turn was NOTHING but pointers at a figure that is not there, so it was
   * handed back unchanged (an empty turn is never returned). The caller must
   * replace it — see pointerOnlyFallback — or the pointer reaches the learner.
   */
  onlyPointer?: boolean
}

/**
 * What a turn says when its whole text pointed at a figure that does not exist
 * (production, eng.grammar.word-classes-overview, 2026-09-24: the entire reply
 * was "Use this layout to picture where a word belongs…"). Retrieval, never
 * invention: the concept's own Knowledge Graph title and description.
 */
export function pointerOnlyFallback(title: string, description: string): string {
  return conceptFallbackText(title, description)
}

/**
 * Strip references to a figure the turn does not carry.
 *
 * Pure and total. On any surprise it returns the text unchanged, because a
 * mangled turn is worse than an over-claiming one.
 */
export function stripUnbackedFigureReferences(
  text: string,
  hasFigure: boolean,
): FigureReferenceResult {
  try {
    if (hasFigure) return { text, stripped: false, removed: [] }
    if (typeof text !== 'string' || text.length === 0) return { text, stripped: false, removed: [] }
    // Embedded locators come out first, so the rest of this function sees the
    // text without them. Applied to the WHOLE string, questions included: the
    // question survives, only the untrue claim inside it is removed. See
    // EMBEDDED_LOCATOR_RE.
    let working = text
    const embeddedRemoved: string[] = []
    if (EMBEDDED_LOCATOR_RE.test(text)) {
      EMBEDDED_LOCATOR_RE.lastIndex = 0
      working = text.replace(EMBEDDED_LOCATOR_RE, (m) => { embeddedRemoved.push(m.trim()); return '' })
      EMBEDDED_LOCATOR_RE.lastIndex = 0
    }
    if (embeddedRemoved.length > 0) {
      // The clause led into a figure that is not there ("Looking at the two
      // watches in the … picture, …"): without the locator it still points.
      working = working.replace(/(^|[.!?]\s+|\n)(Looking|Look)\s+at\s+(?=(?:the|these|those|this|that)\b)/g,
        (_, pre: string, verb: string) => `${pre}${verb === 'Look' ? 'Think about' : 'Thinking about'} `)
      const rest = stripUnbackedFigureReferences(working, false)
      return {
        text: rest.text,
        stripped: true,
        removed: [...embeddedRemoved, ...rest.removed],
      }
    }
    // Cheap reject: nothing here points at anything. Visibility deixis
    // ("here you see…") is a pointer that names no figure noun, so it must
    // keep the text in scope even when no figure noun appears — tested
    // unanchored here (it may open a LATER sentence), then re-tested anchored
    // per sentence below.
    const hasVisibilityDeixis =
      /\b(?:here\s+(?:you|we)\s+(?:can\s+|will\s+|'ll\s+)?see|as\s+(?:you|we)\s+can\s+see|you\s+can\s+see\s+(?:here|above|below))\b/i.test(text)
    if (!STRONG_FIGURE_NOUN.test(text) && !WEAK_FIGURE_NOUN.test(text) && !hasVisibilityDeixis
      && !REMNANT_ANYWHERE_RE.test(text)) {
      return { text, stripped: false, removed: [] }
    }

    const removed: string[] = []
    const paragraphs = text.split(/\n{2,}/)

    const cleanedParagraphs = paragraphs.map((paragraph) => {
      const sentences = paragraph.split(/(?<=[.!?])\s+/)
      const kept = sentences.map((sentence) => {
        const s = sentence.trim()
        if (s.length === 0) return ''

        // Remnants of a removed text diagram — see ARROW_FOLLOW_RE.
        if (!s.includes('?')) {
          const repaired = repairRemnant(s)
          if (repaired !== null) {
            removed.push(s)
            return repaired
          }
        }

        // Shape 0: a leading VISIBILITY-DEIXIS opener ("Here you see …", "As
        // you can see, …"). It names no figure noun, so shape 1/2 below never
        // catch it — but with no figure attached it is a claim that something
        // is on screen. Strip the opener and keep whatever real content
        // follows; drop the whole sentence only if nothing usable remains and
        // it is not a question. A question is never removed.
        if (!s.includes('?')) {
          const m = s.match(VISIBILITY_DEIXIS_RE)
          if (m) {
            const rest = s.slice(m[0].length).trim()
            // Keep the remainder only when it carries real content: it starts
            // like a sentence AND has at least three words. "Here you see it."
            // leaves "It." — a fragment worse than dropping the whole claim.
            const restWords = rest.split(/\s+/).filter(Boolean).length
            if (rest.length > 0 && /^[A-Za-z0-9]/.test(rest) && restWords >= 3) {
              removed.push(m[0].trim())
              return rest.charAt(0).toUpperCase() + rest.slice(1)
            }
            // Nothing substantive follows the claim — the sentence was only
            // the claim, so it goes.
            removed.push(s)
            return ''
          }

          // Shape 0b: a figure noun in SUBJECT position asserting the figure is
          // present ("The diagram shows nitrogen in the center…"), including
          // one preceded by an unpunctuated leading label ("Light ↓ This
          // diagram shows…" — see LEADING_LABEL_RE/hasFigureSubjectClaim).
          // The whole sentence is a claim about a figure that is not there,
          // so it goes — the surrounding paragraphs carry the teaching.
          if (hasFigureSubjectClaim(s)) {
            removed.push(s)
            return ''
          }

          // Shape OFFER: "Here's a diagram of X:" with nothing rendered
          // behind it. Rewritten, not deleted — see honestifyFigureOffer.
          const honest = honestifyFigureOffer(s)
          if (honest !== null) {
            removed.push(s)
            return honest
          }
        }

        // Shape 2 first: a pointing clause in FRONT of real content. Handled
        // before shape 1 so a sentence carrying both is trimmed, not deleted.
        //
        // THE BOUNDARY, FIXED. The dash class used to be bare `[—–-]` — any
        // hyphen counted, including one with no whitespace on either side.
        // That is indistinguishable from a hyphen INSIDE A WORD, and it broke
        // sentences it should only have trimmed: "…and these are action-
        // reaction pairs." has a hyphen at "action-reaction", which the old
        // regex happily took as ITS clause boundary — miles past the real
        // pointer clause — mangling the output down to a fragment like
        // "Reaction pairs." with all the real content gone. A bare hyphen
        // now counts only with whitespace on both sides (`5 - 1`, a genuine
        // stylistic dash), never mid-word. A comma is also now a valid
        // boundary, since "In the figure shown above, you can see…" is at
        // least as common a construction from a model as the em-dash form —
        // and every boundary in the sentence is tried in turn (see
        // findPointerClauseHead), not just the first, so a leading vocative
        // before the real clause ("claudeTest, look at the diagram — …")
        // still finds the em-dash after failing on the comma.
        const head = findPointerClauseHead(s)
        if (head !== null) {
          const rest = s.slice(head.length).trim()
          // A REPAIR MUST NOT LEAVE A SENTENCE STARTING MID-THOUGHT.
          //
          // Measured on the real turn "When we look at the numbers highlighted
          // on the number line on your screen—2, 3, 5, 7, 11, and 13—each of
          // these numbers can only be divided evenly by 1 and by itself": the
          // pointing head carried the sentence's subject, so cutting it left
          // "2, 3, 5, 7, 11, and 13—each of these numbers…", which reads as a
          // fragment. When the remainder does not begin like a sentence, the
          // whole sentence goes instead — a clean turn beats a mangled one,
          // and the surrounding paragraphs carry the teaching.
          if (rest.length > 0 && /^[A-Za-z]/.test(rest)) {
            removed.push(head.trim())
            return rest.charAt(0).toUpperCase() + rest.slice(1)
          }
          if (rest.length > 0 && !s.includes('?')) {
            removed.push(s)
            return ''
          }
        }

        // Shape 1: the whole sentence is the pointer. Never a question — a
        // question is content the learner is expected to answer, and removing
        // it would silently change what the turn asked.
        //
        // Two independent ways a sentence earns this: an explicit on-screen
        // locator (the original, broader path — catches a weak noun too,
        // since namesAFigure gates WEAK behind ON_SCREEN already), or the
        // narrower DIRECT_POINTER_RE shape below, which needs no locator
        // because "look at the diagram" is already the claim on its own.
        const isPointer =
          !s.includes('?') &&
          ((POINTING_VERB.test(s) && namesAFigure(s) && ON_SCREEN.test(s)) ||
            isPreposedLocatorClaim(s) ||
            DIRECT_POINTER_RE.test(s))
        if (isPointer) {
          removed.push(s)
          return ''
        }

        return s
      })

      return rejoinSentences(paragraph, sentences, kept)
    })

    // A drawing's stray label ("Light") is only recognisable as one when the
    // drawing around it was just found and removed; on its own a two-word
    // paragraph is left alone.
    const paragraphsOut = removed.length > 0
      ? cleanedParagraphs.filter((p) => {
          if (!isOrphanLabelParagraph(p)) return true
          removed.push(p.trim())
          return false
        })
      : cleanedParagraphs
    const out = paragraphsOut.filter((p) => p.trim().length > 0).join('\n\n').trim()
    // Never hand back an empty turn. If the figure reference WAS the whole
    // message there is nothing safe to say, so the original stands and the
    // caller's log records that it could not be repaired.
    if (out.length === 0) return { text, stripped: false, removed: [], onlyPointer: removed.length > 0 }
    if (removed.length === 0) return { text, stripped: false, removed: [] }
    return { text: out, stripped: true, removed }
  } catch {
    return { text, stripped: false, removed: [] }
  }
}

/**
 * CHEM-036 / CHEM-117 / CHEM-086 (2026-10-05, chemistry real-learner run):
 * "i dont understand this picture" in a lesson with NO figure was answered as
 * if one existed — "it can be confusing when the picture seems to say
 * 'nothing is happening'… We'll circle back to the picture in a moment", a
 * bathtub story, a treasure map. The pointer stripper above only knows
 * locator shapes ("in the figure on your screen"); a sentence that talks
 * about "the picture" as a thing on screen is a different shape.
 *
 * For that one turn kind (the learner asked about a figure, none is on
 * screen): every sentence that refers to a picture/figure/diagram as present
 * goes, and the reply opens by saying there is none. Teaching sentences stay.
 */
const PRESENT_FIGURE_RE = /\b(?:the|this|that|your)\s+(?:picture|figure|diagram|image|drawing|graph|chart|illustration)\b/i
const HONEST_NONE_RE = /\b(?:no|not\s+(?:a|any)|don'?t\s+have\s+(?:a|any)|isn'?t\s+(?:a|any))\s+(?:picture|figure|diagram|image)\b/i
export const NO_FIGURE_ON_SCREEN = 'There is no picture in this lesson yet, so let me say it in words.'

export function answerFigureQuestionWithoutFigure(text: string, conceptFallback?: string | null): { text: string; changed: boolean } {
  const src = (text ?? '').trim()
  if (HONEST_NONE_RE.test(src)) return { text, changed: false }
  const kept = keepSentences(src, src.match(SENTENCE_RE) ?? [], (x) => {
    const s = x.trim()
    if (!s || PRESENT_FIGURE_RE.test(s)) return false
    // "Let me know so I can describe it clearly for you." — measured live
    // (2026-10-05, chem.bond.polar-molecules): what is left after the picture
    // talk goes is often a promise, not teaching.
    return !/^(?:let me know|tell me|just say)\b/i.test(s)
  })
  // A reply that was ALL about the missing picture leaves nothing to read:
  // the concept's own description (retrieval, not invention) takes its place.
  const thin = (kept.match(/\S+/g) ?? []).length < 15
  const body = thin && conceptFallback ? [kept, conceptFallback].filter(Boolean).join(' ') : kept
  return { text: body ? `${NO_FIGURE_ON_SCREEN} ${body}` : NO_FIGURE_ON_SCREEN, changed: true }
}

// ── ISSUE A (2026-10-10 live re-drive): the no-figure evidence gate ─────────
/**
 * Production 2026-10-10, 3 of 18 chemistry lessons (`chem.kinet.rate-law`,
 * `chem.elect.corrosion`, `chem.org.arrow-pushing`): "i dont understand this
 * picture. what is it showing?" with no figure in the learner's browser was
 * answered "I'm sorry you can't see a picture right now, so let me describe it
 * for you. The figure has concentration … on the horizontal axis … Three
 * different lines are drawn" / "let me describe what it normally shows" /
 * "such pictures usually show …". Two causes:
 *  1. availability was read from the server's held-figure session
 *     (`session.turns > 0`), server-only state the browser may never have
 *     received — so the honest answer above was skipped;
 *  2. where it did run it removed only sentences naming "the/this picture";
 *     an imagined description ("Three different lines are drawn: 1. A straight
 *     line passing through the origin …") has no such words.
 *
 * The gate is therefore built on evidence of what the LEARNER has:
 *  - a figure in THIS response's payload, or
 *  - a figure the rendered-reality log (written only when a figure is actually
 *    sent; cleared at every lesson open) records for this concept, or
 *  - a photo the learner sent through the camera button (`📸`, /api/vision).
 * Nothing else — not a card's server-only assetId, not registry metadata, not
 * the held-figure session — counts. With none of these, the whole model reply
 * is replaced by a deterministic one: no picture is visible, how to send one,
 * and the idea taught from the lesson's own authored text. Nothing in it can
 * describe a figure, because none of it is model-written.
 */
export function figureAvailableToLearner(input: {
  figureInThisResponse: boolean
  renderedLog: ReadonlyArray<{ matchedConcept: string | null }>
  conceptId: string | null | undefined
  recentLearnerMessages: readonly string[]
}): boolean {
  if (input.figureInThisResponse) return true
  if (input.conceptId && input.renderedLog.some((e) => e.matchedConcept === input.conceptId)) return true
  return input.recentLearnerMessages.some((m) => /^\s*📸/u.test(m ?? ''))
}

export const NO_FIGURE_LEAD =
  "There is no picture in this lesson yet, so I can't tell you what one shows. "
  + "If you have a picture from somewhere else, send it with the camera button and I'll look at it. Here is the idea in words:"

/** A sentence, with any closing quote or bracket after its full stop (the quote used to be left out of the match and lost). */
const SENTENCE_RE = /(?:[^.!?\n]|[.!?](?=[^\s"'’”)\]]))+(?:[.!?]+["'’”)\]]*|(?=\n)|$)/g
/** Sentences of authored text that point at a figure (an authored explanation may have been written beside one). */
export function withoutFigureSentences(text: string): string {
  const src = text ?? ''
  return keepSentences(src, src.match(SENTENCE_RE) ?? [], (x) => {
    const s = x.trim()
    return Boolean(s) && !PRESENT_FIGURE_RE.test(s) && !/\b(?:beside this message|on (?:your|the) screen|shown (?:here|below|above))\b/i.test(s)
  })
}

export function noFigureAnswer(teaching: string | null | undefined): string {
  const body = withoutFigureSentences(teaching ?? '').trim()
  return body ? `${NO_FIGURE_LEAD}\n\n${body}` : NO_FIGURE_LEAD.replace(/ Here is the idea in words:$/, '')
}

/**
 * Production 2026-10-10 on cf79346 (chem.kinet.rate-law, a recovery turn): a
 * figure HAD been shown earlier in the lesson ("Determining Rate Law and Order
 * via Initial-Rate Method"), so a picture was genuinely available — and the
 * reply said "I'm sorry you can't see a picture right now, so let me describe
 * what a typical illustration … would show. Usually the diagram has two parts…",
 * and later "Picture yourself with a simple flow chart…". A reply that denies
 * a figure the learner has, or describes a typical / imagined one, is not an
 * answer from the figure's evidence.
 */
export const DENIES_OR_IMAGINES_FIGURE_RE = new RegExp([
  String.raw`\b(?:can(?:'|’)?t|cannot|can not|unable to|not able to|don(?:'|’)?t|do not|am not)\s+(?:see|seeing|view|show|display)\b[^.!?\n]{0,40}\b(?:picture|figure|diagram|image|illustration)`,
  String.raw`\bno\s+(?:picture|figure|diagram|image)\b`,
  String.raw`\b(?:typical|usual|generic|such)\s+(?:picture|figure|diagram|illustration|image|graph)s?\b`,
  String.raw`\b(?:usually|normally|typically|generally)\s+(?:shows?|has|have|looks?|contains?|depicts?)\b`,
  String.raw`\bwould\s+(?:show|look like|depict|contain)\b`,
  String.raw`\bpicture yourself\b`,
  String.raw`\bimagine\s+(?:a|the|that)\s+(?:picture|diagram|figure|flow ?chart|graph|drawing)\b`,
].join('|'), 'i')

const LABEL_MAX_CHARS = 48
/** A label the renderer writes on the figure, as against drawn-list entries and step narration. */
function isWrittenLabel(t: string): boolean {
  return t.length > 0 && t.length <= LABEL_MAX_CHARS && !/^drawn: /.test(t) && !/(?:…|\.\.\.)$/.test(t) && !/[.!?]\s+\S/.test(t)
}

/** The deterministic answer about a figure the learner has, built only from what the renderer drew. */
export function figureEvidenceAnswer(
  drawn: { caption: string | null; text: string[] } | null | undefined,
  fallbackSemantics: string | null | undefined,
  where: 'this-message' | 'earlier',
  teaching: string | null | undefined,
): string {
  const place = where === 'this-message' ? 'The picture with this message' : 'The picture for this lesson is further up in our chat. It'
  // The caption the semantics layer builds is "<title> — <teaching goal>"; the
  // goal is an authoring note, clipped at 160 characters, so it was read out to
  // the learner cut mid-sentence (math.real.convergence-sequences, 2026-10-15).
  // Only the title is on the figure.
  const caption = (drawn?.caption?.trim() || (fallbackSemantics ?? '').replace(/^A 3D scene:\s*/i, '').trim() || null)
    ?.split(' — ')[0].trim() || null
  // "drawn: …" lists what is drawn, not words written on the figure (it was
  // read out as a label on 31bafe03). The evidence also carries step narration
  // (sentences, clipped at 120 characters in the stored copy); a sentence is not
  // "a word written on" the figure, so only short labels are read out.
  const text = (drawn?.text ?? []).map((t) => t.trim()).filter(isWrittenLabel).slice(0, 12)
  const parts: string[] = []
  parts.push(caption ? `${place} is titled “${caption}”.` : `${place} is the figure shown for this idea.`)
  if (text.length) parts.push(`The words written on it are: ${text.map((t) => `“${t}”`).join(', ')}.`)
  parts.push(text.length ? 'Tell me which of those parts is confusing and I will explain it.' : 'Tell me which part of it is confusing and I will explain it.')
  const body = withoutFigureSentences(teaching ?? '').trim()
  return body ? `${parts.join(' ')}\n\n${body}` : parts.join(' ')
}

// ── A-2 (production 2026-10-10 on 76c2edd): claims about a REAL figure ─────
/**
 * chem.kinet.rate-law, a figure ("Determining Rate Law and Order via
 * Initial-Rate Method") shown earlier in the lesson. Two replies described a
 * picture that is not that figure, without denying it or calling it typical:
 *   "One side (the horizontal line) shows how much tomato you have … In the
 *    sketch, moving farther right … changes the height of the stack"
 *   "The boxes represent the concentrations of reactants A and B; the arrow
 *    shows they combine to give a rate …"
 * The check below reads every sentence that points at a figure and keeps it
 * only when what it claims is on the figure is in the figure's evidence (its
 * caption and every label the renderer draws). It removes a sentence that
 *  - dresses an analogy up as the figure ("picture yourself", "in the sketch"),
 *  - names a structure the figure does not have (axes, horizontal/vertical
 *    lines, curves, stacks, bars, a grid, a table),
 *  - quotes a label as written on the figure that is not on it, or
 *  - says what a box/arrow/part "represents" naming nothing on the figure.
 * Positions and colours are not judged here (figureFidelity owns colours).
 * Pure.
 */
export interface FigureEvidence {
  caption: string | null
  text: string[]
  /** The figure's steps/boxes IN ORDER (title + note), when it has an order. */
  order?: string[]
}

/** Evidence from a described payload: caption, every readable label, step text, and labels named in elements. */
export function evidenceFromSemantics(sem: { caption?: string | null; readable?: string[]; steps?: string[]; elements?: string[] } | null | undefined): FigureEvidence {
  const quoted = (sem?.elements ?? []).flatMap((e) => Array.from(String(e).matchAll(/"([^"]{1,120})"/g)).map((m) => m[1]))
  const text = Array.from(new Set([...(sem?.readable ?? []), ...(sem?.steps ?? []), ...quoted].map((t) => String(t).trim()).filter(Boolean)))
  return { caption: sem?.caption ?? null, text: text.slice(0, 24) }
}

const AXIS_PRIMITIVES = ['axes', 'x-axis', 'y-axis', 'horizontal axis', 'vertical axis', 'horizontal line', 'vertical line']
const near = (a: number, b: number) => Math.abs(a - b) < 1e-6
/** Two arrows from the same origin, one horizontal and one vertical. */
function hasAxes(arrows: Array<{ from?: number[]; to?: number[] }>): boolean {
  const ok = (a: { from?: number[]; to?: number[] }) => Array.isArray(a.from) && Array.isArray(a.to) && a.from.length >= 2 && a.to.length >= 2
  const horiz = arrows.filter((a) => ok(a) && near(a.from![1], a.to![1]) && !near(a.from![0], a.to![0]))
  const vert = arrows.filter((a) => ok(a) && near(a.from![0], a.to![0]) && !near(a.from![1], a.to![1]))
  return horiz.some((h) => vert.some((v) => near(h.from![0], v.from![0]) && near(h.from![1], v.from![1])))
}
/** A path whose points all lie on one straight line (two-point stubs included). */
function isStraight(points: number[][] | undefined): boolean {
  const pts = (points ?? []).filter((p) => Array.isArray(p) && p.length >= 2)
  if (pts.length < 3) return true
  const [a, b] = [pts[0], pts[pts.length - 1]]
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1
  return pts.every((p) => Math.abs((b[0] - a[0]) * (a[1] - p[1]) - (a[0] - p[0]) * (b[1] - a[1])) / len < 1e-3 * len)
}

/** Evidence straight from a payload: the described semantics plus what a spec draws beyond them (step notes, axis labels). */
export function evidenceFromPayload(
  payload: { renderer?: string; visualSpec?: unknown; sceneSpec?: unknown; visualType?: unknown } | null | undefined,
  describe: (p: never) => { caption?: string | null; readable?: string[]; steps?: string[]; elements?: string[] },
): FigureEvidence {
  const base = evidenceFromSemantics(payload ? describe(payload as never) : null)
  const spec = (payload?.visualSpec ?? null) as Record<string, unknown> | null
  const extra: string[] = []
  // What is DRAWN, not only what is written (production on 9a0cee7a: the
  // innate-behaviour scene draws two line stubs, the photosynthesis scene an arrow).
  const drawn = new Set<string>()
  type DrawnObject = { type?: string; from?: number[]; to?: number[]; points?: number[][] }
  const scene = (payload?.sceneSpec ?? null) as { steps?: Array<{ objects?: DrawnObject[] }>; objects?: DrawnObject[] } | null
  const arrows: DrawnObject[] = []
  for (const o of [...(scene?.objects ?? []), ...(scene?.steps ?? []).flatMap((st) => st?.objects ?? [])]) {
    if (o?.type === 'arrow' || o?.type === 'vector') { drawn.add('arrow'); arrows.push(o) }
    if (o?.type === 'line' || o?.type === 'bond') { drawn.add('line'); drawn.add('straight line') }
    if (o?.type === 'path') {
      drawn.add('line')
      if (!isStraight(o.points)) { drawn.add('curve'); drawn.add('plotted curve') }
    }
    if (o?.type === 'node' || o?.type === 'point') drawn.add('marked point')
    if (o?.type === 'box' || o?.type === 'rect') drawn.add('box')
  }
  // A-2 graph false positives (production d10f8a09, 2026-10-11): a scene's
  // axes are two arrows from one origin, one horizontal and one vertical
  // (phys.mech.stress-strain) — "this arrow points to the vertical axis" was
  // removed because nothing said the figure HAS axes.
  if (hasAxes(arrows)) for (const t of AXIS_PRIMITIVES) drawn.add(t)
  if (spec?.type === 'process_flow' || spec?.type === 'flowchart') { drawn.add('box'); drawn.add('arrow') }
  // GraphRenderer draws a grid, both axes (with tick numbers and the axis
  // names), the curve of the equation — or, on a count axis, points only —
  // and the title with the equation (math.arith.square-roots: "The
  // horizontal line is the x-axis", "the curve" were removed).
  if (spec?.type === 'graph') {
    for (const t of AXIS_PRIMITIVES) drawn.add(t)
    drawn.add('grid'); drawn.add('tick numbers')
    if (isCountAxis(typeof spec.xLabel === 'string' ? spec.xLabel : null)) drawn.add('plotted points')
    else { drawn.add('curve'); drawn.add('plotted curve') }
    if (typeof spec.equation === 'string') extra.push(spec.equation)
  }
  if (drawn.size > 0) extra.push(`drawn: ${Array.from(drawn).sort().join(', ')}`)
  if (spec) {
    for (const k of ['title', 'xLabel', 'yLabel', 'caption']) if (typeof spec[k] === 'string') extra.push(spec[k] as string)
    if (Array.isArray(spec.steps)) for (const st of spec.steps as Array<Record<string, unknown>>) {
      if (typeof st?.title === 'string') extra.push(st.title)
      if (typeof st?.note === 'string') extra.push(st.note)
    }
  }
  const order: string[] = []
  if (spec && Array.isArray(spec.steps)) {
    for (const st of spec.steps as Array<Record<string, unknown>>) {
      const t = [st?.title, st?.note].filter((x) => typeof x === 'string').join(' — ')
      if (t) order.push(t)
    }
  } else if (scene?.steps && (payload?.sceneSpec as { sceneType?: string }).sceneType === 'process') {
    for (const st of scene.steps as Array<{ narration?: string }>) if (typeof st?.narration === 'string' && st.narration.trim()) order.push(st.narration.trim())
  }
  return {
    caption: base.caption,
    text: Array.from(new Set([...base.text, ...extra.map((t) => t.trim()).filter(Boolean)])).slice(0, 32),
    ...(order.length >= 2 && { order: order.slice(0, 12) }),
  }
}

/**
 * The copy kept in the rendered-reality log for later questions: labels and
 * stage text are capped at 120 characters each (session size); the "drawn: …"
 * list is kept whole — cut at 120 it lost "x-axis, y-axis" and accurate axis
 * sentences were removed (31bafe03, math.arith.square-roots).
 */
export function evidenceForLog(ev: FigureEvidence): { caption: string | null; text: string[] } {
  return { caption: ev.caption, text: ev.text.map((t) => (/^drawn: /.test(t) ? t : t.slice(0, 120))).slice(0, 24) }
}

export const FIGURE_POINTING_RE = /\b(?:(?:the|this|that|your)\s+(?:picture|figure|diagram|image|sketch|drawing|chart|graph|flow ?chart|illustration)|in the (?:sketch|drawing)|box(?:es)?|arrows?|labell?ed|labels?|(?:left|right)[- ]hand side|on the (?:left|right)|at the (?:top|bottom)|(?:top|bottom) (?:left|right)|the (?:horizontal|vertical) (?:line|axis)|the [xy][- ]?axis|the axes|the curve|one side|the other side|the (?:two|three|four) (?:straight |dashed |dotted |coloured |colored )?lines)\b/i
const FIGURE_NOUN_RE = /\b(?:picture|figure|diagram|image|sketch|drawing|chart|graph|illustration)\b/i
const ANALOGY_AS_FIGURE_RE = /\b(?:picture yourself|imagine|think of (?:it|this|the (?:picture|figure|diagram)) (?:as|like)|as if)\b/i
const STRUCTURE_RE = /\b(x[-‐‑ ]?axis|y[-‐‑ ]?axis|axis|axes|horizontal (?:line|axis)|vertical (?:line|axis)|(?:two|three|four) (?:straight |dashed |dotted |coloured |colored )?lines|curves?|plotted|bar chart|bars|grid|stacks?|(?:the|this|that) sketch|slope|peaks?|plateau|pie chart|table)\b/gi
const LABEL_CLAIM_RE = /\b(?:labell?ed|labels?|written|titled|marked|caption|heading)\b|\b(?:label|box|figure|picture|diagram|caption|title|heading|sign|panel|it)\s+(?:\w+\s+){0,2}?(?:reads?|says)\b/i
const EXPLAINS_PART_RE = /(?:\b(?:the|this|that|these|those)\s+|^[\s\-*•]*)(?:[\w*]+\s+){0,2}?\**(?:box(?:es)?|arrows?|sections?|parts?|sides?|lines?)\b[^.!?]{0,60}\b(?:represents?|stands? for|shows?|means?)\b/i
/** "grey arrow", "right side (blue)": a bolded description of a part, not a quoted label. */
const PART_WORDS_RE = /\b(?:(?:top|bottom|upper|lower|left|right|centre|center|middle)(?:[- ]hand)?|red|blue|green|orange|purple|grey|gray|black|white|yellow|pink|brown|teal|light|dark|arrows?|box(?:es)?|sides?|lines?|sections?|panels?|parts?|areas?|labell?ed|markers?|curves?|points?|dots?|straight|curved|dashed|dotted|smooth|thin|thick|the|a|an|and)\b/gi
function onlyPartWords(term: string): boolean {
  return term.replace(PART_WORDS_RE, '').replace(/[()\s,.-]+/g, '').length === 0
}
const SLOPE_WORDING = new Set(['exactly', 'simply', 'just', 'really', 'actually', 'basically', 'called', 'known', 'value', 'ratio', 'quotient', 'amount', 'measure', 'number', 'divided', 'over', 'equal', 'same', 'what', 'tells', 'gives', 'which', 'that'])
const SLOPE_MEANING_RE = /\bslope\b(?:\s+(?:labell?ed|marked|called)\s+\**\s*[“"][^”"]{1,30}[”"])?\**(?:\s+of\s+[^.;,]{1,40}?)?\s+(?:is|represents?|equals?|gives?|shows?|stands? for|means?|tells? (?:you|us))\s+(?:the\s+|a\s+|an\s+)?([^.;,()–—]{2,60})/gi
const ORDINALS: Record<string, number> = { first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, last: -1, final: -1 }
const ORDINAL_CLAIM_RE = /\b(first|second|third|fourth|fifth|sixth|seventh|eighth|last|final)(?:\s+(?:box|step|stage|one))?\s+(?:represents?|shows?|indicates?|is|stands? for|contains?|says)\s+([^,;.]{3,80})/gi
const POSITION_OR_COLOUR_RE = /^(?:(?:top|bottom|upper|lower)\s*)?(?:left|right|centre|center|middle|top|bottom)(?:\s+(?:left|right|side))?$|^(?:red|blue|green|orange|purple|grey|gray|black|white|yellow|pink|brown|teal)$/i
const STOP = new Set(['this', 'that', 'with', 'from', 'they', 'them', 'their', 'there', 'which', 'when', 'what', 'into', 'than', 'then', 'also', 'each', 'shows', 'show', 'represent', 'represents', 'picture', 'figure', 'diagram', 'boxes', 'arrow', 'arrows', 'part', 'parts', 'side', 'here', 'just', 'like'])
const norm = (t: string): string => (t ?? '').toLowerCase().replace(/[‐-―−]/g, '-').replace(/[“”"*’‘']/g, '').replace(/\s+/g, ' ').trim()
const SUBSCRIPTS: Record<string, string> = { '₀': '0', '₁': '1', '₂': '2', '₃': '3', '₄': '4', '₅': '5', '₆': '6', '₇': '7', '₈': '8', '₉': '9', 'ₐ': 'a', 'ₑ': 'e', 'ₒ': 'o', 'ₓ': 'x', 'ₙ': 'n', 'ₘ': 'm', 'ₖ': 'k', 'ₜ': 't', 'ₚ': 'p', 'ₛ': 's' }
/**
 * Spacing around operators and subscript notation do not change a label:
 * "stress F / A" = "stress F/A"; T(c), \(T_c\), T₍c₎ and T_c are one symbol
 * (phys.mod.superconductivity, 16888708).
 */
const tight = (t: string): string => t
  .replace(/\\[()[\]]/g, '')
  .replace(/[₀-₉ₐₑₒₓₙₘₖₜₚₛ]/g, (c) => SUBSCRIPTS[c] ?? c)
  .replace(/[₍₎]/g, '')
  .replace(/([a-z])_\{?([a-z0-9]{1,3})\}?/gi, '$1$2')
  .replace(/([a-z])\(([a-z0-9])\)/gi, '$1$2')
  .replace(/\s*([/=×·+*^−-])\s*/g, '$1')
  // "v = 0.8 c" for the label "v = 0.8c": a number and its unit (phys.rel.length-contraction, 2027-01-01; the true line was removed).
  .replace(/(\d)\s+(?=[a-zμω°%]{1,3}\b)/gi, '$1')
  // "stress (F / A)" for the label "stress F/A" (3cd4398f): brackets are
  // dropped on both sides, the words and symbols must still match.
  .replace(/[()]/g, ' ').replace(/\s+/g, ' ').trim()
const stemWord = (w: string): string => w.replace(/(?:es|s)$/, '')
const contentWords = (t: string): string[] => (norm(t).match(/[a-z]{4,}/g) ?? []).filter((w) => !STOP.has(w))

export function checkFigureClaims(reply: string, evidence: FigureEvidence): { text: string; removed: string[] } {
  const ev = norm([evidence.caption ?? '', ...evidence.text].join(' | '))
  // Meaning comes from written labels and stage text, never from the list of
  // drawn primitives ("Grey arrows run along the curve to show the direction
  // of increasing load" must not pass on "curve", 16888708).
  const evWords = new Set(contentWords([evidence.caption ?? '', ...evidence.text.filter((t) => !/^drawn: /.test(t))].join(' | ')).map((w) => w.replace(/(?:es|s)$/, '')))
  const evTight = tight(ev)
  const entryTexts = [evidence.caption ?? '', ...evidence.text].filter(Boolean)
  const entries = entryTexts.map((e) => new Set(contentWords(e).map(stemWord)))
  const slopeEntries = entryTexts.filter((e) => /\bslope\b/i.test(e)).map((e) => new Set(contentWords(e).map(stemWord)))
  const labels = [evidence.caption ?? '', ...evidence.text].map(norm).filter((l) => l.length >= 3)
  const removed: string[] = []
  // Split as the grounded prose check does, keeping every character.
  const parts = (reply ?? '').split(/(?<=[.!?])(\s+)|(\n+)/).filter((p) => p !== undefined)
  const out: string[] = []
  for (const p of parts) {
    const s = p ?? ''
    if (!s.trim() || !/[A-Za-z]{2,}/.test(s) || !FIGURE_POINTING_RE.test(s)) { out.push(s); continue }
    // A question to the learner claims nothing about the figure.
    if (/\?\s*(?:\*\*|["”’])?\s*$/.test(s)) { out.push(s); continue }
    let bad = false
    if (ANALOGY_AS_FIGURE_RE.test(s) && FIGURE_NOUN_RE.test(s)) bad = true
    if (!bad) {
      for (const m of s.matchAll(STRUCTURE_RE)) {
        const w = norm(m[1])
        const key = /^(?:two|three|four) /.test(w) ? 'line' : w.replace(/^(?:the|this|that) /, '').replace(/^([xy])[\s-]?axis$/, '$1-axis').replace(/s$/, '')
        if (!ev.includes(key)) { bad = true; break }
      }
    }
    if (!bad && LABEL_CLAIM_RE.test(s)) {
      // A quoted label inside a bolded part description ("**Blue line labeled
      // “slope = E”**") is judged on its own; the bold remainder is a part
      // description (stress-strain, d10f8a09).
      // A quoted word glossed in brackets — "(the “radicand”)" — names a term,
      // it does not claim a label (34faa394, square roots).
      const glossFree = s.replace(/\(\s*(?:the|a|an|called|i\.e\.,?|aka)?\s*(?:“[^”]{1,40}”|"[^"]{1,40}")\s*\)/gi, ' ')
        // A label the sentence DENIES is not claimed: "labelled “slope = E”,
        // not “yield point”" (controlled production run on ae3ef570).
        .replace(/\b(?:not|never|rather than|instead of)\s+(?:[\w’']+\s+){0,2}?\**\s*(?:“[^”]{1,80}”|"[^"]{1,80}")\s*\**/gi, ' ')
      // One-character quotes count as a quoted label too (“E”, f6a1170c), so the
      // bold around them stays emphasis; the length filter below skips them.
      const quotedTerms = Array.from(glossFree.matchAll(/“([^”]{1,80})”|"([^"]{1,80})"/g)).map((m) => m[1] ?? m[2] ?? '')
      // A bold-wrapped quote (**“Simple reflex”**) goes with its asterisks, or
      // the leftover "**" pairs would wrap the text between two labels.
      const unquoted = glossFree.replace(/\*\*\s*(?:“[^”]{0,80}”|"[^"]{0,80}")[,.;:!?]?\s*\*\*/g, ' ').replace(/“[^”]{0,80}”|"[^"]{0,80}"/g, ' ')
      const boldTerms = Array.from(unquoted.matchAll(/\*\*([^*]{1,80}?)\*\*/g)).map((m) => m[1] ?? '')
      // A sentence that quotes its label uses bold only for emphasis ("At
      // **4 kelvin** … the label “R = 0 below T_c = 7.2 K”").
      const terms = [...quotedTerms, ...(quotedTerms.length > 0 ? [] : boldTerms)].map((t) => norm(t).replace(/[,.;!]+$/, '').trim())
        .filter((t) => t.length >= 2 && !POSITION_OR_COLOUR_RE.test(t) && !/[:?]\s*$/.test(t) && !onlyPartWords(t))
      for (const t of terms) {
        if (ev.includes(t) || labels.some((l) => l.length >= 4 && t.includes(l))) continue
        // "stress F / A" for the label "stress F/A": spacing around operators.
        if (evTight.includes(tight(t))) continue
        // A label restated in words ("stress = force / area" for "stress F/A"):
        // every content word, at least two, in ONE label or stage text.
        const tw = contentWords(t).map(stemWord)
        if (tw.length >= 2 && entries.some((e) => tw.every((w) => e.has(w)))) continue
        bad = true; break
      }
    }
    const partClaim = !bad && !/“|"|\*\*/.test(s) ? EXPLAINS_PART_RE.exec(s) : null
    if (partClaim) {
      // Only what the part is said to show is judged — the words after the
      // verb ("… the curve shows y = √x"), not the whole sentence: production
      // a60b6397 removed "On the graph, the horizontal line is the x-axis and
      // the curve shows y = √x." A meaning of symbols only is left to the
      // label rules.
      const meaning = s.slice(partClaim.index + partClaim[0].length).split(/[.;!?]/)[0] ?? ''
      const said = Array.from(new Set(contentWords(meaning).map((w) => w.replace(/(?:es|s)$/, ''))))
      const overlap = said.filter((w) => evWords.has(w))
      const part = /\b(box|arrow|line)/i.exec(partClaim[0])?.[1]?.toLowerCase()
      const partDrawn = part ? new RegExp(`drawn: [^|]*\\b${part}`).test(ev) : false
      if (said.length > 0 && overlap.length < Math.min(partDrawn ? 1 : 2, said.length)) bad = true
    }
    if (!bad) {
      // What the slope MEANS must come from the figure (a label or its stage
      // text): "slope = E … the slope is Young's modulus" (stress-strain)
      // supports "Young's modulus", never "the breaking stress".
      for (const m of s.matchAll(SLOPE_MEANING_RE)) {
        // "its slope is labelled “slope = E”" names a label (checked above),
        // not a meaning (1d41551f, stress-strain).
        if (/^\s*\**\s*(?:labell?ed|marked|called|written|shown|drawn|given)\b/i.test(m[1])) continue
        // "exactly the ratio of stress to strain" for "E = stress/strain":
        // wording words are not part of the claim.
        // A possessive names whose property it is ("the material's Young's
        // modulus", 34faa394), not what the slope is.
        const said = contentWords(m[1].replace(/\b[\w-]+(?:’|')s\b/g, ' ')).map(stemWord).filter((w) => !SLOPE_WORDING.has(w))
        if (said.length === 0) continue
        if (!slopeEntries.some((e) => said.every((w) => e.has(w)))) { bad = true; break }
      }
    }
    if (!bad && evidence.order && evidence.order.length >= 2) {
      // "the first box represents the reactants, the second shows …": each
      // ordinal claim must share a word with THAT step (rate-law, f32eeb04).
      for (const m of s.matchAll(ORDINAL_CLAIM_RE)) {
        const n = ORDINALS[m[1].toLowerCase()] ?? 0
        const idx = n === -1 ? evidence.order.length - 1 : n - 1
        const step = evidence.order[idx]
        const said = contentWords(norm(m[2])).map((w) => w.replace(/(?:es|s)$/, ''))
        if (said.length === 0) continue
        const stepWords = new Set(step ? contentWords(norm(step)).map((w) => w.replace(/(?:es|s)$/, '')) : [])
        if (!said.some((w) => stepWords.has(w))) { bad = true; break }
      }
    }
    if (bad) { removed.push(s.trim()); continue }
    out.push(s)
  }
  if (removed.length === 0) return { text: reply, removed }
  return { text: out.join('').replace(/\n{3,}/g, '\n\n').replace(/^[ \t]*[-*•][ \t]*$/gm, '').replace(/\n{3,}/g, '\n\n').trim(), removed }
}

/**
 * "It shows a condom, labelled …" with the sentence that named the picture removed (2027-01-02, bio.repro.reproductive-health). The gap the
 * removal leaves — a paragraph that starts with a space — marks it. With a figure on screen "It" becomes "The picture"; with none the
 * sentence describes nothing the learner can see and is dropped.
 */
export function repairOrphanFigurePronoun(text: string, figureOnScreen: boolean): { text: string; changed: boolean } {
  const re = /(^|\n)[ \t]+(?:It|This)(\s+(?:shows|depicts)\s+(?:a|an|the|two|three|four|how)\b)([^.!?\n]*(?:[.!?]+["”’]?|$))/g
  const out = (text ?? '').replace(re, (_m, brk: string, verb: string, rest: string) => (figureOnScreen ? `${brk}The picture${verb}${rest}` : brk))
  return out === text || out.trim().length < 40 ? { text, changed: false } : { text: out, changed: true }
}

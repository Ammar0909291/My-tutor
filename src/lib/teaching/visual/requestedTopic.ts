/**
 * THE TOPIC THE LEARNER NAMED, AND THE WORDS TO DRAW IT FROM.
 *
 * ── THE GAP THIS CLOSES ─────────────────────────────────────────────────────
 * Target resolution matches a learner's words against a KG index. A topic the
 * curriculum has never heard of cannot match, so the engine either drew the
 * LESSON — a figure of something the learner did not ask about — or, once that
 * was stopped, drew nothing at all. Both are wrong for the same reason: the
 * engine had no way to say what "Kubernetes pod scheduling" IS.
 *
 * Two things are needed to draw any topic, and the curriculum was supplying
 * both for free: a NAME (identity, caching, provenance) and TEXT (something to
 * draw from and to be judged against). This module obtains both for a topic the
 * curriculum does not contain.
 *
 * ── WHERE THE TEXT COMES FROM, AND WHY IT IS ALLOWED TO ─────────────────────
 * From the LEARNER'S OWN WORDS: this turn's message, plus their earlier
 * messages in the same session that are about the same topic. Nothing else.
 *
 * Specifically NOT from the model. A description the generator wrote, or that
 * the tutor wrote a turn earlier, is not independent grounding — judging a
 * generated figure against generated prose asks a model whether it agrees with
 * itself, and it does. The learner's words are the one source that is both
 * about the topic they asked about and not produced by the thing being checked.
 *
 * ── WHAT THIS DOES AND DOES NOT GUARANTEE ───────────────────────────────────
 * It guarantees the figure is OF the topic the learner asked about, drawn from
 * what they said about it. It does NOT certify that what they said is true —
 * learners hold misconceptions, and a learner who describes something wrongly
 * must not have that drawn back at them as fact. That is the critic's job and
 * it is a separate one: `correctness` asks whether everything the figure
 * asserts is TRUE, not whether it matches the grounding. A figure that
 * faithfully depicts a learner's misconception is relevant and false, and the
 * critic rejects it on correctness.
 *
 * ── DECLINING IS A NORMAL OUTCOME ───────────────────────────────────────────
 * "Explain Kubernetes pod scheduling" is 33 characters and says nothing about
 * what pod scheduling IS. There is no honest figure to draw from it, so the
 * engine declines and the learner is taught in words. Manufacturing a
 * description to make generation possible is precisely the failure this module
 * exists to avoid.
 *
 * Pure and synchronous. No model, no network, no database, no KG.
 */

import { matchTopicRequest, matchTopicQuestion } from './session'
import { contentWords } from './visualEngine'
import { runtimeTopicIdentity, type TopicIdentity } from './topicIdentity'
import { VISUAL_MEDIUM_NOUNS } from '@/lib/teaching/masteryGate'

/**
 * Connectives that can only ever sit BETWEEN the request phrase and the topic.
 * Trimmed from the front of a candidate title so "explain to me the difference
 * between X and Y" names the difference and not the word "to".
 *
 * A list about English, not about subjects: it cannot grow when the curriculum
 * does, and it never decides WHAT to draw.
 */
const LEADING_CONNECTIVES = new Set([
  'me', 'us', 'to', 'about', 'the', 'a', 'an', 'that', 'this', 'it', 'more',
  'again', 'please', 'briefly', 'exactly', 'basically', 'simply', 'how',
  // Added 2026-08-11, when one content word became enough to NAME a topic for
  // the suppression test. These sit between the request and the real topic and
  // are never the topic themselves: "explain this TOPIC to me" and "explain
  // DIFFERENTLY" would otherwise name "topic" and "differently" and read as
  // requests for something other than the lesson. Same role as "again" and
  // "simply", which were already here. A list about English, not about
  // subjects — it cannot grow when the curriculum does.
  'topic', 'differently', 'simpler', 'detail', 'thing', 'stuff', 'bit',
])

/**
 * REPEAT ADVERBIALS — "say it AGAIN", spelled as a phrase.
 *
 * `LEADING_CONNECTIVES` above already contains `again`, `more`, `simply` and
 * `differently`, because a request to be re-taught names no new subject. But it
 * trims ONE WORD AT A TIME, so it stops dead on the commonest spoken form of
 * the same thing: "one more time" begins with `one`, which is not a connective
 * and never can be ("one" is a real word).
 *
 * MEASURED IN PRODUCTION, PHASE D, on phys.mech.orbital-mechanics. A weak
 * learner typed "please explain one more time simple words" and the runtime
 * extracted the topic "one more time simple words", opened an unresolved-topic
 * excursion on it, and the tutor spent the rest of the lesson teaching how to
 * explain things simply — shoelaces, bicycles, a steering wheel, a board game.
 * Circular Orbital Mechanics was never mentioned again. The lesson ran to the
 * 22-turn cap at check=0 practice=0 and could not close.
 *
 * WHY A PHRASE AND NOT MORE WORDS IN THE SET ABOVE. Both `time` and `word` were
 * measured as single-word additions and both are unsafe on their own: trimming
 * `time` from the front turns "explain time dilation" into "dilation" and, far
 * worse, makes bare "explain time" name nothing — and time IS a physics topic.
 * A leading PHRASE cannot do that: "explain time" does not begin with "one more
 * time", so it is untouched.
 *
 * Anchored to the FRONT for the same reason the word list is: these can only
 * ever sit between the request and the topic. A list about English, not about
 * subjects — it cannot grow when the curriculum does, and it never decides
 * WHAT to draw.
 */
const LEADING_REPEAT_ADVERBIAL =
  /^\s*(?:just\s+)?(?:one\s+more\s+time|one\s+more\s+times|once\s+more|one\s+more|one\s+time)\b[\s,]*/i

/**
 * HOW TO WORD IT, not what to say — "in simple words", "in your own words".
 *
 * The tail of the same production utterance. After LEADING_REPEAT_ADVERBIAL
 * removes "one more time" from "explain one more time simple words", what is
 * left at the front is "simple words", and `simple` alone is not enough to stop
 * it: `simple` is already a discourse noun but `word` is not, so one word
 * survives and the phrase reads as a subject.
 *
 * A PHRASE, and specifically NOT the bare word `word` in DISCOURSE_NOUNS. That
 * was written first and measured: `problem` is ALREADY a discourse noun, so
 * adding `word` made "word problems" — a real mathematics topic — name nothing.
 * Requiring the wording adjective keeps every genuine topic that merely
 * contains "word": "word problems", "sight words", "word equation" are all
 * untouched because none of them is "<wording adjective> words".
 *
 * A list about English, not about subjects.
 */
const LEADING_WORDING_CLAUSE =
  /^\s*(?:in\s+)?(?:very\s+)?(?:simple|simpler|plain|easy|easier|basic|small|short|your\s+own|my\s+own|normal|everyday)\s+(?:words|language|terms|english)\b[\s,]*/i

/** Where a named topic stops: the sentence does, or the learner's aside does. */
const TOPIC_TERMINATORS = /[.?!;:\n—]|\s-\s/

/** A title long enough to be a topic and short enough to be an identity. */
const MAX_TITLE_CHARS = 90

/**
 * Distinct content words a title must carry before it is a NAME rather than a
 * fragment. One word is routinely an adverb ("simply", "properly") that
 * survived the connective trim; two unrelated content words in sequence are a
 * noun phrase.
 */
const MIN_TITLE_WORDS = 2

/**
 * Prepositions and subordinators that, left at the HEAD of a surviving title,
 * mean the phrase modifies the REQUEST rather than naming its object.
 *
 * MEASURED, 2026-09-13, against 31 discourse-shaped learner utterances
 * transcribed from this repo's own defect registers. Five named a topic, and
 * every one of the five was a manner phrase of exactly this shape:
 *
 *   "hi sir, i only know little bit, please teach from start"  -> "from start"
 *   "please teach from start"                                  -> "from start"
 *   "can you teach me in an easier manner"  -> "in an easier manner"
 *   "explain like i am five years old"      -> "like i am five years old"
 *   "explain it in a simple manner sir"     -> "in a simple manner sir"
 *
 * The first two are PCD-018/PCD-020 verbatim, and they still reproduced after
 * the 2026-09-11 prompt fix (Principle 13) that the master backlog records as
 * closing them: that fix told the MODEL to stay on the concept, while the
 * deterministic layer went on opening an excursion against the topic "from
 * start". A prompt cannot out-argue a paused lesson.
 *
 * Why a SHAPE test and not more words in DISCOURSE_NOUNS: the surviving words
 * here are `start`, `manner`, `five`, `years`, `old` — ordinary English that is
 * also plausible subject matter, so each would have to be judged against the
 * curriculum and some could not safely be added at all. That list has been
 * extended twelve times, once per production incident, and the space of
 * non-topic prose is not finite. This asks the question the list was proxying
 * for: is the phrase a noun phrase naming a thing, or an adverbial describing
 * how to teach?
 *
 * SAFE AGAINST THE CURRICULUM, checked rather than assumed. Across all 1,775
 * concept titles in the six registered subjects, exactly two are headed by a
 * word in this set: "From Print to Meaning" (`eng.phonics`) and "Like Terms"
 * (`math.alg.like-terms`). Neither is reachable here, because both are real KG
 * concepts: `route.ts` consults the unresolved-title path only when
 * `resolveRequestedConceptId` returned nothing (`if (requestedConceptIdThisTurn)
 * return null`), so a phrase the curriculum CAN name never reaches this test.
 * A hyphenated head is one token and unaffected ("in-vitro fertilisation").
 *
 * ONLY THE THREE WITH MEASURED EVIDENCE. The obvious siblings — `while`,
 * `for`, `by`, `with`, `at`, `onto`, `via`, `without`, `as`, `into`, `through`,
 * `using`, `than`, `until`, `unless` — were drafted and then REJECTED, because
 * a first draft containing them broke a pre-existing guard:
 * `crossSubjectTemporalConnective.test.ts` asserts that "teach me while loops"
 * names `while loops`, and it does — `while` and `for` are the names of real
 * control-flow constructs, and `Iteration — while and for Loops` is a live CS
 * concept. The head-position scan that cleared `from`/`in`/`like` did not catch
 * it, because a learner names that topic by a word the TITLE does not begin
 * with. `by` (Proof by Contradiction), `with` (Version Control with Git), `at`
 * (Limits at Infinity), `onto` (Surjective (Onto) Function), `via`, `without`
 * are all live subject vocabulary too. Same call as DISCOURSE_NOUNS' `main`
 * entry, for the same reason: adding a word with no measured defect behind it
 * trades this defect for a worse one.
 *
 * A list about English, not about subjects — it cannot grow when the
 * curriculum does, and like every filter here it only ever decides that a
 * phrase named NOTHING. It never decides what to teach.
 */
const LEADING_MODIFIER_HEADS = new Set(['from', 'in', 'like'])

/**
 * A CLAUSE ABOUT "THAT" IS ABOUT THE LESSON (2026-09-26, turn harness).
 *
 * "show why that happens step by step" extracted the topic "why that happens
 * step by step" and opened an unresolved-topic excursion. A request whose
 * object is a clause headed by why/how/whether/what/that with a PRONOUN or
 * demonstrative subject ("why that happens", "how it works", "that this is
 * negative") points back at what is already on the table; it names nothing.
 * The same rule QUESTION_FORM_RE (session.ts) already applies to "why does
 * that/this/it…". A clause with a real subject ("explain why the sky is
 * blue", "explain what photosynthesis is") is untouched.
 */
const CLAUSE_HEADS = new Set(['why', 'how', 'whether', 'what', 'that'])
const PRONOUN_SUBJECTS = new Set([
  'that', 'this', 'it', 'its', 'these', 'those', 'they', 'there', 'we', 'you', 'he', 'she', 'i',
])
const CLAUSE_LEADERS = new Set(['me', 'us', 'to', 'please', 'again'])

function isPronounClause(words: readonly string[]): boolean {
  const norm = (w: string) => w.toLowerCase().replace(/['’]s$/, '').replace(/[^a-z]/g, '')
  let i = 0
  while (i < words.length && CLAUSE_LEADERS.has(norm(words[i]))) i++
  return i + 1 < words.length && CLAUSE_HEADS.has(norm(words[i])) && PRONOUN_SUBJECTS.has(norm(words[i + 1]))
}

/**
 * Content words the grounding must carry BEYOND the title itself.
 *
 * The character floor alone is not a substance test: "explain kubernetes pod
 * scheduling please I really want to know" clears 40 characters and says
 * nothing about pod scheduling. This asks for words that are not simply the
 * topic's own name repeated.
 */
const MIN_SUBSTANCE_WORDS = 3

/** How much learner text may be carried into a prompt and a grounding hash. */
const MAX_GROUNDING_CHARS = 1200

/** How far back through the learner's own turns to look. */
const MAX_PRIOR_MESSAGES = 12

/**
 * How much of two words must agree before they are the same topic word.
 *
 * Exact matching is too literal for the way people actually write: a learner
 * asks about "pod SCHEDULING" and then describes what the "SCHEDULER" does, and
 * the message that carries the real grounding is discarded for want of three
 * letters. Measured on that exact pair, which is why this exists.
 *
 * A shared prefix is a stemmer that needs no vocabulary, so it works the same
 * for a topic nobody has authored. Seven characters is long enough that
 * unrelated words do not collide — "measure" and "measles" would need eight —
 * and short enough to catch the endings people actually vary.
 */
const STEM_PREFIX = 7

/** Do these two words share a stem, or a plural, or nothing? */
function sameWord(a: string, b: string): boolean {
  if (a === b) return true
  const n = Math.min(a.length, b.length)
  return n >= STEM_PREFIX && a.slice(0, STEM_PREFIX) === b.slice(0, STEM_PREFIX)
}

/** Is this message about the named topic? */
function mentionsTopic(text: string, topic: RequestedTopic): boolean {
  const words = contentWords(text)
  for (const w of words) for (const t of topic.words) if (sameWord(w, t)) return true
  return false
}

/**
 * "can you show me one sum with numbers?" asks for a worked problem on THIS lesson. It named the topic "one sum with numbers", the lesson was
 * left for it, and a fluids lesson taught 48 + 37 (2027-01-02, phys.mech.pressure-fluids; Bernoulli the same day). The whole title has to be
 * that request: "sum of two vectors" and "problem of induction" still name topics.
 */
const WORKED_PROBLEM_NOT_A_TOPIC = /^(?:(?:a|an|one|two|another|some|any|more|the|simple|small|easy|hard|quick|short|real|good|solved|worked|numerical)\s+)*(?:sums?|numericals?|numbers?|calculations?|(?:practice\s+)?(?:problems?|questions?|examples?))(?:\s+(?:with|using|having|on|from|for|about|of)\s+(?:(?:some|real|actual|the|a|an|this|that|it|these|its|full|complete)\s+)*(?:numbers?|values?|solutions?|answers?|steps?|units?|this|that|it|topic|lesson|chapter|concept))*(?:\s+(?:please|pls|plz|also|too|now|here|first))*$/i

export interface RequestedTopic {
  /** What the learner called it — the title, verbatim apart from trimming. */
  title: string
  /** Its content words, for matching their other messages about it. */
  words: Set<string>
}

/**
 * The topic named in an explicit request, or null when none was named.
 *
 * Deterministic and vocabulary-free: it takes what follows the request phrase
 * and stops at the end of the clause. It does not look anything up, so it works
 * identically for a topic that exists and one nobody has ever authored.
 */
export function extractRequestedTopic(
  message: string,
  /**
   * How many content words a phrase needs before it counts as a NAME.
   *
   * Two by default, and that default is load-bearing: it is what stops
   * "explain that again", "explain it more simply" and "show me a diagram"
   * from naming anything, which in turn stops them taking away a figure the
   * learner is reading or grounding a generation on a discourse fragment.
   *
   * ONE is passed by the suppression path only, and the asymmetry is the
   * point. Withholding a NEW figure costs a learner a picture they never had;
   * removing one mid-explanation, or drawing the wrong concept, costs them
   * more. Measured across 40 fresh topics: single-word topics — "isotopes",
   * "titration", "electrolysis", "isomers" — are the commonest way a learner
   * names something, and every one of them slipped past this floor, so the
   * lesson's own curated card was served instead. 46 of 62 figures a learner
   * received were the lesson's picture on somebody else's topic.
   */
  minWords: number = MIN_TITLE_WORDS,
  /** Also accept the weaker QUESTION forms ("why does X", "what causes X").
   *  Passed by the suppression path only, for the same reason `minWords` is. */
  includeQuestionForms = false,
): RequestedTopic | null {
  const request = includeQuestionForms ? matchTopicQuestion(message ?? '') : matchTopicRequest(message ?? '')
  if (!request) return null

  const after = (message ?? '').slice(request.end)
  const clause = after.split(TOPIC_TERMINATORS)[0] ?? ''

  // Trim connectives from the front, one at a time, so only a genuine leader is
  // removed and a topic that legitimately begins with one is kept intact.
  //
  // The PHRASE strip runs first, and must: "one more time" is trimmed as a unit
  // because no single word in it can safely join the set (see
  // LEADING_REPEAT_ADVERBIAL). Whatever follows it — "please", "in simple
  // words" — is then handled by the existing word-by-word trim and the
  // discourse-noun test, exactly as it already is for "again".
  // Word trims and phrase trims INTERLEAVE until nothing more comes off.
  //
  // A single pass in either order is not enough, and the case that proves it is
  // "explain it one more time please": the clause begins with `it`, which is a
  // connective, so an anchored phrase strip run first sees "it one more…" and
  // misses. Trimming `it` first exposes "one more time", and stripping that
  // exposes "please", which is a connective again. Looping to a fixed point is
  // the only order-independent answer, and it terminates because every branch
  // removes at least one word.
  let words = clause.trim().split(/\s+/).filter(Boolean)
  if (isPronounClause(words)) return null
  for (;;) {
    if (words.length && LEADING_CONNECTIVES.has(words[0].toLowerCase().replace(/[^a-z0-9]/g, ''))) {
      words = words.slice(1)
      continue
    }
    const rest = words.join(' ')
    const stripped = rest.replace(LEADING_REPEAT_ADVERBIAL, '').replace(LEADING_WORDING_CLAUSE, '')
    if (stripped !== rest) {
      words = stripped.trim().split(/\s+/).filter(Boolean)
      continue
    }
    break
  }

  // A phrase still headed by a preposition or subordinator after every trim
  // above is the request's MODIFIER, not its object: "teach me FROM START",
  // "explain LIKE I AM FIVE". Rejected outright rather than trimmed — trimming
  // the head would expose `start` and name a topic by that word instead, which
  // is the defect one step further along.
  if (words.length && LEADING_MODIFIER_HEADS.has(words[0].toLowerCase().replace(/[^a-z0-9]/g, ''))) {
    return null
  }

  const title = words.join(' ').trim().slice(0, MAX_TITLE_CHARS).trim()
  if (!title) return null
  if (WORKED_PROBLEM_NOT_A_TOPIC.test(title)) return null

  const topicWords = contentWords(title)
  if (topicWords.size < minWords) return null

  return { title, words: topicWords }
}

/**
 * Is this word about the FORM of an answer rather than its subject?
 *
 * Reads the engine's existing medium-noun list; no second list is kept. Lived
 * in `resolveVisualTarget.ts` until the teaching layer needed the same
 * distinction — it belongs with the rest of "what did the learner name".
 * `contentWords` folds a trailing plural, so entries are compared folded.
 *
 * "equation" was tried here (2026-09-16) and REVERTED the same day: this
 * function's word list is shared by a THIRD consumer neither of its two
 * known callers is — `learnerAdmission.ts`'s `namedTopicWords` reuses it
 * (deliberately, per that function's own docstring: "two vocabularies for
 * one idea is how those paths would drift apart") to decide whether a
 * served asset is RELEVANT to what the learner asked. There, "equation" is
 * exactly the shared CONTENT word that must count: `isRelevantToLearnerQuestion(
 * 'Balancing equations conserves atoms.', 'how do I balance this equation')`
 * must stay `true`, and classifying "equation" as medium made it `false` —
 * caught by `learnerAdmissionBoundary.test.ts`'s own "one shared topic word
 * is enough" case. Context decides which sense of "equation" a message uses
 * ("show me THE equation" vs "balancing equations"); a bare per-word
 * classification, which is what every reader of this list gets, cannot make
 * that distinction. The "show me the equation" case is instead handled
 * locally inside `namedTopicUnknownTo`, the one caller that has the
 * surrounding message text to judge governance from — see its own comment.
 */
export function isMediumWord(word: string): boolean {
  for (const noun of VISUAL_MEDIUM_NOUNS) {
    const folded = noun.endsWith('s') && noun.length > 4 ? noun.slice(0, -1) : noun
    if (word === folded || word === noun) return true
  }
  return word === 'illustration' || word === 'sketch' || word === 'figure' || word === 'plot'
}

/**
 * Words about the LESSON'S MACHINERY rather than its subject.
 *
 * The sibling of `isMediumWord`, found the same way it was: by measuring. With
 * a one-word floor and the weak question family, "What is the answer?", "What
 * is the next step?", "What is the formula?", "What is my score?" and "How do
 * I solve this?" all NAME something — "answer", "step", "formula", "score",
 * "solve" — and none of them shares vocabulary with the lesson's concept. So
 * each one read as a request to be taught something else, and would have split
 * the lesson in half over an ordinary in-lesson question. 8 of 31 measured.
 *
 * A list about how tutoring is talked about, not about any subject: it cannot
 * grow when the curriculum does, and it never decides WHAT to teach — only
 * that a phrase made of nothing but these has not named a topic.
 *
 * Deliberately NOT here: "unit", "law", "force", "energy" and every other word
 * that is both ordinary English and real subject matter. And the rule below
 * needs only ONE word to survive this list, so "chemical formula", "first law"
 * and "percentage difference" all still name their topic.
 */
export const DISCOURSE_NOUNS = new Set([
  // the apparatus of an exercise
  'answer', 'question', 'step', 'part', 'example', 'formula', 'difference',
  'problem', 'exercise', 'solution', 'mistake', 'error', 'result', 'reason',
  'way', 'method', 'rule', 'idea', 'meaning', 'word', 'note', 'point',
  // MEASURED (real-account student-experience study, 2026-09-06): "i see
  // picture but i dont understand what it show. what this line and numbers
  // mean?" — a learner asking what a LINE DRAWN IN A DIAGRAM means — resolved
  // to `math.geom.line "Line"` (EXACT_TITLE, 0.95) and opened a knowledge-gap
  // excursion into basic coordinate geometry mid-physics-lesson. Same shape as
  // `point` above ("what is the point of this?" -> math.geom.point): a
  // single-word KG title that is also the ordinary English word for a mark on
  // a diagram, far more often meant that way than as a request for the
  // geometric definition. "field line", "number line", "parallel lines" all
  // survive (each needs only the OTHER word, which is not discourse), and the
  // narrow, single-concept cost matches the one `point` already accepted.
  'line',
  // PHYS-001 / PHYS-021 (2026-10-05, physics real-learner run, phys.opt.
  // youngs-experiment and 16 more lessons): "i dont understand this picture.
  // what is the picture showing?" named the topic "picture showing" ("what is
  // it showing?" -> "showing"). `picture` is a medium word, `showing` was not,
  // so ONE word survived, a knowledge-gap excursion opened on it, and the tutor
  // taught what "showing" means ("Think of 'showing' as the way a tool or a
  // picture makes information visible") or what a picture is ("A picture is a
  // visual representation…") — and the excursion was still open when the
  // learner answered the next confirm-back with "yes", so the lesson stayed
  // on pictures for three turns. The verbs that ask what a figure SAYS are
  // about the figure, never a subject.
  'show', 'shows', 'showing', 'shown', 'mean', 'means',
  // HOW TO DELIVER IT, NOT WHAT TO TEACH — the manner adverbs.
  //
  // Measured 2026-08-29, physics `phys.qm.hydrogen-atom-qm`, a struggling-
  // learner run. The learner typed:
  //
  //     "ok i am trying, can you explain one more time slowly"
  //
  // LEADING_REPEAT_ADVERBIAL correctly removes "one more time", and what
  // survives is the single word `slowly` — not a medium noun, not lesson
  // apparatus, so ONE word survived and the phrase read as a subject.
  // `namedTopicUnknownTo` returned the topic "slowly", an excursion opened
  // against it, and the tutor spent ELEVEN turns teaching the English adverb
  // "slowly" inside a quantum mechanics lesson: "'Slowly' is an adverb that
  // tells us how an action is performed", then eight generated MCQs of the
  // form "Which sentence uses 'slowly' correctly?" with options like "The
  // river flows slowly" / "The snail moves slowly across the grass".
  //
  // The learner answered six of them correctly. None could count — they are
  // unkeyed model questions about a different subject — so the session sat at
  // GUIDE with checkCorrect 0 for the whole run and the hydrogen atom was
  // never returned to.
  //
  // This is the exact shape of the 'practice problem' defect below, and of the
  // L1 qualifier defect: a word about HOW the learner wants to be taught read
  // as WHAT they want taught. It bites hardest on precisely the learner this
  // list matters most for — the one with weak English, who asks for delivery
  // changes constantly.
  //
  // A list about how tutoring is talked about, not about any subject. The
  // one-surviving-word rule still protects real requests: "explain diffraction
  // slowly" keeps `diffraction` and still names its topic.
  'slowly', 'quickly', 'simply', 'clearly', 'easily', 'properly', 'briefly',
  'carefully', 'differently', 'easy', 'easier', 'slower', 'faster',
  // THE BARE ADJECTIVE, DROPPED "-LY" — the same manner-adverb defect, one
  // step further into weak-English grammar.
  //
  // MEASURED (real English-learner report, `eng.grammar.nouns`, 2026-09-08):
  // "sorry i not understand, can you explain again slow, with easy example"
  // extracted the topic {slow, easy} — 'easy' is discourse, 'slow' was not —
  // so ONE non-discourse word survived and the phrase read as a genuine
  // subject. An unresolved-topic excursion opened on "slow, with easy
  // example" and the tutor abandoned Nouns to teach that instead, which is
  // exactly why a real transcript showed it improvising basic
  // counting/addition: told to "teach 'slow, with easy example' directly and
  // properly," the model reached for the most literal "easy example" content
  // it could invent.
  //
  // Every sibling adverb just above already has its bare form here except
  // this one: 'quick' was added (line below, in the later batch), 'easy' was
  // added, 'different' was added — 'slow' was the one left out, an omission
  // rather than a decision, and the exact one a learner who drops "-ly" will
  // reach for. Dropping the adverb suffix and using the adjective in its
  // place ("explain slow", "explain clear", "explain careful") is documented
  // ESL grammar, not a one-off typo, and it bites hardest on exactly the
  // learner this whole list exists to protect.
  //
  // REPRODUCED, not guessed, for its two nearest siblings by running the
  // same phrase shape through this exact function: "explain again clear,
  // with easy example" and "...careful, with easy example" both open the
  // identical unresolved excursion today, and a realistic phonics-lesson
  // phrasing built the same way — "can you show me picture or diagram,
  // explain slow for me" — also escapes, with the RAW title text (not the
  // filtered word set) still carrying "diagram" verbatim into the directive
  // handed to the model. That is the second reported defect
  // (`eng.phonics.blending-segmenting` derailing into generic diagram/
  // flowchart literacy): 'diagram' is itself correctly stopworded out of the
  // word-set comparison (shared with `visualEngine.ts`'s STOPWORDS) and
  // 'picture' is correctly recognised as a medium noun, but the leftover
  // 'slow' was enough to make the whole phrase read as a name, and the
  // TITLE STRING — unfiltered — still says "diagram" when it reaches the
  // excursion directive.
  //
  // Checked against every concept title in all six registered subjects
  // (1,775 concepts): 'slow' and 'careful' appear in none. 'proper' appears
  // in exactly one, `math.found.proper-subset` ("Proper Subset") — safe for
  // the same reason 'practice'/'check'/'main' already are: one surviving
  // real word is enough, so "teach me proper subset" still keeps 'subset'
  // and still names its topic.
  'slow', 'clear', 'proper', 'careful',
  // ASKING FOR THE EXERCISE ITSELF — the Phase-7C defect.
  //
  // Measured in production, physics `phys.opt.total-internal-reflection`, a
  // clean single-concept session sitting at GUIDE. The learner typed:
  //
  //     "ok yes lets try practice problem"
  //
  //   [excursion] requestedTopic: 'practice problem', transition: 'started',
  //               active: true
  //   [ladder]    excursion: true
  //
  // 'problem' was already here, but ONE surviving word is enough and
  // 'practice' was absent — so a request FOR a practice question was read as
  // a request to be taught a topic called "practice problem". The excursion
  // opened, `excursionActiveHoisted` went true, `gateEligible` went false,
  // `findBestProbe` was never called, and the concept's three reviewed
  // authored probes were skipped in favour of an unconstrained model
  // question. The route's own detector flagged it unprompted:
  // `divergences: ["QUESTION_SHIPPED_WITHOUT_PROBE"]`. The substitute
  // question then shipped a WRONG answer key (water->air, correct option
  // 55°, key said 48°), which is the harm the authored path exists to
  // prevent, and the lesson's figure was dropped the same turn
  // ("named-topic-left-the-figure").
  //
  // 'check' is added on the same measured evidence — "let's do the check"
  // named the topic "check" — and is the other half of how a learner asks
  // for the gate's own question.
  //
  // Both are safe for the same reason 'main' was: ONE surviving real word is
  // enough. Checked against every concept title in all six registered
  // subjects — 'check' appears in NONE, and 'practice' in exactly one
  // (`cs.se.agile-design-principles`, "Agile Practices and Software Design
  // Principles"), where 'agile' survives and still names the topic.
  'practice', 'check',
  // GENERIC MODIFIERS — the Phase-6 P0's missing word.
  //
  // 'idea' and 'point' were already here, and "what is the point of this?"
  // correctly returned null because of it. "explain the main idea please" did
  // NOT, because `.every()` needs EVERY word to be discourse and 'main' was
  // absent — so the phrase survived as the named topic "main idea please" and
  // opened an unresolved-topic excursion, pausing the lesson.
  //
  // Only 'main' is added, and only on measured evidence. Its obvious siblings
  // were deliberately REJECTED because each is real subject vocabulary
  // somewhere in the curriculum: 'basic' (acid-base chemistry), 'general'
  // (general relativity), 'simple' (simple machines), 'core' (planetary core),
  // 'central' (central atom). Adding those would trade this defect for a worse
  // one. 'key' was checked and is not needed — "what is the key idea?" already
  // resolves to null today.
  //
  // One surviving real word is still enough, so "main sequence stars" and
  // "main group elements" are untouched: 'sequence'/'stars'/'group'/'elements'
  // all survive.
  'main',
  // POLITENESS — never names a subject, in any curriculum.
  //
  // Found by the Phase-6 P0 test rather than by inspection: after 'main' was
  // added, "explain the main idea please" STILL produced the topic "main idea
  // please", because ONE non-discourse word is enough to survive and 'please'
  // was that word. A phrase cannot be rescued from being deixis by being polite.
  'please', 'thanks', 'thank',
  // WHEN, AND WHO IS ASKING — the two words left in the English topic-drift
  // episodes (ENG-D08), reproduced deterministically 2026-09-12 by running
  // `namedTopicUnknownTo` on the exact messages the transcripts record:
  //
  //   "hello, what are we learning today"      -> topic "we learning today"
  //   "explain simple please, im a beginner"   -> topic "simple please, im a beginner"
  //
  // Those extracted titles are VERBATIM the phrases the transcripts say the
  // tutor then taught — "we learning today" explained as group-learning
  // dynamics for five turns inside `eng.phonics.digraphs`, and "simple please,
  // im a beginner" explained as a four-step meta-lesson on how to give a
  // simple explanation inside `eng.phonics.print-concepts`. So this is the
  // root cause of that episode class, not a lead: the learner's own opening
  // pleasantry was read as a request to be taught a subject by that name.
  //
  // In each case exactly ONE word survived the existing filters, and neither
  // is about any subject:
  //
  //   'today'    — WHEN the lesson is, never what it is about. ('simple',
  //                'please' and the rest were already caught; 'today' was the
  //                single word holding the whole phrase up.)
  //   'beginner' — WHO IS ASKING and at what level. A learner declaring their
  //                own level is the commonest thing a nervous adult says in
  //                their first message, and it names nothing.
  //
  // Their immediate siblings are added on the same reasoning — a learner who
  // says "today" says "tomorrow", and one who says "beginner" says "novice" —
  // rather than waiting to measure each separately in production.
  //
  // Checked against every concept title in all six registered subjects (1,775
  // concepts), same discipline as 'slow'/'proper'/'practice' above: 'today',
  // 'tomorrow', 'yesterday', 'beginner', 'beginners', 'novice' and 'expert'
  // appear in NONE. 'learning' was deliberately NOT added despite appearing in
  // both episodes' vicinity — it is real subject vocabulary ("Machine
  // Learning", "Supervised Learning Models"), it is not what held either
  // phrase up, and the measured defect closes without it.
  'today', 'tomorrow', 'yesterday',
  'beginner', 'beginners', 'novice', 'expert',
  // the apparatus of a course
  'lesson', 'topic', 'chapter', 'test', 'quiz', 'exam', 'homework',
  'assignment', 'score', 'mark', 'grade', 'progress',
  // task verbs — what to DO, never what it is ABOUT
  'solve', 'calculate', 'explain', 'understand', 'learn', 'study', 'know',
  'mean', 'work', 'do',
  // PERCEPTION VERBS — what something LOOKS LIKE, never what it is.
  //
  // Measured in production: "can you show me what that looks like" extracted
  // the topic "what that looks like" and opened an unresolved-topic excursion
  // that stayed ACTIVE for four turns. An open excursion PAUSES the lesson, so
  // `turnCountsForLesson` froze the mastery ladder at OBSERVE for the rest of
  // the session — every graded correct answer after that counted for nothing.
  //
  // The phrase is deixis: "that"/"this" point back at what is already being
  // taught, so nothing is named at all. `work` and `mean` are already in this
  // list for exactly this reason ("how that works", "what this means" both
  // correctly return null); the perception verbs were simply missing.
  //
  // `sound` is deliberately EXCLUDED: it is a real physics topic, and adding it
  // would make "explain sound" resolve to nothing.
  'look', 'seem', 'appear', 'like',
  // position words, safe here because one surviving word is enough
  'next', 'last', 'first', 'previous',
  // `contentWords` (visualEngine.ts) folds any trailing-'s' word longer than
  // 4 chars as a plural — 'previous' -> 'previou' — with no exception for a
  // word that only LOOKS plural (the KG-resolver tokenizer's `singularize`
  // has an explicit `/(ss|us|is)$/` guard for exactly this; `contentWords`
  // does not). So the 'previous' entry above has been silently inert since
  // it was added: every lookup against it is done with the folded form, and
  // 'previou' was never in this set. Found while investigating the 'before'
  // defect below, by testing 'previous' as a sibling position word and
  // getting a live leak instead of the expected null. Fixing `contentWords`
  // itself is a broader change with call sites well beyond this file (scene
  // anchoring, grounding text) and is not attempted here; adding the actual
  // folded string this Set is queried with is the narrow fix, same as how
  // 'thanks' below already coexists with 'thank' for the same reason.
  'previou',
  'other',
  // TEMPORAL CONNECTIVES — the sequencing counterpart of the position words
  // just above, and the SAME gap in the SAME family: 'next'/'last'/'first'/
  // 'previous' were covered, 'before'/'after' and their siblings were not.
  //
  // MEASURED (real-account student-experience re-run, 2026-09-06):
  // `chem.bond.covalent-bonding`, an otherwise calm, on-topic turn, extracted
  // the topic "before" ("what is before?" and its kin all match
  // TOPIC_REQUEST_RE's `what\s+is` alternative, or QUESTION_FORM_RE's
  // `why\s+is\s+` alternative, at a one-word floor) and opened an
  // unresolved-topic excursion into the English word "before" mid-Chemistry-
  // lesson. Confirmed no KG concept in any of the six subjects is titled with
  // any of these words (`resolveRequestedConceptId` returns null for all of
  // them), so the fallback `namedTopicUnknownTo` path is the only route in —
  // exactly the "Unresolved-topic excursion" mechanism this file's own header
  // comment documents for "Kubernetes pod scheduling"-shaped topics, just
  // triggered by an ordinary function word instead of a genuine off-curriculum
  // subject.
  //
  // 'while' is the one word here that is also real vocabulary somewhere in
  // the curriculum (`eng.listening.note-taking-while-listening`,
  // `cs.control.loops` "Iteration — while and for Loops") — safe for the same
  // reason 'main'/'practice'/'check' are: one surviving real word is enough,
  // so "teach me while loops" keeps 'loop' and still names its topic; only a
  // BARE "what is while?" with nothing else is affected.
  'before', 'after', 'then', 'while', 'during', 'earlier', 'later', 'soon',
  // WHAT KIND OF PRESENTATION, not what subject.
  //
  // Added after a real production capture: the session snapshot held
  //   excursion.targetTopicTitle = "real-life example of this"
  // because "show me a real-life example of this" names {real, life} — words
  // the lesson's own text does not contain, so the guard let them through and
  // a request for a different presentation of the CURRENT topic split the
  // lesson in half.
  //
  // Note this could NOT be solved with `detectLearnerRequest`, which was the
  // obvious reuse and was measured before being rejected: it returns
  // 'real_life_example' for "give me a real-life example of FRICTION" too, so
  // gating on it would have suppressed genuine topic requests. The words are
  // the discriminator, not the request form.
  //
  // Every one of these is safe only because ONE surviving word is enough:
  // "simple machines", "real gases", "half-life" and "life processes" all
  // keep a real word and are unaffected.
  'real', 'life', 'everyday', 'practical', 'simple', 'basic', 'easy',
  'quick', 'short', 'another', 'different',
  // THE INFLECTIONS OF THE APPARATUS NOUNS — E1, the P0 of 2026-09-05.
  //
  // Measured in production, physics `phys.wave.beats`, real account. A
  // weak-English learner mid-lesson typed:
  //
  //     "i dont know sir. that is what i am asking you. please dont ask me
  //      question, please teach me why loud and soft happens"
  //
  //   [knowledge-gap] concept: 'eng.speaking.asking-and-answering-questions'
  //   [excursion]     transition: 'started'
  //   [arbitration]   owner: 'KNOWLEDGE_GAP', overridden: ['RECOVERY','TEACH']
  //
  // The tutor abandoned physics, taught the ENGLISH concept, drew its figure,
  // and — when the learner protested "sir this is wrong, i am studying physics
  // beats lesson not english" — kept going for two more turns.
  //
  // The single match was the one-word TITLE_COMPONENT "Asking" at 0.80.
  // `deriveTitleComponents` admits it because "asking" occurs in exactly ONE
  // title across all 1,775 concepts — a fact about the CURRICULUM'S
  // COMPLETENESS read as a fact about English, the same confusion the L1
  // qualifier entry records. `isIncidentalWord` then failed to drop it because
  // "what" sits exactly 3 tokens before "asking" in "that is WHAT i am ASKING
  // you" and is a TEACHING_CUE, so the noun read as GOVERNED.
  //
  // `isDiscourseOnlyMatch` is the guard built for precisely this and it missed
  // by ONE WORD: 'question' and 'answer' were already here, their verb and
  // gerund inflections were not. So this is not a new rule — it is the same
  // apparatus vocabulary in the forms a learner actually types.
  //
  // MEASURED COST, over every title, component and alias in all six subjects:
  // surfaces that are entirely discourse today = 3; NEWLY suppressed = 2, and
  // both belong to the single concept eng.speaking.asking-and-answering-
  // questions ("Asking", "Answering Questions"). Its FULL title survives —
  // tokens [asking, and, answering, question] contain 'and', which is not in
  // this list — so "teach me asking and answering questions" still reaches it
  // and the concept remains teachable by name. Pinned by F3.
  //
  // 'answered'/'asked' are deliberately NOT added: no measurement demanded
  // them, and this list grows only on evidence.
  'ask', 'asking', 'answering',
  // A QUANTIFIER NAMES NOTHING, and NOTATION-IN-FRONT-OF-YOU IS DEIXIS —
  // both measured on the same live capture that motivated `isMediumWord`'s
  // "equation" addition just above.
  //
  // "can you show me the equation and explain what each symbol means?" in a
  // phys.mech.newtons-second-law lesson extracted the topic "equation and
  // explain what each symbol means" — fixing "equation" alone left "each"
  // and "symbol" surviving `namedTopicUnknownTo`'s `.every()` check, so the
  // excursion still opened.
  //
  // 'each' is a pure quantifier ("each symbol", "each of", "each student")
  // that never names a subject on its own — the same class of function word
  // this list already holds for 'other'/'next'/'last'/'first'/'previous'.
  //
  // 'symbol' in "what each SYMBOL means" points at notation already on the
  // learner's own screen (the equation just discussed), the identical
  // deictic reading `line`'s own entry above documents for "what this line
  // and numbers mean?". Checked against every concept title in all six
  // subjects before adding: `math.found.mathematical-symbols` ("Mathematical
  // Symbols") is the one real match, and it is unaffected — 'mathematical'
  // is not discourse, so one surviving real word still keeps it teachable by
  // name, the same guarantee 'point'/'line' already rely on.
  'each', 'symbol',
])

/**
 * VISUAL RE-SHOW FILLER — "show the picture AGAIN, I want to LOOK one more
 * TIME" — words that survive `extractRequestedTopic` but never name a topic.
 *
 * MEASURED, live chemistry observation study (2026-09-06). The persona's own
 * fixed line, "can you show the picture again, i want to look one more
 * time", was sent verbatim after every visual in a 10-lesson sample and
 * extracted as the TOPIC "picture again, i want to look one more time" in 3
 * of 10 lessons (and the shorter "show the picture again" / "can you show
 * that image again" independently reproduce the same defect). `picture` and
 * `image` correctly classify as `isMediumWord`, but `again`, `want`, `look`
 * (also independently in `DISCOURSE_NOUNS`), `more`, `once` and `see` do
 * not, so `namedTopicUnknownTo`'s `.every()` filter never reaches true and
 * the phrase survives as a genuine "something else" — feeding
 * `excursionTeachingTitleHoisted` and, from there, `buildExcursionDirective`'s
 * `target`, which literally instructs the model to "Teach 'picture again, i
 * want to look one more time' directly and properly". Two production
 * failures traced to exactly this: `chem.pblock.group15` spent two
 * assessment turns quizzing "why do people look at diagrams again" instead
 * of Group 15 chemistry, and `chem.thermo.entropy` printed the directive's
 * own vocabulary back at the learner verbatim ("...use the phrase 'picture
 * again, i want to look one more time' in your description").
 *
 * Checked against every concept title in all six registered subjects (1,775
 * concepts): none contains any of these words as its only distinguishing
 * vocabulary, matching the standard this file already holds `main`/
 * `practice`/`check` to. A LOCAL set, not merged into the shared
 * `DISCOURSE_NOUNS` export, because `resolveVisualTarget.ts`'s medium-word
 * check does not consult `DISCOURSE_NOUNS` at all and needs these same words
 * directly; keeping them here, consulted by both, is the ONE definition this
 * file's own docstring for `namedTopicUnknownTo` already commits to.
 *
 * Deliberately does NOT include `time` on its own — the module's own
 * `LEADING_REPEAT_ADVERBIAL` comment already records `time` as real subject
 * vocabulary ("explain time dilation"). `time` is safe ONLY as part of the
 * fixed phrase "one more time"/"one time"/"once more", which is why it is
 * tested as those phrases below rather than added as a bare word.
 */
const VISUAL_REPEAT_FILLER = new Set(['again', 'want', 'look', 'more', 'once', 'see'])

/**
 * The "one more time" family, matched ANYWHERE in the title rather than only
 * at the front (unlike `LEADING_REPEAT_ADVERBIAL`, which exists to trim the
 * extracted title and must stay front-anchored for that job). Reused here so
 * `time` is treated as consumed by the idiom precisely where the idiom
 * occurs, and left as ordinary — and protected — subject vocabulary
 * everywhere else. Same alternatives as `LEADING_REPEAT_ADVERBIAL`, so the
 * two can never disagree about what this idiom is.
 */
const REPEAT_ADVERBIAL_PHRASE_ANYWHERE =
  /\b(?:just\s+)?(?:one\s+more\s+times?|once\s+more|one\s+more|one\s+time)\b/gi

/**
 * Is this topic nothing but "show it again" — a medium noun, generic filler,
 * and/or the "one more time" idiom, with no genuine subject named?
 *
 * `time` is handled by removing the idiom as a PHRASE first and re-deriving
 * the word set from what remains, so a bare "time" that survives ONLY
 * because "one more time" was stripped around it is correctly treated as
 * filler, while "time" in "explain time dilation" (no such idiom present)
 * is untouched and still blocks suppression via the ordinary word check.
 */
export function isPureVisualRepeatRequest(topic: RequestedTopic): boolean {
  const withoutIdiom = topic.title.replace(REPEAT_ADVERBIAL_PHRASE_ANYWHERE, ' ')
  const remaining = contentWords(withoutIdiom)
  for (const w of remaining) {
    if (!isMediumWord(w) && !DISCOURSE_NOUNS.has(w) && !VISUAL_REPEAT_FILLER.has(w)) return false
  }
  return true
}

/**
 * THE TOPIC THE LEARNER NAMED, WHEN IT IS NOT THE ONE ALREADY BEING TAUGHT.
 *
 * Extracted from `requestTargetsSomethingElse`, which asked exactly this
 * question of the visual layer and answered it well. Two callers now need it
 * and they need it for different reasons, so the shared half lives here and
 * each keeps its own gates:
 *
 *   the visual layer  — may this figure claim to be what they asked for?
 *   the Teaching Engine — is this a question about something else, which the
 *                         excursion lifecycle must take rather than steer away
 *                         from? (see excursion.ts's UNRESOLVED TOPICS note)
 *
 * Three filters, in order, each earning its place:
 *
 *   1. A NAME. `extractRequestedTopic` with the weak question family and a
 *      one-word floor — "What causes friction?", "How does a catalyst work?"
 *      and "Teach me about moles" are how learners actually ask, and all three
 *      fall under the two-word floor that protects a figure already on screen.
 *      "Why?", "explain that again" and "I am lost" name nothing and stop here.
 *   2. A MEDIUM IS NOT A TOPIC. "show me a diagram" names "diagram" — a word
 *      about the form of the answer. Those requests mean "about what we are
 *      studying", so they are not somewhere else.
 *   3. NOT THE THING ALREADY BEING TAUGHT. One shared content word with the
 *      current topic's own title or description is enough to believe the
 *      question is about it. Deliberately a weak bar: a false "somewhere else"
 *      splits a lesson in half over a follow-up, and "why does temperature
 *      change it?" inside a thermal lesson must stay exactly where it is.
 *
 * No keyword table and no curriculum lookup: the learner's own words against
 * the taught topic's own words, so it behaves identically for a topic nobody
 * has ever authored.
 *
 * ── "SHOW ME THE EQUATION" — a fourth filter, local to this function ────────
 * Found live, 2026-09-16: "can you show me the equation and explain what
 * each symbol means?" extracted the unresolved topic "equation and explain
 * what each symbol means" and opened a real excursion. "equation" cannot
 * join `isMediumWord`'s shared list — that list is also read by
 * `learnerAdmission.ts`'s asset-relevance check, where "equation" is exactly
 * the correct shared CONTENT word between a learner's question and a stored
 * asset (`isRelevantToLearnerQuestion('Balancing equations conserves atoms.',
 * 'how do I balance this equation')` must stay `true` — adding "equation" to
 * `isMediumWord` broke it, caught by `learnerAdmissionBoundary.test.ts`
 * before this shipped). Context is what distinguishes the two readings, and
 * this function is the one place with the surrounding message text to judge
 * it from — the same reasoning `requestedConcept.ts`'s own `isMediumUsage`
 * already applies for concept resolution, reimplemented independently here
 * (not imported: this file is already a dependency OF `requestedConcept.ts`,
 * so importing back would cycle). Narrow and evidence-scoped to "equation"
 * only, not a general noun-suppression rule: a display verb ("show", "give
 * me", "draw", "see") within 4 words before "equation", with no teaching
 * verb in that same span, means "show me the lesson's own formula", not "I
 * want to be taught a topic called Equation" — "teach me the equation" and
 * "what is an equation" are untouched (pinned by
 * `subjectLocalReadingScatter.test.ts`'s own overcorrection checks).
 */
const DISPLAY_REQUEST_VERB = /\b(?:show|give|see|draw)\b/i
const TEACHING_REQUEST_VERB = /\b(?:teach|explain|learn|understand|define|study|what)\b/i

function equationNamesAPresentation(message: string): boolean {
  const idx = (message ?? '').toLowerCase().search(/\bequations?\b/)
  if (idx < 0) return false
  const priorWords = (message ?? '').slice(0, idx).trim().split(/\s+/).slice(-4).join(' ')
  return DISPLAY_REQUEST_VERB.test(priorWords) && !TEACHING_REQUEST_VERB.test(priorWords)
}

export function namedTopicUnknownTo(message: string, taughtText: string): RequestedTopic | null {
  const requested = extractRequestedTopic(message, 1, true)
  if (!requested) return null

  const equationIsPresentation = equationNamesAPresentation(message)
  const named = [...requested.words].filter((w) => !(w === 'equation' && equationIsPresentation))
  if (named.length === 0) return null
  // ONE surviving word is enough. A phrase made ENTIRELY of medium nouns and
  // lesson machinery has named no subject; a phrase with any real word in it
  // has, so "chemical formula" and "first law" are unaffected.
  if (named.every((w) => isMediumWord(w) || DISCOURSE_NOUNS.has(w))) return null
  // "show the picture again, i want to look one more time" — the same
  // medium-is-not-a-topic rule, extended to a medium noun plus generic
  // re-show filler. See `isPureVisualRepeatRequest`'s own comment for the
  // measured production failures this closes.
  if (isPureVisualRepeatRequest(requested)) return null

  const taught = contentWords(taughtText ?? '', true)
  for (const word of named) if (taught.has(word)) return null

  return requested
}

/**
 * Assemble the learner's own words about this topic into grounding text.
 *
 * The current message always counts — it is where the topic was named. Earlier
 * messages count only when they mention the topic, so an unrelated aside from
 * ten turns ago cannot pad a thin request over the threshold.
 */
export function learnerGroundingText(
  topic: RequestedTopic,
  message: string,
  priorLearnerMessages: readonly string[] = [],
): string {
  const parts: string[] = []
  const seen = new Set<string>()

  const push = (text: string) => {
    const trimmed = (text ?? '').trim()
    if (!trimmed || seen.has(trimmed)) return
    seen.add(trimmed)
    parts.push(trimmed)
  }

  push(message)
  for (const prior of priorLearnerMessages.slice(-MAX_PRIOR_MESSAGES)) {
    if (mentionsTopic(prior ?? '', topic)) push(prior)
  }

  return parts.join(' ').replace(/\s+/g, ' ').slice(0, MAX_GROUNDING_CHARS).trim()
}

/**
 * The identity for a topic the learner named, or null when there is not enough
 * of their own text to draw it from.
 *
 * Reuses `runtimeTopicIdentity` — same character floor, same stable
 * `topic:<hash>` id, same `runtime` provenance — so this adds a SOURCE of
 * grounding and no second notion of what a topic is. The substance test is the
 * one thing it adds, because a request is not a description.
 */
export function requestedTopicIdentity(
  message: string,
  priorLearnerMessages: readonly string[] = [],
): TopicIdentity | null {
  const topic = extractRequestedTopic(message)
  if (!topic) return null

  const description = learnerGroundingText(topic, message, priorLearnerMessages)

  // Substance beyond the topic's own name. Without this, repeating the title
  // for forty characters would look like grounding.
  let substance = 0
  for (const w of contentWords(description)) {
    let isTitleWord = false
    for (const t of topic.words) if (sameWord(w, t)) { isTitleWord = true; break }
    if (!isTitleWord) substance++
  }
  if (substance < MIN_SUBSTANCE_WORDS) return null

  return runtimeTopicIdentity({ title: topic.title, description })
}

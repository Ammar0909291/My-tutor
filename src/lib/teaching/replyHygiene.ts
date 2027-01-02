/**
 * THE LAST LOOK AT A MODEL-WRITTEN REPLY, AFTER EVERY REPAIR HAS RUN.
 *
 * Mathematics real-learner run (2026-10-06, 908 lessons, ten accounts;
 * docs/qa/MATHEMATICS_REAL_LEARNER_DEFECTS.md). Production rows showed the
 * earlier serve-time repairs doing their job and a LATER step undoing it, or a
 * repair leaving less than a reply behind:
 *
 *  - MATH-017: the empathy-opener cap (reuseCaps.ts) runs before the
 *    adaptation and picture regenerations; 130 recovery replies after the
 *    10:08 deploy opened with "I hear you…" within four replies of the last.
 *  - MATH-021: "why?" -> "I asked for the next question so we can check…",
 *    "I put that placeholder in because the system was telling me…".
 *  - MATH-026: "show me step by step" -> "Correct – the Σ matrix for a 5 × 3 A
 *    is indeed 5 × 3. 1. …" — a verdict on an earlier card glued to a reply
 *    that graded nothing.
 *  - MATH-009: the opening turn began "If not, please let me know what you'd
 *    like to focus on." — the question it answered had been cut.
 *  - MATH-015 / MATH-022: "\[ T(x,y)=… 2. **Apply…" with no "\]", and a whole
 *    reply of "=\mu Q(x)\)?".
 *  - MATH-004/016/027/023: the reply to "i dont know" / "i dont understand" /
 *    "give me example" was "Let's take a tiny step together.", "Sure!",
 *    "Imagine you have a row of", or the concept's syllabus line.
 *
 * Every function here is pure: text in, text out. The route decides when each
 * applies (model-written turns only; never a graded verdict, a card lead-in,
 * a lesson close or a degraded notice).
 */

const words = (t: string): number => ((t ?? '').match(/\S+/g) ?? []).length

/** Sentences of one paragraph, kept with their own punctuation. */
const sentencesOf = (para: string): string[] =>
  para.match(/(?:[^.!?\n]|[.!?](?=[^\s"'’”)\]]))+(?:[.!?]+["'’”)\]]*|$)/g) ?? [para]

/** First sentence of the reply and the rest, split without losing anything. */
function splitFirstSentence(text: string): { first: string; rest: string } {
  const t = (text ?? '').trim()
  const first = (sentencesOf(t.split(/\n/)[0] ?? '')[0] ?? '').trim()
  return { first, rest: t.slice(first.length).trim() }
}

// ── MATH-026 — a verdict on nothing ─────────────────────────────────────────
// Bare "Right," / "Exactly," are left alone: both open ordinary sentences.
const VERDICT_OPENER_RE = /^(?:correct|that(?:'|’)?s (?:right|correct)|not quite|yes,? (?:exactly|that(?:'|’)?s right)|exactly right|well done|good job|great job|spot on)\b/i

/**
 * The learner asked for help and nothing was graded this turn: a leading
 * verdict sentence ("Correct – …", "That's right.") grades an earlier card a
 * second time, or praises an answer the learner did not just give. It goes;
 * the help stays. A reply that would be left with almost nothing is untouched.
 */
export function dropVerdictOnUngradedRequest(text: string): { text: string; dropped: string | null } {
  const { first, rest } = splitFirstSentence(text)
  const head = first.replace(/^[\s*_]+/, '')
  // CHEM-031: "test2, that's correct—iron fills the 3d subshell…" — the
  // learner's name in front of the verdict hid it from the check.
  const afterName = head.replace(/^[A-Za-z][\w.-]{0,24},\s+/, '')
  if (!first || !(VERDICT_OPENER_RE.test(head) || VERDICT_OPENER_RE.test(afterName))) return { text, dropped: null }
  if (words(rest) < 8) return { text, dropped: null }
  return { text: rest, dropped: first }
}

/**
 * The server graded an authored card this turn; the reply must open with that
 * verdict. When a regeneration replaced the draft and the verdict went with it,
 * a plain verdict built from the authored key is put back in front. A reply
 * that already states a verdict near its start is left alone.
 */
export function restoreServerVerdict(text: string, correct: boolean, correctOption: string | null): string {
  const t = (text ?? '').trim()
  const head = t.slice(0, 220).replace(/[’ʼ]/g, "'")
  if (/\b(?:not quite|that's (?:right|correct|not (?:quite )?right)|correct\b|yes, exactly|exactly right|the (?:correct )?answer is|well done)/i.test(head)) return text
  const verdict = correct
    ? "That's right."
    : (correctOption && correctOption.trim() ? `Not quite — the answer is: ${correctOption.trim()}` : 'Not quite.')
  return t ? `${verdict}\n\n${t}` : verdict
}

// ── MATH-009 — a reply that opens on the answer to a question nobody sees ──
const ORPHAN_CONDITIONAL_RE = /^(?:if (?:not|so|yes|no)\b|otherwise\b)/i

/**
 * "If not, please let me know what you'd like to focus on." as the first
 * sentence: the question it follows was removed upstream, so the sentence
 * refers to nothing. Dropped; a reply left with nothing else is untouched (the
 * teaching floor owns that case).
 */
export function dropOrphanConditionalOpener(text: string): { text: string; dropped: string | null } {
  const { first, rest } = splitFirstSentence(text)
  if (!first || !ORPHAN_CONDITIONAL_RE.test(first)) return { text, dropped: null }
  if (!rest) return { text, dropped: null }
  return { text: rest, dropped: first }
}

// ── MATH-015 / MATH-022 — math delimiters that do not pair ─────────────────
/**
 * The client renders KaTeX only between balanced \[ \] and \( \). An opener
 * with no closer swallows the rest of the reply; a closer with no opener shows
 * as a raw backslash. An unclosed opener is closed at the end of its line (a
 * display formula is written on one line in practice — measured: "\[ T(x,y)=…
 * 2. **Apply…"), or before the next opener of the same kind; a stray closer is
 * removed.
 */
export function balanceMathDelimiters(text: string): { text: string; repaired: boolean } {
  const src = typeof text === 'string' ? text : ''
  if (!/\\[[\]()]/.test(src)) return { text: src, repaired: false }
  let out = ''
  let repaired = false
  let open: '[' | '(' | null = null
  let i = 0
  const close = { '[': '\\]', '(': '\\)' } as const
  while (i < src.length) {
    const two = src.slice(i, i + 2)
    // A doubled backslash is a LaTeX row break ("\\", "\\[2pt]" in a matrix), never the start of a delimiter: read as "\" + "\[" it
    // opened a display formula inside the matrix and the repair closed it again — "2\\]\[2pt]" garbled the matrix (live, 2026-10-19).
    if (two === '\\\\') { out += two; i += 2; continue }
    if (two === '\\[' || two === '\\(') {
      const kind = two[1] as '[' | '('
      if (open) { out += close[open]; repaired = true }
      open = kind
      out += two; i += 2; continue
    }
    if (two === '\\]' || two === '\\)') {
      const kind = two === '\\]' ? '[' : '('
      if (open === kind) { open = null; out += two } else { repaired = true }
      i += 2; continue
    }
    const ch = src[i]
    // An inline \( … \) never spans a line break; a display \[ … \] that is
    // still open at a blank line, a list item or a heading is closed there.
    if (ch === '\n' && open) {
      const after = src.slice(i + 1)
      const endsHere = open === '(' || /^\s*(?:\n|\d+[.)]\s|[-*•]\s|#{1,6}\s|\*\*)/.test(after)
      if (endsHere) { out += close[open]; open = null; repaired = true }
    }
    out += ch; i++
  }
  if (open) { out += close[open]; repaired = true }
  return { text: out, repaired }
}

// ── A STUB IS NOT A REPLY ──────────────────────────────────────────────────
/** Starts in the middle of a formula: "=\mu Q(x)\)?", ") so", "\] and". */
// A leading "*" is a fragment ("*x = 3") but not markdown: "**Step 1** …" (bold)
// and "* item" (a bullet) open real replies. Production 2026-10-10
// (phys.meas.units): an 859-character step-by-step answer opening "**Step 1**"
// was judged a stub and replaced by an authored paragraph with no steps.
const FRAGMENT_START_RE = /^\s*(?:[=)\]}+/^_,;:]|\*(?![*\s])|\\[)\]])/

/**
 * A sentence that teaches nothing: comfort, a promise of help to come, an
 * invitation to ask, praise for being confused. Measured whole replies made of
 * nothing else: "I hear you—it can be a bit confusing at first. Let’s make it
 * simpler." (MATH-004), "Okay — let's come at it differently. I hear that …
 * felt confusing, and recognizing that is already a solid first step. 🌱"
 * (MATH-016), "Sure thing! Whenever you’re ready for the next question, just
 * let me know and I’ll send it your way." (MATH-020).
 */
const CONTENT_FREE_SENTENCE_RE = new RegExp([
  String.raw`^(?:okay|ok|sure|sure thing|great|alright|got it|no problem|of course)\b[^.!?]{0,20}[.!?—–-]*$`,
  String.raw`\bi\s+(?:hear|understand|see)\b(?:\s+(?:you|that|it))?`,
  String.raw`\b(?:it|this|that)\s+(?:can|could|may|might)\s+(?:feel|be|seem)\s+(?:a\s+bit\s+|quite\s+|really\s+|so\s+)?(?:confusing|tricky|hard|abstract|overwhelming|puzzling|frustrating|a lot)`,
  String.raw`\b(?:it'?s|that'?s|this\s+is)\s+(?:completely\s+|totally\s+|perfectly\s+)?(?:okay|ok|fine|normal)\b`,
  String.raw`^let(?:'|’)?s\s+(?:make\s+it\s+(?:simpler|easier|tiny|a\s+tiny\s+step)|take\s+(?:a|one)\s+(?:tiny|small|little)\s+step|simplify\s+it|cut\s+to\s+the\s+essentials|come\s+at\s+it\s+differently|try\s+(?:a\s+)?(?:fresh|different)\s+(?:angle|way|approach)|slow\s+(?:right\s+)?down|break\s+it\s+down|keep\s+building)`,
  String.raw`\b(?:just\s+let\s+me\s+know|whenever\s+you(?:'|’)?re\s+ready|i(?:'|’)?ll\s+send\s+it|stay\s+tuned|give\s+it\s+a\s+try|coming\s+up)\b`,
  String.raw`\brecogni[sz]ing\s+that\s+is\s+(?:already\s+)?a\b`,
  // Confirm-back with nothing in it (production 2026-10-10, phys.meas.units, reply to
  // "ok"): "It sounds like you're ready to continue … did I understand that correctly?
  // Please let me know if that's right or if anything needs fixing."
  String.raw`\bdid\s+i\s+(?:understand|get)\s+(?:that|you|this)\s+(?:correctly|right)\b`,
  String.raw`\blet\s+me\s+know\s+if\s+(?:that(?:'|’)?s|this\s+is|i(?:'|’)?ve\s+got\s+(?:that|it))\s+right\b`,
  String.raw`^it\s+sounds\s+like\s+you(?:'|’)?re\s+ready\s+to\s+(?:continue|move\s+on|go\s+on)\b`,
  // Card lead-ins: they introduce a card, they teach nothing.
  String.raw`^here(?:'|’)?s\s+(?:a|another|one)\s+(?:question|quick\s+check)\b`,
  String.raw`\blet\s+me\s+check\s+your\s+thinking\b`,
  String.raw`\btake\s+your\s+time\s+with\s+it\b`,
].join('|'), 'i')

function teachesNothing(sentence: string): boolean {
  const s = sentence.replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '').replace(/[’ʼ]/g, "'").trim()
  if (!s) return true
  if (CONTENT_FREE_SENTENCE_RE.test(s)) return true
  // "Okay — let's come at it differently." / "Sure, let's make it simpler."
  const afterInterjection = s.replace(/^(?:okay|ok|sure|alright|great|right|so)\s*[—–,:-]\s*/i, '')
  return afterInterjection !== s && CONTENT_FREE_SENTENCE_RE.test(afterInterjection)
}

/** A reply the learner cannot use: too short, a fragment, nothing but questions, or nothing but comfort and promises. */
export function isStubReply(body: string): boolean {
  const t = (body ?? '').trim()
  if (!t) return true
  if (FRAGMENT_START_RE.test(t)) return true
  if (words(t) < 12) return true
  const sentences = t.split(/\n+/).flatMap(sentencesOf).map((s) => s.trim()).filter((s) => words(s) > 0)
  if (sentences.length === 0) return true
  // Only questions (a request answered with a counter-question, MATH-005).
  const isQuestion = (s: string) => /\?\s*["'’”)]*$/.test(s)
  if (sentences.every(isQuestion)) return true
  // Re-drive 2026-10-10 (math.alg.linear-equation-1var): "explain simpler" →
  // "I see you got x = 5.5. Could you walk me through the steps…? How did you
  // handle the 2 and the −1…?" — comfort plus counter-questions teaches nothing
  // either; the questions were then removed beside the card, leaving a lead-in.
  return sentences.every((s) => isQuestion(s) || teachesNothing(s))
}

/**
 * The learner's message asks the tutor to teach — a help request, a struggle,
 * "i dont know", a bare "why?" / "what is this?", or a request for practice.
 * Only on such a turn may a stub be replaced by authored teaching.
 */
export function learnerWantsTeaching(message: string, signals: { request: boolean; practice: boolean }): boolean {
  if (signals.request || signals.practice) return true
  const m = (message ?? '').trim().toLowerCase()
  if (!m) return false
  if (/^(?:why|how|what(?:'s| is| does)?)\b[^.!]{0,60}\?\s*$/.test(m)) return true
  return /\b(?:don'?t|dont|do not|not)\s+(?:understand|get it|follow|know)\b|\bconfus|\bstuck\b|\bidk\b|\bno idea\b|\blost\b/.test(m)
}

/** "Why?" and its short siblings are a request for the reason, for the close deferral too. */
export function isBareWhyQuestion(message: string): boolean {
  return /^\s*(?:but\s+)?(?:why|how come|what(?:'s| is) (?:this|that|it))\s*\??\s*$/i.test(message ?? '')
}

// ── Picking the authored replacement ───────────────────────────────────────
const normPara = (s: string): string => (s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()

export interface ExplanationCandidate {
  content: string
  familyKind: string
  qualityScore?: number | null
}

/**
 * The authored explanation to serve instead of a stub: never one the learner
 * has already read in this window (same 160-character leading-window test the
 * repeat guard uses), preferring the kinds the request asked for. Null when
 * every authored explanation has already been shown.
 */
export function pickUnseenExplanation(
  candidates: readonly ExplanationCandidate[],
  priorTutorTexts: readonly string[],
  preferKinds: readonly string[],
): ExplanationCandidate | null {
  const prior = priorTutorTexts.map(normPara).filter(Boolean)
  const seen = (c: ExplanationCandidate): boolean => {
    const n = normPara(c.content)
    if (!n) return true
    const probe = n.slice(0, Math.min(n.length, 160))
    return prior.some((p) => p.includes(probe))
  }
  const rank = (k: string): number => {
    const i = preferKinds.indexOf(k)
    return i === -1 ? preferKinds.length : i
  }
  const unseen = candidates.filter((c) => c.content && c.content.trim() && !seen(c))
  unseen.sort((a, b) => rank(a.familyKind) - rank(b.familyKind) || (b.qualityScore ?? 0) - (a.qualityScore ?? 0))
  return unseen[0] ?? null
}

/** The one instruction the teaching floor's regeneration carries. */
export const TEACHING_FLOOR_APPENDIX =
  '\n\nOUTPUT REJECTED (server-side check). Your reply taught nothing — only comfort, a promise, a question, '
  + 'or a fragment — and the learner asked for help. Explain the idea of this lesson again in plain, short '
  + 'sentences, with ONE small concrete example that uses actual numbers or objects, worked through. Do NOT '
  + 'repeat wording from your earlier replies. Do NOT tell a story or analogy. Do NOT ask a question. Do NOT '
  + 'say how you feel or what you are about to do — just teach it.'

/** Which explanation kinds fit the request. */
export function preferredExplanationKinds(adaptation: string | null, request: string | null): string[] {
  if (adaptation === 'steps' || adaptation === 'numbers' || request === 'real_life_example') {
    return ['worked_example', 'real_world_example', 'core_explanation', 'faq', 'common_misconception_note', 'misconception_repair']
  }
  return ['core_explanation', 'worked_example', 'faq', 'real_world_example', 'common_misconception_note', 'misconception_repair']
}

// ── MATH-028 — a login handle is not a name ────────────────────────────────
/**
 * "test4", "test 10", "kushw.eti", "user_123": a handle or an e-mail prefix.
 * The tutor must not address a learner by it (measured: "Hey test0!" to the
 * test9 account). A real given name passes.
 */
export function looksLikeHandle(name: string | null | undefined): boolean {
  const n = (name ?? '').trim()
  if (!n) return true
  if (/[@_.]|\d/.test(n)) return true
  if (/^(?:test|user|student|learner|guest|demo|admin)\b/i.test(n)) return true
  return false
}

// ── CHEM-031 — a verdict on "ok" ────────────────────────────────────────────
/**
 * "ok", "got it", "next", "continue" … answer nothing, so nothing in them can
 * be "correct". "yes" / "sure" are left out: they can answer a yes/no
 * question the tutor asked.
 */
export function isPlainAcknowledgement(message: string): boolean {
  const t = (message ?? '').trim().toLowerCase().replace(/[\s!.…,;:)]+$/u, '')
  return /^(?:ok(?:ay)?|k+|got it|i got it|i see|alright|all right|cool|fine|nice|great|good|thanks|thank you|thx|understood|i understand|makes sense|done|continue|go on|go ahead|next(?: (?:one|question|step|part|topic))?(?: please)?|понял|поняла|хорошо|ок|дальше|понятно|theek hai|accha|aage)$/.test(t)
}

// ── CHEM-103 — praise for an answer the server marked wrong ────────────────
const PRAISE_RE = /\b(?:correct|right|exactly|solid start|well done|good job|great job|spot on|nicely done|perfect)\b/i
const norm = (t: string): string => (t ?? '').toLowerCase().replace(/[`*_"'’“”]/g, '').replace(/\s+/g, ' ').trim()

/**
 * "You've already written the basic rate-law expression `rate = k[A][B]`,
 * which is exactly the correct form… That's a solid start!" — two turns after
 * the server marked that very answer "Not quite — the answer is: rate =
 * k[A]²[B]¹" (chem.kinet.rate-law #84). A sentence that quotes an answer the
 * learner got wrong in this lesson and praises it is dropped, together with a
 * following bare praise sentence ("That's a solid start!"). `wrongAnswers` are
 * the learner's own answers the server graded wrong; answers shorter than four
 * characters are ignored (they would match by accident).
 */
export function dropPraiseOfCorrectedAnswer(text: string, wrongAnswers: string[]): { text: string; dropped: string[] } {
  const wrong = wrongAnswers.map(norm).filter((w) => w.length >= 4)
  if (wrong.length === 0) return { text, dropped: [] }
  const dropped: string[] = []
  const paras = (text ?? '').split(/\n{2,}/).map((para) => {
    const sents = sentencesOf(para)
    const keep: string[] = []
    let droppedPrev = false
    for (const sent of sents) {
      const n = norm(sent)
      const praisesWrong = PRAISE_RE.test(sent) && wrong.some((w) => n.includes(w))
      const barePraiseAfter = droppedPrev && PRAISE_RE.test(sent) && words(sent) <= 6
      if (praisesWrong || barePraiseAfter) { dropped.push(sent.trim()); droppedPrev = true; continue }
      droppedPrev = false
      keep.push(sent)
    }
    return keep.join('').trim()
  }).filter(Boolean)
  if (dropped.length === 0) return { text, dropped: [] }
  const out = paras.join('\n\n')
  return words(out) >= 8 ? { text: out, dropped } : { text, dropped: [] }
}

// ── CHEM-047 — a word dropped from the lesson's own name ────────────────────
/**
 * "Real Gases and the van Waals Equation" for "Real Gases and van der Waals
 * Equation": the opening named the lesson with a word missing. Every run of
 * three title words "a b c" whose middle word is lost ("a c", not already "a b
 * c") is put back. Only the lesson's own title is used, so nothing is invented.
 */
export function restoreTitleWords(text: string, title: string | null | undefined): { text: string; repaired: boolean } {
  const tw = (title ?? '').split(/\s+/).filter(Boolean)
  let out = text ?? ''
  let repaired = false
  const esc = (w: string): string => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  for (let i = 0; i + 2 < tw.length; i++) {
    const [a, b, c] = [tw[i], tw[i + 1], tw[i + 2]]
    if (a.length < 2 || c.length < 3 || /^(?:and|or|the|of|in|to|a|an)$/i.test(b)) continue
    const re = new RegExp(`\\b${esc(a)}\\s+${esc(c)}\\b`, 'gi')
    if (!re.test(out)) continue
    out = out.replace(re, (m) => { repaired = true; return m.replace(/\s+/, ` ${b} `) })
  }
  const near = restoreMisreadTitleWord(out, tw)
  return { text: near.text, repaired: repaired || near.repaired }
}

/** Letters to add, drop or change to turn a into b. */
function editDistance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const next = [i]
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    row = next
  }
  return row[b.length]
}

/**
 * "Reproductive Health and Contraction" for "Reproductive Health and Contraception" (2027-01-02, the lesson's own heading): a long
 * title word swapped for a look-alike. Put back only inside the title itself: the two title words before it stand right there, the
 * wrong word is capitalised like a title word, starts with the same four letters, is at most two letters off and is not just a
 * plural or singular of the right one.
 */
function restoreMisreadTitleWord(text: string, tw: string[]): { text: string; repaired: boolean } {
  let out = text
  let repaired = false
  const esc = (w: string): string => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  for (let i = 2; i < tw.length; i++) {
    const right = tw[i].replace(/[^A-Za-z]+$/, '')
    if (!/^[A-Z][a-z]{6,}$/.test(right)) continue
    out = out.replace(new RegExp(`(\\b${esc(tw[i - 2])}\\s+${esc(tw[i - 1])}\\s+)([A-Z][a-z]{5,})\\b`, 'g'), (m, lead: string, w: string) => {
      if (w === right || w.slice(0, 4) !== right.slice(0, 4) || w.replace(/s$/, '') === right.replace(/s$/, '') || editDistance(w, right) > 2) return m
      repaired = true
      return lead + right
    })
  }
  return { text: out, repaired }
}

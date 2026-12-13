/**
 * A BARE QUESTION ANSWERING "CONTINUE" (live, batches 6-7, chemistry): the learner said "ok makes sense, what is next" / "i see, please continue" and got a reply that is only a
 * question — twice in a row ("Why does the surface tension stop decreasing …?", then "Why do surfactant molecules start to aggregate …?"). The learner asked for the next idea and
 * was asked to produce it. One such question is a fair check; a second in a row, with no teaching between, is not. Pure helpers for the last-stage stub net in the chat route.
 */

/** A message that only asks the tutor to go on. */
export function isContinueRequest(message: string): boolean {
  const m = (message ?? '').trim().toLowerCase().replace(/[.!]+$/, '')
  if (!m || m.length > 80) return false
  return /^(?:(?:ok(?:ay)?|i see|got it|alright|sure|right|yes|yeah|cool|makes sense|i get it|i understand|i think i understand|thank you|thanks|ok thank you)[,.!]?\s*)*(?:(?:please|pls|plz)\s+)?(?:continue|go on|go ahead|keep going|next|what(?:'|’)?s next|what is next|carry on|move on|proceed|more)(?:\s+(?:please|pls|plz))?$/.test(m)
    || /^(?:ok(?:ay)?|i see|got it|alright)[,.]?\s+(?:that\s+)?makes\s+sense[,.]?\s*(?:what(?:'|’)?s next|what is next|next|continue)?$/.test(m)
}

/** A reply that is one short question and nothing else (a handful of sentences at most, the last a question, under ~45 words). */
export function isBareQuestionReply(text: string): boolean {
  const t = (text ?? '').replace(/\*\*/g, '').trim()
  if (!t || !/\?\s*$/.test(t)) return false
  const words = t.split(/\s+/).filter(Boolean).length
  if (words > 45) return false
  const sentences = t.split(/(?<=[.!?])\s+/).filter(Boolean)
  // at most one non-question lead-in sentence of up to 22 words ("According to the flow diagram, …")
  const nonQuestions = sentences.filter((s) => !/\?\s*$/.test(s.trim()))
  return nonQuestions.length <= 1 && nonQuestions.every((s) => s.split(/\s+/).filter(Boolean).length <= 22)
}

/**
 * A SHORT REPLY THAT ASKS THE PREVIOUS QUESTION AGAIN, in any position (live, batch 8, physics T13-T14: "Looking at the figure, can you point out which arrow indicates the direction the wave
 * travels and which arrow shows how the particles move back and forth?" and then the same question again with the answer in a trailing parenthesis, so it did not END on a question mark).
 * A question sentence of the reply that shares at least 5 content words and 70 % of the smaller vocabulary with a question of the previous tutor message. Replies of 60+ words are teaching
 * that happens to contain a question and are never flagged.
 */
import { contentTokens, similarity } from './exampleRepeatGuard'
export function repeatsPreviousQuestion(reply: string, previousTutorMessage: string): boolean {
  const clean = (t: string) => (t ?? '').replace(/\*\*/g, '').trim()
  const r = clean(reply)
  if (!r || r.split(/\s+/).filter(Boolean).length >= 60) return false
  const questions = (t: string) => t.split(/(?<=[.!?])\s+/).filter((q) => /\?\s*(?:\([^)]*\))?\s*$/.test(q.trim()))
  const mine = questions(r)
  const theirs = questions(clean(previousTutorMessage))
  if (mine.length === 0 || theirs.length === 0) return false
  return mine.some((q) => { const a = contentTokens(q); return theirs.some((p) => { const s = similarity(a, contentTokens(p)); return s.shared >= 5 && s.overlap >= 0.7 }) })
}

/**
 * A LEARNER WHO CANNOT FOLLOW ("i dont know the answer, can you help me", "what is mean this word? i dont know") was answered with a question that hands the work back
 * ("Which word from the explanation would you like me to explain?") — live weak-English batch, mathematics T16-T17. No "?" in the message, so the learner is not asking a
 * question of their own; they want the idea said again, simply.
 */
export function asksForHelpOrWord(message: string): boolean {
  const m = (message ?? '').trim().toLowerCase()
  if (!m || m.length > 160) return false
  return /\b(?:i\s+)?(?:do\s?n['’]?t|dont|do not)\s+(?:know|understand|get)\b|\bcan you help\b|\bhelp me\b|\bwhat\s+(?:is\s+)?mean\b|\bwhat does (?:this|that|the) word mean\b|\bthis word\b|\bnot understand\b/.test(m)
}

/**
 * A SHORT REPLY ABOUT SOMETHING ELSE (live weak-English batch, biology T19: on "metabolic network modelling" the tutor said "Now, name the organelle that makes energy. It is
 * found in plant cells."). The reply is under 60 words, carries at least 3 content words, and shares none with the concept's own title and description, the last two tutor
 * messages or the learner's last messages. `contexts` are those texts.
 */
export function isOffConcept(reply: string, contexts: readonly string[]): boolean {
  const r = (reply ?? '').trim()
  if (!r || r.split(/\s+/).filter(Boolean).length >= 60) return false
  const mine = contentTokens(r)
  if (mine.size < 3) return false
  const known = new Set<string>()
  for (const c of contexts) for (const w of contentTokens(c ?? '')) known.add(w)
  if (known.size < 6) return false
  return similarity(mine, known).shared === 0
}

/**
 * "Please tell me the exact term you find confusing." / "Tell me the exact term you're unsure about." (live weak-English batch 4, chemistry T19-T20): the same hand-back as a
 * bare question, written as an instruction so it does not end in "?". A short reply that asks the learner to name the word, term or part.
 */
export function asksLearnerToNameIt(text: string): boolean {
  const t = (text ?? '').replace(/\*\*/g, '').trim()
  if (!t || t.split(/\s+/).filter(Boolean).length > 45) return false
  return /\b(?:tell me|let me know|say|show me|point to|name|write)\b[^.?!]{0,60}\b(?:word|term|part|words|terms|parts)\b/i.test(t)
    || /\b(?:which|what)\s+(?:word|term|part)\b/i.test(t)
}

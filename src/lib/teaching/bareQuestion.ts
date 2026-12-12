/**
 * A BARE QUESTION ANSWERING "CONTINUE" (live, batches 6-7, chemistry): the learner said "ok makes sense, what is next" / "i see, please continue" and got a reply that is only a
 * question — twice in a row ("Why does the surface tension stop decreasing …?", then "Why do surfactant molecules start to aggregate …?"). The learner asked for the next idea and
 * was asked to produce it. One such question is a fair check; a second in a row, with no teaching between, is not. Pure helpers for the last-stage stub net in the chat route.
 */

/** A message that only asks the tutor to go on. */
export function isContinueRequest(message: string): boolean {
  const m = (message ?? '').trim().toLowerCase().replace(/[.!]+$/, '')
  if (!m || m.length > 80) return false
  return /^(?:(?:ok(?:ay)?|i see|got it|alright|sure|right|yes|yeah|cool|makes sense)[,.!]?\s*)*(?:please\s+)?(?:continue|go on|go ahead|keep going|next|what(?:'|’)?s next|what is next|carry on|move on|proceed|more)(?:\s+please)?$/.test(m)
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

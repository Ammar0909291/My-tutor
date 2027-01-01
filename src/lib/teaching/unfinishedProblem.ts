/**
 * A PROBLEM THAT IS SET UP BUT NEVER ASKED IS REMOVED (2027-01-01, live run, chem.thermo.enthalpy).
 *
 * The learner asked "Can I try a question?" and the whole reply was:
 *
 *   "Sure! Here's a Hess's-law problem for you to work through:
 *    **Given the two steps**
 *    1. N₂(g) + O₂(g) → 2 NO(g)  ΔH₁ = +180 kJ
 *    2. 2 NO(g) + O₂(g) → 2 NO₂(g) ΔH₂ = –113 kJ"
 *
 * with an unrelated authored card under it. Model-written questions are removed (only AUTHORED cards are asked, owner decision
 * 2026-10-07), and the setup stayed behind without its question.
 *
 * Fires only when a problem is announced TO THE LEARNER ("here's a problem for you to try", or an announced problem whose setup opens
 * with "Given / Suppose / Consider") and nothing after the announcement asks or answers anything. A worked example keeps its working,
 * because it contains a solving word. Everything from the announcement on goes; the teaching before it stays.
 *
 * Pure and total.
 */

const ANNOUNCE_RE = /(?:^|(?<=[.!?\n]\s*))[^.!?\n]*\b(?:here(?:['’]s|\s+is|\s+are)|let['’]s\s+try|try)\b[^.!?\n]{0,80}\b(?:problem|question|exercise|challenge)\b[^.!?\n]*(?:[:.!]|(?=\n)|$)/i
const FOR_LEARNER_RE = /\b(?:for\s+you|to\s+(?:try|solve|practi[sc]e|work\s+(?:through|on|out)|answer)|you\s+can\s+try)\b/i
const SETUP_RE = /^[\s*_#>-]*(?:given|suppose|consider)\b/i
const ASKS_RE = /\?|\b(?:find|calculate|work\s+out|determine|compute|solve|predict|identify|decide|explain|what|which|how|why|choose|pick|complete)\b/i
const SOLVES_RE = /\b(?:so|therefore|thus|hence|adding|add|subtract|gives?|answer|solution|because|step\s*\d)\b/i
const BARE_OPENER_RE = /^(?:sure|okay|ok|great|of\s+course|absolutely|certainly|yes|good|alright)(?:\s+thing|\s+idea)?[\s!.,]*$/i

export function dropUnfinishedProblem(text: string): { text: string; dropped: boolean } {
  const src = typeof text === 'string' ? text : ''
  const m = ANNOUNCE_RE.exec(src)
  if (!m) return { text: src, dropped: false }
  const tail = src.slice(m.index + m[0].length)
  if (!tail.trim()) return { text: src, dropped: false } // a bare announcement belongs to enforceQuestionDeliveryContract
  if (!FOR_LEARNER_RE.test(m[0]) && !SETUP_RE.test(tail.trim())) return { text: src, dropped: false }
  if (ASKS_RE.test(tail) || SOLVES_RE.test(tail)) return { text: src, dropped: false }
  const head = src.slice(0, m.index).trim()
  return { text: BARE_OPENER_RE.test(head) ? '' : head, dropped: true }
}

/**
 * THE SETUP OF A REMOVED QUESTION, LEFT HANGING AT THE END (2027-01-01, live batch, chem.found.stoichiometry): "… the balanced-equation
 * mole ratio.\n\nFor the reaction\n\n2 Na + Cl₂ → 2 NaCl" above an unrelated card. Dropped only when the last lines open with a setup
 * word and never finish a sentence, and real text stands before them.
 */
const DANGLING_RE = /^(?:for|given|consider|in|with|using|suppose)\s+(?:the|this|these|a|an)\b/i

export function dropDanglingSetup(text: string): { text: string; dropped: boolean } {
  const src = typeof text === 'string' ? text : ''
  const paras = src.split(/\n{2,}/)
  for (let i = Math.max(1, paras.length - 3); i < paras.length; i++) {
    const tail = paras.slice(i).join('\n\n').trim()
    if (!DANGLING_RE.test(tail) || tail.length > 240 || /[.!?:](?:\s|["'”’)*_]|$)/.test(tail)) continue
    const head = paras.slice(0, i).join('\n\n').trim()
    if (head.length >= 40) return { text: head, dropped: true }
  }
  return { text: src, dropped: false }
}

/**
 * AN EXERCISE WRITTEN BY THE MODEL, ABOVE AN AUTHORED CARD (2027-01-01, live batch, eng.vocab.idioms): "Read the sentence and decide
 * whether it contains an idiom … Give it a try!" over a card that asks something else. Only authored cards are asked (owner decision
 * 2026-10-07), so with a card on screen the exercise goes, together with the sentence announcing it.
 */
const EXERCISE_RE = /(?:^|\n|(?<=[.!?:]\s))[^\S\n]*(?:\*\*)?(?:read|look\s+at|complete|rewrite|fill\s+in|study)\s+(?:the|this|each|these)\s+(?:following\s+)?(?:sentences?|paragraph|passage|text|blanks?|reactions?|equations?)\b[^.!?\n]{0,40}\b(?:and|then)\s+(?:decide|say|choose|find|identify|write|tell|name|pick)\b/i
const EXERCISE_ANNOUNCE_RE = /(?:^|(?<=[.!?\n]\s*))[^.!?\n]*\b(?:here(?:['’]s|\s+is)|let['’]s\s+try)\b[^.!?\n]{0,80}\b(?:check|question|exercise|challenge|task|one)\b[^.!?\n]*[.!:]?\s*$/i

const YOUR_TASK_RE = /(?:(?:^|\n)[^.!?\n]*\bhere(?:['’]s|\s+is)\s+(?:a|an|one)\b[^.!?\n]{0,80}:\s*\n+[^\n]{1,300}\n+)?(?:^|(?<=\n))[^\S\n]*\**your\s+(?:task|turn|job)\b\**\s*[:—–-][^\n]*(?:\n(?!\n)[^\n]*)*\s*$/i

/** "Identify one plot point and one theme. Briefly name each.": a written task addressed to the learner, never a numbered step. */
const WRITTEN_TASK_RE = /(?<=^|\n|(?<!\d)[.!?]\s)(?:now,?\s+)?(?:(?:think\s+of|pick|choose|take)\b[^.!?\n]{0,120}[.!]\s+)?(?:briefly\s+)?(?:identify|name|write|describe|list|state|explain|choose|pick)\s+(?:down\s+)?(?:one|two|three|a|an|your|any|in\s+your\s+own\s+words)\b[^?]*$/i

export function dropWrittenExercise(text: string, cardOnScreen: boolean): { text: string; dropped: boolean } {
  const src = typeof text === 'string' ? text : ''
  let m = cardOnScreen ? EXERCISE_RE.exec(src) : null
  if (!m && cardOnScreen) {
    // Only in the last paragraph, and only when nothing but the task follows.
    const at = src.trimEnd().lastIndexOf('\n\n') + 1
    const tail = WRITTEN_TASK_RE.exec(src.slice(at))
    if (tail && tail[0].length <= 320) { m = tail; m.index += at }
  }
  if (!m && cardOnScreen) {
    // "Here's a short passage you can revise: “…” Your task: rewrite this sentence using …" (live, eng.composition.academic-writing-conventions).
    m = YOUR_TASK_RE.exec(src)
  }
  if (!m) return { text: src, dropped: false }
  const head = src.slice(0, m.index).replace(EXERCISE_ANNOUNCE_RE, '').trim()
  return { text: BARE_OPENER_RE.test(head) ? '' : head, dropped: true }
}

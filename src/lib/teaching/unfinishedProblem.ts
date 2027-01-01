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

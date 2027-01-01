/**
 * AN ALL-CAPS RULE LINE IS NOT SERVED AS SHOUTING (2026-12-11, live batch 26, math.fnal.fourier-transform).
 *
 * Some authored explanations open a paragraph with a rule written in capitals — "THE L² FOURIER TRANSFORM REQUIRES EXTENSION BY DENSITY — NEVER THE SAME DIRECT
 * INTEGRAL FORMULA …:" — and the memory-serve path hands them to the learner verbatim. It reads as an instruction to a model, not as teaching. This is PRESENTATION only
 * (the asset text is untouched): a run of at least MIN_WORDS consecutive all-capital words is put into sentence case. Words that are capitalised elsewhere in the same text
 * (names such as Fourier or Plancherel), tokens with digits or superscripts (L², T(f)) and 2-3 letter acronyms (ODE, PDE, DNA) and a few longer ones (NASA, LASER) keep their capitals.
 */
import { ACRONYMS } from './authoredProseForLearner'

export const SHOUT_MIN_WORDS = 5

const SHORT_ENGLISH = new Set(('A AN AND ARE AS AT BE BUT BY CAN DO FOR HAS HAVE HOW IF IN IS IT ITS NO NOR NOT OF ON ONE ONLY OR OUT OWN SO THAN THAT THE THEN THEY THIS TO TWO WAS WHAT WHEN WHO WHY WILL ' +
  'WITH YET YOU ALL ANY BOTH EACH EVEN FROM INTO JUST LIKE MORE MOST MUCH MUST OVER SAME SOME SUCH THEM THEIR WHICH WHILE YOUR NEVER ALSO').split(' '))

/** Four-letter acronyms worth keeping (three letters or fewer are kept automatically unless they are common English words). */
const ACRONYM4 = new Set([...ACRONYMS, 'SONAR', 'LASER', 'RADAR', 'NMR', 'MRI'])
const WORD_RE = /^(["“(]*)([A-Z][A-Z'’-]*)([.,;:!?)"”]*)$/
const KEEP_RE = /[0-9²¹³⁰⁴-⁹₀-₉=()\\/]/

function isShoutWord(tok: string): boolean {
  if (tok === '—' || tok === '–' || tok === '-') return true
  if (KEEP_RE.test(tok) && /[A-Z]/.test(tok) && !/[a-z]/.test(tok)) return true // L², T(F): part of a run, kept as written
  const m = WORD_RE.exec(tok)
  return m !== null && m[2].length >= 2 || /^[AI]$/.test(tok.replace(/[^A-Z]/g, '')) && /^[A-Z]/.test(tok)
}

export function softenShoutedHeadings(text: string): string {
  if (typeof text !== 'string' || text.length < 40) return text
  const names = new Set<string>()
  for (const m of text.matchAll(/\b[A-Z][a-z]{3,}\b/g)) names.add(m[0].toLowerCase())
  return text.split(/(\n+)/).map((chunk) => {
    if (/^\n+$/.test(chunk)) return chunk
    const toks = chunk.split(/(\s+)/)
    const out = [...toks]
    let i = 0
    while (i < toks.length) {
      if (/^\s*$/.test(toks[i]) || !isShoutWord(toks[i])) { i++; continue }
      let j = i, words = 0, last = i
      while (j < toks.length && (/^\s+$/.test(toks[j]) || isShoutWord(toks[j]))) { if (!/^\s+$/.test(toks[j])) { words++; last = j } j++ }
      if (words >= SHOUT_MIN_WORDS) {
        let first = true
        for (let k = i; k <= last; k++) {
          const tok = toks[k]
          if (/^\s+$/.test(tok) || tok === '—' || tok === '–' || tok === '-') continue
          if (KEEP_RE.test(tok)) { first = false; continue }
          const m = WORD_RE.exec(tok)
          if (!m) continue
          const [, pre, word, post] = m
          const lower = word.toLowerCase()
          let w: string
          if (names.has(lower)) w = lower[0].toUpperCase() + lower.slice(1)
          else if ((word.length <= 3 && !SHORT_ENGLISH.has(word) && word.length >= 2) || ACRONYM4.has(word)) w = word   // an acronym
          else w = lower
          if (first) w = w[0].toUpperCase() + w.slice(1)
          first = false
          out[k] = pre + w + post
        }
      }
      i = last + 1
    }
    return out.join('')
  }).join('')
}

/**
 * A DANGLING BOLD MARKER (live, five-batch loop batch 4, biology: "** Here a neutral sound (the bell) is repeatedly paired with food …"): an unbalanced `**` at the very start
 * or end of a reply is removed so it is not printed as two asterisks. Only when the count of `**` is odd, so balanced bold is never touched.
 */
export function stripStrayBold(text: string): string {
  if (typeof text !== 'string' || !text.includes('**')) return text
  if (((text.match(/\*\*/g) ?? []).length) % 2 === 0) return text
  let t = text
  if (/^\s*\*\*\s/.test(t)) t = t.replace(/^(\s*)\*\*\s+/, '$1')
  else if (/\s\*\*\s*$/.test(t)) t = t.replace(/\s*\*\*\s*$/, '')
  return t
}

/**
 * ISOLATED CAPITALISED FUNCTION WORDS (live, five-batch loop batch 5, math.disc.derangements): an authored explanation read "D(n) IS derived BY applying inclusion-exclusion
 * TO "NO position IS fixed," With exactly C(n,k) terms AT each intersection level". Connectors written in capitals inside an otherwise ordinary sentence are put back to lower
 * case. Only a closed list of plain function words, only when the sentence has at least three lower-case words, and never the logical operators AND / OR / NOT / XOR / IF / THEN.
 */
const EMPHASIS_FUNCTION_WORDS = new Set(['IS', 'ARE', 'WAS', 'WERE', 'BE', 'BY', 'TO', 'AT', 'OF', 'ON', 'IN', 'AS', 'FOR', 'WITH', 'FROM', 'INTO', 'THE', 'THAT', 'THIS', 'EACH', 'ONLY'])
export function softenCapitalisedConnectors(text: string): string {
  if (typeof text !== 'string' || text.length < 20) return text
  return text.replace(/[^.!?\n]+/g, (sentence) => {
    const words = sentence.match(/\b[A-Za-z][A-Za-z'’-]*\b/g) ?? []
    if (words.filter((w) => /^[a-z]/.test(w)).length < 3) return sentence
    return sentence.replace(/\b[A-Z]{2,5}\b/g, (w, offset: number) => {
      if (!EMPHASIS_FUNCTION_WORDS.has(w)) return w
      // keep it when it sits next to another all-capital word (a heading or an acronym run)
      const before = sentence.slice(0, offset).match(/([A-Za-z]+)\W*$/)?.[1] ?? ''
      const after = sentence.slice(offset + w.length).match(/^\W*([A-Za-z]+)/)?.[1] ?? ''
      if ((before.length > 2 && before === before.toUpperCase() && !EMPHASIS_FUNCTION_WORDS.has(before)) || (after.length > 2 && after === after.toUpperCase() && !EMPHASIS_FUNCTION_WORDS.has(after))) return w
      return w.toLowerCase()
    })
  })
}

/**
 * A CONCEPT ID IN A LEARNER'S REPLY (live weak-English batch, mathematics: "reusing math.linalg.matrix’s own grid structure — restating math.alg.system-linear-equations’
 * elimination"). Two authored explanations name other concepts by their internal id. Presentation only: the id becomes the words of its last segment, so
 * "math.linalg.matrix’s own grid" reads "the matrix’s own grid" and "math.alg.system-linear-equations’ elimination" reads "the system linear equations’ elimination".
 */
export function humaniseConceptIds(text: string): string {
  return (text ?? '').replace(/\b(?:math|phys|chem|bio|eng)\.[a-z0-9]+(?:\.[a-z0-9]+(?:-[a-z0-9]+)*)+/g, (id) => {
    const last = id.split('.').pop() ?? id
    return `the ${last.replace(/-/g, ' ')}`
  })
}

/**
 * A LEFTOVER ANSWER-CHOICE LINE (live weak-English batch 5, English T11: "I hear you—it's okay not to know right now.\n\nYes / No"). A question removed upstream left the
 * options it offered on a line of their own. Presentation only: a line that is nothing but "Yes / No", "Yes or No" or "True / False" is dropped.
 */
export function dropStrayChoiceLine(text: string): string {
  const kept = (text ?? '').split('\n').filter((l) => !/^\s*(?:\*\*)?(?:yes\s*(?:\/|\||,|or)\s*no|true\s*(?:\/|\||,|or)\s*false)(?:\*\*)?\s*[.!?]?\s*$/i.test(l))
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

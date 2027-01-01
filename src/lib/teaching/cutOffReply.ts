/**
 * A REPLY THE PROVIDER CUT OFF ENDS AT ITS LAST WHOLE SENTENCE (2027-01-01, live batch, chem.found.stoichiometry).
 *
 * The model ran out of output tokens (`finish_reason=length`) and the learner read "… the step “Balance the chemical equation”—asks you".
 * Only the unfinished end is removed, and only when the provider itself says the reply was cut. If no whole sentence is left, the text
 * is returned unchanged: half a sentence is better than an empty turn.
 *
 * Pure and total.
 */

const CUT_RE = /^(?:length|max_tokens)$/i
const ENDS_WHOLE_RE = /[.!?]["'”’)\]*_]*$/

export function dropCutOffTail(text: string, finishReason: string | null | undefined): string {
  const src = typeof text === 'string' ? text : ''
  if (!CUT_RE.test(finishReason ?? '')) return src
  const body = src.trimEnd()
  if (!body || ENDS_WHOLE_RE.test(body) || /[\]>}]$/.test(body)) return src
  let end = 0
  const re = /[.!?]["'”’)\]*_]*(?=\s)/g
  for (let m = re.exec(body); m; m = re.exec(body)) {
    const line = body.slice(body.lastIndexOf('\n', m.index) + 1, m.index + 1)
    if (/^\s*\d{1,2}\.$/.test(line)) continue // "3." opens a list item, it ends nothing
    end = m.index + m[0].length
  }
  return end >= 40 ? body.slice(0, end) : src
}

/**
 * REPLY LENGTH (2026-12-10, live batches 10-12).
 *
 * Across five live lessons per batch, 15-40 % of the tutor's replies ran over 1,000 characters (biology: 8 of 21; one reply 2,100), most of them
 * a second and third idea stacked on the first. A learner reading on a phone gets one idea per screen at best. This block is appended to the
 * turn's system prompt (after the output-language block, so it is read last). It limits the SIZE of a reply, never what it must contain: a
 * worked calculation keeps every step, a graded answer keeps its reason. Nothing is cut after generation.
 */
export const REPLY_LENGTH_BLOCK =
  '\n\nREPLY LENGTH (applies to every reply this turn): teach ONE idea per reply, in about 90 words (at most ~120). ' +
  'Stop after that idea; the learner will ask for the next one. Do not add a second example, a recap or a preview of what comes next. ' +
  'The only exception is a worked calculation, which may run to ~180 words because every step must be shown. ' +
  'Short is not vague: keep the concrete example or number, drop the padding.'

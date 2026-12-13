import { describe, it, expect } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import { asksForHelpOrWord, isOffConcept } from '@/lib/teaching/bareQuestion'
import { humaniseConceptIds } from '@/lib/teaching/shoutedText'

describe('weak-English batch 2026-12-13', () => {
  it('asksForHelpOrWord recognises a learner who cannot follow', () => {
    expect(asksForHelpOrWord('what is mean this word? i dont know')).toBe(true)
    expect(asksForHelpOrWord('i dont know the answer, can you help me')).toBe(true)
    expect(asksForHelpOrWord('Smaller')).toBe(false)
    expect(asksForHelpOrWord('ok i get it, thank you. next pls')).toBe(false)
  })
  it('isOffConcept flags a short reply that shares no word with the lesson', () => {
    const ctx = ['Metabolic network modelling: flux balance analysis predicts steady-state reaction fluxes through a stoichiometric matrix', 'Flux balance analysis finds steady reaction rates']
    expect(isOffConcept("That's okay, this part is hard. Now, name the organelle that makes energy. It is found in plant cells.", ctx)).toBe(true)
    expect(isOffConcept('The stoichiometric matrix lists how many molecules each reaction uses.', ctx)).toBe(false)
    expect(isOffConcept('Great job!', ctx)).toBe(false)
  })
  it('humaniseConceptIds turns an internal concept id into words', () => {
    expect(humaniseConceptIds('reusing math.linalg.matrix’s own grid, restating math.alg.system-linear-equations’ elimination'))
      .toBe('reusing the matrix’s own grid, restating the system linear equations’ elimination')
    expect(humaniseConceptIds('x = 3.5 and e.g. f(x)')).toBe('x = 3.5 and e.g. f(x)')
  })
  it('the stub net wires the help-request and off-concept checks and the final stage humanises ids', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'src/app/api/learn/chat/route.ts'), 'utf8')
    expect(src).toMatch(/ignoresHelp = bqh\.asksForHelpOrWord/)
    expect(src).toMatch(/offConcept = !graded/)
    expect(src).toMatch(/humaniseConceptIds\(softenCapitalisedConnectors/)
    expect(src).toMatch(/dropStrayChoiceLine\(humaniseConceptIds/)
  })
})

import { stripConfirmBack } from '@/lib/teaching/attributionGuard'
describe('"tell me if that is right" is a confirm-back', () => {
  it('drops the paraphrase and the request', () => {
    expect(stripConfirmBack('So you think the problem is with the first syllable type we discussed? Please tell me if that’s right.').stripped).toBe(true)
    const kept = stripConfirmBack('A closed syllable ends in a consonant. Please tell me if that’s right.')
    expect(kept.text).toContain('A closed syllable ends in a consonant.')
  })
  it('leaves a quiz stem alone', () => {
    expect(stripConfirmBack('Tell me which syllable is open.').stripped).toBe(false)
  })
})

import { buildRecoveryBlock, PLAIN_ENGLISH_STAY_LINE } from '@/lib/teaching/recoveryGuard'
describe('a weak-English learner is never sent away from the concept (batch 3)', () => {
  it.each([1, 2, 4, 6])('failure count %i stays on the concept', (n) => {
    const block = buildRecoveryBlock('dont_understand', false, n, false, { plainEnglish: true })
    expect(block).toContain(PLAIN_ENGLISH_STAY_LINE)
    expect(block).not.toContain('AFFECT BUDGET EXHAUSTED')
    expect(block).not.toContain("we'll come back to this")
  })
  it('the ordinary ladder still closes the concept at 4+ for other learners', () => {
    expect(buildRecoveryBlock('dont_understand', false, 4, false)).toContain('AFFECT BUDGET EXHAUSTED')
  })
  it('the route passes the signal', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'src/app/api/learn/chat/route.ts'), 'utf8')
    expect(src).toMatch(/plainEnglish: \(await import\('@\/lib\/teaching\/languageSupport'\)\)\.needsPlainEnglish\(/)
  })
})

import { isContinueRequest } from '@/lib/teaching/bareQuestion'
describe('a weak-English "next" is still a continue request', () => {
  it.each(['ok i get it, thank you. next pls', 'yes ok. what is next', 'thanks, next please', 'i understand, continue pls'])('%s', (m) => expect(isContinueRequest(m)).toBe(true))
  it.each(['i dont understand this part', 'next question about the pump?', 'thank you'])('not: %s', (m) => expect(isContinueRequest(m)).toBe(false))
})

import { stripProseMultipleChoice } from '@/lib/teaching/proseMcqGuard'
describe('a regenerated reply never carries a model-written lettered question (batch 3)', () => {
  it('strips bold-lettered options on their own lines', () => {
    const r = stripProseMultipleChoice('Which statement is right?\n**A)** Exactly one pair must share a class.\n**B)** At least one pair must share a class.')
    expect(r.stripped).toBe(true)
    expect(r.text).not.toMatch(/\*\*A\)\*\*/)
  })
  it('the regeneration accept functions strip it', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'src/app/api/learn/chat/route.ts'), 'utf8')
    expect(src).toMatch(/t = stripPmCr\(t\)\.text\.trim\(\)/)
    expect(src).toMatch(/t = stripPmRt\(t\)\.text\.trim\(\)/)
  })
})

import { asksLearnerToNameIt } from '@/lib/teaching/bareQuestion'
describe('asking the learner to name the confusing word is a hand-back (batch 4)', () => {
  it.each([
    'Please tell me the exact term you find confusing. I’ll define it in simple words right after.',
    'I hear it feels fast; we’ll go slower. Tell me the exact term you’re unsure about.',
    'Which word do you not know?',
  ])('flags: %s', (t) => expect(asksLearnerToNameIt(t)).toBe(true))
  it('leaves teaching alone', () => {
    expect(asksLearnerToNameIt('A weak acid releases H⁺ ions in water. Ka is the strength number.')).toBe(false)
    expect(asksLearnerToNameIt('Add the two equations. The y terms cancel. So 2x = 14 and x = 7.')).toBe(false)
  })
  it('the net also fires on a long authored reply to an explicit simplify request', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'src/app/api/learn/chat/route.ts'), 'utf8')
    expect(src).toMatch(/stubWords > 25 && lsf\.wordsPerSentence\(stubBody\) > 16/)
  })
})

import { dropStrayChoiceLine } from '@/lib/teaching/shoutedText'
describe('a leftover Yes / No line is dropped (batch 5)', () => {
  it('removes the line and keeps the sentence', () => {
    expect(dropStrayChoiceLine('I hear you—it’s okay not to know right now.\n\nYes / No')).toBe('I hear you—it’s okay not to know right now.')
    expect(dropStrayChoiceLine('Yes or no.\nTrue / False')).toBe('')
  })
  it('leaves teaching that mentions yes and no alone', () => {
    expect(dropStrayChoiceLine('The answer is yes / no depending on the angle, as shown.')).toBe('The answer is yes / no depending on the angle, as shown.')
  })
})

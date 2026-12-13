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

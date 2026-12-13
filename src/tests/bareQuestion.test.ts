import { describe, it, expect } from 'vitest'
import { isContinueRequest, isBareQuestionReply } from '@/lib/teaching/bareQuestion'

describe('isContinueRequest', () => {
  it.each(['i see, please continue', 'ok makes sense, what is next', 'continue', 'go on', 'ok, next', 'got it, what’s next', 'okay that makes sense, continue'])('"%s" is a continue request', (m) => expect(isContinueRequest(m)).toBe(true))
  it.each(['can you give another example', 'why is that?', 'continue with the second example about fuses and explain the earthing wire in detail please', 'No', ''])('"%s" is not', (m) => expect(isContinueRequest(m)).toBe(false))
})

describe('isBareQuestionReply', () => {
  it('is true for a short question, with at most one short lead-in', () => {
    expect(isBareQuestionReply('Why do surfactant molecules start to aggregate into micelles once the concentration exceeds the CMC rather than continuing to lower the surface tension?')).toBe(true)
    expect(isBareQuestionReply('According to the flow diagram, surface tension keeps dropping only up to the CMC. Why does it stop decreasing once the CMC is reached?')).toBe(true)
  })
  it('is false for teaching, long text, or a reply that does not end in a question', () => {
    expect(isBareQuestionReply('A lever trades force for distance. Does that make sense?')).toBe(true)   // one short lead-in is tolerated
    expect(isBareQuestionReply('A lever trades force for distance, so a small effort moves a large load over a short distance. The ideal mechanical advantage equals the effort distance divided by the load distance. Which part is unclear?')).toBe(false)
    expect(isBareQuestionReply('Surfactants gather at the interface.')).toBe(false)
    expect(isBareQuestionReply('')).toBe(false)
  })
})

import { repeatsPreviousQuestion } from '@/lib/teaching/bareQuestion'
describe('repeatsPreviousQuestion', () => {
  const Q1 = 'Looking at the figure, can you point out which arrow indicates the direction the wave travels and which arrow shows how the particles move back and forth?'
  it('flags the same question asked again, even with an answer in a trailing parenthesis', () => {
    expect(repeatsPreviousQuestion('In the picture, which arrow shows the direction the wave travels and which one shows how the particles move back and forth? (The grey arrow points the wave’s travel direction, while the green arrow indicates particle motion.)', Q1)).toBe(true)
    expect(repeatsPreviousQuestion(Q1, Q1)).toBe(true)
  })
  it('does not flag a different question, teaching that contains a question, or a reply with no question', () => {
    expect(repeatsPreviousQuestion('Which part of the diagram shows where the deductions are combined into the conclusion?', Q1)).toBe(false)
    expect(repeatsPreviousQuestion('A longitudinal wave moves particles back and forth along the direction of travel, so compressions and rarefactions travel together through the medium while each particle only oscillates about its place, and the wavelength is the distance between neighbouring compressions. ' + Q1, Q1)).toBe(false)
    expect(repeatsPreviousQuestion('Compressions travel along the medium.', Q1)).toBe(false)
  })
})

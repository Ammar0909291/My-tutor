import { stripConfirmBack } from '@/lib/teaching/attributionGuard'

// Reported 2026-10-19 (live, three subjects): "please continue" was answered with a confirmation question instead of the next step.
describe('a "continue" answered with a confirm-back is stripped (live 2026-10-19)', () => {
  it.each([
    'So you understood the previous explanation about ecosystem services and are ready to move on—have I got that right?',
    'So you understood the previous example and would like me to move on to the next step, is that right?',
    "You've followed the earlier steps and you're ready for the next part. Is that right?",
  ])('%s', (line) => {
    const r = stripConfirmBack(line)
    expect(r.stripped).toBe(true)
    expect(r.text).toBe('')
  })
  it('keeps the teaching that follows', () => {
    const r = stripConfirmBack('So you understood the example and are ready to move on, is that right? Next, the mean is the sum divided by the count.')
    expect(r.text).toBe('Next, the mean is the sum divided by the count.')
  })
  it('leaves an authored quiz stem alone', () => {
    expect(stripConfirmBack('The mean of 2 and 4 is 3. Is that right?').stripped).toBe(false)
  })
})

import { isStandaloneArtLine } from '@/lib/teaching/asciiDiagramGuard'
describe('a flow drawn between pipes is an art line (live 2026-10-19, cs.prog.type-conversion)', () => {
  it('drops "value: 5 | integer | ---> | float |"', () => {
    expect(isStandaloneArtLine('value: 5 | integer | ---------------------------> | float |')).toBe(true)
  })
  it('leaves a markdown table row and an arrow in prose alone', () => {
    expect(isStandaloneArtLine('| int | float | str |')).toBe(false)
    expect(isStandaloneArtLine('Python turns 5 into 5.0 --> a float')).toBe(false)
  })
})

import { numericAxisForLanguageConcept } from '@/lib/teaching/visual/figureCritic'
describe('a numeric axis is not a figure of a language concept (live 2026-10-19)', () => {
  const line = { kind: 'spec', spec: { type: 'number_line', start: -5, end: 5, highlight: [-5, 5], title: 'Register spectrum' } } as never
  const flow = { kind: 'spec', spec: { type: 'process_flow', title: 'Steps', steps: [] } } as never
  it('rejects a number line or graph for an eng.* concept only', () => {
    expect(numericAxisForLanguageConcept(line, 'eng.vocab.register-and-formality')).toBe(true)
    expect(numericAxisForLanguageConcept(line, 'math.arith.integers')).toBe(false)
    expect(numericAxisForLanguageConcept(flow, 'eng.listening.listening-for-detail')).toBe(false)
  })
})

describe('a bare progress restatement opening a reply is dropped when teaching follows (live 2026-10-19)', () => {
  it('drops "So you understood ..." but keeps the teaching', () => {
    const r = stripConfirmBack('So you understood the previous example about the Galois group. Consider the map sigma on the field.')
    expect(r.text).toBe('Consider the map sigma on the field.')
  })
  it('a lone progress report is a stub and is removed (the caller regenerates; live loop batch 16, "So you understand that using the same restriction enzyme … ligated together.")', () => {
    expect(stripConfirmBack('So you understood the example.')).toEqual({ text: '', stripped: true })
    expect(stripConfirmBack('So you understand that using the same restriction enzyme creates complementary sticky ends, allowing the gene fragment and vector to be ligated together.').stripped).toBe(true)
  })
  it('a lone "So you have two options." is teaching and stays', () => {
    expect(stripConfirmBack('So you have two options for the base case.').stripped).toBe(false)
  })
})

describe('"It sounds like ... Is that right?" is a confirm-back (live 2026-10-19, batch 4)', () => {
  it('is stripped, and ", right?" after "So you understand" too', () => {
    expect(stripConfirmBack('It sounds like the explanation about the four strategies made sense and you’re ready to keep going. Is that right?').text).toBe('')
    expect(stripConfirmBack('So you understand the previous explanation and are ready to move on, right?').text).toBe('')
  })
})

describe('more confirm-back shapes seen live on "please continue" (2026-11-14)', () => {
  it('strips "Just to be sure - I think you understood ... Is that right?" and keeps the teaching after it', () => {
    const r = stripConfirmBack('Just to be sure—I think you understood the earlier points about repetition. Is that right?\n\nNow we’ll look at how to tell.')
    expect(r.stripped).toBe(true)
    expect(r.text).toBe('Now we’ll look at how to tell.')
  })
  it('strips a lone "Let me know if that matches what you meant."', () => {
    expect(stripConfirmBack('Let me know if that matches what you meant.').text).toBe('')
  })
  it('leaves a quiz stem alone', () => {
    expect(stripConfirmBack('Which device fits what you meant by repetition?').stripped).toBe(false)
  })
})

describe('stripConfirmBack: first-person checks and more paraphrase openers (live batch 13)', () => {
  it.each([
    'So I take it that the earlier explanation clicked for you—have I got that right? Please let me know if that matches your understanding.',
    'So I take it that the earlier explanation clicked for you.',
    'I take it that you followed—have I got that right?',
    'So it seems the earlier explanation clicked for you, correct?',
    'If I understand correctly, you followed this. Is that right?',
  ])('removes %s entirely', (s) => {
    expect(stripConfirmBack(s)).toEqual({ text: '', stripped: true })
  })
  it('keeps the teaching around a first-person check', () => {
    const r = stripConfirmBack('Have I got that right? Respiration releases energy from glucose in the mitochondria.')
    expect(r.stripped).toBe(true)
    expect(r.text).toBe('Respiration releases energy from glucose in the mitochondria.')
  })
  it('leaves authored teaching alone', () => {
    for (const s of ['It seems paradoxical, but a heavier ball falls no faster.', 'So you have two options for the base case.', 'Is that right? Check the sign of the slope.']) {
      expect(stripConfirmBack(s).stripped, s).toBe(false)
    }
  })
})

describe('stripConfirmBack: "does that sound right to you?" after a progress frame (live loop batch 15)', () => {
  it('removes the framed paraphrase and its check, keeps what follows', () => {
    const r = stripConfirmBack('Great, you’ve spotted that context clues guide us to the right meaning of a multiple‑meaning word—does that sound right to you? Next, read the whole sentence around the word.')
    expect(r).toEqual({ text: 'Next, read the whole sentence around the word.', stripped: true })
  })
  it('leaves an unframed authored question alone', () => {
    const s = 'Context clues point to the right meaning. Does that sound right? Look at the sentence around the word.'
    expect(stripConfirmBack(s).stripped).toBe(false)
  })
})

describe('stripConfirmBack: a framed paraphrase that is itself the question (live loop batch 16)', () => {
  it('removes "So you understand … and would like me to move on …?"', () => {
    expect(stripConfirmBack('So you understand the previous explanation and would like me to move on to the next part of naming complexes?')).toEqual({ text: '', stripped: true })
  })
  it('keeps a rhetorical framed question that is not a check', () => {
    expect(stripConfirmBack('So you want the area of a circle? Multiply pi by the radius squared.').stripped).toBe(false)
  })
})

describe('stripConfirmBack: ready-checks and "understand that correctly?" (live loop batch 17)', () => {
  it.each([
    'It sounds like the example clicked for you. Are you ready for the next part?',
    'It sounds like you’re saying the comparison of plant and animal cells makes sense to you. Did I understand that correctly?',
    'Are you ready for the next part?',
  ])('removes %s entirely', (s) => {
    expect(stripConfirmBack(s)).toEqual({ text: '', stripped: true })
  })
  it('keeps a ready-question that follows real teaching', () => {
    const s = 'Mitochondria make ATP by oxidising glucose in the cristae. Are you ready to try a question?'
    expect(stripConfirmBack(s).stripped).toBe(false)
  })
})

describe('stripConfirmBack: "let me know if that matches what you understand" (live loop batch 21)', () => {
  it.each([
    'Please let me know if that matches what you understand.',
    'Let me know if that matches what you think.',
  ])('removes %s entirely', (s) => {
    expect(stripConfirmBack(s)).toEqual({ text: '', stripped: true })
  })
  it('keeps the teaching before it', () => {
    expect(stripConfirmBack('Field strength is force per unit charge. Please let me know if that matches what you understand.').text).toBe('Field strength is force per unit charge.')
  })
})

describe('stripConfirmBack: "So I\'m hearing …" and a lone "I\'m glad …" reply (live batch 26)', () => {
  it('removes "So I’m hearing that … does that sound right?"', () => {
    expect(stripConfirmBack('So I’m hearing that the previous explanation clicked for you and you’re ready to move on—does that sound right?')).toEqual({ text: '', stripped: true })
  })
  it('removes a lone "I’m glad … clicked for you." and keeps one that is followed by teaching', () => {
    expect(stripConfirmBack('I’m glad the lever example clicked for you.')).toEqual({ text: '', stripped: true })
    expect(stripConfirmBack('I’m glad it helped. A lever trades force for distance, so a small effort moves a large load.').stripped).toBe(false)
  })
})

describe('stripConfirmBack: "Could you let me know if that\'s correct?" (live test1 batch)', () => {
  it('removes it as a whole reply and after teaching', () => {
    expect(stripConfirmBack('Could you let me know if that’s correct?')).toEqual({ text: '', stripped: true })
    expect(stripConfirmBack('A segment has two endpoints. Can you please let me know if that matches your understanding?').text).toBe('A segment has two endpoints.')
  })
})

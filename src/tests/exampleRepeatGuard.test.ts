import { describe, it, expect } from 'vitest'
import { findRepeatedTutorMessage, findAllRepeatedTutorMessages, buildFreshContentAppendix, contentTokens } from '@/lib/teaching/exampleRepeatGuard'

const BV1 = 'Let’s look at a Baeyer–Villiger oxidation of cyclohexanone with peroxyacetic acid. The peroxyacid attacks the carbonyl carbon, forming a tetrahedral Criegee intermediate. One ring carbon migrates to oxygen while acetate leaves, and the six-membered ring expands into the seven-membered lactone caprolactone. Every ring carbon is equivalent, so there is only one possible product and no regiochemistry question arises here at all.'
const BV2 = 'Let’s look at a Baeyer‑Villiger oxidation of cyclohexanone using peroxyacetic acid. The carbonyl carbon of cyclohexanone is attacked by the peroxyacid, giving the Criegee intermediate; a ring carbon migrates to oxygen, acetate leaves, and the ring grows from six to seven atoms, producing caprolactone, the lactone. Because every ring carbon is equivalent, only one product is possible.'
const FRESH = 'Take pinacolone, tert-butyl methyl ketone. The tert-butyl group has the higher migratory aptitude, because it stabilises positive charge better than methyl. Oxygen therefore inserts between the carbonyl carbon and the tert-butyl carbon, giving tert-butyl acetate rather than methyl pivalate, and the product choice is predictable from the order tertiary > secondary > phenyl > primary > methyl.'

describe('findRepeatedTutorMessage', () => {
  it('flags a reworded repeat of an earlier example', () => {
    const m = findRepeatedTutorMessage(BV2, ['Welcome to the lesson.', BV1], 'Named Carbonyl Reactions')
    expect(m).not.toBeNull()
    expect(m!.index).toBe(1)
  })
  it('leaves a genuinely different example alone', () => {
    expect(findRepeatedTutorMessage(FRESH, [BV1, BV2], 'Named Carbonyl Reactions')).toBeNull()
  })
  it('ignores a short reply and short earlier messages', () => {
    expect(findRepeatedTutorMessage('Good point about cyclohexanone.', [BV1], null)).toBeNull()
    expect(findRepeatedTutorMessage(BV2, ['cyclohexanone peroxyacetic acid'], null)).toBeNull()
  })
  it('does not count the lesson title words as shared content', () => {
    expect(contentTokens('Baeyer Villiger oxidation of cyclohexanone', 'Baeyer–Villiger oxidation').has('cyclohexanone')).toBe(true)
    expect(contentTokens('Baeyer Villiger oxidation of cyclohexanone', 'Baeyer–Villiger oxidation').has('oxidation')).toBe(false)
  })
})

describe('buildFreshContentAppendix', () => {
  it('names the earlier text and forbids reusing it', () => {
    const a = buildFreshContentAppendix(BV1)
    expect(a).toContain('Baeyer–Villiger oxidation of cyclohexanone')
    expect(a).toMatch(/Do NOT reuse/)
  })
})

describe('several earlier examples and the stricter second attempt', () => {
  it('lists every earlier repeat, strongest first', () => {
    const all = findAllRepeatedTutorMessages(BV2, ['intro', BV1, FRESH, BV1.replace('Let’s look at', 'Consider')], 'Named Carbonyl Reactions')
    expect(all.map((m) => m.index)).toEqual(expect.arrayContaining([1, 3]))
    expect(all.map((m) => m.index)).not.toContain(2)
  })
  it('names all of them, and the second attempt asks for a different KIND', () => {
    const a = buildFreshContentAppendix([BV1, FRESH], 2)
    expect(a).toContain('(1) "'); expect(a).toContain('(2) "'); expect(a).toMatch(/different KIND/)
    expect(buildFreshContentAppendix(BV1, 1)).not.toMatch(/different KIND/)
  })
})

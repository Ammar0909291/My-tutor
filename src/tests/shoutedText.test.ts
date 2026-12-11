import { describe, it, expect } from 'vitest'
import { softenShoutedHeadings, stripStrayBold } from '@/lib/teaching/shoutedText'

const SAMPLE = 'THE L² FOURIER TRANSFORM REQUIRES EXTENSION BY DENSITY — NEVER THE SAME DIRECT INTEGRAL FORMULA AS THE CLASSICAL L¹ TRANSFORM: the function sin(t)/t is in L²(R). The Fourier transform preserves the norm.'

describe('softenShoutedHeadings', () => {
  it('puts a shouted rule line into sentence case, keeping names, symbols and the rest of the text', () => {
    const out = softenShoutedHeadings(SAMPLE)
    expect(out.startsWith('The L² Fourier transform requires extension by density — never the same direct integral formula as the classical L¹ transform:')).toBe(true)
    expect(out.endsWith('the function sin(t)/t is in L²(R). The Fourier transform preserves the norm.')).toBe(true)
  })
  it('keeps acronyms in a shouted run', () => {
    expect(softenShoutedHeadings('SOLVE THE ODE USING THE INTEGRATING FACTOR METHOD FIRST: then check it.')).toBe('Solve the ODE using the integrating factor method first: then check it.')
  })
  it('leaves ordinary text, short caps and isolated acronyms alone', () => {
    for (const s of ['Use DNA and RNA to code a protein, then check the NASA data against the MKS system of units.', 'WARNING: handle with care when heating the sample slowly.', 'A normal sentence about the ODE and the PDE, nothing shouted here at all.']) {
      expect(softenShoutedHeadings(s)).toBe(s)
    }
  })
  it('works paragraph by paragraph', () => {
    const t = 'NEVER CONFUSE THE RATE WITH THE EXTENT OF REACTION: they differ.\n\nSecond paragraph stays.'
    expect(softenShoutedHeadings(t)).toBe('Never confuse the rate with the extent of reaction: they differ.\n\nSecond paragraph stays.')
  })
})

describe('stripStrayBold', () => {
  it('removes a dangling leading or trailing ** and leaves balanced bold alone', () => {
    expect(stripStrayBold('** Here a neutral sound is paired with food.')).toBe('Here a neutral sound is paired with food.')
    expect(stripStrayBold('The bell is the **conditioned stimulus.')).toBe('The bell is the **conditioned stimulus.')
    expect(stripStrayBold('Finish the sentence **')).toBe('Finish the sentence')
    expect(stripStrayBold('The **bell** is neutral. **Food** is unconditioned.')).toBe('The **bell** is neutral. **Food** is unconditioned.')
  })
})

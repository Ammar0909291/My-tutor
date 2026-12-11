import { describe, it, expect } from 'vitest'
import { conceptFallbackText } from '@/lib/teaching/conceptFallback'

describe('conceptFallbackText grammar (live loop batch 6)', () => {
  it('a description that opens with a preposition is introduced with "we will see that"', () => {
    const t = conceptFallbackText('Inelastic Collisions', 'in an inelastic collision momentum is conserved but kinetic energy is not; in perfectly inelastic collisions the bodies stick together')
    expect(t).toBe('In this lesson on Inelastic Collisions we will see that in an inelastic collision momentum is conserved but kinetic energy is not and in perfectly inelastic collisions the bodies stick together.')
  })
  it('a syllabus list is still introduced with "we will look at"', () => {
    expect(conceptFallbackText('Pure Substances and Mixtures', 'Elements and compounds as pure substances; homogeneous and heterogeneous mixtures; separation techniques.'))
      .toBe('In this lesson on Pure Substances and Mixtures we will look at elements and compounds as pure substances, homogeneous and heterogeneous mixtures and separation techniques.')
  })
})

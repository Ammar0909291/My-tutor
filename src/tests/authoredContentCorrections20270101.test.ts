/**
 * Live one-concept-per-subject run, 2027-01-01 (docs/history/learner-experience-backlog-plan-2026-10-16.md).
 * Every quoted reply and card below is the production text a learner was shown.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import path from 'path'
import { lowerEmphasis } from '@/lib/teaching/authoredProseForLearner'
import { softenShoutedHeadings } from '@/lib/teaching/shoutedText'
import { probeToMcq, splitAnswerHeadsPerOption } from '@/lib/teaching/gateAssessment'
import { dropUnfinishedProblem } from '@/lib/teaching/unfinishedProblem'
import { needsFactCheck, needsReasoningCheck, buildFactCheckRequest, runFactCheckPass, WORKED_EXAMPLE_RULES } from '@/lib/teaching/factCheckPass'
import { isClaimChallenge } from '@/lib/teaching/claimChallengeGuard'
import { loadConceptSourceTextsCached } from '@/lib/teaching/assets/explanationMemory'
import * as stiff from '@/lib/teaching/assets/mathematicsNumStiffOdeDeUndeterminedCoefficientsExistenceUniquenessAssets'
import * as authored from '@/lib/teaching/assets/authoredSeedAssets'
import * as chem from '@/lib/teaching/assets/chemistrySeedAssets'

type Row = { conceptId: string; probeKind?: string; familyKind?: string; stem?: string; content?: string; choices?: { text: string; isCorrect?: boolean }[] }
const rows = [stiff, authored, chem].flatMap((m) => Object.values(m)).filter(Array.isArray).flat() as Row[]
const card = (conceptId: string, stem: RegExp): Row => rows.find((r) => r.conceptId === conceptId && r.stem && stem.test(r.stem)) as Row
const SQL = readFileSync(path.resolve(__dirname, '../../prisma/migrations/20270101120000_correct_authored_content/migration.sql'), 'utf8')
const ROUTE = readFileSync(path.resolve(__dirname, '../app/api/learn/chat/route.ts'), 'utf8')

/** Fast eigenvalue of Robertson's reduced 2x2 Jacobian, integrated with backward Euler. */
function robertsonFastEigenvalue(tEnd: number): number {
  const jac = (a: number, b: number) => { const c = 1 - a - b; return [-0.04 - 1e4 * b, 1e4 * c - 1e4 * b, 0.04 + 1e4 * b, -1e4 * c + 1e4 * b - 6e7 * b] }
  let a = 1, b = 0, t = 0, h = 1e-6
  while (t < tEnd) {
    let A = a, B = b
    for (let k = 0; k < 8; k++) {
      const c = 1 - A - B
      const u = A - a - h * (-0.04 * A + 1e4 * B * c), v = B - b - h * (0.04 * A - 1e4 * B * c - 3e7 * B * B)
      const [p, q, r, s] = jac(A, B), m = 1 - h * p, n = -h * q, o = -h * r, w = 1 - h * s, det = m * w - n * o
      A -= (u * w - v * n) / det; B -= (m * v - o * u) / det
    }
    a = A; b = B; t += h; h = Math.min(h * 1.01, Math.max(t * 0.01, 1e-6))
  }
  const [p, q, r, s] = jac(a, b), tr = p + s, det = p * s - q * r
  return (tr - Math.sqrt(Math.max(tr * tr - 4 * det, 0))) / 2
}

describe('A1 — the Robertson card and explanation state what the system does', () => {
  it('the numbers in the authored text are the computed ones', () => {
    expect(robertsonFastEigenvalue(0)).toBeCloseTo(-0.04, 3)
    expect(Math.abs(robertsonFastEigenvalue(0.01) + 2200)).toBeLessThan(50)
    expect(Math.abs(robertsonFastEigenvalue(1e4) + 9000)).toBeLessThan(150)
  })
  it('neither the key nor the explanation says the stiffness ends with the transient', () => {
    const key = card('math.num.stiff-ode', /^Is stiffness a fixed/).choices!.find((c) => c.isCorrect)!.text
    const expl = rows.find((r) => r.conceptId === 'math.num.stiff-ode' && r.content)!.content!
    for (const t of [key, expl]) { expect(t).toMatch(/−2,200/); expect(t).not.toMatch(/after the peak|only during the transient/i) }
    expect(expl).toMatch(/STAYS stiff/)
  })
})

describe('the production update carries exactly the corpus text', () => {
  it.each([
    ['math.num.stiff-ode', /^Is stiffness a fixed/], ['eng.grammar.nouns', /^Which of these words are nouns/],
    ['chem.thermo.enthalpy', /^Given: ΔH°f/], ['chem.atomic.electromagnetic-radiation', /^Calculate the frequency of light with wavelength 500/],
  ])('%s', (id, stem) => {
    const c = card(id, stem)
    expect(SQL).toContain(`$txt$${c.stem}$txt$`)
    expect(SQL).toContain(`$txt$${JSON.stringify(c.choices)}$txt$::jsonb`)
  })
  it('the explanation, and every statement limited to seed-owned rows of a named concept', () => {
    expect(SQL).toContain(`$txt$${rows.find((r) => r.conceptId === 'math.num.stiff-ode' && r.content)!.content}$txt$`)
    const statements = SQL.replace(/^--.*$/gm, '').split(/;\s*\n/).filter((s) => s.trim())
    for (const s of statements) { expect(s).toMatch(/^\s*UPDATE /); expect(s).toMatch(/"authorId" = 'EDUCATIONAL_BRAIN_SEED' AND i\."conceptId" = '/) }
    expect(SQL).not.toMatch(/\b(?:DELETE|DROP|TRUNCATE|ALTER|INSERT)\s/)
  })
})

describe('B2 / B6 — cards show what they ask about and do not give the answer away', () => {
  it('the noun card names its words even with short options', () => {
    const m = probeToMcq(card('eng.grammar.nouns', /^Which of these words/) as never)!
    for (const w of ['table', 'happiness', 'freedom']) expect(m.question).toContain(w)
  })
  it('the enthalpy and wavelength cards show bare answers; the working is held back', () => {
    for (const c of [card('chem.thermo.enthalpy', /^Given: ΔH°f/), card('chem.atomic.electromagnetic-radiation', /500 nm/)]) {
      const m = probeToMcq(c as never)!
      expect(m.options.join(' ')).not.toMatch(/forgot|adds|leaves|=/)
      expect(m.rationales).toHaveLength(2)
    }
  })
  it('a fixed-pulley card is served whole, not as one full sentence beside two stubs', () => {
    const c = card('phys.mech.simple-machines', /^A single fixed pulley/)
    const m = probeToMcq(c as never)!
    expect([...m.options].sort()).toEqual(c.choices!.map((x) => x.text).sort())
  })
  it('a distractor whose working names its own mistake is still cut', () => {
    const o = ['The product of the amount and the Avogadro number, 3.01 × 10²³', '1.20 × 10²⁴ — dividing by 0.500 instead of multiplying']
    expect(splitAnswerHeadsPerOption(o, 0)!.heads[1]).toBe('1.20 × 10²⁴')
  })
})

describe('B5 — real acronyms keep their capitals', () => {
  it('cards and explanations', () => {
    expect(lowerEmphasis('AIDS, where the immune system fails to defend')).toBe('AIDS, where the immune system fails to defend')
    expect(lowerEmphasis('CRISPR and COVID and ANOVA are NEVER the same')).toBe('CRISPR and COVID and ANOVA are never the same')
    expect(lowerEmphasis('for a NON-stiff problem')).toBe('for a non-stiff problem')
    expect(lowerEmphasis('COOH and RCHO')).toBe('COOH and RCHO')
    expect(softenShoutedHeadings('HOW THE VIRUS THAT CAUSES AIDS ATTACKS THE IMMUNE SYSTEM: it enters helper cells.')).toContain('AIDS')
  })
})

describe('B1 — a problem without its question is removed', () => {
  const LIVE = 'Sure! Here’s a Hess’s‑law problem for you to work through:\n\n**Given the two steps**\n\n1. N₂(g) + O₂(g) → 2 NO(g)  ΔH₁ = +180 kJ \n2. 2 NO(g) + O₂(g) → 2 NO₂(g) ΔH₂ = –113 kJ'
  it('the live reply', () => expect(dropUnfinishedProblem(LIVE)).toEqual({ text: '', dropped: true }))
  it('teaching in front of it stays', () => {
    const r = dropUnfinishedProblem('Hess’s law lets you add the steps of any route.\n\nHere’s a problem for you to try:\n\nA cube of side 2 m and mass 16 kg.')
    expect(r).toEqual({ text: 'Hess’s law lets you add the steps of any route.', dropped: true })
  })
  it.each([
    'Here’s a problem for you to try: a cube has side 2 m. What is its volume?',
    'Here’s a problem for you to try. Find the volume of a cube of side 2 m.',
    'Here is a worked problem. Given a side of 2 m, the volume is 2³, so it is 8 m³.',
    'Here’s the problem with that idea: the bonds store no heat.',
    'Let’s try another question.',
  ])('kept: %s', (t) => expect(dropUnfinishedProblem(t)).toEqual({ text: t, dropped: false }))
})

describe('A2-A5 — wrong statements without numbers reach the check pass', () => {
  const BICEPS = 'Yes, when the mechanical advantage (MA) is less than 1 the machine actually **reduces the force** you need to apply. In a class‑3 lever like your forearm, the biceps (effort) pushes with a smaller force than the weight you’re lifting (load), but your hand moves a much larger distance, giving you a speed‑ or distance‑gain instead of a force‑gain.'
  const FOREARM = 'That’s right.\n\nThe forearm works as a class‑3 lever, so the biceps can generate a large force at the hand while moving only a short distance. This trades force for distance and speed, letting the hand move far and fast.'
  const EULER = '**Implicit Euler**, on the other hand, damps the fast component automatically. Even with the same large step it follows the slow decay closely, staying on the lower side of the true solution and never becoming unstable.'
  const off = { gradedTurn: false, learnerChallenges: false }
  it.each([BICEPS, FOREARM, EULER])('%#: missed by the numeric trigger, caught by the new one', (t) => {
    expect(needsFactCheck(t)).toBe(false)
    expect(needsReasoningCheck(t, off)).toBe(true)
  })
  it('always on a graded turn or a pushback; never on a short or purely encouraging reply', () => {
    const plain = 'A noun names a person, a place, a thing or an idea. Words such as table, teacher and honesty all do that job in a sentence, so all of them are nouns.'
    expect(needsReasoningCheck(plain, off)).toBe(false)
    expect(needsReasoningCheck(plain, { ...off, gradedTurn: true })).toBe(true)
    expect(needsReasoningCheck(plain, { ...off, learnerChallenges: true })).toBe(true)
    expect(needsReasoningCheck('That’s right.', { gradedTurn: true, learnerChallenges: false })).toBe(false)
  })
  it('the checker sees the lesson notes and the learner’s message, bounded', () => {
    const r = buildFactCheckRequest('reply', 'Simple machines', { notes: ['the biceps pulls with about eight times the force', 'x'.repeat(9000)], learnerMessage: 'but the hand force is smaller, not large' })
    expect(r).toMatch(/LESSON NOTES:\nthe biceps pulls/)
    expect(r).toMatch(/LEARNER'S MESSAGE:\nbut the hand force/)
    expect(r.length).toBeLessThan(7000)
  })
  it('force runs the pass without a number; a failed notes read still checks; no force means no call', async () => {
    const fixed = BICEPS.replace('a smaller force', 'a larger force')
    const ran = await runFactCheckPass({ text: BICEPS, conceptTitle: null, force: true, context: async () => { throw new Error('db') }, ask: async () => fixed })
    expect(ran).toMatchObject({ text: fixed, corrected: true })
    let calls = 0
    await runFactCheckPass({ text: BICEPS, conceptTitle: null, ask: async () => { calls++; return fixed } })
    expect(calls).toBe(0)
  })
  it('the chat route passes the reason, the graded card and the notes', () => {
    expect(ROUTE).toMatch(/force: fc\.needsReasoningCheck\(parts\.body/)
    expect(ROUTE).toMatch(/Question just answered: \$\{card\.question\}/)
    expect(ROUTE).toMatch(/dropUnfinishedProblem\(cleanText\)/)
  })
  it('the tutor is told to own its mistake', () => expect(WORKED_EXAMPLE_RULES).toMatch(/never present your own earlier mistake/))
})

describe('a learner who pushes back is recognised', () => {
  it.each([
    'wait, you said the reverse of combustion releases energy. But +890 means it absorbs, right?',
    'wait, efficiency is load divided by effort times number of strands? 800/250 x 4 is 12.8, not 80%',
    'but if MA is less than 1 the force at my hand is smaller than the biceps force, not large. Is that right? then give me another question',
  ])('%s', (m) => expect(isClaimChallenge(m)).toBe(true))
  it.each(['wait, can you explain that again', 'but why does that happen?', 'you said there are three types, what is the second?', 'ok but give me an example', 'wait i am not sure i understand'])(
    'not a challenge: %s', (m) => expect(isClaimChallenge(m)).toBe(false))
})

describe('the notes are read once per concept, not once per turn (egress)', () => {
  it('caches a good read, expires it, and never caches an empty one', async () => {
    let reads = 0
    const load = async () => { reads++; return ['note'] }
    const at = 1_000_000
    for (const t of [at, at + 1000, at + 9 * 60_000]) expect(await loadConceptSourceTextsCached({ conceptId: 'test.cache', language: 'en' }, load, t)).toEqual(['note'])
    expect(reads).toBe(1)
    await loadConceptSourceTextsCached({ conceptId: 'test.cache', language: 'en' }, load, at + 11 * 60_000)
    expect(reads).toBe(2)
    let empty = 0
    const none = async () => { empty++; return [] }
    await loadConceptSourceTextsCached({ conceptId: 'test.empty', language: 'en' }, none, at)
    await loadConceptSourceTextsCached({ conceptId: 'test.empty', language: 'en' }, none, at)
    expect(empty).toBe(2)
  })
})

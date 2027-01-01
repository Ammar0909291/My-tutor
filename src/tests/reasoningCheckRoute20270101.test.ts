/**
 * The widened check pass and the unfinished-problem repair, through the real chat route (real route, faked DB, scripted model and
 * checker). Both replies are the production text of the 2027-01-01 live run.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { driveTurns, type TurnResult } from './support/turnHarness'
import { FACT_CHECK_SYSTEM_PROMPT } from '@/lib/teaching/factCheckPass'
import { GROUNDED_CHECK_SYSTEM_PROMPT } from '@/lib/teaching/groundedProseCheck'

const h = await vi.hoisted(async () => (await import('./support/turnHarness')).createHarness())
const checker = vi.hoisted(() => ({ requests: [] as string[], answer: (_: string): string => 'OK' }))
const tutorPrompts = vi.hoisted(() => ({ list: [] as string[] }))
vi.mock('@/lib/auth', () => ({ auth: () => h.auth() }))
vi.mock('@/lib/db/prisma', () => ({ prisma: h.prisma }))
vi.mock('@/lib/rateLimit', () => ({ checkRateLimit: async () => ({ allowed: true }), rateLimitResponse: () => new Response('{}', { status: 429 }) }))
vi.mock('@/lib/teaching/assets/explanationMemory', async (o) => ({
  ...(await o<Record<string, unknown>>()),
  loadConceptSourceTexts: async () => [
    'Your forearm is a class-3 lever: the biceps pulls with about eight times the force your hand holds.',
    'Question: What is the MA of this crowbar? Correct answer: SIX-POINT-ZERO',
  ],
}))
vi.mock('@/lib/ai/router', async (o) => ({
  ...(await o<Record<string, unknown>>()),
  routeAI: (...a: unknown[]) => {
    const system = String(a[1] ?? '')
    if (system === GROUNDED_CHECK_SYSTEM_PROMPT) return Promise.resolve({ text: '{"claims":[]}', provider: 'harness', finishReason: 'stop' })
    if (system === FACT_CHECK_SYSTEM_PROMPT) {
      const request = String((a[0] as Array<{ content: string }>)[0].content)
      checker.requests.push(request)
      return Promise.resolve({ text: checker.answer(request), provider: 'harness', finishReason: 'stop' })
    }
    tutorPrompts.list.push(system)
    return h.routeAI(...a)
  },
}))
const { POST } = await import('@/app/api/learn/chat/route')
beforeEach(() => { h.state.messages = []; h.state.snapshot = {}; checker.requests = []; checker.answer = () => 'OK' })
const text = (t: TurnResult) => String((t.body as { text?: string }).text ?? '')

describe('a wrong statement about which force is larger', () => {
  const WRONG = 'In a class-3 lever like your forearm, the biceps pushes with a smaller force than the weight you are lifting, but your hand moves a much larger distance, giving you a speed gain instead of a force gain.'
  it('is checked against the authored notes and the learner’s own words, and the corrected copy is served', async () => {
    checker.answer = (r) => r.split('<<<\n')[1].split('\n>>>')[0].replace('a smaller force', 'a larger force')
    const LEARNER = 'but if MA is less than 1 the force at my hand is smaller than the biceps force, not large. Is that right?'
    const [t] = await driveTurns(h, POST, [{ learnerSays: LEARNER, modelReplies: WRONG }],
      { subjectSlug: 'physics', conceptId: 'phys.mech.simple-machines', lessonTitle: 'Simple Machines and Mechanical Advantage' })
    expect(checker.requests).toHaveLength(1)
    expect(checker.requests[0]).toContain('about eight times the force your hand holds')
    expect(checker.requests[0]).toContain(LEARNER)
    expect(text(t)).toContain('a larger force')
    expect(text(t)).not.toContain('a smaller force')
    // The tutor wrote with the reviewed explanation in its prompt, and without the card's answer.
    const prompt = tutorPrompts.list.find((p) => p.includes('REVIEWED LESSON NOTES'))
    expect(prompt).toContain('about eight times the force your hand holds')
    expect(tutorPrompts.list.join('\n')).not.toContain('SIX-POINT-ZERO')
  }, 120_000)
})

describe('a problem that lost its question', () => {
  it('never reaches the learner', async () => {
    const [t] = await driveTurns(h, POST, [{
      learnerSays: 'So -110.5 and -283.0 add to -393.5. Can I try a question?',
      modelReplies: 'Sure! Here’s a Hess’s-law problem for you to work through:\n\n**Given the two steps**\n\n1. N₂(g) + O₂(g) → 2 NO(g)  ΔH₁ = +180 kJ\n2. 2 NO(g) + O₂(g) → 2 NO₂(g) ΔH₂ = –113 kJ',
    }], { subjectSlug: 'chemistry', conceptId: 'chem.thermo.enthalpy', lessonTitle: 'Enthalpy and Hess’s Law' })
    expect(text(t).trim().length).toBeGreaterThan(0)
    expect(text(t)).not.toMatch(/Given the two steps|problem for you to work through/)
  }, 120_000)
})

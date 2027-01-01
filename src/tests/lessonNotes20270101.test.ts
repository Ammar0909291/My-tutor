/** The reviewed explanation reaches the tutor's prompt, and a correction of a wrong example is not thrown away (2027-01-01). */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import path from 'path'
import { buildLessonNotesBlock, isCardNote, notesWithin, LESSON_NOTES_MAX_CHARS } from '@/lib/teaching/lessonNotes'
import { readFactCheckAnswer, runFactCheckPass, KEPT_WORDS_MIN_WITH_NOTES } from '@/lib/teaching/factCheckPass'
import * as stiff from '@/lib/teaching/assets/mathematicsNumStiffOdeDeUndeterminedCoefficientsExistenceUniquenessAssets'

const ROOT = path.resolve(__dirname, '..')
const expl = (Object.values(stiff).filter(Array.isArray).flat() as { conceptId: string; content?: string }[])
  .find((r) => r.conceptId === 'math.num.stiff-ode' && r.content)!.content!

describe('the notes block', () => {
  it('carries the whole stiff-ODE explanation, in normal case', () => {
    const b = buildLessonNotesBlock([expl])
    expect(b).toMatch(/stays stiff after the/i)
    expect(b).toContain('−2,200')
    expect(b).not.toMatch(/STAYS stiff|NEVER/)
  })
  it('never carries a card or its answer', () => {
    const card = 'Question: What is 2 + 2? Correct answer: 4'
    expect(isCardNote(card)).toBe(true)
    expect(buildLessonNotesBlock([card])).toBe('')
    expect(buildLessonNotesBlock(['Two pairs make four things in all.', card])).not.toContain('Correct answer')
  })
  it('is bounded, cut at a sentence, and empty when there is nothing', () => {
    const long = 'One plain sentence about the idea. '.repeat(400)
    const b = buildLessonNotesBlock([long, long])
    expect(b.length).toBeLessThan(LESSON_NOTES_MAX_CHARS + 900)
    expect(b).toMatch(/about the idea\.\n>>>$/)
    expect(buildLessonNotesBlock([])).toBe('')
  })
  it('a slow or failed read never holds up the lesson', async () => {
    expect(await notesWithin(new Promise(() => {}), 20)).toEqual([])
    expect(await notesWithin(Promise.reject(new Error('db')), 20)).toEqual([])
    expect(await notesWithin(null)).toEqual([])
    expect(await notesWithin(Promise.resolve(['a']), 20)).toEqual(['a'])
  })
  it('both routes use it', () => {
    for (const r of ['app/api/learn/chat/route.ts', 'app/api/learn/lesson-init/route.ts']) expect(readFileSync(path.join(ROOT, r), 'utf8')).toMatch(/buildLessonNotesBlock\(/)
  })
})

describe('the checker may replace a wrong example when it has the notes', () => {
  /** Production reply, 2027-01-01 second run: the false belief itself, with an example that cannot show it. */
  const WRONG = 'At the very beginning the fast term drops off extremely quickly, while the slow term changes only slowly. The Jacobian has eigenvalues differing by a factor of one hundred, so the problem is stiff. A short time later the fast term is essentially zero, leaving only the slow decay, so the problem is no longer stiff. Thus, as the solution evolves, the spread of eigenvalues can shrink dramatically, turning a stiff problem into a non-stiff one.'
  const RIGHT = 'In Robertson chemical kinetics the fast eigenvalue starts near −0.04, so the problem is not stiff at the very beginning. Within a hundredth of a second the eigenvalues differ by a large factor and the problem is stiff. The fast term has died out by then, but the eigenvalue is still there, so the problem stays stiff. Thus, as the solution evolves, the spread of eigenvalues can grow dramatically, turning a non-stiff problem into a stiff one.'
  it('served with notes, refused without', async () => {
    expect(readFactCheckAnswer(WRONG, RIGHT)).toBeNull()
    expect(readFactCheckAnswer(WRONG, RIGHT, KEPT_WORDS_MIN_WITH_NOTES)).toBe(RIGHT)
    expect(await runFactCheckPass({ text: WRONG, conceptTitle: null, force: true, context: { notes: [expl] }, ask: async () => RIGHT })).toMatchObject({ corrected: true, text: RIGHT })
  })
  it('a different reply is still refused', () => {
    expect(readFactCheckAnswer(WRONG, 'Photosynthesis happens inside chloroplasts, where light energy splits water and builds sugar from carbon dioxide. Plants release oxygen from their leaves during daylight, and every animal depends upon that oxygen for breathing. Chlorophyll absorbs red and blue light, reflecting green, giving leaves their familiar colour throughout spring and summer months.', KEPT_WORDS_MIN_WITH_NOTES)).toBeNull()
  })
  it('a slow notes read does not use up the checker’s time', async () => {
    const r = await runFactCheckPass({ text: WRONG, conceptTitle: null, force: true, timeoutMs: 40, ask: async () => RIGHT,
      context: async () => { await new Promise((res) => setTimeout(res, 80)); return { notes: [expl] } } })
    expect(r.corrected).toBe(true)
  })
})

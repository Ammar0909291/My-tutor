/** Live batch, 2027-01-02 (math.found.equivalence-relation, phys.mech.bernoulli, chem.bio.vitamins, bio.repro.reproductive-health, eng.phonics.consonants). */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { needsReasoningCheck, FACT_CHECK_SYSTEM_PROMPT, WORKED_EXAMPLE_RULES } from '@/lib/teaching/factCheckPass'
import { dropStaleAnswerVerdict } from '@/lib/teaching/unearnedVerdict'
import { restoreTitleWords } from '@/lib/teaching/replyHygiene'
import { repairOrphanFigurePronoun } from '@/lib/teaching/figureReference'
import { buildLessonOpeningOverride } from '@/lib/ai/client'
import { extractRequestedTopic, namedTopicUnknownTo } from '@/lib/teaching/visual/requestedTopic'
import { adaptationKind, workedProblemBlock } from '@/lib/teaching/adaptationRequest'
import { asksForAVisual } from '@/lib/teaching/masteryGate'
import { decideExcursion, NO_EXCURSION } from '@/lib/teaching/excursion'

const ROUTE = readFileSync('src/app/api/learn/chat/route.ts', 'utf8')
const no = { gradedTurn: false, learnerChallenges: false }

describe('a reply to the learner’s own question is checked', () => {
  const reply = 'The letter y can be a consonant or a vowel. In yellow it is a consonant, and in gym it makes the long-i sound, so there it is a vowel.'
  it('is checked without a number or a comparison in it', () => {
    expect(needsReasoningCheck(reply, no)).toBe(false)
    expect(needsReasoningCheck(reply, { ...no, learnerAsked: true })).toBe(true)
    expect(needsReasoningCheck('Yes, it does.', { ...no, learnerAsked: true })).toBe(false)
  })
  it('the route says when the learner asked, and the checker tests examples', () => {
    expect(ROUTE).toMatch(/learnerAsked: gradeForVerdict === null && [^\n]*detectLearnerQuestion\(learnerAuthoredMessage\)\s+\|\| [^\n]*readsAsRequestToTutor\(learnerAuthoredMessage\)/)
    expect(FACT_CHECK_SYSTEM_PROMPT).toContain('test every example against the property')
  })
  it('a "sum" is a worked problem on the lesson’s topic', () => {
    expect(WORKED_EXAMPLE_RULES).toContain('"sum"')
  })
})

describe('the last answer’s verdict is not repeated under a question', () => {
  const answer = 'Yes, ph usually makes the same sound as f, as in phone and photo.'
  const stale = 'That’s correct—you recognized the “k” sound in cup and the “s” sound in city are different.'
  it('drops it', () => {
    expect(dropStaleAnswerVerdict(`${answer}\n\n${stale}`, 'is ph also f sound?')).toEqual({ text: answer, dropped: [stale] })
  })
  it('keeps a plain confirmation, a verdict on a claim, and a reply that is nothing else', () => {
    expect(dropStaleAnswerVerdict(`That’s right. ${answer}`, 'is ph also f sound?').dropped).toEqual([])
    expect(dropStaleAnswerVerdict(`${answer}\n\n${stale}`, 'c is k in cup and s in city').dropped).toEqual([])
    expect(dropStaleAnswerVerdict(stale, 'is ph also f sound?').text).toBe(stale)
  })
  it('runs only when nothing was graded', () => {
    expect(ROUTE).toMatch(/if \(mcqGradeHoisted === null && gradeForVerdict === null\) \{\s+const \{ dropStaleAnswerVerdict \}/)
  })
})

describe('the lesson’s own name', () => {
  const t = 'Reproductive Health and Contraception'
  it('puts a look-alike word back', () => {
    expect(restoreTitleWords('**Lesson: Reproductive Health and Contraction**\n\nIn this lesson', t).text).toContain('Reproductive Health and Contraception**')
  })
  it('leaves the word alone anywhere else, and plurals', () => {
    for (const s of ['A contraction moves the baby.', 'Labour and Contraction', 'reproductive health and contraception']) expect(restoreTitleWords(s, t).repaired).toBe(false)
    expect(restoreTitleWords('Work and Energy Transfers', 'Work and Energy Transfer').repaired).toBe(false)
  })
})

describe('asking for a question while coming back from a side topic', () => {
  it('closes the side topic, and the card gate counts any close', () => {
    const d = decideExcursion({
      state: { ...NO_EXCURSION, active: true, returnToConceptId: 'math.found.equivalence-relation', targetConceptId: 'math.found.equivalence-class' } as never,
      lessonConceptId: 'math.found.equivalence-relation', message: 'ok lets go back. next question please', requestedConceptId: null, wantsPractice: true,
    } as never)
    expect(d.state.active).toBe(false)
    expect(ROUTE).toContain('|| (turnIntent.wantsPractice && excursionDecisionHoisted?.state.active === false)')
  })
})

describe('a question asked once more says so', () => {
  it('the rebuilt graded reply keeps the line', () => {
    expect(ROUTE).toContain('leadIn: reaskedCard ? QUIZ_REASK_LEAD : mcqHoisted ? neutralLeadInFor(mcqHoisted.question) : null')
  })
})

describe('“It shows …” with its picture sentence removed', () => {
  const head = 'In short, contraception is a tool; family planning is the overall plan that may use that tool.'
  const t = `${head}\n\n It shows a condom, labelled “Condoms”. This is a barrier method.`
  it('names the picture when there is one, and goes when there is none', () => {
    expect(repairOrphanFigurePronoun(t, true).text).toBe(`${head}\n\nThe picture shows a condom, labelled “Condoms”. This is a barrier method.`)
    expect(repairOrphanFigurePronoun(t, false).text).not.toContain('It shows')
  })
  it('leaves an ordinary “It shows” alone', () => {
    expect(repairOrphanFigurePronoun(`${head}\n\nIt shows a clear pattern.`, false).changed).toBe(false)
  })
})

describe('openings', () => {
  it('are asked to stay short', () => { expect(buildLessonOpeningOverride('Vitamins')).toContain('at most about 130 words') })
})

describe('"one sum" is a worked problem on this lesson, not a new topic', () => {
  const asks = ['can you show me one sum with numbers?', 'show me one numerical with solution', 'explain one sum please', 'can you show me a solved problem on this topic?']
  it('opens no side topic', () => {
    for (const m of asks) {
      expect(extractRequestedTopic(m), m).toBeNull()
      expect(namedTopicUnknownTo(m, 'Pressure in Fluids'), m).toBeNull()
    }
    expect(extractRequestedTopic('explain the sum of infinite geometric series')?.title).toContain('sum of infinite')
    expect(extractRequestedTopic('explain the problem of induction')?.title).toContain('induction')
  })
  it('is not a picture request, and the tutor is told what it means', () => {
    expect(asksForAVisual(asks[0])).toBe(false)
    expect(adaptationKind('give me one sum')).toBe('numbers')
    expect(workedProblemBlock(asks[0], 'Pressure in Fluids')).toContain('ON "Pressure in Fluids"')
    expect(workedProblemBlock('what is the sum of two vectors?', 'Vectors')).toBe('')
    expect(ROUTE).toContain('workedProblemBlock(learnerAuthoredMessage')
  })
})

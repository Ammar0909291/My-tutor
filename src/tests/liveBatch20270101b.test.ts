/** Defects read in the live batch of 2027-01-01 (second run): Bayesian statistics, WKB, stoichiometry, secondary growth, idioms. */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolveRequestedConceptId } from '@/lib/teaching/concept/requestedConcept'
import { resolveVisualTarget } from '@/lib/teaching/visual/resolveVisualTarget'
import { isSideTopicRejection } from '@/lib/teaching/visual/session'
import { checkFigureClaims } from '@/lib/teaching/figureReference'
import { asksOnlyForAQuestion } from '@/lib/teaching/learnerEngagement'
import { asksForPractice, detectLearnerRequest, mentionsAVisualMedium } from '@/lib/teaching/masteryGate'
import { vAffirm } from '@/lib/kernel/verifier/rules'
import { runFactCheckPass, checkSettlesDispute, FACT_CHECK_SYSTEM_PROMPT } from '@/lib/teaching/factCheckPass'
import { neutraliseBlindLeadIn, neutralLeadInFor } from '@/lib/teaching/gateAssessmentRenderer'
import { salvageNonQuestionSentences } from '@/lib/teaching/gateAssessment'
import { withoutFigureSentences } from '@/lib/teaching/figureReference'
import { rejoinSentences, keepSentences } from '@/lib/text/rejoinSentences'
import { dropCutOffTail } from '@/lib/teaching/cutOffReply'
import { dropDanglingSetup, dropWrittenExercise } from '@/lib/teaching/unfinishedProblem'

const BAYES = 'math.stats.bayesian-inference'
const ask = (m: string) => resolveRequestedConceptId(m, BAYES, 'mathematics')

describe('a lesson is not hijacked by a word the learner used in passing or pushed away', () => {
  it('"with real numbers" asks for figures, not for the concept Real Numbers', () => {
    expect(ask('ok so show me with real numbers how the prior changes after I pull some candies')).not.toBe('math.found.real-numbers')
    expect(ask('can you explain it using real numbers')).not.toBe('math.found.real-numbers')
  })
  it('still opens Real Numbers when that is what was asked', () => {
    expect(ask('teach me real numbers')).toBe('math.found.real-numbers')
    expect(ask('what are real numbers?')).toBe('math.found.real-numbers')
  })
  it('a rejected topic is not the requested topic, for teaching or for the figure', () => {
    const a = 'zero is in the middle, but why are we talking about a number line? my lesson is bayesian statistics. Is a credible interval the same as a confidence interval?'
    const b = 'zero. please give me a quiz question about Bayesian statistics, not the number line'
    for (const m of [a, b]) {
      expect(ask(m)).not.toBe('math.arith.number-line')
      expect(resolveVisualTarget(m, BAYES, 'mathematics')?.conceptId).toBe(BAYES)
    }
    expect(ask('teach me the number line')).toBe('math.arith.number-line')
  })
  it('the complaint ends the side topic', () => {
    expect(isSideTopicRejection('why are we talking about a number line?')).toBe(true)
    expect(isSideTopicRejection('my lesson is bayesian statistics')).toBe(true)
    expect(isSideTopicRejection('why is zero in the middle?')).toBe(false)
  })
})

describe('"right" as a direction is not a request for agreement', () => {
  const affirm = (learnerText: string) => vAffirm('That is completely right, and it tells you where to work next.', { learnerText } as never)
  it('lets a correct observation be confirmed', () => {
    expect(affirm('There are 2 hydrogens on both sides, so hydrogen is fine. But oxygen is 2 on the left and 1 on the right.')).toBeNull()
  })
  it('still guards a proposal tagged "right"', () => {
    expect(affirm('ok so if i count 5 apples the unit is apples right')).not.toBeNull()
  })
})

describe('a remark about a picture is not a request for one', () => {
  it('reads the idiom question as a question', () => {
    const m = "The picture is funny but the meaning is sad, he died. So can I say 'he kicked the red bucket' and it still means died?"
    expect(mentionsAVisualMedium(m)).toBe(false)
    expect(detectLearnerRequest(m)).not.toBe('diagram')
  })
  it('a missing or asked-for picture still counts', () => {
    for (const m of ['the picture is missing', 'the diagram is not showing', 'Explain me vector with visualization', 'the picture is nice, show me another picture']) {
      expect(mentionsAVisualMedium(m)).toBe(true)
    }
  })
})

describe('a dispute the check pass settles does not lock mastery', () => {
  const reply = 'Yes, the height grows where the particle is slower: the amplitude goes as one over the square root of the momentum, so it is larger there.'
  const run = (answer: string | null, notes: string[] = ['The amplitude scales as 1/sqrt(p).']) =>
    runFactCheckPass({ text: reply, conceptTitle: 'WKB', force: true, context: { notes }, ask: async () => answer, timeoutMs: 50 })
      .then((r) => checkSettlesDispute(r, notes))
  it('clean OK or a corrected copy settles it', async () => {
    expect(await run('OK')).toBe(true)
    expect(await run(reply.replace('larger there', 'largest there'))).toBe(true)
  })
  it('no answer, a hedged answer, an unusable one or no notes does not', async () => {
    expect(await run(null)).toBe(false)
    expect(await run('OK, but the sign is wrong')).toBe(false)
    expect(await run('I think the tutor is confused here.')).toBe(false)
    expect(await run('OK', [])).toBe(false)
  })
  it('the route uses it where the mark is set', () => {
    const src = readFileSync('src/app/api/learn/chat/route.ts', 'utf8')
    const at = src.indexOf('teachingIntegrityFellThroughHoisted = !CHALLENGE_ACKNOWLEDGED_RE.test(cleanText)')
    expect(at).toBeGreaterThan(0)
    expect(src.slice(at, at + 2200)).toContain('checkSettlesDispute(verdict, notes)')
  })
})

describe('sentence clean-ups keep the layout', () => {
  const list = '1. **Touch base** – It means to check in. Use it with a colleague.\n2. **Think outside the box** – It means to be creative.\n3. **On the same page** – It means to agree. Which one fits your work?'
  it('a list survives losing its question', () => {
    const out = salvageNonQuestionSentences(list)
    expect(out.split('\n')).toHaveLength(3)
    expect(out).not.toContain('?')
  })
  it('the strongest dropped break wins and a bare list marker goes', () => {
    const src = 'One here.\n\nTwo here. Three here.'
    expect(keepSentences(src, ['One here.', 'Two here.', 'Three here.'], (s) => !s.startsWith('Two'))).toBe('One here.\n\nThree here.')
    expect(rejoinSentences('A b.\n2. Gone now.', ['A b.', '2.', 'Gone now.'], ['A b.', '2.', ''])).toBe('A b.')
  })
  it('a closing quote is not lost', () => {
    expect(withoutFigureSentences('They call it “being under the weather.” It means feeling ill.')).toBe('They call it “being under the weather.” It means feeling ill.')
    const q = 'What does it mean?'
    expect(neutraliseBlindLeadIn('Sure! Think of the idiom “on the same page.” Now I will ask you a short question to check it.', q))
      .toBe(`Sure! Think of the idiom “on the same page.” ${neutralLeadInFor(q)}`)
  })
  it('the options and the quoted example of a removed question go with it', () => {
    const phys = 'In reality the exact solution stays finite; the divergence tells us the approximation fails there. Now, which label marks the places where it stops being valid? - “V(x)” \n- “turning points” \n- “ψ ∝ e^(±i∫p dx/ħ)”'
    expect(salvageNonQuestionSentences(phys)).toBe('In reality the exact solution stays finite; the divergence tells us the approximation fails there.')
    const eng = '“Under the weather” means feeling ill, so your sentence is appropriate. Which idiom is used in this one? *She decided to **bite the bullet** and finish the exam.*'
    expect(salvageNonQuestionSentences(eng)).toBe('“Under the weather” means feeling ill, so your sentence is appropriate.')
  })
})

describe('no broken ends', () => {
  const cut = 'The subscript belongs to the compound. You may only change the number in front.\n\n3. In the lab, the step “Balance the chemical equation”—asks you'
  it('a reply the provider cut off ends at its last whole sentence', () => {
    expect(dropCutOffTail(cut, 'length')).toBe('The subscript belongs to the compound. You may only change the number in front.')
    expect(dropCutOffTail(cut, 'stop')).toBe(cut)
    expect(dropCutOffTail('half a', 'length')).toBe('half a')
  })
  it('a setup without its question goes', () => {
    const t = 'Recall that the **limiting reagent** is the reactant whose available moles fall short.\n\nFor the reaction\n\n2 Na + Cl₂ → 2 NaCl'
    expect(dropDanglingSetup(t).text).toBe('Recall that the **limiting reagent** is the reactant whose available moles fall short.')
    const ok = 'Here is the idea in words, long enough to stand.\n\nFor the reaction 2 Na + Cl₂ → 2 NaCl, sodium is used up first.'
    expect(dropDanglingSetup(ok).dropped).toBe(false)
  })
  it('a model-written exercise above a card goes, and stays when there is no card', () => {
    const t = 'Here’s a quick check to see if you can spot an idiom in context.\n\nRead the sentence and decide whether it contains an idiom. If you find one, write its meaning.\n\n*We need to **hit the ground running**.*\n\nGive it a try!'
    expect(dropWrittenExercise(t, true)).toEqual({ text: '', dropped: true })
    expect(dropWrittenExercise(t, false).dropped).toBe(false)
    expect(dropWrittenExercise(`An idiom has a fixed wording. ${t}`, true).text).toBe('An idiom has a fixed wording.')
  })
})

describe('asking for a question gets the question (third batch)', () => {
  it('reads the ways learners ask', () => {
    for (const m of ['ok can I try a question?', 'can you ask me one more question?', 'could we have another quick question', 'I want to try a question now', 'next question please']) {
      expect(asksForPractice(m), m).toBe(true)
    }
    for (const m of ['can I ask a question?', 'can I ask you one more question about waves?', "don't ask me any more questions"]) expect(asksForPractice(m), m).toBe(false)
  })
  it('a card is never buried under a stored note', () => {
    const src = readFileSync('src/app/api/learn/chat/route.ts', 'utf8')
    const decisions = (src.match(/serveFromMemory = [^\n]*/g) ?? []).filter((d) => d.includes('assembled !== null'))
    expect(decisions).toHaveLength(3)
    for (const d of decisions) expect(d).toContain('!practiceWithQuiz')
  })
  it('"the main story" in a novel lesson is not a request for an example', () => {
    expect(detectLearnerRequest('It gives contrast to the main story. Can I get another question?')).toBeNull()
    expect(detectLearnerRequest('tell me a short story about it')).toBe('real_life_example')
    expect(detectLearnerRequest('explain it with a story')).toBe('real_life_example')
  })
  it('a guess about the card goes together with its send-off', () => {
    const q = 'Does a 95% confidence interval make the same claim as a credible interval?'
    expect(neutraliseBlindLeadIn('Sure! Here’s a quick question that lets you apply the Bayesian update we just saw. Take a look and give it a try.', q)).toBe(`Sure! ${neutralLeadInFor(q)}`)
  })
  it('a written task above a card goes; steps and teaching stay', () => {
    expect(dropWrittenExercise('Sure! Think of any novel you’ve read. Identify one specific event that moves the story forward (a plot point) and one broader idea. Briefly name each.', true).text).toBe('')
    expect(dropWrittenExercise('Now, think of a novel you’ve read. Choose one subplot and explain how it supports the theme.', true).dropped).toBe(true)
    for (const t of ['To find the theme:\n\n1. Identify one idea that returns.\n2. Write a sentence about it.', 'Scientists identify one gene at a time. That is slow.']) {
      expect(dropWrittenExercise(t, true).dropped, t).toBe(false)
    }
  })
})

describe('fourth batch', () => {
  it('"show me with real numbers" is not a request for a picture', () => {
    for (const m of ['can you show me with real numbers what unbiased means?', 'show me a worked example', 'show me an example with numbers']) expect(detectLearnerRequest(m), m).not.toBe('diagram')
    for (const m of ['show me', 'show me the number line', 'show me a picture with numbers', 'can you show me the orbit?']) expect(detectLearnerRequest(m), m).toBe('diagram')
  })
  it('a unit written with a space is still the label in the figure', () => {
    const ev = { caption: 'Length contraction', text: ['at rest: L₀', 'moving: v = 0.8c', 'L = L₀/γ = 0.6 L₀'] }
    const line = '- A red label “moving: v = 0.8 c” under the shorter rod.'
    expect(checkFigureClaims(line, ev).removed).toEqual([])
    expect(checkFigureClaims('- A red label “moving: v = 0.6 c” under the shorter rod.', ev).removed).toHaveLength(1)
  })
  it('"Your task: …" above a card goes, with the passage it is about', () => {
    const r = dropWrittenExercise('Here’s a short passage you can revise:\n\n*“The new drug completely eliminates symptoms in all patients.”*\n\nYour task: rewrite this sentence using hedging language that matches the evidence.', true)
    expect(r).toEqual({ text: '', dropped: true })
    expect(dropWrittenExercise('Hedging matches claim to evidence.\n\nYour task: rewrite it.', true).text).toBe('Hedging matches claim to evidence.')
    expect(dropWrittenExercise('Hedging matches claim to evidence.\n\nYour task: rewrite it.', false).dropped).toBe(false)
  })
  it('the checker is told not to let a known wrong idea through', () => {
    expect(FACT_CHECK_SYSTEM_PROMPT).toContain('must not state that idea')
  })
})

describe('a bare request for a question gets the card and one line', () => {
  it('only when the request is all the learner said', () => {
    for (const m of ['can i get a practice question', 'next question please', 'ok can I try a question?', 'quiz me']) expect(asksOnlyForAQuestion(m), m).toBe(true)
    for (const m of ['explain it again and then give me a question', 'I think it is heavier. Can you quiz me?', 'why is that? give me a question', 'what is a clause?', "don't ask me a question"]) {
      expect(asksOnlyForAQuestion(m), m).toBe(false)
    }
  })
  it('the route applies it before the quiz notice', () => {
    const src = readFileSync('src/app/api/learn/chat/route.ts', 'utf8')
    expect(src.indexOf('.asksOnlyForAQuestion(message)')).toBeGreaterThan(0)
    expect(src.indexOf('.asksOnlyForAQuestion(message)')).toBeLessThan(src.indexOf('const notice = quizRequestNotice({'))
  })
})

import { describe, it, expect } from 'vitest'
import { signalsWeakEnglish, isSimplifyRequest, needsPlainEnglish, PLAIN_ENGLISH_BLOCK, wordsPerSentence } from '@/lib/teaching/languageSupport'

describe('signalsWeakEnglish', () => {
  it.each([
    'sorry my english is not good, can you say more simple',
    'i not understand good, can you explain more easy',
    'can you use more easy words pls',
    'too fast for me, slowly pls',
    'what is mean this word? i dont know',
    'what does photosynthesis mean',
  ])('"%s" signals it', (m) => expect(signalsWeakEnglish(m)).toBe(true))
  it.each([
    'can you give another example',
    'why is the sky blue?',
    'ok makes sense, what is next',
    'x = 5',
    '',
  ])('"%s" does not', (m) => expect(signalsWeakEnglish(m)).toBe(false))
})

describe('isSimplifyRequest and stickiness', () => {
  it('an explicit simplify request is recognised', () => {
    expect(isSimplifyRequest('can you use more easy words pls')).toBe(true)
    expect(isSimplifyRequest('can you explain again? i confuse')).toBe(true)
    expect(isSimplifyRequest('give me an example')).toBe(false)
  })
  it('once signalled, the mode holds for the following messages', () => {
    expect(needsPlainEnglish('ok next', ['hello', 'sorry my english is not good', 'ok'])).toBe(true)
    expect(needsPlainEnglish('ok next', ['hello', 'ok'])).toBe(false)
    expect(needsPlainEnglish('too fast for me', [])).toBe(true)
  })
})

describe('the block and the readability measure', () => {
  it('asks for short sentences, common words and the same idea again instead of "which part?"', () => {
    expect(PLAIN_ENGLISH_BLOCK).toMatch(/at most 12 words/)
    expect(PLAIN_ENGLISH_BLOCK).toMatch(/never answer with the question "which part\?"/)
  })
  it('wordsPerSentence separates plain from dense text', () => {
    expect(wordsPerSentence('A verb is an action word. It tells what someone does. Run is a verb.')).toBeLessThan(7)
    expect(wordsPerSentence('Because the leading term dominates the behaviour of the polynomial as the variable grows without bound, the sign of its coefficient determines the direction of each end.')).toBeGreaterThan(20)
  })
})

import { readFileSync } from 'node:fs'
describe('route wiring', () => {
  const route = readFileSync('src/app/api/learn/chat/route.ts', 'utf8')
  it('appends the plain-English block (before the language block, which stays last) and regenerates a bare "which part?" answer to a simplify request', () => {
    const block = route.indexOf('ls.PLAIN_ENGLISH_BLOCK'), lang = route.indexOf('systemPrompt += outputLanguageBlockHoisted')
    expect(block).toBeGreaterThan(0)
    expect(lang).toBeGreaterThan(block)
    expect(route).toContain('lsf.isSimplifyRequest(String(message ?? \'\')) && (bqs.isBareQuestionReply(stubBody)')
    expect(route).toContain("regenerateTeaching('stub-final', { simplify: ignoresSimplify || ignoresHelp })")
  })
})

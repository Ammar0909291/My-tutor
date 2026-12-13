import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { REPLY_LENGTH_BLOCK } from '@/lib/teaching/replyLength'

describe('reply length instruction', () => {
  it('limits a reply to one idea of about 90 words and keeps the worked-calculation exception', () => {
    expect(REPLY_LENGTH_BLOCK).toMatch(/ONE idea per reply/)
    expect(REPLY_LENGTH_BLOCK).toMatch(/about 90 words/)
    expect(REPLY_LENGTH_BLOCK).toMatch(/worked calculation/)
    expect(REPLY_LENGTH_BLOCK).toMatch(/every step must be shown/)
  })
  it('is appended to the turn prompt just BEFORE the output-language block, which must stay last (so repairs, which reuse systemPrompt, carry it too)', () => {
    const route = readFileSync('src/app/api/learn/chat/route.ts', 'utf8')
    const len = route.indexOf("import('@/lib/teaching/replyLength')"), lang = route.indexOf('systemPrompt += outputLanguageBlockHoisted')
    expect(len).toBeGreaterThan(0)
    expect(lang).toBeGreaterThan(len)
  })
})

describe('the teaching regeneration before the KG intro fallback (live loop batch 14)', () => {
  const route = readFileSync('src/app/api/learn/chat/route.ts', 'utf8')
  it('is used before the confirm-back fallback and the final fallbacks, and names the unanswered question', () => {
    expect(route).toContain("regenerateTeaching('confirm-back-fallback')")
    expect(route).toContain("regenerateTeaching('delivery-fallback')")
    expect(route).toContain("regenerateTeaching('blank-fallback')")
    expect(route).toMatch(/the learner asked to continue without answering\. Answer that question yourself/)
  })
})

describe('the KG intro line is never the whole reply (live loop batch 15)', () => {
  it('the final backstop replaces a reply equal to the concept intro with one teaching regeneration', () => {
    const route = readFileSync('src/app/api/learn/chat/route.ts', 'utf8')
    expect(route).toContain("regenerateTeaching('kg-intro-final')")
    expect(route).toMatch(/fin\.body\.trim\(\) === introText\(nodeIntro\.title, nodeIntro\.description\)\.trim\(\)/)
  })
})

describe('the teaching regeneration makes two attempts and logs why a retry was rejected (live loop batch 18)', () => {
  const route = readFileSync('src/app/api/learn/chat/route.ts', 'utf8')
  it('the second attempt is grounded on the concept description and every retry is logged', () => {
    expect(route).toContain('return (await attempt(1)) ?? (await attempt(2)) ?? (await attemptClean())')
    expect(route).toContain("'[teaching-regen] '")
    expect(route).toMatch(/Write exactly three plain sentences that explain one part of this/)
  })
})

describe('a clean small-prompt regeneration is the last resort (live loop batch 19)', () => {
  const route = readFileSync('src/app/api/learn/chat/route.ts', 'utf8')
  it('exists, is used by the teaching regeneration and by the repeat guard, and logs its outcome', () => {
    expect(route).toContain('const cleanRegenerate = async (why: string, attemptNo: number')
    expect(route).toMatch(/cleanRegenerate\('repeat-example', 3,/)
    expect(route).toMatch(/return cleanRegenerate\(why, 3,/)
    expect(route).toMatch(/\(attemptErgClean\(\)\)|\(await attemptErgClean\(\)\)/)
  })
})

describe('an orphaned tail left by the repeat guard is regenerated (live batch 25)', () => {
  it('a remainder of under 30 words after dropRepeatedParagraphs gets one teaching regeneration', () => {
    const route = readFileSync('src/app/api/learn/chat/route.ts', 'utf8')
    expect(route).toContain("regenerateTeaching('repeat-guard-remainder')")
    expect(route).toMatch(/orphan\.body\.split\(\/\\s\+\/\)\.filter\(Boolean\)\.length < 30/)
  })
})

describe('a stub is never the last word (five-batch loop, batch 2)', () => {
  it('the last stage regenerates a reply of under 12 words, the KG intro line or an echo of the KG description, except on graded turns, questions and cards', () => {
    const route = readFileSync('src/app/api/learn/chat/route.ts', 'utf8')
    const at = route.indexOf("regenerateTeaching('stub-final'")
    expect(at).toBeGreaterThan(0)
    const block = route.slice(route.indexOf('A STUB IS NEVER THE LAST WORD'), at + 400)
    expect(block).toContain('!servedMcq')
    expect(block).toContain('!mcqGradeHoisted')
    expect(block).toMatch(/stubWords < 12 \|\| isIntro \|\| echoesDescription \|\| announcesOnly/)
    // it runs after the blank-reply net and the repeated-fallback net, i.e. last
    expect(at).toBeGreaterThan(route.indexOf("'[fallback-repeat] '"))
    expect(at).toBeGreaterThan(route.indexOf("'[empty-reply-net] '"))
  })
})

describe('the last-stage stub net also catches acknowledgement-only replies and a repeated bare question (live batch 6)', () => {
  const route = readFileSync('src/app/api/learn/chat/route.ts', 'utf8')
  it('is wired', () => {
    expect(route).toMatch(/repeatsOwnQuestion \|\| (?:bareAfterBare \|\| )?(?:ignoresSimplify \|\| )?(?:ignoresHelp \|\| )?(?:offConcept \|\| )?ackOnly \|\| stubWords < 12 \|\| isIntro \|\| echoesDescription \|\| announcesOnly/)
    expect(route).toContain('const ackOnly = stubWords < 32')
  })
})

describe('a reply whose head the repeat guard dropped is regenerated when it opens on a dependent word (live test1 batch)', () => {
  it('is wired next to the orphan check', () => {
    const route = readFileSync('src/app/api/learn/chat/route.ts', 'utf8')
    expect(route).toContain('const dependentOpener = rep.dropped > 0')
    expect(route).toMatch(/orphan\.body\.split\(\/\\s\+\/\)\.filter\(Boolean\)\.length < 30 \|\| dependentOpener/)
  })
})

describe('figure claims removed on a non-figure turn regenerate; a bare question after a bare question on "continue" regenerates (fix-all pass)', () => {
  const route = readFileSync('src/app/api/learn/chat/route.ts', 'utf8')
  it('is wired', () => {
    expect(route).toContain("regenerateTeaching('figure-claims-removed')")
    expect(route).toMatch(/replacement === null && !figureQuestionFinal/)
    expect(route).toMatch(/bq\.isContinueRequest\(String\(message \?\? ''\)\) && bq\.isBareQuestionReply\(stubBody\) && bq\.isBareQuestionReply\(lastTutorBare\)/)
    expect(route).toMatch(/repeatsOwnQuestion \|\| bareAfterBare \|\| (?:ignoresSimplify \|\| )?(?:ignoresHelp \|\| )?(?:offConcept \|\| )?ackOnly/)
  })
})

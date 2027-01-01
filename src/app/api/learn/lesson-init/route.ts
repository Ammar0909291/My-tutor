/**
 * POST /api/learn/lesson-init
 *
 * Decoupled lesson initialization: builds and delivers a structured lesson
 * opening to Tutor Max WITHOUT saving a fake USER message to the database.
 *
 * Previously, lesson navigation (restart / review / advance to next) was
 * coupled to the chat transport: confirmLessonSwitch() called sendMessage()
 * with showInUI=false, which still persisted a synthetic USER row in the DB,
 * flowed through the full chat pipeline (mastery gate, evidence engine, etc.),
 * and appeared as a ghost "user" message in restored history. This endpoint
 * owns lesson initialization so the chat pipeline handles only real student
 * messages.
 *
 * What this endpoint does:
 *   1. Authenticates and loads the session.
 *   2. Builds a concise system prompt from the lesson context (passed by the
 *      client, which already has it from the curriculum state).
 *   3. Builds the mode-appropriate instruction string server-side.
 *   4. Calls routeAI() with existing history + instruction as user turn —
 *      the instruction is NEVER saved to the DB.
 *   5. Saves ONLY the ASSISTANT response.
 *   6. Returns { success, text, provider, activeLessonPersisted }.
 *
 * Intentionally minimal — does NOT replicate the full route.ts system prompt
 * pipeline (mastery gate, evidence blocks, inline practice, visualization, etc.)
 * because a lesson opening should never trigger any of those.
 */

import { NextResponse } from 'next/server'
// PCD-004. Statically imported (unlike most of this handler's helpers, which
// are dynamic) because the session-pointer write sits on the critical path of
// every lesson open and must not be able to fail for a module-resolution
// reason after the per-user pointer has already moved.
import { writeSnapshotDelta, readSnapshotVersion as readSnapshotVersionAtIngress } from '@/lib/db/snapshotWrite'
import { sessionLessonPointerDelta, sessionTabOwnerDelta } from '@/lib/teaching/sessionLessonPointer'
import { auth } from '@/auth'
import { prisma } from '@/lib/prisma'
import { z } from 'zod'
import { routeAI } from '@/lib/ai/router'
import { AIBudgetExceededError } from '@/lib/ai/budget'
import { buildTutorSystemPrompt, buildLessonOpeningOverride, isNavigationRefusalOpening, type LessonContext } from '@/lib/ai/client'
import { MessageRole } from '@prisma/client'

const schema = z.object({
  sessionId: z.string().min(1),
  mode: z.enum(['restart', 'review', 'resume', 'next']),
  lessonTitle: z.string().min(1),
  lessonGoal: z.string().optional(),
  lessonOrder: z.number().int().positive().optional(),
  topicSlug: z.string().min(1).optional(),
  unitTitle: z.string().optional(),
  totalLessons: z.number().int().positive().optional(),
  completedLessons: z.array(z.number()).optional(),
  teachingLanguage: z.enum(['en', 'ru', 'hi']).default('en'),
  // PCD-004A: refreshes this tab's claim on the session (see sessions/route).
  tabId: z.string().min(1).max(64).optional(),
})

const HISTORY_LIMIT = 20

/**
 * Bounded retry for the activeLessonSlug pointer write. See the call site for
 * the production failure this exists for. Three attempts total; the two sleeps
 * are paid only when a write actually fails.
 */
const ACTIVE_LESSON_WRITE_ATTEMPTS = 3
const ACTIVE_LESSON_WRITE_BACKOFF_MS = [100, 250] as const
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

export async function POST(req: Request) {
  try {
    const authSession = await auth()
    const userId = authSession?.user?.id
    if (!userId) {
      return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 })
    }

    const body = await req.json().catch(() => ({}))
    const parsed = schema.safeParse(body)
    if (!parsed.success) {
      return NextResponse.json({ success: false, error: 'Invalid request' }, { status: 400 })
    }
    const {
      sessionId, mode, lessonTitle, lessonGoal, lessonOrder, topicSlug,
      unitTitle, totalLessons, completedLessons, teachingLanguage, tabId,
    } = parsed.data

    // Load the session (verify ownership + get history)
    const learnSession = await prisma.learnSession.findUnique({
      where: { id: sessionId, userId },
      include: {
        subject: true,
        messages: { orderBy: { createdAt: 'desc' }, take: HISTORY_LIMIT },
      },
    })
    if (!learnSession) {
      return NextResponse.json({ success: false, error: 'Session not found' }, { status: 404 })
    }

    // Load profile (name, level, goals, country). Hoisted above the
    // Persisted Active Lesson write because that write needs `currentLevel`
    // to compute the placement entry order for a brand-new row (see below).
    const profile = await prisma.profile.findUnique({ where: { userId } }).catch(() => null)

    // ── Persisted Active Lesson: the ONE writer of activeLessonSlug ────────
    //
    // This endpoint is reached only by an EXPLICIT learner action — opening a
    // lesson, restarting it, revising it, or moving to the next one. That is
    // precisely the fact `activeLessonSlug` records, and it is the fact that
    // was previously lost: the browser passed the chosen lesson in this very
    // payload and the server used it for the prompt, then discarded it, so the
    // next chat turn re-derived the furthest lesson instead of this one.
    //
    // Deliberately NOT wrapped in Math.max or any monotonic guard — moving
    // BACKWARD is the whole point.
    //
    // AWAITED, inside try/catch. It was previously fire-and-forget so a slow
    // write could never delay the lesson, but on a serverless runtime an
    // un-awaited promise can be reclaimed when the invocation ends — a
    // silently dropped write here reproduces the exact divergence this field
    // exists to remove, with nothing surfaced. One indexed upsert costs
    // single-digit milliseconds against an LLM call that costs seconds, so
    // awaiting is the cheaper side of the trade. The catch preserves the
    // original guarantee: the learner still receives their lesson if the
    // write fails, and lesson-init never crashes because of it. That guarantee
    // is kept — but it is no longer allowed to be SILENT; see the retry and
    // the reported flag below.
    //
    // Whether the pointer this endpoint owns actually moved. Reported to the
    // client so a failed lesson switch is attributable rather than silent.
    // `true` when there was nothing to write (no topicSlug) — that is not a
    // failed switch, it is a caller that did not ask for one.
    let activeLessonPersisted = true
    // PCD-004: the snapshot version as this request last observed it. The
    // session-scoped pointer write below advances it, so the episode-reset
    // write near the end of this handler must continue from the cursor rather
    // than from the version read at request start — otherwise every lesson
    // open would spend its single retry on a conflict with itself.
    let snapshotVersionCursor = readSnapshotVersionAtIngress(learnSession.contextSnapshot)
    if (topicSlug) {
      activeLessonPersisted = false
      const subjectCode = learnSession.subject.slug
      try {
        // A brand-new row must NOT be stamped with the opened lesson's order.
        // currentLesson means "furthest progress", and opening a lesson is not
        // progress — an advanced learner whose placement entry order is 32 who
        // opens lesson 5 would otherwise have their placement position lowered
        // to 5 permanently, because a real row suppresses the placement
        // default that /api/curriculum and the dashboard fall back to. The
        // opened lesson is carried by activeLessonSlug; currentLesson gets the
        // same placement entry order those two readers would have defaulted
        // to, via the existing helper. Existing rows are untouched.
        const { getKnowledgeGraph } = await import('@/lib/curriculum/knowledgeGraph')
        const { computeCurriculumEntryOrder } = await import('@/lib/curriculum/placement')
        const { normalizeToCanonicalLevel } = await import('@/lib/curriculum/levels')
        const graph = getKnowledgeGraph(subjectCode)
        const entryOrder = graph
          ? computeCurriculumEntryOrder(graph, normalizeToCanonicalLevel(profile?.currentLevel))
          : undefined

        // RETRIED. Awaiting alone was not enough — measured in production
        // 2026-08-14 on a real learner account, mid-audit:
        //
        //   Can't reach database server at ...pooler.supabase.com:6543
        //   Invalid `prisma.studentProgress.upsert()` invocation: Socket timeout
        //   [visual-v2] concept: 'phys.mech.momentum'   <- the OPENED lesson
        //                                                  never became active
        //
        // The catch below preserved the lesson (correctly — a learner must
        // never lose their lesson to a pointer write), and that is exactly why
        // the failure was invisible. The learner's experience was:
        //
        //   1. open lesson B  -> lesson B's opening text arrives, looking fine
        //   2. the pointer write fails and is swallowed
        //   3. the NEXT chat turn resolves the OLD lesson and teaches A again
        //
        // Nothing in the UI could distinguish that from working. The pooler
        // recovered within seconds both times it was seen, so a bounded retry
        // is the whole fix: the upsert is idempotent (it sets a pointer to a
        // constant), so re-running it is always safe.
        //
        // Cost is bounded and paid ONLY on failure — at most two extra
        // attempts and ~350ms of sleep, against an LLM call that costs
        // seconds. A healthy write still takes exactly one attempt and adds
        // nothing. There is deliberately no second store for this fact: the
        // chat route resolves the lesson from `activeLessonSlug` and must keep
        // exactly one source of truth.
        const writePointer = () => prisma.studentProgress.upsert({
          where: { userId_subjectCode: { userId, subjectCode } },
          create: {
            userId,
            subjectCode,
            activeLessonSlug: topicSlug,
            ...(entryOrder ? { currentLesson: entryOrder } : {}),
            lastStudiedAt: new Date(),
          },
          // Only the pointer moves. currentLesson is a different fact with a
          // different owner (/api/curriculum/progress) and is deliberately not
          // touched here — opening lesson 7 for revision must never rewind
          // furthest-progress.
          update: { activeLessonSlug: topicSlug, lastStudiedAt: new Date() },
        })

        for (let attempt = 1; attempt <= ACTIVE_LESSON_WRITE_ATTEMPTS; attempt++) {
          try {
            await writePointer()
            activeLessonPersisted = true
            if (attempt > 1) {
              console.log(`[lesson-init] activeLessonSlug persisted on attempt ${attempt}`)
            }
            break
          } catch (err) {
            if (attempt === ACTIVE_LESSON_WRITE_ATTEMPTS) throw err
            console.warn(
              `[lesson-init] activeLessonSlug persist attempt ${attempt} failed, retrying:`,
              (err as { message?: string })?.message ?? err,
            )
            await sleep(ACTIVE_LESSON_WRITE_BACKOFF_MS[attempt - 1])
          }
        }

        // ── PCD-004: the SESSION-scoped pointer ───────────────────────────
        //
        // The upsert above is per-USER (StudentProgress is
        // @@unique([userId, subjectCode])), so two concurrent sessions on one
        // account overwrite each other's "current lesson" and each then
        // teaches the other's lesson. This records the same fact at the grain
        // that actually owns it — the session doing the opening — through the
        // existing versioned writer, with no schema change.
        //
        // WRITTEN HERE, beside the per-user write, and deliberately NOT folded
        // into the episode-reset write near the end of this handler. That
        // write happens AFTER the model call; if the model failed and this
        // handler threw, the per-user pointer would have moved while the
        // session pointer still named the PREVIOUS lesson — and since the
        // session pointer OUTRANKS the per-user one, the next chat turn would
        // teach the old lesson. That is worse than the defect being fixed, so
        // the two pointers move together or not at all.
        //
        // The version cursor is advanced on success so the later write
        // continues from here instead of conflicting with this one.
        const pointerWrite = await writeSnapshotDelta(prisma, {
          sessionId,
          expectedVersion: snapshotVersionCursor,
          // Opening a lesson is activity, so the tab's claim is refreshed in
          // the same merge as the pointer it is already writing.
          delta: { ...sessionLessonPointerDelta(topicSlug), ...sessionTabOwnerDelta(tabId, new Date()) },
        })
        if (pointerWrite.applied) {
          if (typeof pointerWrite.version === 'number') snapshotVersionCursor = pointerWrite.version
        } else {
          // Honest reporting (requirement 7): the pointer did NOT fully move,
          // so the response must not claim it did. The lesson is still served
          // — resolution falls back to the per-user field, i.e. exactly the
          // pre-PCD-004 behaviour — but the divergence stays attributable.
          activeLessonPersisted = false
          console.warn('[lesson-init] session lesson pointer not applied', {
            sessionId, conflicted: pointerWrite.conflicted, error: pointerWrite.error,
          })
        }
      } catch (err) {
        // Still non-fatal — the learner receives their lesson either way. But
        // it is no longer silent: the response says the pointer did not move,
        // so a divergence between what was opened and what is taught next is
        // attributable instead of mysterious.
        console.error('[lesson-init] activeLessonSlug persist FAILED after retries:', err)
      }
    }

    // ── RE-ENTERING A LESSON MUST RE-OPEN IT ──────────────────────────────
    //
    // MEASURED IN PRODUCTION (2026-08-12, real learner account, brand-new
    // session, mode: 'restart' on phys.meas.vector-addition). Three different
    // learner turns — a wrong answer, "i dont know i dont get it", and a
    // correct intuition — each returned the SAME 146-character canned line,
    // with no model call at all:
    //
    //   CUE decision = SERVE_LESSON_COMPLETE
    //   ruleId       = D0a-LESSON-ALREADY-COMPLETE
    //   RESPONSE provider=deterministic lessonKey=lesson:6 groq_invoked=false
    //
    // WHY. `lessonCompletedHoisted` in the chat route reads
    // `latestLessonAttempt(userId, subjectSlug, lessonKey)` — keyed on the
    // LESSON, not the session — and D-0a then refuses to teach a finished
    // lesson before every other rule. Opening the lesson again created no new
    // attempt: `mode` only ever selected the opening PROMPT text. So the
    // newest attempt stayed the COMPLETED one forever, and the concept became
    // permanently unteachable for that learner across every future session.
    //
    // A learner who finishes a lesson and comes back to revise it — the most
    // ordinary thing a student does — got a dead tutor.
    //
    // D-0a's own comment states the invariant it assumes: "Starting a NEW
    // lesson clears this: lessonCompleted is read per turn from the CURRENT
    // lesson's attempt." That holds for a DIFFERENT lesson and silently fails
    // for the SAME one. This restores it at the only place that knows a
    // re-entry happened.
    //
    // Scope is deliberately narrow: 'restart' and 'review' are the two modes
    // that mean "teach this to me again". 'resume' must NOT re-open — resuming
    // a finished lesson should still deliver the close — and 'next' moves to a
    // different lessonKey, which was never affected.
    //
    // openLessonAttempt is idempotent: it returns the existing IN_PROGRESS
    // attempt when there is one, so repeated inits do not spawn duplicates.
    // Advisory, like the write above — a failure here must never cost the
    // learner their lesson.
    // ── WHERE A LESSON ATTEMPT BEGINS ────────────────────────────────────────
    //
    // Extended 2026-08-16 (owner-approved) to fix attempt DURATION. Previously
    // the only opener was the re-teach case below, so a normally-taught lesson
    // had no IN_PROGRESS row until the chat route's outcome block created one
    // AT THE MOMENT THE CONCEPT CLOSED — creating and finalising it in the same
    // turn. `startedAt` and `completedAt` landed ~1s apart no matter how long
    // the learner actually studied, and LessonScreen renders
    // `durationSeconds / 60`, so every completed lesson told the learner it
    // took "1 min". Measured on the real account: a ~12-minute physics lesson
    // and a ~12-minute chemistry lesson both recorded durationSeconds 1.
    //
    // Opening here makes `startedAt` the moment the lesson genuinely opened.
    // The chat route needs no change: `openLessonAttempt` REUSES an existing
    // IN_PROGRESS row, so the outcome block now finalises THIS row instead of
    // minting one, and the duration spans the real lesson.
    //
    // The lifecycle invariant fixed earlier is preserved exactly, because the
    // only NEW case is `latest === null`:
    //   - latest IN_PROGRESS  -> nothing to do; it is already the open attempt
    //     (and `openLessonAttempt` would reuse it anyway).
    //   - latest COMPLETED    -> opened ONLY for restart/review, exactly as
    //     before. `resume` still must not re-open — resuming a finished lesson
    //     delivers the close — and `next` addresses a different lessonKey.
    //   - latest null         -> NEW: this is a genuine first start.
    // A completed attempt is therefore still never reopened or replaced merely
    // because the learner chats again or resumes, which is the duplicate-1s-row
    // defect this must not reintroduce.
    // PHASE 7L: did this request actually OPEN a new attempt, and is that
    // attempt a genuinely FRESH start rather than the recording of one already
    // in progress? Only then may the per-attempt stores be cleared — see
    // attemptIsolation.clearTransientStateForNewAttempt.
    //
    // PHASE B: "opened an attempt" and "started afresh" come apart in exactly
    // one case, and it is a case that must not clear anything —
    // `mode: 'resume'` on a lesson with NO attempt row at all.
    // Attempts have only been opened at lesson start since 2026-08-16, so a
    // learner mid-lesson in an older session has live snapshot state and no row
    // — a refresh then opens the row (correctly, so the duration is recorded)
    // while meaning "carry on", which is the definition of a resume.
    //
    // Clearing there would drop the ladder they earned and the MCQ still on
    // their screen. `resume` is the ONE mode that never means "start again", so
    // it never triggers the reset regardless of what the attempt table says.
    let attemptIsFreshStart = false
    if (lessonOrder) {
      try {
        const { lessonKeyFor } = await import('@/lib/teaching/lessonAttempt')
        const key = lessonKeyFor({ lessonOrder })
        if (key) {
          const { latestLessonAttempt, openLessonAttempt } = await import('@/lib/teaching/lessonAttemptStore')
          const latest = await latestLessonAttempt(prisma, {
            userId, subjectSlug: learnSession.subject.slug, lessonKey: key,
          })
          const { lessonAttemptStartDecision } = await import('@/lib/teaching/lessonAttempt')
          const decision = lessonAttemptStartDecision(latest, mode)

          if (decision.reason) {
            await openLessonAttempt(prisma, {
              userId, subjectSlug: learnSession.subject.slug,
              lessonKey: key, lessonTitle: lessonTitle ?? null,
              resetStartedAt: decision.resetStartedAt,
            })
            attemptIsFreshStart = decision.freshStart
            console.info(
              `[lesson-init] attempt opened for ${key}: ${decision.reason}`
              + ` (freshStart=${attemptIsFreshStart})`,
            )
          }
        }
      } catch (err) {
        // Advisory: a failure here must never cost the learner their lesson.
        // The chat route's outcome block still creates an attempt at close, so
        // evidence is never lost — only the duration degrades to the old value.
        console.warn('[lesson-init] lesson attempt open failed:', err)
      }
    }

    // Derive country for LLM routing — same logic as route.ts
    const profileCountry = profile?.country ?? 'global'
    const country = teachingLanguage === 'ru' ? 'ru' : profileCountry
    // The concept's reviewed texts, started early so the opening does not wait for them (lessonNotes.ts).
    const openingNotesPromise: Promise<string[]> | null = topicSlug
      ? (async () => {
          const { loadConceptSourceTexts, loadConceptSourceTextsCached } = await import('@/lib/teaching/assets/explanationMemory')
          return loadConceptSourceTextsCached({ conceptId: topicSlug, language: teachingLanguage }, () => loadConceptSourceTexts({ conceptId: topicSlug, language: teachingLanguage }))
        })().catch(() => [])
      : null
    let openingNotes: string[] = []

    // Build lesson context from client-supplied data (already loaded by the
    // client from curriculum state, no extra DB query needed)
    const lessonCtx: LessonContext | null = (lessonOrder && totalLessons && lessonTitle)
      ? {
          currentLesson: lessonOrder,
          totalLessons,
          lessonTitle,
          lessonGoal: lessonGoal ?? '',
          unitTitle: unitTitle ?? '',
          completedLessons: completedLessons ?? [],
        }
      : null

    const snapshot = learnSession.contextSnapshot as Record<string, unknown> | null
    const memoryContext = typeof snapshot?.memoryContext === 'string' ? snapshot.memoryContext : null

    // Build system prompt — reuse the same function as route.ts so Tutor Max
    // gets consistent context (current lesson, completion rules, etc.)
    const systemPrompt = buildTutorSystemPrompt(
      learnSession.subject.name,
      profile?.displayName ?? authSession?.user?.name ?? 'Student',
      profile?.selfDescription ?? 'level unknown',
      profile?.learningGoals ?? profile?.selfDescription ?? 'general learning',
      memoryContext,
      teachingLanguage,
      lessonCtx,
    )
      // The shared prompt carries a NAVIGATION RULE whose trigger list includes
      // "restart lesson" — which is exactly what buildInstruction() sends below
      // as this route's user turn. Without this override the endpoint refuses
      // its own instruction and answers a learner who just navigated with
      // "Use the lesson navigation panel at the top to switch lessons."
      // Reproduced live; see buildLessonOpeningOverride.
      + buildLessonOpeningOverride(lessonTitle)

    // Build the instruction string (the user-role trigger sent to the LLM).
    // This is NEVER written to the DB — it is ephemeral context only.
    const instruction = buildInstruction(mode, lessonTitle, teachingLanguage)

    // Assemble history chronologically (newest-first from DB → reverse)
    const historyMessages = [...learnSession.messages]
      .reverse()
      .map((m) => ({
        role: (m.role === MessageRole.USER ? 'user' : 'assistant') as 'user' | 'assistant',
        content: m.content,
      }))

    // Call LLM with instruction as the user turn — NOT persisted
    //
    // SEV-1 part 2 (2026-08-02): this route had NO degraded path. A provider
    // failure threw straight to the catch below and returned HTTP 500, and a
    // chain that outlived the function budget returned nothing at all — the
    // learner pressed "Start Lesson" and got silence. Production evidence:
    // "Vercel Runtime Timeout Error: Task timed out after 60 seconds"
    // (42 occurrences, 6 users, routes include /api/learn/lesson-init,
    // last 2026-08-02T15:33:56Z) and the 30-second variant on this route's own
    // former budget.
    //
    // The chain's worst case is 20_000 (gemini) + 8_000 (openrouter) +
    // 8_000 (groq) = 36_000 ms, which does not fit the 30_000 ms maxDuration
    // this route used to carry — so on this route the provider chain could
    // never even finish failing before the lambda was killed. vercel.json now
    // gives it the same 60_000 ms its sibling /api/learn/chat already uses for
    // the identical chain.
    //
    // Reuses the SAME degraded template the chat route serves (RS P-3 /
    // K6 degradedTurn) — no new copy, no new fallback system. The lesson
    // opening is teaching-shaped rather than an error, and it is persisted
    // like any other assistant turn so the transcript stays coherent.
    let routed: { text: string; provider: string; finishReason: string | null }
    // EXECUTION TELEMETRY — identical meaning to the chat route's counter.
    //
    // Counts PROVIDER CALLS ACTUALLY SPENT on this request, not "a provider
    // exists" and not a boolean. Incremented BEFORE the await so a chain that
    // throws still records the call it spent — the degraded path below serves
    // a template, but the attempt was paid for.
    //
    // Why this route needed it: lesson-init persisted only
    // {sessionId, role, content}, so every lesson opening was invisible to the
    // Phase 1 instrumentation. At a measured 42 lesson starts per 682 assistant
    // turns (~6.2%), any "% LLM-dependent" computed from `messages` was
    // systematically under-counting by about that much.
    let llmCallCount = 0
    try {
      llmCallCount++
      const { buildLessonNotesBlock, notesWithin } = await import('@/lib/teaching/lessonNotes')
      openingNotes = await notesWithin(openingNotesPromise)
      const openingNotesBlock = buildLessonNotesBlock(openingNotes)
      routed = await routeAI(
        [...historyMessages, { role: 'user', content: instruction }],
        // Owner decision 2026-10-07: worked examples are computed and checked.
        systemPrompt + (await import('@/lib/teaching/factCheckPass')).WORKED_EXAMPLE_RULES
          // 2027-01-01: the opening is written with the reviewed explanation in view too (lessonNotes.ts).
          + openingNotesBlock
          // CHEM-042 / CHEM-073: open on the lesson's own syllabus line.
          + (await (async () => {
            try {
              const { getKGNode } = await import('@/lib/curriculum/knowledgeGraph')
              const node = topicSlug ? getKGNode(topicSlug) : null
              return (await import('@/lib/teaching/lessonDriftGuard')).lessonScopeRule(node?.title, node?.description)
            } catch { return '' }
          })()),
        country,
        1200,
        teachingLanguage,
        { userId, subject: learnSession.subject.slug },
      )
      routed.text = (await import('@/lib/teaching/cutOffReply')).dropCutOffTail(routed.text, routed.finishReason)
      // BACKSTOP — a lesson opening that refuses to open the lesson is not
      // served. buildLessonOpeningOverride is a prompt instruction, so it
      // lowers this rate without removing it: measured 1 in 12 openings
      // against production. Re-ask ONCE, with the refusal named explicitly,
      // and keep whichever answer is not a refusal. Nothing is invented here —
      // if the retry refuses too, the original is served rather than replaced
      // with content this route made up.
      if (isNavigationRefusalOpening(routed.text)) {
        console.warn('[lesson-init] opening returned the navigation refusal; re-asking once')
        try {
          llmCallCount++
          const retry = await routeAI(
            [...historyMessages, { role: 'user', content: instruction }],
            systemPrompt
              + '\n\nYOUR PREVIOUS ATTEMPT REFUSED THIS TURN by replying "Use the lesson '
              + 'navigation panel at the top to switch lessons." That reply is WRONG here: '
              + `the UI has already opened "${lessonTitle}" and there is nothing to switch to. `
              + 'Open the lesson and teach it.',
            country,
            1200,
            teachingLanguage,
            { userId, subject: learnSession.subject.slug },
          )
          if (!isNavigationRefusalOpening(retry.text)) routed = retry
        } catch (retryError) {
          console.warn('[lesson-init] opening retry failed; serving the original:',
            retryError instanceof Error ? retryError.message : String(retryError))
        }
      }
    } catch (aiError) {
      if (aiError instanceof AIBudgetExceededError) throw aiError
      console.error('[lesson-init] all providers down — serving degraded template (RS P-3):',
        aiError instanceof Error ? aiError.message : String(aiError))
      const { degradedTurn } = await import('@/lib/eos-runtime')
      const degraded = degradedTurn({ register: 'beginner', learnerText: instruction })
      // CHEM-101: the lesson opened on "Let's take one small step together…"
      // — no topic, no goal. The concept's own authored explanation opens
      // it instead when one exists (no model needed); the template otherwise.
      let openingText = degraded.text
      if (topicSlug) {
        try {
          const { findUnseenExplanationContent } = await import('@/lib/teaching/assets/explanationMemory')
          const authored = await findUnseenExplanationContent({
            conceptId: topicSlug, language: teachingLanguage, userMessage: instruction, priorTutorTexts: [], preferKinds: [],
          })
          if (authored) openingText = lessonTitle ? `**${lessonTitle}**\n\n${authored.content.trim()}` : authored.content.trim()
          console.log('[outage-authored] ' + JSON.stringify({ topicSlug, surface: 'lesson-init', served: authored !== null }))
        } catch { /* the template stands */ }
      }
      routed = { text: openingText, provider: degraded.provider, finishReason: degraded.finishReason }
    }

    // ── THE OPENING TURN CANNOT SHOW A FIGURE ───────────────────────────────
    //
    // This route has no visual pipeline at all — no visualFired, no
    // sceneSpec, no responseVisual — so the message it returns is structurally
    // incapable of carrying a figure. The model does not know that, and
    // routinely opens with one anyway.
    //
    // MEASURED by the certification harness on the FIRST turn of
    // math.nt.prime-number, three separate runs:
    //
    //   "Look at the number line displayed on your screen, which highlights
    //    the numbers 2, 3, 5, 7, 11, and 13."
    //   "Let's look at the numbers displayed on your screen: the highlighted
    //    points are 2, 3, 5, 7, 11, and 13."
    //
    // Nothing was on the screen. The learner's very first contact with the
    // lesson is an instruction to read something that does not exist.
    //
    // The chat route gained this repair first; the opening turn was missed
    // because it lives behind a different endpoint, which is exactly why the
    // harness drives the real product rather than a module. `false` is passed
    // unconditionally — there is no figure to be had here, ever.
    try {
      const { stripUnbackedFigureReferences } = await import('@/lib/teaching/figureReference')
      const figures = stripUnbackedFigureReferences(routed.text, false)
      if (figures.stripped) {
        console.warn('[lesson-init] ' + JSON.stringify({
          event: 'unbacked-figure-reference-stripped',
          topicSlug,
          removed: figures.removed,
        }))
        routed = { ...routed, text: figures.text }
      }
    } catch (err) {
      // A repair must never stop a lesson from opening.
      console.warn('[lesson-init] figure-reference check skipped:', err)
    }

    // ── THE CHECK PASS ON THE OPENING (owner decision 2026-10-07) ─────────
    // Openers carried false scenarios and numbers (CHEM-025 cloudy salt water,
    // CHEM-094 copper dissolving in water, CHEM-115 phenolphthalein, CHEM-131
    // ice lattice, CHEM-132 BF₃·NF₃). Same pass as the chat turn
    // (factCheckPass.ts); any failure keeps the opening as it was.
    if (routed.provider !== 'degraded') {
      try {
        const fc = await import('@/lib/teaching/factCheckPass')
        const r = await fc.runFactCheckPass({
          text: routed.text,
          conceptTitle: lessonTitle ?? null,
          force: fc.needsReasoningCheck(routed.text, { gradedTurn: false, learnerChallenges: false }),
          context: { notes: openingNotes },
          ask: async (system, user) => {
            llmCallCount++
            const res = await routeAI([{ role: 'user', content: user }], system, country, 1200, teachingLanguage,
              { userId, subject: learnSession.subject.slug })
            return res.text ?? null
          },
        })
        console.log('[fact-check-pass] ' + JSON.stringify({ topicSlug, surface: 'lesson-init', checked: r.checked, corrected: r.corrected, reason: r.reason }))
        if (r.corrected) routed = { ...routed, text: r.text }
      } catch { /* the check never stops a lesson from opening */ }
      // CHEM-047: "Real Gases and the van Waals Equation" — a word of the
      // lesson's own name dropped in the opening; put back from the KG title.
      try {
        const { getKGNode } = await import('@/lib/curriculum/knowledgeGraph')
        const { restoreTitleWords } = await import('@/lib/teaching/replyHygiene')
        const tw = restoreTitleWords(routed.text, (topicSlug ? getKGNode(topicSlug)?.title : null) ?? lessonTitle ?? null)
        if (tw.repaired) routed = { ...routed, text: tw.text }
      } catch { /* keep the opening */ }
    }

    // ── THE SAME OUTPUT CHECKS THE CHAT TURN RUNS ─────────────────────────
    // Every lesson opens here, not through the chat route, and an opening
    // never carries a figure or an options list. So the no-figure checks the
    // chat turn applies (ASCII drawing, the remnants it leaves, a turn that is
    // only a pointer, a claim that a visual is attached) and the promise of
    // options that are not there apply to every opening. Each is a pure repair
    // that returns its input unchanged when it does not match.
    try {
      const { stripUnbackedAsciiDiagram } = await import('@/lib/teaching/asciiDiagramGuard')
      const { stripUnbackedFigureReferences, pointerOnlyFallback } = await import('@/lib/teaching/figureReference')
      const { stripPhantomVisualClaims } = await import('@/lib/teaching/visualRegistry')
      const { dropSentencesPointingAtMissingOptions } = await import('@/lib/teaching/gateAssessment')
      const { stripResidualMachineTags } = await import('@/lib/teaching/residualTagSweep')
      const { getKGNode } = await import('@/lib/curriculum/knowledgeGraph')
      const before = routed.text
      let text = stripUnbackedAsciiDiagram(before, false).text
      const leftovers = stripUnbackedFigureReferences(text, false)
      text = leftovers.text
      if (leftovers.onlyPointer || text.trim().length === 0) {
        const node = topicSlug ? getKGNode(topicSlug) : null
        if (node?.title && node.description) text = pointerOnlyFallback(node.title, node.description)
      }
      text = stripPhantomVisualClaims(text)
      text = dropSentencesPointingAtMissingOptions(text)
      text = stripResidualMachineTags(text)
      if (text.trim().length > 0 && text !== before) {
        console.warn('[lesson-init] ' + JSON.stringify({ event: 'opening-output-repaired', topicSlug }))
        routed = { ...routed, text }
      }
    } catch (err) {
      console.warn('[lesson-init] output checks skipped:', err)
    }

    // A SIMULATION'S ANSWERS ARE THE LEARNER'S TO FIND — from the first
    // message. The chat turn's backstop never reached the opening, so the
    // pendulum lesson opened with "the mass of the bob and the size of the
    // swing angle … do not affect T" (2026-09-30 learner baseline, P3) before
    // the learner had made either prediction.
    try {
      const { stripGiveawaysFor, simulationForConcept } = await import('@/lib/teaching/visual/simulationPrompt')
      const spoil = stripGiveawaysFor(simulationForConcept(topicSlug), routed.text, '')
      if (spoil.removed.length) {
        console.warn('[lesson-init] ' + JSON.stringify({
          event: 'prediction-answer-stripped', topicSlug,
          removed: spoil.removed.map((r) => r.slice(0, 120)),
        }))
        routed = { ...routed, text: spoil.text }
      }
    } catch (err) {
      console.warn('[lesson-init] simulation-giveaway check skipped:', err)
    }

    // Same reasoning as the figure repair immediately above, and found the same
    // way: the opening turn lives behind its own endpoint, so a repair added to
    // the chat route does not reach it. The learner's FIRST contact with a
    // lesson was "### 2. Real-life situation" … "### 7. Formula (only if
    // needed)" — the prompt's own parenthetical, copied out to a child.
    // THE OPENING TURN CANNOT GET THE FIELD-LINE SIGN BACKWARDS.
    //
    // Fourth repair in this chain, ported here for the reason the three around
    // it already give: the opening turn lives behind its own endpoint.
    //
    // MEASURED on the real account, 22 openings of `phys.em.electric-field`:
    // one said "those arrows are the *electric field lines* that show the
    // direction a small NEGATIVE test charge would move" — the concept's
    // central misconception, in the lesson's first sentence. 17 said
    // "positive", 3 made no sign claim; both providers were observed. The
    // authored content is correct, so this is generated prose and there is
    // nothing upstream to fix.
    //
    // Deterministic rather than a prompt line, for the reason
    // `fieldLineSignGuard`'s header sets out: a 4.5% error cannot be shown
    // fixed by resampling, and this repo has measured prompt-stated rules
    // being ignored. Concept-scoped — it is inert for every other lesson.
    try {
      const { repairFieldLineSign } = await import('@/lib/teaching/fieldLineSignGuard')
      const sign = repairFieldLineSign(routed.text, topicSlug)
      if (sign.repaired.length > 0) {
        console.warn('[lesson-init] ' + JSON.stringify({
          event: 'field-line-sign-repaired',
          topicSlug,
          repaired: sign.repaired,
        }))
        routed = { ...routed, text: sign.text }
      }
    } catch (err) {
      // A repair must never stop a lesson from opening.
      console.warn('[lesson-init] field-line sign check skipped:', err)
    }

    // THE OPENING TURN CANNOT TEACH THE EMISSION THEORY OF VISION.
    //
    // Fifth repair in this chain, here for the reason the four above it give:
    // the opening turn lives behind its own endpoint.
    //
    // MEASURED on the real account, 2 of 2 openings of `phys.opt.reflection`:
    // "the light that leaves your eyes hits the smooth glass" and "light from
    // your eyes hits the mirror" — the eye as the SOURCE of the light it sees
    // with, in the lesson's first paragraph. The authored content is correct,
    // so this is generated prose and there is nothing upstream to fix.
    //
    // An authored misconception cannot reach this sentence: the opening's
    // prompt comes from buildTutorSystemPrompt, which injects no misconception
    // data. The corpus entry added alongside this guard is the durable
    // representation, not the thing that stops this sentence today.
    try {
      const { repairVisionDirection } = await import('@/lib/teaching/visionDirectionGuard')
      const vision = repairVisionDirection(routed.text, topicSlug)
      if (vision.repaired.length > 0) {
        console.warn('[lesson-init] ' + JSON.stringify({
          event: 'vision-direction-repaired',
          topicSlug,
          repaired: vision.repaired,
        }))
        routed = { ...routed, text: vision.text }
      }
    } catch (err) {
      // A repair must never stop a lesson from opening.
      console.warn('[lesson-init] vision direction check skipped:', err)
    }

    // DETERMINISTIC PHYSICS VERIFIER — SHADOW ONLY (Batch 3).
    //
    // Design: DETERMINISTIC_PHYSICS_VERIFIER_DESIGN.md §5.6/§6 row 3. Same
    // point as the equivalent chat-route wiring: immediately after the
    // vision-direction repair (so it reads the text the learner will
    // actually see) and, per §5.6, "same batch, both routes" — closing
    // §2.1's own named asymmetry rather than adding to it. Computes and
    // logs only: never repairs `routed.text`, never blocks the opening.
    // Only `phys.mech.*` concepts are bound (dimensionBindings.ts,
    // Batch 2); every other `topicSlug` resolves to `undefined`, which
    // `dimensionalViolation` treats as a total no-op.
    try {
      const { CONCEPT_DIMENSION_BINDINGS } = await import('@/lib/teaching/physics/dimensionBindings')
      const { diagnosePhysicsDim } = await import('@/lib/teaching/physics/dimensionalVerifier')
      const { buildPhysicsDimEvent, recordPhysicsDimEvent } = await import('@/lib/teaching/physicsDimTelemetry')
      const physicsDimBinding = topicSlug ? CONCEPT_DIMENSION_BINDINGS[topicSlug] ?? null : null
      const physicsDimDiagnosis = diagnosePhysicsDim(routed.text, physicsDimBinding)
      recordPhysicsDimEvent(buildPhysicsDimEvent({
        diagnosis: physicsDimDiagnosis,
        sessionId,
        route: 'lesson-init',
        subject: learnSession.subject.slug,
        conceptId: topicSlug ?? null,
        hasBinding: physicsDimBinding !== null,
        turnReceivedAt: Date.now(),
      }))
    } catch (err) {
      // Observability never blocks a lesson from opening.
      console.warn('[lesson-init] physics dimensional check skipped:', err)
    }

    try {
      const { stripScaffoldHeadings } = await import('@/lib/teaching/scaffoldHeadings')
      const scaffold = stripScaffoldHeadings(routed.text)
      if (scaffold.removed.length > 0) {
        console.warn('[lesson-init] ' + JSON.stringify({
          event: 'stage-labels-stripped',
          topicSlug,
          removed: scaffold.removed,
        }))
        routed = { ...routed, text: scaffold.text }
      }
    } catch (err) {
      console.warn('[lesson-init] scaffold-heading check skipped:', err)
    }

    // THE OPENING TURN CANNOT ANNOUNCE THE LESSON IS FINISHED.
    //
    // Third repair ported here for the reason the two above already give: the
    // opening turn lives behind its own endpoint, so a repair added to the chat
    // route does not reach it. `/api/learn/chat` runs `enforceStance` (which
    // strips completion claims) and `gateLessonCompletion` (which strips the
    // `[LESSON_COMPLETE]` tag). lesson-init runs NEITHER, and both showed up in
    // one turn.
    //
    // MEASURED (production, phys.mech.friction, 2026-08-31, studied as a
    // learner on a real account). The concept had been mastered earlier that
    // day. Re-opening it to revise — mode=restart — produced, as the entire
    // first turn:
    //
    //   "🎉 Excellent work, Claude! You've successfully navigated the core
    //    rules of friction.  ✓ What you mastered: … ✓ Progress: You've now
    //    completed 1 of 238 lessons. … [LESSON_COMPLETE]"
    //
    // A learner who opened a lesson to study was told they were done, and the
    // control tag was printed to their screen. `lessonAttemptStartDecision`
    // had correctly returned freshStart for a COMPLETED attempt under restart,
    // so the ATTEMPT was reopened properly; only the words were wrong.
    //
    // WHY THE EXISTING GUARD DID NOT FIRE: `enforceStance` judges a completion
    // claim against whether mastery is verified, and here it genuinely was —
    // from the earlier attempt. The claim was true of the learner's history and
    // false of the turn they were looking at.
    //
    // THE INVARIANT IS SIMPLER THAN THE ONE ON THE CHAT PATH, and does not need
    // the mastery state at all: this is turn ZERO of an attempt. Nothing has
    // been taught yet in it, so nothing can have been completed by it, whatever
    // the learner did an hour ago. That holds for every mode — a `resume`
    // opening is mid-lesson, not post-lesson.
    try {
      const { claimsCompletionInProse, stripCompletionClaims, rendersLessonClosingFormat } =
        await import('@/lib/teaching/stanceEnforcement')
      // CHEM-027 (2026-10-05, #97 and #116, both gemini): the opening WAS the
      // product's lesson-closing format — "🎉 Excellent work! … ✓ What you
      // mastered … ✓ What's coming" — which the sentence rule below cannot see
      // (no "completed this lesson" sentence). The chat route already detects
      // the format by its own section labels; an opening may never render it,
      // and stripping its sections would still leave the celebration, so the
      // whole opening is replaced by the curriculum's own concept opening.
      if (rendersLessonClosingFormat(routed.text)) {
        const { getKGNode } = await import('@/lib/curriculum/knowledgeGraph')
        const { pointerOnlyFallback } = await import('@/lib/teaching/figureReference')
        const node = topicSlug ? getKGNode(topicSlug) : null
        if (node?.title && node.description) {
          console.warn('[lesson-init] ' + JSON.stringify({ event: 'closing-format-opening-replaced', topicSlug, mode, provider: routed.provider }))
          routed = { ...routed, text: pointerOnlyFallback(node.title, node.description) }
        }
      }
      const hadTag = /\[LESSON_COMPLETE\]/i.test(routed.text)
      const hadClaim = claimsCompletionInProse(routed.text)
      if (hadTag || hadClaim) {
        const cleaned = stripCompletionClaims(routed.text)
          .replace(/\[LESSON_COMPLETE\]/gi, '')
          .trim()
        console.warn('[lesson-init] ' + JSON.stringify({
          event: 'completion-claim-stripped-from-opening',
          topicSlug, mode, hadTag, hadClaim,
        }))
        // Only take the repair if it left a usable turn. Stripping every
        // sentence would hand the learner a blank opening, which is worse than
        // the claim — the same "a repair must never take the turn down" rule
        // the two checks above follow.
        if (cleaned.length >= 40) routed = { ...routed, text: cleaned }
      }
    } catch (err) {
      console.warn('[lesson-init] completion-claim check skipped:', err)
    }


    // TURN ASSEMBLY, Phase 3 step 3 — the opening asks exactly one question
    // (spec §13, openingAssembly.ts). MEASURED: about 1.5% of 1,187 openings
    // ended on two or three questions to the learner, who answers one. Runs
    // after every repair above, on the text about to be written. Shadow logs
    // [assembled-open]; serve sends the result. One line per opening, so the
    // denominator is every opening. No model call.
    try {
      // Its own switch, shadow by default: the opening serves only once its
      // shadow numbers beat live (TURN_ASSEMBLY_OPEN_MODE=serve).
      const { turnTypeMode } = await import('@/lib/teaching/turnAssembly')
      const openMode = turnTypeMode('open')
      if (openMode !== 'off') {
        const { assembleOpeningTurn } = await import('@/lib/teaching/openingAssembly')
        const opening = assembleOpeningTurn(routed.text)
        const serveOpening = openMode === 'serve' && opening.changed && opening.text.length >= 40
        console.log('[assembled-open] ' + JSON.stringify({
          topicSlug: topicSlug ?? null, mode, changed: opening.changed,
          served: serveOpening ? 'assembled' : 'live',
          learnerQuestionsBefore: opening.learnerQuestionsBefore,
          learnerQuestionsAfter: opening.learnerQuestionsAfter,
          // Tutor text only, and only when it changed.
          ...(opening.changed ? {
            removed: opening.removed.map((r) => r.slice(0, 200)).slice(0, 4),
            afterTail: opening.text.slice(-400),
          } : {}),
        }))
        if (serveOpening) routed = { ...routed, text: opening.text }
      }
    } catch (err) {
      // An assembler must never stop a lesson from opening.
      console.warn('[assembled-open] skipped:', err)
    }

    // LESSON ISOLATION — this IS the "explicit navigation" moment
    // /api/sessions/history's own resolution treats as authoritative
    // (activeLessonSlug, prioritized over the coarser currentLesson
    // counter). Uses the validated request body directly rather than
    // re-querying StudentProgress: `topicSlug`/`lessonOrder` here are
    // exactly what the write above just upserted into
    // activeLessonSlug/currentLesson, so re-reading them back would only
    // add a query for a value already in hand. Same lessonKeyFor() shape
    // as every other write site — no second lesson-identity scheme.
    const { lessonKeyFor } = await import('@/lib/teaching/lessonAttempt')
    const openingLessonKey = lessonKeyFor({ topicSlug, lessonOrder })

    // PHASE 7K TRACK B: opening a lesson starts a NEW episode.
    //
    // This write must happen because the message.create below is what breaks
    // the boundary: it refreshes the "last message" clock the next chat turn
    // measures inactivity against, so the 30-minute rule can never fire on a
    // lesson the learner just opened, and a CLOSING phase earned hours earlier
    // is inherited into a brand-new lesson. See clearEpisodeForLessonOpen.
    //
    // FAIL-OPEN, and for the same reason as the message write below: a stale
    // episode degrades a lesson, but a throw here would prevent one entirely.
    try {
      const { clearEpisodeForLessonOpen } = await import('@/lib/teaching/sessionLifecycle')
      const { clearVisualSessionForNewClientView } = await import('@/lib/teaching/visual/session')
      const { clearTransientStateForNewAttempt } = await import('@/lib/teaching/attemptIsolation')
      const { clearRenderedRealityForLessonOpen } = await import('@/lib/teaching/renderedRealityModel')
      // PCD-004: `writeSnapshotDelta` is now statically imported above; only
      // the version source changes here — see snapshotVersionCursor.
      // P3, extended to the opening turn: this endpoint's own question was
      // never folded into the anti-repetition ledger, so the chat route's
      // first real turn had nothing to quote in its "DO NOT REPEAT" prompt
      // block and could freely re-ask the opening's own closing question —
      // measured live (phys.mod.photons, phys.mod.atomic-spectra, 2026-08-27):
      // the tutor's T1 reply repeated T0's closing observation question
      // verbatim, ignoring the learner's "okay that makes sense so far".
      // Root cause: this endpoint lives behind its own route (see the file
      // header) and never imported repetitionGuard.ts at all — the ledger is
      // folded only by route.ts's own turns. Recording the opening's question
      // here closes the gap without touching the ledger's own fold logic.
      const { recordQuestions, readQuestionLedger } = await import('@/lib/teaching/repetitionGuard')
      // PHASE 7L, WIDENED BY PHASE B: the per-attempt stores are cleared ONLY
      // when a new attempt was actually opened. A `resume` of an in-progress
      // lesson opens nothing and must keep all of them — clearing there would
      // erase real mid-lesson progress (demonstrated, correctAtCheck,
      // turnsOnConcept) that the learner earned, and would drop the MCQ still
      // on their screen so their answer to it could no longer be graded.
      //
      // 7L cleared the ladder alone. Phase B found four more stores with the
      // identical lifecycle (the pending question, the teaching ledger, the
      // excursion, the objective and the narrative arc) — see
      // attemptIsolation.ts, which is the single statement of this boundary
      // and of what it deliberately leaves alone.
      // CHEM-033/BIO-018/PHYS-007: a fresh attempt clears THIS lesson's
      // teaching history, never the asked-question ledgers of the other
      // concepts this session already worked on. Overrides the null above.
      const ledgersCarried = attemptIsFreshStart
        ? (await import('@/lib/teaching/teachingHistory')).teachingHistoryForNewAttempt(snapshot?.teachingHistory, topicSlug ?? null)
        : {}
      await writeSnapshotDelta(prisma, {
        sessionId,
        // PCD-004: the cursor, not the ingress version — the session-pointer
        // write earlier in this handler may already have advanced it.
        expectedVersion: snapshotVersionCursor,
        delta: {
          ...clearEpisodeForLessonOpen(),
          ...clearVisualSessionForNewClientView(),
          ...(attemptIsFreshStart ? clearTransientStateForNewAttempt() : {}),
          ...clearRenderedRealityForLessonOpen(), // CHEM-130: new lesson, empty screen
          questionLedger: recordQuestions(readQuestionLedger(snapshot?.questionLedger), routed.text),
          ...ledgersCarried,
        },
        // Every other key here is pure state replacement (the same two nulls
        // as before). questionLedger is the one ACCUMULATIVE field in this
        // delta, so on a conflict it is re-folded against the snapshot as it
        // actually is — the same discipline route.ts's own rederivers use —
        // rather than risking the retry silently dropping a concurrent turn's
        // own recorded questions.
        rederive: (fresh) => ({
          questionLedger: recordQuestions(readQuestionLedger(fresh.questionLedger), routed.text),
        }),
      })
    } catch (episodeErr) {
      console.error('[lesson-init] episode reset failed (lesson still opens):', episodeErr)
    }

    // Persist ONLY the assistant response
    // FAIL-OPEN, same rule as the chat route's assistant write: a lesson must
    // never fail to start because of a telemetry column a deploy has not
    // applied yet. The teaching is the point; the measurement is not worth a
    // learner's lesson.
    try {
      await prisma.message.create({
        data: {
          sessionId, role: MessageRole.ASSISTANT, content: routed.text,
          provider: routed.provider,
          llmCallCount,
          ...(openingLessonKey ? { lessonKey: openingLessonKey } : {}),
        },
      })
    } catch (persistErr) {
      console.error('[lesson-init] message.create with telemetry failed, retrying without it:', persistErr)
      await prisma.message.create({
        data: {
          sessionId, role: MessageRole.ASSISTANT, content: routed.text,
          ...(openingLessonKey ? { lessonKey: openingLessonKey } : {}),
        },
      })
    }

    return NextResponse.json({
      success: true, text: routed.text, provider: routed.provider,
      // Shipped so the client badges the opening from what it SPENT, exactly
      // as the chat route does — never from the provider string alone.
      llmCallCount,
      activeLessonPersisted,
    })
  } catch (err: any) {
    console.error('[lesson-init]', err)
    return NextResponse.json({ success: false, error: err.message ?? 'Internal error' }, { status: 500 })
  }
}

/**
 * Builds the ephemeral instruction string that triggers Tutor Max's lesson
 * opening. Mirrors the text previously embedded in sendMessage(false) calls,
 * now centralised server-side.
 */
function buildInstruction(
  mode: 'restart' | 'review' | 'resume' | 'next',
  lessonTitle: string,
  lang: 'en' | 'ru' | 'hi',
): string {
  if (lang === 'ru') {
    // NOT «заново»: that exact word is in the Russian NAVIGATION RULE's
    // trigger list, the same collision the English instruction had.
    if (mode === 'restart') return `Открой урок «${lessonTitle}» и проведи его с самого начала. Пожалуйста, начни с полного вступления по структуре урока.`
    if (mode === 'review')  return `🔁 РЕЖИМ ПОВТОРЕНИЯ: Давай повторим тему "${lessonTitle}". Объясни ключевые концепции и дай практические задания.`
    return `Продолжим с урока: ${lessonTitle}`
  }
  if (lang === 'hi') {
    // Same reason as en/ru: keep the instruction clear of the Hindi rule's
    // restart/"dobara" phrasing so it cannot read as a switch request.
    if (mode === 'restart') return `Lesson "${lessonTitle}" ab kholo aur shuruaat se padhao. Poora lesson opening karo.`
    if (mode === 'review')  return `🔁 REVISION MODE: "${lessonTitle}" dobara padho. Key concepts explain karo aur practice exercises do.`
    return `Lesson shuru karte hain: ${lessonTitle}`
  }
  // English (default)
  // NOT "restart lesson": that exact phrase is in the shared NAVIGATION
  // RULE's trigger list, so this instruction used to trip the guard the same
  // prompt carries. See isNavigationRefusalOpening.
  if (mode === 'restart') return `Open lesson "${lessonTitle}" now and teach it from the beginning. Please begin the full lesson opening.`
  if (mode === 'review')  return `🔁 REVISION MODE: Let's review "${lessonTitle}". Please explain the key concepts and give me practice exercises.`
  return `Let's start lesson "${lessonTitle}".`
}

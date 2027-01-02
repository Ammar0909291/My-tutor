import { NextResponse } from 'next/server'
import { normalizeToCanonicalLevel } from '@/lib/curriculum/levels'
import { z } from 'zod'
import { auth } from '@/lib/auth'
import { prisma } from '@/lib/db/prisma'
import { withTimeout, TimeoutError } from '@/lib/net/timeout'
import { boundedDbCall } from '@/lib/db/boundedDbCall'
import { isDbConnectionError } from '@/lib/db/withRetry'
import {
  createRouteDeadline, providerBudgetMs, RouteDeadlineError, type RouteDeadline,
} from '@/lib/net/routeDeadline'
import { AI_CHAIN_DEADLINE_MS } from '@/lib/ai/providers/failoverRouter'
import { recordBudgetEvent } from '@/lib/teaching/budgetTelemetry'
import { buildTutorSystemPrompt, type LessonContext } from '@/lib/ai/client'
import { routeAI, isAllowedGroqCertModel, isAllowedCertProvider, type CertProviderOverride } from '@/lib/ai/router'
import { AIBudgetExceededError } from '@/lib/ai/budget'
import { checkRateLimit, rateLimitResponse } from '@/lib/rateLimit'
import { captureError } from '@/lib/monitoring'
import { MessageRole, type Prisma } from '@prisma/client'
// ── M1: the visualization runtime fails closed ───────────────────────────────
// Four legacy post-LLM visualization authorities used to run here and each
// seeded a figure from the TUTOR'S OWN PROSE rather than from the concept:
// planVisualTeaching(), the parametric scene router, buildSceneSpec() and the
// dynamic-code engine. Measured consequences on real explanations — a Total
// Internal Reflection lesson saying "ray diagram" routed to ray_optics (a
// mirror), Calorimetry saying "bodies collide" routed to `collision`, Wave
// Interference saying "real image" routed to ray_optics, Viscosity saying
// "initial velocity" routed to `projectile`.
//
// They are no longer consulted at request time. resolveVisualForTurn() is the
// ONE runtime visual authority and the single writer of the response's visual
// channels. A resolver that declines AND a resolver that throws now produce the
// same thing: NO VISUAL. There is deliberately no switch between them.
//
// The generator/engine modules stay on disk — they remain authoring backends
// for future asset production; only their runtime authority was removed.
import type { VisualSpec } from '@/lib/visuals/visualSpec'
import type { SceneSpec } from '@/lib/teaching/sceneSpec'
import { decide } from '@/lib/teaching-engine'
import { appendEvidenceEvent, GradeBand, EvidenceCategory } from '@/lib/teaching/evidence/evidenceEngine'
import { withPendingWrites, trackWrite, settlePendingWrites } from '@/lib/db/pendingWrites'
import { isEduBrainEnabled } from '@/lib/curriculum/subjectRollout'
import {
  assembleLesson, buildStudentState, ingestGeneratedLesson, isExplanationMemoryEnabled, resolveContentRegister,
  type StudentState, type AssembledLesson,
} from '@/lib/teaching/assets'
import { stripIpaNotation } from '@/lib/text/ipaSanitizer'
import { readTurnIntent } from '@/lib/teaching/turnIntent'
// S7 rung 2. Pure, synchronous, no I/O — imported at the top rather than
// dynamically because it is read inside the ladder fold, on the hot path.
import { diagnosticStalledThisTurn, shouldRelieveProbeStarvation } from '@/lib/teaching/turnProgress'
// Typed Turn Contract, Batches 1-3 (docs/architecture/TYPED_TURN_CONTRACT_DESIGN.md).
// Pure, synchronous, no I/O — imported at the top for the same reason as
// turnProgress.ts above. Batch 1 was SHADOW ONLY (nothing read from either
// compiled object; they existed only to be asserted against themselves and
// logged — see the CONTRACT_ASSERT shadow block below). Batch 2 migrated
// logging-only consumers. Batch 3 ("answer-verdict cluster") is the first to
// migrate REAL consumer logic: `certifies`/`mayStateVerdict` are now read by
// `resolvedGrade`'s downstream consumers (confirmation/correction text,
// the don't-know ceiling, the attribution mirror, and the mastery fold's own
// `TurnEvidence.serverGraded`) instead of each re-deriving
// `typeof mcqGradeHoisted.correct === 'boolean' && !unauthoredKeyGradeHoisted`.
import { compileTurnContract, certifies, mayStateVerdict, type TurnContract, type TurnContractInput, type IdentifiedProbe, type ServerGrade } from '@/lib/teaching/turnContract'
import { compileTurnDelivery, assertDeliverySatisfiesContract, type TurnDelivery, type TurnDeliveryInput } from '@/lib/teaching/turnDelivery'
import type { TeachingPhase } from '@/lib/teaching/conversationState'
import { arbitrateTurn, arbitrationUnavailable } from '@/lib/teaching/turnArbitration'
import {
  pickCurrentTopicSlug, selectCurrentLesson, foldProgressionMetrics,
  readProgressionMetrics, progressionTags, needsSignalRepair,
} from '@/lib/teaching/progressionIntegrity'

// Voice Signal Recovery (Claude Recommendation #7): mirrors
// VoiceTimingSignal (src/lib/voice/voiceSignal.ts) exactly — never trust a
// network payload blind, so every numeric field is bounds-checked even
// though the client only ever forwards what the STT route just computed.
const voiceSignalSchema = z.object({
  durationMs: z.number().finite().nonnegative().nullable(),
  speechDurationMs: z.number().finite().nonnegative().nullable(),
  silenceDurationMs: z.number().finite().nonnegative().nullable(),
  segmentCount: z.number().int().nonnegative(),
  pauseCount: z.number().int().nonnegative(),
  totalPauseMs: z.number().finite().nonnegative(),
  longestPauseMs: z.number().finite().nonnegative(),
  avgConfidence: z.number().min(0).max(1).nullable(),
}).optional()

const schema = z.object({
  sessionId: z.string(),
  message: z.string().min(1).max(8000),
  // ROOT-CAUSE FIX (returning-learner prompt leak): the client had a concept
  // the server could not see. LessonScreen builds an internal INSTRUCTION for
  // the resume/opening turn and sent it with showInUI=false — but that flag is
  // client-render-only, so the server still persisted it as a USER message.
  // On the next page load the history was read back from the DB and the raw
  // instruction ("The student has returned... Greet them warmly...") rendered
  // as a chat bubble to the learner.
  //
  // `ephemeral` makes "this is a machine instruction, not a learner utterance"
  // explicit in the contract, so the two halves of the same intent cannot
  // disagree again. lesson-init/route.ts already got this right by never
  // persisting its instruction; this gives every other caller the same
  // guarantee instead of a second, silently-wrong path.
  ephemeral: z.boolean().optional(),
  // Bug 8 (mastery-gate rework): false = the previous long assistant
  // explanation stayed collapsed ("Read more" never pressed) — the
  // teaching engine must not assume unread text was read. Optional and
  // additive: older clients simply never send it.
  lastExplanationRead: z.boolean().optional(),
  // Voice Signal Recovery (Claude Recommendation #7): present only when
  // this turn's message originated from voice dictation. Optional and
  // additive — older clients simply never send it.
  voiceSignal: voiceSignalSchema,
  // PCD-004A: which browser tab sent this turn. Used ONLY to refresh that
  // tab's claim on this session so a second tab does not resume it out from
  // under a learner who is actively using it. It names no session, grants no
  // access, and is ignored entirely when absent.
  tabId: z.string().min(1).max(64).optional(),
  // Typed Turn Contract, I2 (render receipt) — Batch 1, SHADOW ONLY. The
  // client's claim of which question (by content hash, see
  // `deriveRenderId`) it actually rendered before sending this turn — null
  // when nothing was on screen, absent for an unupgraded/non-browser
  // caller. Read ONLY by `checkRenderReceipt` for a log line; nothing here
  // affects grading yet. See `src/lib/teaching/renderReceipt.ts`.
  renderedMcqId: z.string().max(200).nullable().optional(),
  // Typed Turn Contract, I10 (idempotency key) — Batch 4, OBSERVATION ONLY.
  // A stable id the client generates once per logical send and reuses across
  // its own internal retries of a dropped/aborted request — so the SAME
  // idempotencyKey means "the same learner turn," even across separate HTTP
  // requests. Not yet used to prevent anything; see the ingress check below
  // for why (no schema change yet, heuristic content-match observation
  // only). Optional and additive — older clients simply never send it.
  idempotencyKey: z.string().max(100).optional(),
})

/**
 * ── PCD-002: THE ROUTE'S OWN WALL CLOCK ────────────────────────────────────
 *
 * The handler below is raced against ONE budget started here, at the first
 * line of the request. Everything inside it that is bounded — each DB
 * operation, each retry, the provider chain — reads what is LEFT of this same
 * clock, so no two bounds can add up past it.
 *
 * WHY THE RACE EXISTS ON TOP OF THOSE BOUNDS. Bounding what you remembered to
 * bound leaves everything you did not: this route makes ~27 direct Prisma
 * calls and many more transitively, and a future one will not know about this
 * clock. When something unbounded stalls, the choice is between an honest 503
 * from this application and a raw `FUNCTION_INVOCATION_TIMEOUT` from the
 * platform — which is the artefact PCD-002 actually recorded: no exception, no
 * degraded template, no further turns, session unrecoverable. The per-operation
 * budgets make that outcome rare and diagnosable; this race makes it IMPOSSIBLE
 * for the platform to be the one that decides.
 *
 * WHAT LOSING THE RACE DOES NOT DO. It does not roll anything back and does not
 * claim anything was persisted. The abandoned handler is not cancelled — the
 * instance freezes when this response returns, exactly as it would have — so
 * the failure mode is UNDER-reporting a write that may have landed, never
 * over-reporting one that did not. The response is a 503 with `kind`, so a
 * client sees a retryable server condition rather than a platform error page.
 */
export async function POST(req: Request) {
  // Every write this turn starts without awaiting is recorded (trackWrite) and
  // settled here, before the response leaves: a frozen instance would keep its
  // transaction open. See src/lib/db/pendingWrites.ts for the measured incident.
  return withPendingWrites(async () => {
    const res = await raceChatTurn(req)
    const settled = await settlePendingWrites(BACKGROUND_WRITE_CAP_MS)
    if (settled.stillPending > 0) {
      console.warn('[pending-writes] reply sent with writes still running', settled)
    }
    return res
  })
}

// Bounds the delay one slow database adds to one reply.
const BACKGROUND_WRITE_CAP_MS = 3000

async function raceChatTurn(req: Request): Promise<Response> {
  const deadline = createRouteDeadline()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      handleChatTurn(req, deadline),
      new Promise<Response>((resolve) => {
        timer = setTimeout(() => {
          const elapsed = deadline.elapsedMs()
          recordBudgetEvent({ outcome: 'route-deadline', elapsedMs: elapsed, budgetMs: deadline.budgetMs })
          captureError(new RouteDeadlineError(elapsed, deadline.budgetMs), {
            route: 'api/learn/chat', tags: { stage: 'route-deadline' },
          })
          resolve(NextResponse.json(
            { success: false, error: 'That took too long on our side. Please send it again.', kind: 'route_deadline' },
            { status: 503 },
          ))
        }, Math.max(deadline.remainingMs(), 0))
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function handleChatTurn(req: Request, deadline: RouteDeadline): Promise<Response> {
  const session = await auth()
  if (!session?.user?.id) {
    return NextResponse.json({ success: false, error: 'Forbidden' }, { status: 403 })
  }

  const userId = session.user.id

  const { allowed } = await checkRateLimit(`rl:learn-chat:${userId}`, 30, 60)
  if (!allowed) return rateLimitResponse()

  // A/B provider-certification gate (2026-08-21, extended 2026-09-16 with a
  // provider-forcing sibling). Request-supplied headers NAME a Groq model
  // and/or a provider to pin the whole request to, but do nothing on their
  // own — either is only honoured if THIS authenticated user's own DB row
  // (never anything the client sends) has `modelOverrideAllowed = true`.
  // Every ordinary learner has that flag false by default, so this block is
  // inert for them regardless of what headers they send. Only queried when
  // at least one header is present, and the two share one DB read (not two
  // round trips) so ordinary requests pay no extra DB cost and a request
  // using both headers together pays no more than one using either alone.
  let groqModelOverride: string | undefined
  let forceProvider: CertProviderOverride | undefined
  const requestedCertModel = req.headers.get('x-cert-groq-model')
  const requestedCertProvider = req.headers.get('x-cert-provider')
  if (isAllowedGroqCertModel(requestedCertModel) || isAllowedCertProvider(requestedCertProvider)) {
    // Bounded like every other query on this path. A read, so it is safely
    // retryable; the budget decides whether a retry is affordable.
    const dbUser = await boundedDbCall(deadline, 'chat-cert-model-flag',
      () => prisma.user.findUnique({
        where: { id: userId },
        select: { modelOverrideAllowed: true },
      }), { retries: 1 })
    if (dbUser?.modelOverrideAllowed) {
      if (isAllowedGroqCertModel(requestedCertModel)) groqModelOverride = requestedCertModel
      if (isAllowedCertProvider(requestedCertProvider)) forceProvider = requestedCertProvider
    }
  }

  try {
    const body = await req.json()
    const { sessionId, message, lastExplanationRead, voiceSignal, ephemeral, tabId, renderedMcqId, idempotencyKey } = schema.parse(body)

    // Wave 0 Step 2 (Evidence Architecture §2, ASSESSMENT contract):
    // learner response latency is measured server-side from message
    // timestamps — the one instrument the text channel genuinely provides
    // (foundations/03 §7 availability table). Captured at ingress, before
    // prompt-assembly DB work can contaminate the reading.
    const turnReceivedAt = Date.now()

    // Sprint AP: cap history at the most recent messages instead of loading the
    // whole session. 30 messages ≈ 15 exchanges is more context than the model
    // meaningfully uses, and long-running sessions (100+ messages) were paying
    // for the full table scan + a ~200KB AI payload on every send. Fetched
    // newest-first so `take` keeps the RECENT end, then reversed to chronological.
    const HISTORY_LIMIT = 30
    const learnSession = await boundedDbCall(deadline, 'chat-session-load', () => prisma.learnSession.findUnique({
      where: { id: sessionId, userId },
      include: {
        subject: true,
        messages: { orderBy: { createdAt: 'desc' }, take: HISTORY_LIMIT },
      },
    }))
    if (!learnSession) {
      return NextResponse.json({ success: false, error: 'Session not found' }, { status: 404 })
    }

    const profile = await boundedDbCall(deadline, 'chat-profile-load',
      () => prisma.profile.findUnique({ where: { userId } }), { retries: 1 })

    // Typed Turn Contract, I10 (idempotency key) — Batch 4, OBSERVATION ONLY.
    //
    // V2's own text: "idempotent on `idempotency_key`... closes double-
    // grading on retry or second tab." The genuine gap this closes: the
    // user-message write above (and this whole handler) has NO idempotency
    // key — its own comment already says so ("a timeout that actually
    // committed would produce the learner's message twice"). A client retry
    // of a request whose SERVER SIDE actually completed (dropped response,
    // not a dropped connection) currently produces a second, independent
    // full turn — a second Message row, and if a probe was pending, a
    // second grade. This is the "proven cause of the observed duplicate-
    // explanation bug" LessonScreen.tsx's own retry-loop comment names.
    //
    // A REAL fix needs the key PERSISTED (a schema column with a unique
    // constraint) so it survives across the separate HTTP requests a retry
    // produces — that is a schema migration, not a safe shadow-batch
    // change, and is NOT attempted here. This is a HEURISTIC observation
    // using data already loaded (`learnSession.messages`, no new query):
    // does the RECENT history already contain the identical content from
    // this same learner within a window a genuine retry would fall inside?
    // Content-match is imperfect (a learner genuinely re-typing the same
    // short reply, e.g. "yes", twice would false-positive) — that is
    // exactly why the real fix needs a KEY, not content matching. Logged
    // only; nothing here blocks the write or changes any behaviour.
    if (!ephemeral) {
      const DUPLICATE_OBSERVATION_WINDOW_MS = 30_000
      const possibleDuplicate = learnSession.messages.find((m) =>
        m.role === MessageRole.USER
        && m.content === message
        && turnReceivedAt - new Date(m.createdAt).getTime() < DUPLICATE_OBSERVATION_WINDOW_MS,
      )
      if (possibleDuplicate) {
        console.log('[learn/chat] POSSIBLE_DUPLICATE_TURN_EVENT=' + JSON.stringify({
          idempotencyKey: idempotencyKey ?? null,
          deltaMs: turnReceivedAt - new Date(possibleDuplicate.createdAt).getTime(),
        }))
      }
    }

    // Only a real learner utterance is persisted. An ephemeral instruction is
    // still sent to the model (it is what triggers the opening) but is never
    // written to the transcript, so it can never be replayed to the learner.
    // The ASSISTANT reply is persisted either way — the teaching is real.
    //
    // The row's `id` is captured so its `lessonKey` can be stamped once
    // `studentProgress` resolves below (Promise.all, ~90 lines down) — this
    // write must stay exactly where it is (before that fetch) to avoid
    // touching the ordering every other early read/write in this handler
    // already depends on. See the stamping site for why.
    let userMessageRow: { id: string } | null = null
    if (!ephemeral) {
      // WRITE, and deliberately NOT retried: this row has no idempotency key,
      // so a timeout that actually committed would produce the learner's message
      // twice and corrupt history order. See boundedDbCall's header.
      userMessageRow = await boundedDbCall(deadline, 'chat-user-message', () => prisma.message.create({
        data: { sessionId, role: MessageRole.USER, content: message },
      }))
    }

    const snapshot = learnSession.contextSnapshot as Record<string, unknown> | null
    const memoryContext = typeof snapshot?.memoryContext === 'string' ? snapshot.memoryContext : null
    const lastSuccessfulTeachingStyle = typeof snapshot?.lastSuccessfulTeachingStyle === 'string' ? snapshot.lastSuccessfulTeachingStyle : null
    const snapshotCurrentConceptId = typeof snapshot?.currentConceptNodeId === 'string' ? snapshot.currentConceptNodeId : null
    // Wave 0 Step 4 (Blueprint Phase 3): placement verification state carried across turns
    const snapshotPlacement = (snapshot?.placementVerification && typeof snapshot.placementVerification === 'object')
      ? snapshot.placementVerification as import('@/lib/teaching/placementVerification').PlacementVerificationState
      : null
    const snapshotPendingProbe = (snapshot?.pendingPlacementProbe === 'below' || snapshot?.pendingPlacementProbe === 'at' || snapshot?.pendingPlacementProbe === 'above')
      ? snapshot.pendingPlacementProbe
      : null
    const snapshotLastPrereqGap = typeof snapshot?.lastPrerequisiteGap === 'string' ? snapshot.lastPrerequisiteGap : null
    // S1 (Runtime Redesign Mission Part 4): the turn-history ring buffer
    // feeding V-DUP-EXACT/V-DUP-NEAR/V-DUP-QUESTION/V-REC-REPEAT/V-OSCILLATE.
    // Rides the same contextSnapshot persist as every other counter here —
    // no new store, no migration.
    const { readTurnHistory: readTurnHistoryShared } = await import('@/lib/kernel/verifier/history')
    const snapshotTurnHistory = readTurnHistoryShared(snapshot?.turnHistory)
    // Session lifecycle boundary (07 §8 rule 1), computed ONCE here and reused
    // by the episode block below. The newest loaded message predates this
    // turn's user insert (see the fetch above), so the gap is genuine learner
    // inactivity. Hoisted to this point because the failure counter directly
    // below is scoped to the episode and therefore needs the same answer — two
    // separate boundary computations over one fact is the shape of bug this
    // very counter had.
    const { isNewEpisode: isNewEpisodeShared, episodeFailureCount } = await import('@/lib/teaching/sessionLifecycle')
    const lastMessageAtMs = learnSession.messages[0]?.createdAt
      ? new Date(learnSession.messages[0].createdAt).getTime()
      : null
    const episodeBoundary = isNewEpisodeShared(lastMessageAtMs, turnReceivedAt)
    // P1: failure counter driving the recovery escalation ladder
    // (buildRecoveryBlock's rungs: 1 = vary the wording, 2 = stop asking,
    // 4 = close the concept for today).
    //
    // Scoped to the EPISODE, not to the LearnSession row. A LearnSession is
    // resumed for up to 24 hours (/api/sessions), while an episode boundary is
    // a 30-minute inactivity gap — so one row spans many episodes, and this
    // counter previously accumulated across all of them with no reset anywhere
    // in the codebase. deriveEpisode() already resets the OTHER affect budget
    // (sessionEpisode.visibleFailures) at exactly this boundary, per 07 §8
    // rule 1 ("past = new session, budgets reset"); this one was left behind,
    // so the two disagreed about how many failures "this session" has had.
    //
    // The consequence was a returning learner's FIRST stumble of a fresh
    // episode being handled as their fifth: buildRecoveryBlock read 4+ and
    // emitted "AFFECT BUDGET EXHAUSTED — close this concept for today, do NOT
    // attempt another explanation", on the same turn the OPENING block was
    // telling the tutor to open with an engineered win. Recovery skipped its
    // entire ladder and exited into a close it had not earned.
    const snapshotSessionFailureCount = episodeFailureCount(snapshot?.sessionFailureCount, episodeBoundary)
    // Loop 2: narrative tracker state — hookDelivered/coreTaught/hookResolved
    const snapshotNarrativeState = (snapshot?.narrativeState && typeof snapshot.narrativeState === 'object')
      ? snapshot.narrativeState as import('@/lib/teaching/narrativeTracker').NarrativeState
      : null
    // W2-2 (ADR 09): lesson stage progress carried across turns
    const snapshotLessonStageProgress = (
      snapshot?.lessonStageProgress &&
      typeof snapshot.lessonStageProgress === 'object' &&
      typeof (snapshot.lessonStageProgress as Record<string, unknown>).conceptId === 'string'
    ) ? snapshot.lessonStageProgress as {
      conceptId: string; planSignature: string; stageIndex: number; totalStages: number
    } : null

    // ADR 15: Rendered Reality Model — read the visual-state log from
    // contextSnapshot at turn start.  Additive: empty log = today's behavior.
    const { readRRM } = await import('@/lib/teaching/renderedRealityModel')
    const snapshotRRMLog = readRRM(snapshot)

    // CUE (Conversation Understanding Engine, Milestone 1): per-turn
    // observation collector. Branch-scoped engine outputs (misconceptions,
    // visuals) are recorded here at their EXISTING call sites so the single
    // understanding call before the LLM call can read them without
    // re-running any engine or hoisting more locals. Perception only —
    // nothing downstream consumes this yet.
    const cueObservations: import('@/lib/understanding').CueObservations = {}

    // ── PHASE 1: THE AUTHORITATIVE READ OF THIS TURN ────────────────────
    //
    // The learner's message is read ONCE, here, before any consumer. Every site
    // below that used to call a detector on `message` reads this object
    // instead, so the answer can no longer depend on which line number ran
    // first.
    //
    // A HOIST, NOT A REINTERPRETATION: readTurnIntent calls the SAME detectors
    // with the SAME inputs. Where two readings disagree it RECORDS the
    // disagreement rather than resolving it — resolution is an authority change
    // and belongs to a later phase.
    //
    // DELIBERATELY UNCONDITIONAL, and this is the whole reason it sits here.
    // Placed inside any try/catch, a throw before it would leave every consumer
    // reading null — silently disabling stop, question, request and
    // visual-form detection that previously still ran at their own call sites.
    // That would have been a behaviour change hiding inside a refactor.
    //
    // P1 — LESSON-OPENING CONTEXT CORRUPTION FIX.
    //
    // `message` is not always the learner's own words: `ephemeral` (see the
    // schema field's own contract above) marks LessonScreen's internal
    // lesson-opening/resume instruction — a ~280-word, machine-authored
    // prompt-engineering template, never typed by anyone, never persisted.
    // Before this fix, every "what does the learner want" reader in this
    // handler still ran on it exactly as if it were genuine speech.
    //
    // MEASURED, reproducing the real production defect against the real
    // functions (not the model): the template's own worked example — 'Final
    // bullet always: "✓ Explain this to someone else in plain words."' —
    // starts with the word "explain", which `matchTopicRequest`'s
    // TOPIC_REQUEST_RE matches as an explicit teach-me request. Feeding the
    // template into `namedTopicUnknownTo` extracts the "topic"
    // *"someone else in plain words"*, byte-for-byte the production
    // learner-visible defect ("Could you tell me what you'd like to learn
    // about 'someone else in plain words'?") — an unresolved-topic excursion
    // opened on a fragment of the tutor's OWN stage directions.
    //
    // The fix is not a blacklist of that phrase: it is that an ephemeral
    // instruction must never be readable as learner intent AT ALL, so this is
    // where every authoritative reader is fed a message that genuinely
    // reflects "the learner said nothing this turn" — never the template.
    // `learnerAuthoredMessage` is used everywhere downstream that asks what
    // the LEARNER wants (turnIntent, the excursion/topic resolvers at their
    // own two call sites below, and the CUE's studentIntent classification);
    // the RAW `message` is still sent to the model unchanged, because
    // instructing the model IS this turn's entire purpose.
    const learnerAuthoredMessage = ephemeral ? '' : message
    const turnIntent = readTurnIntent(
      learnerAuthoredMessage,
      learnSession.messages.find((m) => m.role === MessageRole.USER)?.content ?? null,
    )
    const subjectCode = learnSession.subject.slug
    const ebEnabled = isEduBrainEnabled(subjectCode)
    const progressCode = subjectCode

    // Batch all per-request reads that are needed by multiple context blocks.
    // Sprint U: topicProgress was fetched 3× (KG synthesis, Library synthesis,
    // KG context builder) — now fetched once and shared. learningProfile +
    // subjectAnalytics fetched once instead of twice (adaptive context +
    // buildLearnerIntelligenceProfile reuses Prisma's connection pool but still
    // issues separate SQL calls without batching).
    const [curriculumLessons, studentProgress, topicProgressRowsShared, learningProfileShared, subjectAnalyticsShared] = await Promise.all([
      (prisma as any).curriculum?.findMany({ where: { subjectCode }, orderBy: { order: 'asc' } }).catch(() => []) ?? Promise.resolve([]),
      (prisma as any).studentProgress?.findUnique({ where: { userId_subjectCode: { userId, subjectCode: progressCode } } }).catch(() => null) ?? Promise.resolve(null),
      // RC-A: `orderBy` is load-bearing, not cosmetic. Without it Postgres
      // may return these rows in any order, and an UPDATE relocates a row
      // under MVCC — so the row a `.find(status === 'IN_PROGRESS')` returned
      // could change between turns, flapping the resolved concept identity
      // and resetting the whole ConversationState. Deterministic ordering
      // here plus pickCurrentTopicSlug() at every selection site closes it.
      // See src/lib/teaching/progressionIntegrity.ts and
      // src/tests/progressionStall.test.ts.
      prisma.topicProgress.findMany({
        where: { userId, subjectSlug: subjectCode },
        orderBy: [{ updatedAt: 'desc' }, { topicSlug: 'asc' }],
      }),
      prisma.learningProfile.findUnique({ where: { userId } }).catch(() => null),
      prisma.subjectAnalytics.findUnique({ where: { userId_subjectId: { userId, subjectId: learnSession.subjectId } } }).catch(() => null),
    ])

    // ── PCD-004: THE LESSON THIS SESSION IS TEACHING ──────────────────────
    //
    // Resolved ONCE, here, and used by every site below that previously read
    // `studentProgress.activeLessonSlug` directly: the user-turn lessonKey
    // stamp, both lessonCtx branches, the prompt-history scope and the
    // assistant-turn stamp. One resolution per turn means those five sites
    // cannot disagree about which lesson this turn belongs to — the property
    // lessonHistoryScope.ts already requires of the key, now extended to the
    // tier above it.
    //
    // StudentProgress is per-USER, so with two sessions open on one account
    // whichever opened a lesson LAST owned the pointer for BOTH. The session's
    // own pointer (contextSnapshot.lessonPointer, written by lesson-init)
    // outranks it; when absent — an older session, a subject with no topicSlug
    // grain, a failed pointer write — this resolves to exactly the per-user
    // value that was read before, so the fallback is byte-identical to the
    // pre-PCD-004 behaviour. See src/lib/teaching/sessionLessonPointer.ts.
    const { resolveSessionLessonSlug, clearSessionLessonPointer: clearSessionLessonPointerFn } =
      await import('@/lib/teaching/sessionLessonPointer')
    const lessonPointerHoisted = resolveSessionLessonSlug({
      sessionSnapshot: snapshot,
      activeLessonSlug: studentProgress?.activeLessonSlug ?? null,
    })
    const activeLessonSlugHoisted = lessonPointerHoisted.slug
    if (lessonPointerHoisted.source === 'session'
        && studentProgress?.activeLessonSlug
        && studentProgress.activeLessonSlug !== activeLessonSlugHoisted) {
      // The per-user pointer names a DIFFERENT lesson than this session opened
      // — i.e. another session for this account moved it. Logged because it is
      // the PCD-004 signature and, until now, was invisible.
      console.log('[lesson-pointer] ' + JSON.stringify({
        sessionId, resolved: activeLessonSlugHoisted,
        studentProgress: studentProgress.activeLessonSlug, source: lessonPointerHoisted.source,
      }))
    }

    // LESSON ISOLATION (write side) — stamps the USER turn just persisted
    // above with the same identity /api/sessions/history now filters by.
    // `studentProgress.currentLesson` is the identical source that route's
    // own resolution reads (verified: this is the same field /api/curriculum
    // returns as `progress.currentLesson`), so read and write always agree.
    //
    // AWAITED, not fire-and-forget: an un-awaited write on a serverless
    // runtime can be reclaimed the moment this invocation ends, before the
    // promise ever resolves — the exact defect the `activeLessonSlug` write
    // in lesson-init/route.ts documents and was fixed by awaiting. A failed
    // stamp still degrades to "this message has no lesson attribution"
    // rather than failing the turn — the catch is what makes that safe.
    if (userMessageRow) {
      try {
        const { lessonKeyFor } = await import('@/lib/teaching/lessonAttempt')
        const userLessonKey = lessonKeyFor({ topicSlug: activeLessonSlugHoisted, lessonOrder: studentProgress?.currentLesson ?? null })
        if (userLessonKey) {
          await prisma.message.update({
            where: { id: userMessageRow.id },
            data: { lessonKey: userLessonKey },
          })
        }
      } catch (err) {
        console.warn('[learn/chat] user message lessonKey stamp skipped:', err)
      }
    }

    let lessonCtx: LessonContext | null = null
    // Explanation Memory / Teaching Action Repository (approved exception to
    // ADR 14's implementation gate) needs the real canonical-KG concept id for
    // this turn, not just the lesson number lessonCtx carries. The KG-backed
    // branch below already computes each synthetic lesson's topicSlug (= KG
    // node slug) to resolve "current lesson" — captured here without changing
    // LessonContext's shape or any existing consumer of it.
    let resolvedConceptId: string | null = null
    // The concept's reviewed texts (2027-01-01): started as soon as the concept is known, used by the prompt and by the check pass.
    let lessonNotesPromise: Promise<string[]> | null = null

    // P0 (Explanation Memory routing fix): the canonical Knowledge Graph is
    // the source of truth for concept resolution — it must be consulted
    // FIRST, before the legacy `Curriculum` table, for any subject that has
    // one. Root cause this fixes: english (like c/cpp/python) has legacy
    // Curriculum rows from scripts/seed-curriculum.ts's original 4-subject
    // seed, so the old code order (legacy table checked first, KG only
    // consulted "if lessonCtx === null") NEVER reached KG synthesis for
    // english — resolvedConceptId stayed null on every single turn, and the
    // Explanation Memory gate below (`resolvedConceptId && ...`) was
    // permanently false regardless of how many assets were authored. c/cpp/
    // python have no canonical KG (getKnowledgeGraph returns null for them —
    // confirmed via SUBJECT_ADAPTERS/resolveNodes), so this reordering is a
    // no-op for them: they fall through to the legacy-table branch exactly
    // as before, unchanged.
    // Hoisted above the lesson synthesis below, which needs it to localize
    // unit/lesson titles. Depends only on `profile`, loaded far earlier.
    const teachingLang = (profile?.teachingLanguage ?? 'en') as 'ru' | 'en' | 'hi'

    try {
      const { getKnowledgeGraph, localizeKGModuleTitle, localizeKGNodeTitle } =
        await import('@/lib/curriculum/knowledgeGraph')
      const graph = getKnowledgeGraph(subjectCode)
      if (graph) {
        let order = 1
        // /api/curriculum already localizes module titles at its own identical
        // synthesis (see its `unitTitle: localizeKGModuleTitle(...)`), but this
        // copy did not — so the same unit rendered as "Основы химии" in the
        // curriculum panel and "Chemical Foundations" in the lesson footer,
        // from two code paths that are otherwise line-for-line equivalent.
        const syntheticLessons = graph.modules.flatMap((module, modIdx) =>
          module.nodes.map((node, nodeIdx) => ({
            subjectCode,
            unit: modIdx + 1,
            unitTitle: localizeKGModuleTitle(module.title, teachingLang),
            lesson: nodeIdx + 1,
            lessonTitle: localizeKGNodeTitle(node.slug, node.title, teachingLang),
            lessonGoal: (node as any).description ?? node.title,
            order: order++,
            topicSlug: node.slug,
          }))
        )
        if (syntheticLessons.length > 0) {
          const topicProgressRows = topicProgressRowsShared
          // OBJECTIVE 2: StudentProgress.currentLesson is the authoritative
          // owner of which lesson is open — it is what completion advances and
          // what the UI renders. The IN_PROGRESS row is a lagging cache and is
          // consulted only when the owner has no usable value. Reading the
          // cache first is why "Continue" after a completed lesson resumed an
          // older unfinished topic instead of starting the next lesson. See
          // selectCurrentLesson's header.
          // PLACEMENT ENTRY ORDER — the third reader finally joins the other two.
          //
          // THE PRODUCTION DEFECT THIS CLOSES. A brand-new advanced learner has
          // no StudentProgress row yet. /api/curriculum and getDashboardV2Data
          // both answer that state with `computeCurriculumEntryOrder(graph,
          // level)` — for physics/advanced that is order 32, "Conservative and
          // Non-Conservative Forces". THIS resolver had no such default, so
          // selectCurrentLesson fell through to its last tier, lessons[0], and
          // answered lesson 1, "SI Units and Measurement".
          //
          // Both answers were then used at once, in the same session (verified
          // in production, 2026-08-09): the client opened lesson 32 and the
          // tutor announced "Today you're starting Lesson 32 of 238 … Conservative
          // and Non-Conservative Forces", while every server-side identity —
          // lessonCtx, resolvedConceptId, convConceptId, and therefore the
          // excursion's returnToConceptId — said phys.meas.units. When the
          // learner finished a Viscosity excursion the tutor "returned" to SI
          // Units and taught it, because that is the lesson the server had been
          // holding all along. The excursion recorded its anchor faithfully; the
          // anchor it was given was the wrong lesson.
          //
          // Same helper, same condition (`only when no real row exists`) and
          // same precedence as /api/curriculum's own `progress ?? defaultProgress`
          // — this introduces no second placement rule and no second lesson
          // identity. A learner WITH a row is completely unaffected.
          let placementEntryOrder: number | null = null
          if (!studentProgress) {
            try {
              const { computeCurriculumEntryOrder } = await import('@/lib/curriculum/placement')
              const { normalizeToCanonicalLevel } = await import('@/lib/curriculum/levels')
              placementEntryOrder = computeCurriculumEntryOrder(
                graph, normalizeToCanonicalLevel(profile?.currentLevel),
              )
            } catch { placementEntryOrder = null }   // degrade to the old behaviour
          }
          const currentLesson =
            selectCurrentLesson(
              syntheticLessons,
              studentProgress?.currentLesson ?? placementEntryOrder,
              topicProgressRows,
              activeLessonSlugHoisted,
            )
            ?? syntheticLessons[0]
          const completedSlugs = new Set(
            topicProgressRows
              .filter((r) => r.status === 'COMPLETED' || r.status === 'MASTERED')
              .map((r) => r.topicSlug)
          )
          lessonCtx = {
            currentLesson: currentLesson.order,
            totalLessons: syntheticLessons.length,
            lessonTitle: currentLesson.lessonTitle,
            lessonGoal: currentLesson.lessonGoal,
            unitTitle: currentLesson.unitTitle,
            completedLessons: syntheticLessons
              .filter((l) => completedSlugs.has(l.topicSlug))
              .map((l) => l.order),
          }
          resolvedConceptId = currentLesson.topicSlug
          const notesConceptId = resolvedConceptId
          lessonNotesPromise = (async () => {
            const { loadConceptSourceTexts, loadConceptSourceTextsCached } = await import('@/lib/teaching/assets/explanationMemory')
            return loadConceptSourceTextsCached({ conceptId: notesConceptId, language: teachingLang }, () => loadConceptSourceTexts({ conceptId: notesConceptId, language: teachingLang }))
          })().catch(() => [])
        }
      }
    } catch {
      // KG synthesis is optional — never blocks the lesson
    }

    if (lessonCtx === null && curriculumLessons.length > 0) {
      const currentOrder = studentProgress?.currentLesson ?? 1
      const currentLesson = (curriculumLessons as any[]).find((l) => l.order === currentOrder) ?? curriculumLessons[0]
      lessonCtx = {
        currentLesson: currentLesson.order,
        totalLessons: curriculumLessons.length,
        lessonTitle: currentLesson.lessonTitle,
        lessonGoal: currentLesson.lessonGoal,
        unitTitle: currentLesson.unitTitle,
        completedLessons: studentProgress?.completedLessons ?? [],
      }
    }

    // For Subject Library subjects without a knowledge graph (Spanish, JavaScript, etc.)
    // synthesise lessonCtx from the subject catalog.
    if (lessonCtx === null) {
      try {
        const { findLibrarySubject } = await import('@/lib/curriculum/subjectCatalog')
        const libSubject = findLibrarySubject(subjectCode)
        if (libSubject) {
          let order = 1
          const syntheticLessons = libSubject.modules.flatMap((module, modIdx) =>
            module.nodes.map((_node, _nodeIdx) => ({
              subjectCode,
              unit: modIdx + 1,
              unitTitle: module.title,
              lessonTitle: _node.title,
              lessonGoal: _node.title,
              order: order++,
              topicSlug: _node.slug,
            }))
          )
          if (syntheticLessons.length > 0) {
            const topicProgressRows = topicProgressRowsShared
            // OBJECTIVE 2: same authoritative-owner precedence as the KG branch.
            const currentLesson =
              selectCurrentLesson(syntheticLessons, studentProgress?.currentLesson, topicProgressRows, activeLessonSlugHoisted)
              ?? syntheticLessons[0]
            const completedSlugs = new Set(
              topicProgressRows
                .filter((r) => r.status === 'COMPLETED' || r.status === 'MASTERED')
                .map((r) => r.topicSlug)
            )
            lessonCtx = {
              currentLesson: currentLesson.order,
              totalLessons: syntheticLessons.length,
              lessonTitle: currentLesson.lessonTitle,
              lessonGoal: currentLesson.lessonGoal,
              unitTitle: currentLesson.unitTitle,
              completedLessons: syntheticLessons
                .filter((l) => completedSlugs.has(l.topicSlug))
                .map((l) => l.order),
            }
          }
        }
      } catch {
        // Subject Library synthesis is optional — never blocks the lesson
      }
    }

    const profileCountry = (profile as any)?.country ?? 'global'
    // VESTIGIAL — routeAI no longer routes on country, and there is no
    // YandexGPT provider. This comment used to read "Route to YandexGPT
    // whenever EITHER signal says Russian", which stopped being true when
    // 52152a18 ("feat(ai): production AI provider layer") replaced
    // Groq/YandexGPT with Gemini + OpenRouter. The provider chain is now
    // Gemini -> OpenRouter -> Groq for EVERY language, and src/lib/ai/router.ts
    // consumes `country` in exactly one place: a console.log. No provider file
    // reads it at all.
    //
    // Kept, not deleted: it is still the correct value to log, removing it
    // would touch three call-site signatures for no behavioural gain, and if a
    // Russia-specific provider is ever reinstated this is where that decision
    // belongs. Yandex IS still used for Russian TEXT-TO-SPEECH (/api/tts,
    // gated on lang === 'ru') — that is a separate, live integration and is
    // unaffected by any of the above.
    const country = teachingLang === 'ru' ? 'ru' : profileCountry
    // Drives NOTATION RULES in buildTutorSystemPrompt (IPA/phonetic notation
    // gating) — derived only from level/grade, never from subject, so it
    // applies uniformly whether the student is doing English phonics, math,
    // or anything else.
    const contentRegister = resolveContentRegister({
      grade: profile?.grade,
      currentLevel: profile?.currentLevel,
      targetLevel: (profile as any)?.targetLevel,
    })
    let systemPrompt = buildTutorSystemPrompt(
      learnSession.subject.name,
      profile?.displayName ?? session.user.name ?? 'Student',
      profile?.selfDescription ?? 'level unknown',
      profile?.learningGoals ?? profile?.selfDescription ?? 'general learning',
      memoryContext,
      teachingLang,
      lessonCtx,
      learnSession.subject.type,
      contentRegister,
    )

    // P5: the Coach interview's learner profile. Injected immediately after
    // the base prompt so every later block (anchor, teaching contract,
    // recovery) can override it — the profile describes the learner's
    // standing preferences, which a live signal about THIS turn must always
    // outrank. Renders '' for learners who predate the interview, so existing
    // sessions are byte-for-byte unchanged.
    {
      const { buildCoachAdaptationBlock } = await import('@/lib/coach/learnerProfile')
      systemPrompt += buildCoachAdaptationBlock(profile ?? null)
    }

    // Loop 1: Topic Anchoring — inject CONCEPT ANCHOR block right after
    // the base prompt, before any other blocks. Uses the already-resolved
    // lessonCtx + resolvedConceptId from the curriculum resolution above.
    try {
      const { buildConceptAnchor, buildConceptAnchorBlock } = await import('@/lib/teaching/conceptAnchor')
      const anchor = buildConceptAnchor(
        resolvedConceptId,
        lessonCtx?.lessonTitle,
        lessonCtx?.lessonGoal,
        lessonCtx?.unitTitle,
      )
      if (anchor) systemPrompt += buildConceptAnchorBlock(anchor)
    } catch {
      // non-fatal — concept anchor is purely additive
    }

    // W2-1 (ADR 08 §4a): Library-mode concept tracking — hoisted for post-AI persist.
    let libraryConceptNodeIdHoisted: string | null = null
    // Visualization Registry Phase 2: server-authoritative visual attachment.
    // availableVisualHoisted is the registry/detectVisual match computed
    // pre-LLM; forceVisualRenderHoisted is set true only for an explicit
    // learner diagram/visualize request. When true, the post-AI block
    // attaches availableVisualHoisted to the response REGARDLESS of
    // whether the LLM emitted the VISUAL:<type> tag in its text — the
    // same server-authoritative pattern masteryGate.ts uses for lesson
    // completion. This closes the "AI describes a diagram that already
    // exists instead of rendering it" gap: the tag becomes advisory only
    // (still parsed/preferred when present), never the sole path to render.
    let availableVisualHoisted: string | null = null
    // The visuals THIS CONCEPT legally has (VisualEntry.all), or null when the
    // concept has no registry entry. Read from the same registry lookup that
    // already computes availableVisualHoisted, so there is no second source of
    // truth — it is the concept's own list, used to bound what the LLM's
    // VISUAL:<type> tag is allowed to select. See resolveResponseVisual().
    let allowedVisualsHoisted: readonly string[] | null = null
    let forceVisualRenderHoisted = false
    // Visual Resolver V2 — the single visualization authority. Computed ONCE,
    // pre-LLM, from concept identity (never from the model's own prose). When
    // present it supersedes the four legacy post-LLM pipelines entirely; the
    // legacy path remains intact and is used whenever this is null (resolver
    // disabled, or no concept in scope). See src/lib/teaching/visual/.
    let visualDecisionHoisted: import('@/lib/teaching/visual/types').VisualDecision | null = null
    // Generations this session has already spent, read from the snapshot before
    // the resolver runs and written back after it. Hoisted because the read and
    // the write sit in different blocks of this handler.
    let visualGenerationCountHoisted = 0
    // OFF-LESSON CONCEPT EXCURSION (teaching/excursion.ts). The Teaching Engine
    // owns the lifecycle; this carries its decision to the snapshot persist at
    // the end of the turn. Null when the excursion block never ran.
    let excursionDecisionHoisted: import('@/lib/teaching/excursion').ExcursionDecision | null = null
    // THE LESSON IS PAUSED. Hoisted so the response-side attribution points —
    // the state fold, the completion gate and the TopicProgress checkpoint,
    // all far below this block — read the same single answer the prompt side
    // used, instead of each re-deriving it (or, as before, not knowing at all).
    let excursionActiveHoisted = false
    // The graded question, restated last in the prompt (see the verdict block).
    let answeredQuestionReminderHoisted = ''
    // RC-C — THE LESSON-ONE DEADLOCK (2026-09-30). A spiral close reopens only
    // on a correct answer to an AUTHORED question (applySignalToEpisode), yet
    // CLOSING withheld every authored question — so in lesson one (affect
    // budget 1) a single graded miss left "quiz me" refused nine times and the
    // lesson unfinishable. True when the episode is a SPIRAL close and the
    // learner explicitly asks to be quizzed: CLOSE does not claim the turn, the
    // gate may serve one authored probe, and a correct answer takes the
    // existing reopen. An explicit close ("I'm done") stays absolute, and the
    // model's own questions stay withheld.
    let spiralCloseQuizRequestHoisted = false
    /** Title of the excursion's target concept, or null on an ordinary turn. */
    let excursionTeachingTitleHoisted: string | null = null
    let conceptPreviouslyMasteredHoisted = false
    // Library Mode duplication cleanup: this used to be set from
    // spacedRevision.ts's per-turn revision block (removed — see the
    // Library-mode teaching-strategy section below). The session OPENING's
    // review-first enforcement is fed directly by the Spaced Retrieval
    // Scheduler instead (its own local variable, computed at session
    // opening only). This stays declared, always 0 for Library Mode now,
    // only because the Kernel shadow pipeline still reads it below as an
    // observation-only field with no effect on the served response.
    let libraryDueRevisionCountHoisted = 0
    let libraryLessonPlanHoisted: import('@/lib/school/adaptive/lessonPlanner').LessonPlan | null = null
    // W2-2 (ADR 09): lesson stage progress — hoisted for post-AI tag-parse + persist.
    let lessonStageProgressHoisted: { conceptId: string; planSignature: string; stageIndex: number; totalStages: number } | null = null
    // Teaching Strategy Engine (docs/TEACHING_ENGINE_SPEC.md): surface the per-turn
    // strategy + its advisory output bias out of the school block so the post-AI
    // visual pipeline can consult them. Null on any non-school turn or failure →
    // pipeline degrades to today's behavior.
    let strategyHoisted: import('@/lib/school/adaptive/teachingStrategy').TeachingStrategyType | null = null
    let outputBiasHoisted: import('@/lib/school/adaptive/teachingOutputBias').OutputBias | null = null
    let hintBiasHoisted: import('@/lib/school/adaptive/teachingOutputBias').HintBiasKind | null = null
    // ADR 02 (docs/architecture/ADR_02_GENERAL_LEARNER_DIAGNOSTIC_LAYER.md): the
    // topicSlug the strategy-effectiveness log was actually written under this
    // turn — the current module's slug. Must match whatever was passed as
    // `chapterId` into getTeachingStrategy() below, or the staleMate feedback
    // loop silently reads back zero events forever.
    let strategyTopicSlugHoisted: string | null = null
    // Sprint W gap A: the structured [HINT] tag's extracted text, hoisted so
    // it can be attached to the JSON response once cleanText is finalized.
    let hintHoisted: string | null = null
    // P2: this turn's parsed multiple-choice question, hoisted for the same
    // reason as hintHoisted — attached to the JSON response once cleanText is
    // finalized, so the client can render tappable options.
    let mcqHoisted: import('@/lib/teaching/mcq').TutorMCQ | null = null
    // True when this turn carries the engine's own card, nothing was graded, and the model was told to write a lead-in only (unearnedVerdict.ts).
    let unearnedVerdictScopeHoisted = false
    // The MCQ the PREVIOUS turn asked, read back from the session snapshot so
    // this turn's reply can be graded against its stored correctIndex. Written
    // at the end of the turn that asks; cleared once graded, so one question is
    // never graded twice.
    let pendingMcqHoisted: import('@/lib/teaching/mcq').TutorMCQ | null = null
    /**
     * PHASE B — THE LESSON THE PENDING QUESTION BELONGS TO.
     *
     * Computed once, read at the grading site and written back at the persist
     * site, so the two can never disagree about which lesson a question was
     * asked in. Same `lessonKeyFor` shape every other lesson-identity site in
     * this route uses — no second lesson-identity scheme.
     *
     * Null in School Mode and on any turn with no resolved lesson; null on both
     * sides matches, so those turns behave exactly as they did before.
     * Assigned below, once `lessonCtx`/`resolvedConceptId` are resolved.
     */
    let lessonKeyThisTurnHoisted: string | null = null
    /** Learner's message is a bare receipt ("ok", "yes", "ready") — see readinessAtGate. */
    let isBareAckHoisted = false
    /** This turn's deterministic grade of the pending MCQ, computed once. */
    let mcqGradeHoisted: { chosenIndex: number | null; correct: boolean | null } | null = null
    // P6.6: the lesson-completion payload for this turn, when the final
    // required concept closed. Hoisted like the others so it can be attached
    // to the JSON response once cleanText is finalized.
    let lessonCompletionHoisted:
      import('@/lib/teaching/lessonCompletion').LessonCompletionPayload | null = null
    // MATH-001: the close text alone, without a kept verdict, for the graded-turn
    // assembler (which writes its own verdict line above it).
    let lessonCloseTextOnlyHoisted: string | null = null
    // P3: the session's asked-question ledger, read from contextSnapshot before
    // the prompt is built and re-persisted with this turn's questions folded in.
    let questionLedgerHoisted: import('@/lib/teaching/repetitionGuard').QuestionLedger =
      { fingerprints: [], recent: [], optionSetFingerprints: [], recentOptionSets: [] }
    // How many OUTAGE turns have happened in a row. Persisted so the degraded
    // path can escalate its wording instead of repeating one content-free
    // template forever (the observed six-identical-replies failure).
    let consecutiveOutagesHoisted = 0
    // P13: this lesson's attempt is already COMPLETED (P6.6). Read once at
    // prompt-build time and fed to the CUE, which is what lets the EXISTING
    // decision ladder rule D-0a fire — the route never decides this itself.
    let lessonCompletedHoisted = false
    // Root-cause fix (completion-lock investigation): true only when a
    // COMPLETED lesson's turn also carries genuine new intent (a real
    // question, a resolvable off-lesson concept, or an open/started
    // excursion) — computed once excursion detection has run (below),
    // fed to the CUE (mirrors lessonCompletedHoisted's wiring) so D0a can
    // yield, and consulted at the filler-detector swap so a genuine model
    // answer is never overwritten with the static reflection template.
    let lessonCompletionRespectsNewIntentHoisted = false
    let teachingHistoryHoisted: import('@/lib/teaching/teachingHistory').TeachingHistory | null = null
    let selectedStrategyHoisted: number | null = null
    let retrievalCacheHoisted: import('@/lib/teaching/retrievalCache').RetrievalCache | null = null
    let conversationDecisionHoisted: import('@/lib/teaching/conversationDecision').ConversationDecision | null = null
    // Learner-Move Interpreter, Batch 4: the reading Batch 1's own try block
    // computes (~L7121+) is a `const` scoped to THAT block, and Batch 4's
    // TURN_EVENT consumer sits far below it (~L11879) — outside the block,
    // so the raw local is not in scope there. Hoisted the same way every
    // other cross-block value in this file is (e.g. `conversationDecisionHoisted`
    // just above): declared here, assigned once inside Batch 1's try block,
    // read at the TURN_EVENT call site. Never recomputed — same reading,
    // carried forward.
    let learnerMoveStageBHoisted: import('@/lib/teaching/learnerMove').LearnerMoveReading | null = null
    // Learner-Move Interpreter, Batch 5 (design doc §8 row 5): the two
    // in-scope steering sites (AUTONOMY/NAVIGATION, ~L3200-3226) run BEFORE
    // Batch 1's own stage-A/B computation, so a Batch-4-style "compute once,
    // read later" hoist does not apply here — this is the reverse: computed
    // EARLIER than Batch 1's own site, then REUSED there via the fallback at
    // that site (`learnerMoveStageAHoisted ?? readLearnerMove(...)`), never
    // recomputed twice. See the assignment site's own comment for why this
    // is provably the same reading Batch 1 would otherwise have built.
    let learnerMoveStageAHoisted: import('@/lib/teaching/learnerMove').LearnerMoveReading | null = null
    // H6 — REMEDIATION CARD. `remediationCardText` is the deterministic turn
    // when a PROMOTED card serves; `remediationCardServedId` is the synthetic
    // id folded into the EXISTING `explanationsServed` list (no new store, no
    // new learner state) so the same card is never re-served verbatim;
    // `remediationSource` is observability only, reported honestly with three
    // values and never blended.
    let remediationCardText: string | null = null
    let remediationCardServedId: string | null = null
    let remediationSource: 'CURATED_CARD' | 'EXISTING_GROUNDING' | 'LLM_GENERATED' | null = null
    /** The approved card's text while it HOLDS this concept — see the output
     *  floor. Null on every turn a card is not holding, which is almost all. */
    let remediationHoldCardText: string | null = null
    // Option B — Teaching Sequence Executor (physics only): the runtime-
    // selected current step, persisted at end of turn so the next turn
    // resumes from it instead of restarting or improvising.
    let teachingStepUpdateHoisted: { teachingStepIndex: number; teachingStepConceptId: string } | null = null

    // Visual detection — OBSERVATION SEED ONLY (no prompt injection).
    //
    // Runtime-architecture audit (2026-07-30): this used to be the legacy
    // Sprint-BW visual path, upgraded in place to buildVisualIntelligenceBlock
    // by commit e7ae0400. That same commit ALSO added a second, registry-first
    // visual block on the conversation-state-machine path (~line 1690). Both
    // ran unconditionally on every turn, so every prompt carried two VISUAL
    // INTELLIGENCE blocks — and, after ADR 15, two RENDERED REALITY blocks.
    //
    // They disagreed on WHICH visual: this site keyword-matches on the
    // unit/lesson title only, while the conversation-state site consults the
    // Visualization Registry first (getConceptVisualType(conceptId)) and falls
    // back to this exact detectVisual() call. The later site is therefore a
    // strict superset — it can never be worse, and is concept-accurate where
    // this one guesses from a title. Two contradictory directives in one
    // prompt is the documented cause of wrong visuals, narration/render
    // desync, and hallucinated labels.
    //
    // Resolution: the conversation-state-machine site is the SINGLE OWNER of
    // visual + RENDERED REALITY prompt injection. This site keeps only its
    // cueObservations seed — the later site overwrites both fields when it
    // runs, so the seed is observable only on the degraded path where the
    // wave-0 brain try/catch aborts before reaching it.
    try {
      const { detectVisual } = await import('@/lib/school/visuals/detectVisual')
      const availableVisual = detectVisual({
        subjectSlug: subjectCode,
        chapterTitle: lessonCtx?.unitTitle ?? '',
        lessonTitle: lessonCtx?.lessonTitle,
      })
      cueObservations.availableVisual = availableVisual
      cueObservations.visualDetectionRan = true
    } catch (err) {
      console.warn('[learn/chat] library visual aids context skipped:', err)
    }

    // Append the personalized roadmap context (if one exists) so the tutor
    // never skips ahead of the learner's current level/module.
    if (profile?.currentLevel) {
      try {
        const { generateRoadmap } = await import('@/lib/curriculum/engine')
        const roadmap = generateRoadmap(subjectCode, profile.currentLevel as any, (profile as any).targetLevel ?? null)
        if (roadmap) {
          const { buildTutorRoadmapContext } = await import('@/lib/curriculum/engine')
          systemPrompt += `\n\n${buildTutorRoadmapContext(roadmap)}`
        }
      } catch (err) {
        console.warn('[learn/chat] roadmap context skipped:', err)
      }
    }

    // Append Coach placement context (recommended level + strengths/weaknesses)
    // when available, so the Tutor adapts explanations without re-deriving level.
    try {
      const goal = await prisma.learningGoal.findFirst({
        where: { coachProfile: { userId: session.user.id }, subjectId: learnSession.subjectId },
        include: { assessment: { include: { attempts: { orderBy: { createdAt: 'desc' }, take: 1 } } } },
      })
      const attempt = goal?.assessment?.attempts?.[0]
      if (goal?.recommendedLevel || attempt) {
        const lines = [`\n\nCOACH CONTEXT — use this to calibrate your explanations:`]
        if (goal?.recommendedLevel) lines.push(`- Coach-recommended starting level: ${goal.recommendedLevel.replace('_', ' ')}`)
        if (goal?.targetLevel) lines.push(`- Target level: ${goal.targetLevel.replace('_', ' ')}`)
        if (attempt?.strengths?.length) lines.push(`- Strengths from placement assessment: ${attempt.strengths.join(', ')}`)
        if (attempt?.weaknesses?.length) lines.push(`- Weak areas to reinforce gently: ${attempt.weaknesses.join(', ')}`)
        lines.push(`Adapt pacing and depth accordingly — spend more time on weak areas, move faster through strengths, and never assume knowledge beyond the recommended starting level.`)
        systemPrompt += lines.join('\n')
      }
    } catch (err) {
      console.warn('[learn/chat] coach context skipped:', err)
    }

    // Append curriculum-tree progression context (current/completed modules,
    // weak areas from module checks) for SUBJECT_LIBRARY subjects, so the
    // Tutor never teaches ahead of what's unlocked. Additive — independent
    // of the legacy lesson-based roadmap context above.
    try {
      const { findLibrarySubject } = await import('@/lib/curriculum/subjectCatalog')
      const librarySubject = findLibrarySubject(learnSession.subject.slug)
      if (librarySubject && ebEnabled) {
        const progressRows = await prisma.moduleProgress.findMany({
          where: { userId: session.user.id, subjectId: learnSession.subjectId },
        })
        if (progressRows.length > 0) {
          const bySlug = new Map(progressRows.map((p) => [p.moduleSlug, p]))
          const completed = librarySubject.modules.filter((m) => bySlug.get(m.slug)?.status === 'COMPLETED').map((m) => m.title)
          const current = librarySubject.modules.find((m) => {
            const st = bySlug.get(m.slug)?.status
            return st === 'AVAILABLE' || st === 'IN_PROGRESS'
          })
          const locked = librarySubject.modules.filter((m) => (bySlug.get(m.slug)?.status ?? 'LOCKED') === 'LOCKED').map((m) => m.title)
          const weakModules = progressRows.filter((p) => p.status === 'IN_PROGRESS' && p.bestScore != null && p.bestScore < 70)
            .map((p) => librarySubject.modules.find((m) => m.slug === p.moduleSlug)?.title)
            .filter(Boolean)

          const lines = [`\n\nCURRICULUM PROGRESSION — strict teaching boundary:`]
          if (current) lines.push(`- Current module (teach this now): "${current.title}" — topics: ${current.nodes.map((n) => n.title).join(', ')}`)
          if (completed.length) lines.push(`- Already completed (can reference, don't re-teach from scratch): ${completed.join(', ')}`)
          if (weakModules.length) lines.push(`- Struggled with on module checks (revisit gently, give extra examples): ${weakModules.join(', ')}`)
          if (locked.length) lines.push(`- NOT YET UNLOCKED (do not teach these topics yet, even if asked — gently redirect to the current module): ${locked.join(', ')}`)
          lines.push(`Stay strictly within the current module's scope unless the student is reviewing a completed module.`)
          systemPrompt += lines.join('\n')
        }
      }
    } catch (err) {
      console.warn('[learn/chat] curriculum progression context skipped:', err)
    }

    // Misconception alert for SUBJECT_LIBRARY subjects — the same Sprint-CS
    // engine the school flow uses (line ~388), here scoped to the library
    // subject's own lesson slugs (its MistakeRecord topicSlugs) instead of KG
    // node ids. Purely additive context; reuses the existing taxonomy + engine
    // with no schema or engine change, and never blocks a lesson.
    if (ebEnabled) {
      try {
        const { findLibrarySubject } = await import('@/lib/curriculum/subjectCatalog')
        const libSubject = findLibrarySubject(subjectCode)
        if (libSubject) {
          const lessonSlugs = libSubject.modules.flatMap((m) => m.nodes.map((n) => n.slug))
          const { detectMisconceptions, buildMisconceptionBlock, buildRemediationStrategy, isRemediationWarranted } = await import('@/lib/school/adaptive/misconceptionEngine')
          const misconceptions = await detectMisconceptions(userId, subjectCode, lessonSlugs, '')
          // Observation is unconditional — the CUE must still SEE the learner's
          // misconception history every turn, and the Decision Engine reads it
          // from here. Only the PROMPT INJECTION below is gated.
          cueObservations.misconceptions = misconceptions

          // REMEDIATION IS A RESPONSE TO EVIDENCE, NOT A LESSON STAGE.
          //
          // detectMisconceptions() looks back 30 DAYS across EVERY concept in
          // the subject and knows nothing about this turn. So once a learner had
          // made any mistake anywhere in the subject, this block — plus an
          // explicit "run this remediation" strategy for a HIGH-confidence
          // entry — was appended to the system prompt on EVERY turn for the
          // rest of the session, no matter how the learner was actually doing.
          //
          // Production: the learner answered "Oxygen" correctly and was
          // immediately given a large misconception lecture; answered "2 : 1"
          // correctly and was immediately given another scripted block. The
          // TURN DIRECTIVE had decided a single next move, and this block sat
          // above it ordering a second, contradictory action.
          //
          // The gate uses evidence the route has already computed at this
          // point, and the SAME repeated-failure threshold the runtime already
          // uses elsewhere for worked-example-first and FOUNDATION_REBUILD
          // (sessionFailureCount >= 2). Nothing new is introduced and no
          // threshold is invented.
          const lastSignalForRemediation = (snapshot?.lastSignal && typeof snapshot.lastSignal === 'object')
            ? snapshot.lastSignal as { correctness?: boolean; confusion?: boolean }
            : null
          const remediationWarranted = isRemediationWarranted({
            lastSignalCorrect: lastSignalForRemediation?.correctness ?? null,
            lastSignalConfusion: lastSignalForRemediation?.confusion ?? null,
            sessionFailureCount: snapshotSessionFailureCount,
          })

          const block = remediationWarranted ? buildMisconceptionBlock(misconceptions) : null
          if (block) {
            systemPrompt += block
            const topHighConfidence = misconceptions.find((m) => m.confidence === 'HIGH')
            if (topHighConfidence) systemPrompt += buildRemediationStrategy(topHighConfidence)
          }
        }
      } catch {
        // non-fatal — misconception context is purely additive
      }
    }

    // ADR 02 (docs/architecture/ADR_02_GENERAL_LEARNER_DIAGNOSTIC_LAYER.md):
    // unified teaching strategy for SUBJECT_LIBRARY subjects. getTeachingStrategy()
    // synthesizes mastery, misconception confidence, concept transfer, confidence
    // calibration, momentum, and strategy-effectiveness (staleMate) into one of 7
    // strategies. Its board/grade params are accepted but verified unused by every
    // signal it reads (see the ADR's evidence table), so '' / 0 placeholders are
    // safe. The current module's slug stands in for chapterId and its node slugs
    // for kgNodeIds — the same substitution the misconception block above uses.
    // Also sets strategyHoisted/outputBiasHoisted/hintBiasHoisted so the existing
    // post-AI visual-suppression and [HINT] tag pipeline activates for
    // general learners too, not just the prompt text.
    if (ebEnabled) {
      try {
        const { findLibrarySubject } = await import('@/lib/curriculum/subjectCatalog')
        const libSubject = findLibrarySubject(subjectCode)
        if (libSubject) {
          const progressRows = await prisma.moduleProgress.findMany({
            where: { userId: session.user.id, subjectId: learnSession.subjectId },
          })
          const bySlug = new Map(progressRows.map((p) => [p.moduleSlug, p]))
          const currentModule = libSubject.modules.find((m) => {
            const st = bySlug.get(m.slug)?.status
            return st === 'AVAILABLE' || st === 'IN_PROGRESS'
          }) ?? libSubject.modules[0]

          if (currentModule) {
            const moduleNodeSlugs = currentModule.nodes.map((n) => n.slug)
            const { getTeachingStrategy, buildTeachingStrategyBlock } = await import('@/lib/school/adaptive/teachingStrategy')
            // Phase B (2026-07-14): beginner evidence from data already in hand
            // (plus one cheap count) so an unknown/struggling learner defaults to
            // FOUNDATION_REBUILD instead of APPLICATION_FOCUS. Every field
            // degrades to a no-signal value on error — never blocks the turn.
            const recoveryMistakeCount = await prisma.mistakeRecord.count({
              where: {
                userId, subjectSlug: subjectCode, category: 'recovery_signal',
                createdAt: { gte: new Date(Date.now() - 7 * 86400000) },
              },
            }).catch(() => 0)
            const snapLastSignal = (snapshot?.lastSignal && typeof snapshot.lastSignal === 'object')
              ? snapshot.lastSignal as { correctness?: boolean }
              : null
            const teachingStrategy = await getTeachingStrategy(
              userId, '', 0, subjectCode, currentModule.slug, moduleNodeSlugs,
              {
                profileLevel: profile?.currentLevel ?? null,
                sessionFailureCount: snapshotSessionFailureCount,
                recoveryMistakeCount,
                lastSignalIncorrect: snapLastSignal?.correctness === false,
                hasPrerequisiteGap: snapshotLastPrereqGap !== null,
              },
            )
            // MILESTONE 6 SUPPRESSION — this block was missed.
            //
            // dispatcher.ts's contract: when the Brain runtime is ON, the
            // Brain's execution block is the prompt's SINGLE decision
            // authority, and "the legacy decision blocks ... are suppressed at
            // their injection sites. Their engines keep RUNNING ... they just
            // no longer speak with decision authority in the prompt."
            //
            // It was applied to three sites (TEACHING ENGINE DECISION, the
            // LAST-ANSWER READ overlay, buildActionProcedureBlock) and to
            // buildTeachingActionBlock. It was never applied here — and of
            // those, buildTeachingActionBlock and buildLessonPlanBlock are now
            // stubs returning '', so ACTIVE TEACHING STRATEGY is the last LIVE
            // block that speaks with decision authority alongside the TURN
            // DIRECTIVE.
            //
            // What it emits is a second, competing pedagogical objective:
            //   "Action directive: <STRATEGY_ACTION_DIRECTIVE[type]>"
            // whose values are literally teaching actions, independent of the
            // TURN DIRECTIVE's nextMove —
            //   FOUNDATION_REBUILD    'Lead with a worked example before theory.'
            //   ACCELERATED_GROWTH    'Challenge with a harder variant after explaining.'  (TWO actions)
            //   APPLICATION_FOCUS     'End this response with the inline practice question...'
            //   CONFIDENCE_CORRECTION 'Open with a real-world analogy first.'
            // plus a plural "Instructions for this session:" list and
            // "Apply this strategy throughout the session", which makes it
            // persist on EVERY turn regardless of what the turn directive
            // decided. That is how EXPLANATION + WORKED EXAMPLE + ASSESSMENT
            // survive into one response.
            //
            // The strategy ENGINE is untouched: teachingStrategy is still
            // computed and strategyHoisted / outputBias / hintBias below still
            // consume it, exactly as the Milestone 6 contract requires. Only
            // its prompt VOICE is suppressed, and only when the Brain owns
            // decisions (flag off ⇒ byte-identical to before).
            const { legacyDecisionBlocksSuppressed: _legacySuppressed } =
              await import('@/lib/understanding/dispatcher')
            if (!_legacySuppressed()) {
              systemPrompt += buildTeachingStrategyBlock(teachingStrategy)
            }

            const { deriveOutputBias, deriveHintBias } = await import('@/lib/school/adaptive/teachingOutputBias')
            strategyHoisted = teachingStrategy.type
            strategyTopicSlugHoisted = currentModule.slug
            outputBiasHoisted = deriveOutputBias(teachingStrategy.type)
            hintBiasHoisted = deriveHintBias(teachingStrategy.type)
            if (hintBiasHoisted === 'PREFERRED') {
              systemPrompt += `\n\nHINT TAG: If the student seems stuck or has gotten this same question wrong 2 or more times in this conversation, do NOT give away the full answer. Instead, end your response with a single short, specific hint wrapped exactly like this on its own line: [HINT]your hint text here[/HINT]\nHINT POLICY: a hint must reveal the MISSING CONCEPT, never the next calculation step, and must always be EASIER than the problem itself. Good: "Before measuring the shortcut, picture walking along the two sides of the street corner." Bad: "Use Pythagoras" / "Find the square root". If the student is missing the underlying concept, or cannot do the calculation the hint would require, do not hint at all — teach that missing piece plainly in your response and omit the tag.`
            } else if (hintBiasHoisted === 'SUPPRESSED') {
              systemPrompt += `\n\nDo not use a [HINT] tag this turn — explain directly and clearly instead, per this strategy's directive.`
            }

            // Library Mode duplication cleanup: spacedRevision.ts's
            // getDueRevisions/buildRevisionBlock used to inject its own
            // "DUE FOR REVIEW" block here on every Library turn, which
            // could co-fire with sessionLifecycle.ts's session-opening
            // due-review instruction (fed by the Spaced Retrieval
            // Scheduler) and produce contradictory prompts on the same
            // turn (one instructs "Can you tell me what you remember
            // about [concept]?", the other explicitly forbids that exact
            // phrasing). Removed — the Spaced Retrieval Scheduler
            // (spacedRetrievalScheduler.ts, wired at session opening
            // below) is now the ONLY review system for Library Mode.
            // School Mode's own spacedRevision.ts call sites (chapter-level
            // getDueRevisions + advanceRevision) are untouched and remain
            // fully intact — this removal is scoped to Library Mode only.
            // libraryDueRevisionCountHoisted therefore stays at its default
            // (0) for Library Mode turns; it is still read by the Kernel
            // shadow pipeline below (observation-only, no effect on the
            // served response) and left in place rather than threading a
            // second variable through for a non-serving consumer.

            // W2-1 (ADR 08 §4a): seed conceptId for Library mode — canonical KG entry concept if
            // no snapshot yet. Resolves moduleSlug → KG domain → cross-domain entry concept ID
            // so the Teaching Engine gate (snapshotCurrentConceptId → getConceptNode) can fire.
            // Wave 0 Step 5 (Blueprint Phase 5): DEFAULTS ON — decide() now
            // fires for Library mode; set ENABLE_LIBRARY_CONCEPT_TRACKING=0 to revert.
            if (process.env.ENABLE_LIBRARY_CONCEPT_TRACKING !== '0') {
              const { resolveLibraryEntryConceptId } = await import('@/lib/curriculum/libraryConceptResolver')
              // OBJECTIVE 2 — the second owner, and the one that made a
              // COMPLETED lesson keep teaching.
              //
              // This was snapshot-FIRST and re-seeded from itself, so once
              // written the pointer could never follow a lesson transition. On
              // completion, /api/curriculum/progress advances
              // StudentProgress.currentLesson but does NOT touch this pointer —
              // its reset lives inside the `!mastered && isNewCompletion` (skip)
              // branch only. That endpoint's own comment states the mechanism:
              // "that pointer always wins when a Library turn resolves its
              // active concept ... so the next chat message kept teaching the
              // same unmastered concept". The skip path was given a clear-site;
              // genuine completion never was.
              //
              // Making the pointer DERIVED from the resolved lesson fixes every
              // transition at once — complete, skip, forward nav, backward nav
              // all move StudentProgress.currentLesson — instead of adding a
              // clear-site per path. resolvedConceptId is null for subjects
              // with no canonical KG (Spanish, JavaScript, …), so those keep
              // exactly the previous snapshot-first order.
              libraryConceptNodeIdHoisted = resolvedConceptId
                ?? snapshotCurrentConceptId
                ?? resolveLibraryEntryConceptId(subjectCode, currentModule.slug)
                ?? null
            }
          }
        }
      } catch (err) {
        console.warn('[learn/chat] library teaching strategy context skipped:', err)
      }
    }

    // ADR 02 follow-up #1 (docs/architecture/ADR_02_GENERAL_LEARNER_DIAGNOSTIC_LAYER.md
    // §7): lesson plan for SUBJECT_LIBRARY subjects. buildLessonPlan() only reads
    // `.id`/`.title` off each KnowledgeNode (confirmed by reading its full body —
    // it never touches `.domain`/`.description`/`.estimated_hours`), so a
    // CurriculumNode (`slug`, `title`, optional `difficulty`/`prerequisites`) maps
    // onto it with a trivial field rename — no real KnowledgeNode[] shape work
    // needed for this function specifically. `detectPrerequisiteGap()` in the same
    // follow-up item was investigated and NOT wired here: it resolves prerequisite
    // ids through a module-scope-global `KG_BY_ID = new Map(ALL_KG_NODES...)`
    // (prerequisiteRecovery.ts:40), which only contains canonical school KG node
    // ids. Library prerequisite slugs live in a different namespace, so every
    // lookup would silently miss and the function would always return null — not
    // a crash, but a permanently-dead block. Fixing that needs a signature change
    // (accepting a caller-supplied node map) that risks the school path's existing
    // cross-chapter prerequisite lookups, so it's deferred rather than rushed.
    //
    // chapterId/kgNodeIds substitution mirrors the teaching-strategy block above
    // (current module slug, its node slugs). topicProgress reads already work
    // (topicSlug is written identically for school and Library elsewhere in this
    // route — see the conversational-checkpoint TopicProgress upsert above).
    // learningCheckpoint reads always return empty for Library turns (that table's
    // `board`/`grade` columns are required and, with School Mode removed,
    // nothing ever writes them anymore), and practiceSession reads return
    // empty too (the generic /api/practice/submit route never sets
    // `chapterId`) — both degrade to safe defaults (recommendedCheckpoint/
    // recommendedPractice fall back to true) rather than breaking, the same
    // kind of partial-signal tradeoff ADR 02 already accepted for spaced
    // revision. Snapshot persistence of currentConceptNodeId is intentionally
    // NOT extended here — kept to the single prompt-injection block,
    // consistent with ADR 02 §3's "smaller surface area for a first
    // increment" rationale.
    if (ebEnabled) {
      try {
        const { findLibrarySubject } = await import('@/lib/curriculum/subjectCatalog')
        const libSubject = findLibrarySubject(subjectCode)
        if (libSubject) {
          const progressRows = await prisma.moduleProgress.findMany({
            where: { userId: session.user.id, subjectId: learnSession.subjectId },
          })
          const bySlug = new Map(progressRows.map((p) => [p.moduleSlug, p]))
          const currentModule = libSubject.modules.find((m) => {
            const st = bySlug.get(m.slug)?.status
            return st === 'AVAILABLE' || st === 'IN_PROGRESS'
          }) ?? libSubject.modules[0]

          if (currentModule) {
            const { resolveLibraryDomainNodes } = await import('@/lib/curriculum/libraryConceptResolver')
            const kgDomainNodes = resolveLibraryDomainNodes(subjectCode, currentModule.slug)
            const planNodes = kgDomainNodes ?? currentModule.nodes.map((n) => ({
              id: n.slug,
              domain: subjectCode,
              title: n.title,
              description: '',
              difficulty: n.difficulty ?? 'developing',
              prerequisites: n.prerequisites ?? [],
            }))
            const { buildLessonPlan, buildLessonPlanBlock } = await import('@/lib/school/adaptive/lessonPlanner')
            const plan = await buildLessonPlan(userId, subjectCode, currentModule.slug, currentModule.title, planNodes)
            const planBlock = buildLessonPlanBlock(plan)
            if (planBlock) systemPrompt += planBlock
            // W2-1 (ADR 08 §4a): hoist for post-AI persist.
            // Wave 0 Step 5: defaults on (see the tracking gate above).
            if (process.env.ENABLE_LIBRARY_CONCEPT_TRACKING !== '0') {
              libraryLessonPlanHoisted = plan
            }
          }
        }
      } catch (err) {
        console.warn('[learn/chat] library lesson plan context skipped:', err)
      }
    }

    // WEAK-TOPIC / SPACED-REPETITION ADVISORY SUPPRESSION.
    //
    // THE DEFECT THIS CLOSES. Four blocks below (ADAPTIVE TUTOR CONTEXT's
    // "Give extra reinforcement on", MASTERY & SPACED REPETITION's "Weak
    // concepts"/"OVERDUE for review", and KNOWLEDGE GAPS' "Weave in targeted
    // reinforcement") are pure advisory prose, computed from the learner's
    // HISTORICAL mastery data and appended to every single turn regardless of
    // what the turn is actually about. Each carries only a soft qualifier
    // ("where natural", "if a natural opening arises") — nothing enforces it,
    // and nothing suppresses it once the learner objects, because it is
    // recomputed fresh from the same DB rows on every subsequent turn.
    //
    // MEASURED (real-account student-experience study, 2026-09-06): a
    // Projectile Motion lesson and a Covalent Bonding lesson each derailed
    // for several consecutive turns into an unrelated historical weak topic
    // (Electric Field and Field Lines; Electron Affinity) the instant the
    // learner expressed confusion — and continued even after an explicit
    // "go back to the ball lesson" / "why change topic again, can we finish
    // bonding lesson please". The advisory line has no relationship to the
    // arbitration ladder (RECOVERY > LEARNER_REQUEST > CLOSE > COMPLETE >
    // TEACH) that governs every other competing instruction in this prompt,
    // so a distress signal or an explicit correction — which should preempt
    // everything — left it standing, and a weaker model followed "weave in
    // reinforcement" far more literally than "where natural" intended.
    //
    // THE FIX reuses three existing, already-tested, pure signals — no new
    // detector, no new persisted state: a distress/confusion signal this turn
    // (`turnIntent.failureState` — the SAME authoritative, once-per-turn read
    // every other consumer uses; see turnIntentAuthority.test.ts, which pins
    // that detectFailureState is never called a second time on the raw
    // message) or an explicit request to return/correct course (excursion.ts's
    // own isReturnRequest/isExplicitCorrection, not part of that authority
    // boundary) means this is exactly the moment an unrelated reinforcement
    // aside must not compete for the turn. An already-active excursion is
    // included for the same reason — a detour is not the place to open a
    // second, unrelated one. The feature itself is untouched: on an ordinary,
    // calm, on-topic turn it still fires exactly as before.
    const weakTopicAdvisorySuppressed = await (async () => {
      try {
        if (turnIntent.failureState !== null) return true
        // ENG-D09 (2026-09-12): THE LADDER RUNG THIS GUARD MISSED.
        //
        // The argument above is that the advisory "has no relationship to the
        // arbitration ladder (RECOVERY > LEARNER_REQUEST > CLOSE > COMPLETE >
        // TEACH)". LEARNER_REQUEST is IN that ladder and outranks TEACH, and
        // this guard consulted RECOVERY (`failureState`) but not it.
        //
        // MEASURED 2026-09-12 against the real `readTurnIntent`, reproducing
        // the Group 5 episode of ENGLISH_TOPIC_DRIFT_FINDING.md
        // (`eng.grammar.complex-sentences`, session cmtwim0wn0001l70421o06r1v,
        // T4-T6): the learner typed "please explain it another way" — about
        // the lesson's OWN topic — and every one of this guard's four terms
        // read false (`failureState` null, `isReturnRequest` false,
        // `isExplicitCorrection` false, no excursion), while
        // `learnerRequest` read 'explain_differently'. So the advisory stood,
        // and the tutor spent two full turns teaching the pronoun "they" —
        // recognizable, already-taught content for a DIFFERENT concept
        // (`eng.grammar.pronouns`), i.e. exactly what a weak-topic
        // reinforcement aside pulls in. That episode is NOT the
        // excursion/topic-misdetection class the same finding records for
        // `eng.phonics.digraphs`; the two were investigated independently and
        // have different causes and different fixes.
        //
        // A learner asking for a different explanation, a diagram, or an
        // example is asking about THE TOPIC IN FRONT OF THEM. That is the
        // single worst moment to weave in an unrelated historical weak topic,
        // for the same reason distress was: the request is what owns the turn.
        // Same authoritative once-per-turn intent read as the line above — no
        // new detector, no new persisted state, and an ordinary calm on-topic
        // turn still fires the advisory exactly as before.
        if (turnIntent.learnerRequest !== null) return true
        const { isReturnRequest, isExplicitCorrection } = await import('@/lib/teaching/visual/session')
        if (isReturnRequest(message) || isExplicitCorrection(message)) return true
        const { parseExcursionState } = await import('@/lib/teaching/excursion')
        const excursionState = parseExcursionState(
          (learnSession.contextSnapshot as Record<string, unknown> | null)?.excursion,
        )
        return excursionState.active
      } catch {
        // Absent is the safe outcome: on any failure, behave exactly as
        // before this guard existed (the advisory may fire).
        return false
      }
    })()

    // Append Adaptive Tutor context — preferences + recent performance trend,
    // so the Tutor adjusts pacing/depth/examples per learner instead of
    // teaching everyone the same way. Additive — independent of other context blocks.
    try {
      const learningProfile = learningProfileShared
      const subjectAnalytics = subjectAnalyticsShared
      if (learningProfile || subjectAnalytics) {
        const lines = [`\n\nADAPTIVE TUTOR CONTEXT — calibrate your teaching style:`]
        if (learningProfile) {
          lines.push(`- Preferred learning style: ${learningProfile.preferredLearningStyle.toLowerCase()} (lean into ${learningProfile.preferredLearningStyle === 'VISUAL' ? 'diagrams/visual analogies' : learningProfile.preferredLearningStyle === 'PRACTICAL' ? 'hands-on examples and exercises' : learningProfile.preferredLearningStyle === 'THEORETICAL' ? 'concepts and underlying principles' : 'a mix of theory and practice'})`)
          lines.push(`- Preferred lesson length: ${learningProfile.preferredLessonLength.toLowerCase()}; pace: ${learningProfile.learningPace.toLowerCase()}; difficulty preference: ${learningProfile.preferredDifficulty.toLowerCase()}`)
          lines.push(`- Self-reported confidence: ${learningProfile.confidenceLevel}/100`)
        }
        if (subjectAnalytics) {
          if (subjectAnalytics.trend === 'DECLINING') lines.push(`- Recent trend: struggling lately — slow down, simplify, add more worked examples and check understanding often.`)
          else if (subjectAnalytics.trend === 'IMPROVING') lines.push(`- Recent trend: excelling lately — move faster, increase depth/challenge, introduce more advanced angles.`)
          if (subjectAnalytics.weakTopics.length && !weakTopicAdvisorySuppressed) lines.push(`- Give extra reinforcement on: ${subjectAnalytics.weakTopics.join(', ')}`)
          if (subjectAnalytics.strongTopics.length) lines.push(`- Can move quickly through (already solid): ${subjectAnalytics.strongTopics.join(', ')}`)
        }
        lines.push(`Adapt explanations, pacing, and example density to this learner — never use a one-size-fits-all approach.`)
        systemPrompt += lines.join('\n')
      }
    } catch (err) {
      console.warn('[learn/chat] adaptive tutor context skipped:', err)
    }

    // Sprint EI-6: Adaptive Teaching Plan — let Tutor Max SEE the Sprint 5
    // TeachingPlan for the current topic and adapt its teaching STYLE only.
    // Additive, own try/catch, never blocks. Teaching style only — content
    // stays curriculum-controlled (the block carries an explicit guard line).
    try {
      const currentTopicSlug = pickCurrentTopicSlug(topicProgressRowsShared)
      if (currentTopicSlug) {
        const { getTutorTeachingContext, buildTutorTeachingContextBlock } = await import('@/lib/intelligence/tutorTeachingContext')
        // One read per distinct query for the whole chain (egress, 2026-09-27:
        // it re-read topic_progress six times per turn) — see requestMemo.ts.
        const { withRequestMemo } = await import('@/lib/db/requestMemo')
        const teachingContext = await withRequestMemo(() => getTutorTeachingContext(userId, subjectCode, currentTopicSlug))
        systemPrompt += buildTutorTeachingContextBlock(teachingContext)
      }
    } catch (err) {
      console.warn('[learn/chat] adaptive teaching plan context skipped:', err)
    }

    // Mastery + Spaced Repetition context (Sprint C, Part 8): the Tutor should
    // know weak concepts, upcoming reviews, project history, and mastery
    // scores, and adjust explanations accordingly. Additive, own try/catch —
    // never blocks the lesson if any of this is unavailable.
    try {
      const sevenDaysOut = new Date()
      sevenDaysOut.setDate(sevenDaysOut.getDate() + 7)

      const [weakMetrics, dueReviews, recentSubmissions] = await Promise.all([
        prisma.retentionMetric.findMany({
          where: { userId, subjectId: learnSession.subjectId, masteryScore: { lt: 70 } },
          orderBy: { masteryScore: 'asc' },
          take: 5,
        }),
        prisma.reviewSchedule.findMany({
          where: { userId, subjectId: learnSession.subjectId, nextReviewAt: { lte: sevenDaysOut } },
          orderBy: { nextReviewAt: 'asc' },
          take: 5,
        }),
        prisma.projectSubmission.findMany({
          where: { userId, project: { subjectId: learnSession.subjectId } },
          include: { project: true },
          orderBy: { updatedAt: 'desc' },
          take: 3,
        }),
      ])

      if (weakMetrics.length || dueReviews.length || recentSubmissions.length) {
        const lines = [`\n\nMASTERY & SPACED REPETITION CONTEXT — use this to target your teaching:`]
        if (weakMetrics.length && !weakTopicAdvisorySuppressed) {
          lines.push(`- Weak concepts (mastery score in parentheses, out of 100): ${weakMetrics.map((m) => `${m.topic} (${m.masteryScore})`).join(', ')}. Weave in extra reinforcement and check understanding before moving on.`)
        }
        if (dueReviews.length) {
          const now = new Date()
          const overdueTopics = dueReviews.filter((r) => r.nextReviewAt < now).map((r) => r.topic)
          const upcomingTopics = dueReviews.filter((r) => r.nextReviewAt >= now).map((r) => r.topic)
          if (overdueTopics.length && !weakTopicAdvisorySuppressed) lines.push(`- OVERDUE for review: ${overdueTopics.join(', ')}. If a natural opening arises, briefly revisit one of these before introducing new material.`)
          if (upcomingTopics.length) lines.push(`- Coming up for review soon: ${upcomingTopics.join(', ')}.`)
        }
        if (recentSubmissions.length) {
          lines.push(`- Recent project history: ${recentSubmissions.map((s) => `"${s.project.title}" — ${s.status.toLowerCase()}${s.score != null ? ` (score ${s.score}/100)` : ''}`).join('; ')}. Reference these when relevant to ground new concepts in work the student has already done.`)
        }
        lines.push(`Adjust explanation depth and examples toward the learner's weak spots and overdue reviews — don't just repeat what they already know well.`)
        systemPrompt += lines.join('\n')
      }
    } catch (err) {
      console.warn('[learn/chat] mastery/spaced-repetition context skipped:', err)
    }

    // Knowledge Graph context — prerequisites, available topics, mastery gaps,
    // and WHY the tutor is recommending the current topic (Part 7 of Sprint K.5).
    // Additive — independent try/catch, never blocks the lesson.
    try {
      const { getKnowledgeGraph, buildKnowledgeGraphContext, getAvailableNodes, getDirectUnlocks, getAllNodes } = await import('@/lib/curriculum/knowledgeGraph')
      const graph = getKnowledgeGraph(subjectCode)
      if (graph) {
        const topicProgressRows = topicProgressRowsShared
        const completedSlugs = topicProgressRows
          .filter((r) => r.status === 'COMPLETED' || r.status === 'MASTERED' || r.status === 'REVISION')
          .map((r) => r.topicSlug)
        const completedSet = new Set(completedSlugs)
        // A.7: check if the current concept was previously mastered
        const currentConceptForMastery = libraryConceptNodeIdHoisted ?? snapshotCurrentConceptId ?? resolvedConceptId ?? null
        if (currentConceptForMastery && completedSet.has(currentConceptForMastery)) {
          conceptPreviouslyMasteredHoisted = true
        }

        // ?? undefined: this consumer's signature is `string | undefined`,
        // matching the `?.topicSlug` it previously received.
        const inProgressSlug = pickCurrentTopicSlug(topicProgressRows) ?? undefined
        const kgContext = buildKnowledgeGraphContext(subjectCode, completedSlugs, inProgressSlug)
        if (kgContext) systemPrompt += `\n\n${kgContext}`

        // WHY THIS TOPIC: tell the tutor what the current/next topic unlocks so it
        // can explain to the learner why mastering this topic matters.
        const allNodes = getAllNodes(graph)
        const currentTopicNode = inProgressSlug ? allNodes.find((n) => n.slug === inProgressSlug) : null
        if (currentTopicNode) {
          // Explicit warning when the learner is on a topic whose prerequisites
          // they haven't completed — the tutor must backfill, not assume.
          const unmetPrereqs = currentTopicNode.prerequisites.filter((p) => !completedSet.has(p))
          if (unmetPrereqs.length > 0) {
            const unmetTitles = unmetPrereqs.map((p) => allNodes.find((n) => n.slug === p)?.title ?? p)
            systemPrompt += `\n\nPREREQUISITES NOT MET: The learner has NOT completed the prerequisites for "${currentTopicNode.title}": ${unmetTitles.join(', ')}. Do NOT assume this knowledge. Briefly probe what they already know, fill the most critical gaps inline as you teach, and keep explanations self-contained.`
          }
          const unlocks = getDirectUnlocks(graph, currentTopicNode.slug)
          if (unlocks.length > 0) {
            systemPrompt += `\n\nWHY THIS TOPIC MATTERS: Mastering "${currentTopicNode.title}" unlocks: ${unlocks.map((n) => n.title).join(', ')}. When it's natural, briefly explain to the learner why this topic is a prerequisite for their next goals — make the learning journey feel purposeful, not arbitrary.`
          }
        } else {
          // No in-progress: recommend next available
          const available = getAvailableNodes(graph, completedSet)
          const nextNode = available[0]
          if (nextNode) {
            const unlocks = getDirectUnlocks(graph, nextNode.slug)
            if (unlocks.length > 0) {
              systemPrompt += `\n\nNEXT RECOMMENDED TOPIC: "${nextNode.title}" (${nextNode.estimatedHours}h). Mastering it unlocks: ${unlocks.map((n) => n.title).join(', ')}. Guide the learner toward this topic once the current discussion concludes.`
            }
          }
        }

        // Knowledge gaps: completed but mastery below 70%
        const weakTopics = topicProgressRows.filter(
          (r) => (r.status === 'COMPLETED' || r.status === 'MASTERED') && r.masteryPct > 0 && r.masteryPct < 70
        )
        if (weakTopics.length > 0 && !weakTopicAdvisorySuppressed) {
          systemPrompt += `\n\nKNOWLEDGE GAPS — completed with mastery < 70%: ${weakTopics.map((r) => `${r.topicSlug} (${r.masteryPct}%)`).join(', ')}. Weave in targeted reinforcement for these topics where natural.`
        }

        // Assessment protocol — subject-aware, with deterministic validation instructions
        // for STEM and programming subjects.
        // Assessment gate (2026-07-14 teaching-quality Phase A.4): a formal
        // 3-question exam is examiner behaviour, not teaching — never offer it
        // to a beginner, or to anyone already struggling this session
        // (sessionFailureCount, P1). The protocol text is REPLACED (not merely
        // omitted) so an explicit "test me" from a struggling learner gets a
        // teaching-shaped answer instead of an improvised exam.
        const assessmentSuppressed =
          profile?.currentLevel === 'beginner' || snapshotSessionFailureCount >= 2
        if (assessmentSuppressed) {
          systemPrompt += `\n\nASSESSMENT GATE: Do NOT run a formal multi-question assessment in this session, even if the learner asks to be tested. This learner needs teaching first. If they ask to be assessed, weave ONE Stage 1–2 question (observation or recognition — see the QUESTION STAGE POLICY) into your teaching, react warmly to whatever they answer, and continue teaching. Never emit an [ASSESSMENT_RESULT ...] tag this session.`
        } else try {
          const { getAssessmentRequirement } = await import('@/lib/assessment/subjectValidator')
          const req = getAssessmentRequirement(subjectCode)
          const deterministicExtra = [
            req.mathAnswerInstruction,
            req.codeOutputInstruction,
          ].filter(Boolean).join('\n')

          systemPrompt += `\n\nASSESSMENT PROTOCOL — follow this EXACTLY when the learner asks to be assessed (phrases like "assess me", "test me", "оцени моё понимание", "परीक्षण करो"):
Question focus for this subject: ${req.questionFocus.join('; ')}.
Validation approach: ${req.deterministicNote}
${deterministicExtra ? deterministicExtra + '\n' : ''}Steps:
1. Acknowledge, then ask ONE question at a time.
2. Wait for the learner's answer before the next question.
3. Ask exactly 3 questions: (1) factual/numeric recall, (2) application/reasoning, (3) explanation in own words.
4. After question 3 is answered, give brief feedback per answer, then END your response (last line) with:
[ASSESSMENT_RESULT correctness=XX reasoning=XX confidence=XX]
Where: correctness (0-100) = factual/numeric accuracy; reasoning (0-100) = quality of explanation; confidence (0-100) = clarity and certainty (inferred, not self-reported).
CRITICAL: The [ASSESSMENT_RESULT ...] tag appears ONCE, at the very end, never mid-conversation.`
        } catch {
          // fallback to generic protocol
          systemPrompt += `\n\nASSESSMENT PROTOCOL: When asked to assess, ask 3 questions one at a time, then end with [ASSESSMENT_RESULT correctness=XX reasoning=XX confidence=XX].`
        }
      }
    } catch (err) {
      console.warn('[learn/chat] knowledge graph context skipped:', err)
    }

    // Learner Intelligence Profile (Sprint P) — aggregates TopicProgress,
    // MistakeRecord, EvidenceRecord, LearningProfile, and SubjectAnalytics
    // into estimated level, confidence, pace, weak/strong concepts, mistake
    // trends, learner mode (slow/advanced), and explanation style. Subject-
    // agnostic — works for every subject. Additive, own try/catch.
    try {
      const { buildLearnerIntelligenceProfile, formatLearnerIntelligenceContext } = await import('@/lib/ai/learnerProfile')
      const learnerProfile = await buildLearnerIntelligenceProfile(
        userId,
        subjectCode,
        learnSession.subjectId,
        profile?.selfDescription ?? null,
        profile?.learningGoals ?? null,
      )
      if (learnerProfile.hasSignal) {
        systemPrompt += formatLearnerIntelligenceContext(learnerProfile)
      }
    } catch (err) {
      console.warn('[learn/chat] learner intelligence profile skipped:', err)
    }

    // Teaching Engine (A3 + Phase 2C): call decide() with real learner memory.
    // readLearnerMemoryFromPreload() reuses the already-fetched parallel query
    // data (topicProgress, learningProfile, subjectAnalytics) and only fetches
    // the supplemental data (recentMistakes, retentionMetrics, session count).
    try {
      // Red-team fix D4 (Blueprint Phase 5 / ADR 08 §4a): the FIRST Library
      // turn of a session has no snapshot concept yet, but the entry concept
      // was already resolved earlier this request (libraryConceptNodeIdHoisted)
      // — use it, so no Library turn bypasses decide().
      // OBJECTIVE 2: libraryConceptNodeIdHoisted FIRST. It is now seeded
      // resolvedConceptId-first (see its assignment above), so it already
      // carries the lesson the learner has open, falling back to the snapshot.
      // Reading the raw snapshot first was a precedence INVERSION against
      // Explanation Memory, which has always read resolvedConceptId first —
      // that let decide() and the conversation state machine keep running on
      // the COMPLETED concept while authored content was served for the new
      // one. School Mode leaves libraryConceptNodeIdHoisted null and so falls
      // through to exactly the previous value.
      const activeConceptIdForDecide = libraryConceptNodeIdHoisted ?? snapshotCurrentConceptId
      if (activeConceptIdForDecide) {
        const { createSubjectAdapter } = await import('@/lib/curriculum/subjectKgAdapter')
        const conceptNode = createSubjectAdapter(subjectCode).getConceptNode(activeConceptIdForDecide)
        if (conceptNode) {
          // Canonical authored-content serving path note (see
          // EDUCATIONAL_BRAIN_BIBLE.md §6.3): Explanation Memory
          // (`assembleLesson()`, ~140 lines down) is the canonical serving
          // path — it decides whether to skip the LLM call entirely for
          // this turn. The Package Runtime PoC's route-level wiring
          // (`buildLessonContextForConcept`, flag-gated behind
          // ENABLE_PACKAGE_RUNTIME) has been removed here: it was
          // prompt-context augmentation only, never activated in any
          // environment, and its removal is a zero-behavior-change
          // cleanup — the legacy blueprint loader below already ran
          // unconditionally in every real deployment since that flag
          // defaulted off. Package Runtime's own module, tests, compiler,
          // and compiled artifacts are untouched; only this now-obsolete
          // call site was removed.

          // Phase 1C/1D: Blueprint Retrieval + Content Injection.
          // Resolves Teaching Blueprint metadata and injects Concept Spine,
          // Misconception Library, and Explanation Library into the system
          // prompt. Supports all four blueprint formats (Component A,
          // Protocol B, Section C, Spine D). Non-fatal — a missing or
          // unparseable blueprint never blocks the Teaching Engine.
          try {
            const { loadBlueprint, loadBlueprintContent, buildBlueprintContextBlock, loadEBConceptContext } = await import('@/lib/curriculum/blueprintLoader')
            const { createRetrievalCache, CACHE_KEY_BLUEPRINT_SUMMARY, CACHE_KEY_EB_CONTEXT } = await import('@/lib/teaching/retrievalCache')
            if (!retrievalCacheHoisted) retrievalCacheHoisted = createRetrievalCache()
            const blueprintResult = loadBlueprint(activeConceptIdForDecide)
            if (blueprintResult.found) {
              const contentResult = loadBlueprintContent(activeConceptIdForDecide)
              if (contentResult.found) {
                const bpParts: string[] = []
                if (contentResult.content.conceptSpine) {
                  bpParts.push(contentResult.content.conceptSpine.definition ?? '')
                }
                if (contentResult.content.misconceptions.length) {
                  bpParts.push('Misconceptions: ' + contentResult.content.misconceptions.map(m => m.title).join('; '))
                }
                const bpSummary = bpParts.filter(Boolean).join(' | ').slice(0, 300)
                if (bpSummary) retrievalCacheHoisted.set(CACHE_KEY_BLUEPRINT_SUMMARY, bpSummary)
                const ebResult = loadEBConceptContext(activeConceptIdForDecide)
                const ebContext = ebResult.found ? ebResult.context : null
                if (ebContext) {
                  retrievalCacheHoisted.set(CACHE_KEY_EB_CONTEXT, {
                    recoveryNotes: ebContext.recoveryShrinkTo,
                    misconceptions: ebContext.antiAnalogies,
                  })
                  // KNOWLEDGE-EXPOSURE FAILURE — the observable half of the
                  // authored-content contract. Authored teaching knowledge that
                  // did not reach the model is NEVER silent: one structured line
                  // per affected section, same convention as TURN_EVENT /
                  // EXCURSION_EVENT / BRAIN_EVENT, and no DB write (5 GB egress
                  // quota). Empty is the normal case, so this costs nothing on a
                  // healthy turn. It reports the gap; it never fills it.
                  for (const failure of ebContext.knowledgeExposure) {
                    console.warn(
                      `[learn/chat] KNOWLEDGE_EXPOSURE_FAILURE=${JSON.stringify(failure)}`,
                    )
                  }
                }

                // Option B — Teaching Sequence Executor (physics only): the
                // runtime, not the LLM, decides which authored step is
                // current. See src/lib/teaching/teachingSequenceExecutor.ts.
                // firstLessonGuard's own block (injected later, and whose
                // text already declares it "OVERRIDES ANY CONFLICTING
                // GUIDANCE ABOVE") takes precedence by the existing
                // block-ordering convention when both apply — no extra
                // gating is needed here.
                let currentStepBlock: string | null = null
                const {
                  hasTeachingPlan, readTeachingStepIndex, teachingStepIndexForPhase,
                  buildTeachingStepContract, renderTeachingStepContractBlock,
                } = await import('@/lib/teaching/teachingSequenceExecutor')
                if (hasTeachingPlan(ebContext)) {
                  // Read directly from learnSession.contextSnapshot rather than
                  // the outer `snapshot` binding — this block later declares
                  // its own `const snapshot` (teaching memory snapshot), whose
                  // block-scoped TDZ shadows the outer variable for the whole
                  // enclosing block, not just after its declaration line.
                  const rawSnapshot = learnSession.contextSnapshot as Record<string, unknown> | null
                  // readTeachingStepIndex is still the owner of "is this the
                  // first turn of this concept" (it compares the persisted
                  // concept id). Its stepIndex is no longer used to ADVANCE.
                  const { isFirstTurnOfConcept } =
                    readTeachingStepIndex(rawSnapshot, activeConceptIdForDecide)
                  // STAGE HAS ONE OWNER: ConversationState.phase.
                  //
                  // This used to call advanceTeachingStepIndex(priorStepIndex,
                  // priorLastSignal) — a second stage machine advancing on
                  // different evidence than the canonical one, and provably
                  // disagreeing with it (see teachingStepIndexForPhase's note:
                  // a wrong answer moves the phase DOWN and moved this pointer
                  // UP, and the pointer was terminal at ASSESSMENT so it
                  // rendered the assessment contract forever).
                  //
                  // The phase is read from the SAME persisted state the stage
                  // machine itself reads, keyed on the same concept, so a
                  // concept change still resets to OBSERVE -> DISCOVERY and the
                  // explicit first-turn reset below stays consistent with it.
                  const { readConversationState } = await import('@/lib/teaching/conversationState')
                  const canonicalPhase = readConversationState(
                    rawSnapshot?.conversationState, activeConceptIdForDecide,
                  ).phase
                  const nextStepIndex = isFirstTurnOfConcept
                    ? 0
                    : teachingStepIndexForPhase(canonicalPhase)
                  const contract = buildTeachingStepContract(ebContext!, nextStepIndex, isFirstTurnOfConcept)
                  currentStepBlock = renderTeachingStepContractBlock(contract)
                  teachingStepUpdateHoisted = {
                    teachingStepIndex: nextStepIndex,
                    teachingStepConceptId: activeConceptIdForDecide,
                  }
                }

                const block = buildBlueprintContextBlock(contentResult.content, ebContext, currentStepBlock)
                if (block) systemPrompt += block
              }
            }
          } catch {
            // non-fatal — blueprint context is purely additive
          }

          const { readLearnerMemoryFromPreload, toTeachingSnapshot } = await import('@/lib/memory')
          const memory = await readLearnerMemoryFromPreload(
            userId,
            subjectCode,
            learnSession.subjectId,
            {
              topicProgress: topicProgressRowsShared as Array<{
                topicSlug: string; status: string; masteryPct: number
                attempts: number; lastScore: number | null; updatedAt: Date
              }>,
              learningProfile: learningProfileShared as {
                confidenceLevel?: number; learningPace?: string; preferredLearningStyle?: string
              } | null,
              subjectAnalytics: subjectAnalyticsShared as {
                trend?: string; weakTopics?: string[]; strongTopics?: string[]; progressPercent?: number
              } | null,
            },
            { sessionId: learnSession.id },
          )
          const snapshot = toTeachingSnapshot(memory)

          // W2-3 (ADR 10 Phase 2b): read ConceptMasteryRecord for the active concept.
          // DB read runs BEFORE decide() so the Teaching Engine stays pure — it only
          // sees its inputs, never touches the DB itself. Snapshot is immutable after
          // this block; no write path is introduced here.
          let conceptMasterySnapshot: {
            masteryScore: number; decayedScore: number
            masteryLevel: string; masteryConfidence: number
          } | null = null
          if (process.env.ENABLE_CONCEPT_MASTERY_READ === '1') {
            try {
              const cmr = await prisma.conceptMasteryRecord.findUnique({
                where: { userId_conceptId: { userId, conceptId: activeConceptIdForDecide } },
                select: { masteryScore: true, decayedScore: true, masteryLevel: true, masteryConfidence: true },
              })
              if (cmr) conceptMasterySnapshot = cmr
            } catch { /* non-fatal: ConceptMasteryRecord may not exist yet; degrade to existing behavior */ }
          }

          const decision = decide(
            {
              level: snapshot.trackLevel,
              current_concepts_mastered: snapshot.masteredConcepts,
              // W2-3: if CMR indicates current concept has decayed below mastery threshold,
              // ensure it appears in weak_concepts for this turn's Teaching Engine decision.
              weak_concepts: conceptMasterySnapshot !== null && conceptMasterySnapshot.decayedScore < 0.7
                ? [...new Set([...snapshot.weakConcepts, activeConceptIdForDecide])]
                : snapshot.weakConcepts,
              misconceptions: snapshot.misconceptions,
              // W2-3: use CMR decayedScore (0–1) as retention signal when available —
              // more accurate than the static confidenceLevel from LearningProfile.
              retention_score: conceptMasterySnapshot !== null
                ? Math.round(conceptMasterySnapshot.decayedScore * 100)
                : snapshot.retentionScore,
              learning_speed: snapshot.learningSpeed,
              fatigue_level: snapshot.fatigueLevel,
            },
            conceptNode,
            {
              recently_attempted: snapshot.recentlyAttempted,
              success_rate: snapshot.successRate,
              time_on_task: snapshot.timeOnTask,
              error_patterns: snapshot.errorPatterns,
            },
          )
          // Milestone 6 (Brain owns decisions): when the Brain runtime is ON,
          // the Brain's execution block (appended before the LLM call) is the
          // prompt's single decision authority — decide() still RUNS (its
          // snapshot and visual outputs are consumed elsewhere), but its
          // instruction block, the LAST-ANSWER READ overlay (both grid reads
          // now live in the Decision Engine: D2b confident-wrong / D5
          // hesitant-correct), and the per-action procedure block are not
          // injected. Flag OFF: everything injected exactly as before.
          const { legacyDecisionBlocksSuppressed } = await import('@/lib/understanding/dispatcher')
          const brainOwnsDecisionBlocks = legacyDecisionBlocksSuppressed()
          if (!brainOwnsDecisionBlocks) {
            const modeNote = decision.mode === 'remediate'
              ? ' — address prerequisite gaps before new material'
              : decision.mode === 'reinforce'
                ? ' — strengthen retention via spaced practice'
                : decision.mode === 'accelerate'
                  ? ' — reduce scaffolding, move faster'
                  : ' — direct instruction'
            systemPrompt += `\n\nTEACHING ENGINE DECISION — follow this strategy this turn:\n- Goal: ${decision.goal}\n- Mode: ${decision.mode}${modeNote}\n- Action: ${decision.action_type.replace(/_/g, ' ').toLowerCase()}\n- Difficulty: ${decision.difficulty}\n- Target session: ${decision.estimated_time} min`

            // CTO iteration — the D1 grid read (foundations/02 §1), previously
            // invisible to the decision layer: the previous turn's captured
            // signal classifies the learner's last answer into the grid's
            // quadrants, and the two quadrants that change the next move are
            // stated deterministically (decision-matrix/03 cells, retrieved
            // not improvised). decide()'s frozen signature has no
            // speed/confidence input (its documented gap, foundations/02 §5)
            // — this overlay supplies exactly that read without touching the
            // frozen engine.
            // NOTE: `snapshot` here is the TeachingMemorySnapshot (shadowed) —
            // the session contextSnapshot is read via learnSession directly.
            const sessionSnap = learnSession.contextSnapshot as Record<string, unknown> | null
            const prevSignal = (sessionSnap?.lastSignal && typeof sessionSnap.lastSignal === 'object')
              ? sessionSnap.lastSignal as { correctness?: boolean; confidence?: string }
              : undefined
            if (prevSignal?.correctness === false && prevSignal?.confidence === 'high') {
              systemPrompt += `\n- LAST-ANSWER READ (fast-wrong — misconception signature, the grid's dangerous quadrant): do NOT spot-correct and move on. Elicit their reasoning, get them to commit to it, then present one concrete case where their rule visibly breaks — repair before any new content.`
            } else if (prevSignal?.correctness === true && prevSignal?.confidence === 'low') {
              systemPrompt += `\n- LAST-ANSWER READ (hesitant-correct — FRAGILE): do not advance yet. One more problem of the SAME type and difficulty now; advance only after a fluent, confident success. If this one is quicker, say so ("that one was quicker — feel it?").`
            }

            // Wave 1 (Runtime Guardian): the authored HOW for the action
            // decide() just selected — retrieved from the Brain's action
            // catalog / repair sequence instead of improvised per turn.
            // Bug 1 fix: only inject INTERACTIVE_QUESTIONING procedure when
            // the server-decided next move is 'ask'. On 'teach' and 'show'
            // turns the TURN DIRECTIVE (injected below) forbids questions —
            // the action procedure contradicted it and the LLM followed the
            // earlier specific instruction, ignoring the later prohibition.
            {
              const { buildActionProcedureBlock } = await import('@/lib/teaching/actionProcedures')
              const { readConversationState: _readCS, decideNextMove: _decideMove } = await import('@/lib/teaching/conversationState')
              // Use the raw contextSnapshot (outer scope) — the inner `snapshot`
              // here is TeachingMemorySnapshot, which has no conversationState.
              const _rawCtx = learnSession.contextSnapshot as Record<string, unknown> | null
              const _earlyState = _readCS(_rawCtx?.conversationState, activeConceptIdForDecide)
              const _earlyMove = _decideMove(_earlyState, {
                recoveryTurn: false, // recoveryKeyHoisted not yet computed; recovery block overrides at end anyway
                workedExampleFirst: snapshotSessionFailureCount >= 2 || strategyHoisted === 'FOUNDATION_REBUILD',
              })
              if (_earlyMove === 'ask') {
                systemPrompt += buildActionProcedureBlock(decision.action_type)
              }
            }
          }

          // Phase 2F (Teaching Action Intelligence): advisory only — does NOT
          // override decide()'s action_type (the frozen Teaching Engine has no
          // input slot for review-due topics). Surfaces snapshot.dueForReview
          // (computed in Phase 2D, previously unused by any consumer) as a
          // secondary instruction the tutor can fold in opportunistically.
          // Computed unconditionally (both modes) because the Dynamic Lesson
          // Composer below also consumes it as reviewDueConceptIds — for
          // School Mode AND Library Mode alike (ADR 09). In practice it is
          // always empty for Library Mode: snapshot.dueForReview is sourced
          // from the ReviewSchedule table, written exclusively by
          // /api/school/practice/submit and /api/school/assessment/submit —
          // no Library-mode path ever populates it.
          // Legacy ReviewSchedule-based due-review advisory was School-Mode-only
          // (Task 3 fix) and has been removed with School Mode. Library Mode's
          // own due-review signal is the Spaced Retrieval Scheduler's
          // session-opening block (buildOpeningBlock, evidence-derived, wired
          // in sessionLifecycle.ts).
          const reviewDue = snapshot.dueForReview.filter((slug) => slug !== conceptNode.id).slice(0, 3)

          // Phase 3A: Teaching Action Generator + Phase 3B: Dynamic Lesson Composer.
          // Runs for School Mode (real chapter) and Library Mode (synthetic chapter
          // scoped to the single active KG concept — board/grade are unused by both
          // functions, confirmed ADR 02). Advisory only; never overrides decide().
          try {
            const { getTeachingAction, buildTeachingActionBlock } = await import('@/lib/school/adaptive/teachingActionGenerator')

            // Synthetic chapter — one concept, no board/grade coupling.
            const boardForTAG = ''
            const gradeForTAG = 0
            const chapterTitleForTAG = conceptNode.name ?? conceptNode.id
            const chapterForTAG: { id: string; order: number; title: string; kgNodeIds: string[] } = {
              id: conceptNode.id,
              order: 1,
              title: conceptNode.name ?? conceptNode.id,
              kgNodeIds: [conceptNode.id],
            }

            if (chapterForTAG) {
              const teachingAction = await getTeachingAction(decision, conceptNode, {
                userId,
                board: boardForTAG,
                grade: gradeForTAG,
                subjectId: learnSession.subjectId,
                subjectSlug: subjectCode,
                chapterTitle: chapterTitleForTAG,
                chapter: chapterForTAG,
                weakConcepts: snapshot.weakConcepts,
                misconceptions: snapshot.misconceptions,
              })
              // P0 (Brain single-authority fix): Teaching Action Generator is a
              // decision VOICE in the prompt (its block states WHAT/HOW to
              // teach, independent of the Brain). Once the Brain owns decision
              // blocks, it must not compete — same suppression pattern already
              // applied to decide()'s own blocks above.
              if (!brainOwnsDecisionBlocks) {
                systemPrompt += buildTeachingActionBlock(teachingAction)
              }

              // Phase 3B: Dynamic Lesson Composer.
              try {
                const { getLessonPlan, buildLessonPlanBlock } = await import('@/lib/school/adaptive/lessonComposer')
                const lessonPlan = await getLessonPlan(decision, teachingAction, conceptNode, {
                  userId,
                  board: boardForTAG,
                  grade: gradeForTAG,
                  subjectId: learnSession.subjectId,
                  subjectSlug: subjectCode,
                  chapter: chapterForTAG,
                  activeMisconceptions: snapshot.misconceptions,
                  reviewDueConceptIds: reviewDue,
                })
                // W2-2 (ADR 09): stage-continuity framing.
                if (process.env.ENABLE_LESSON_STAGE_CONTINUITY === '1') {
                  const planSignature = lessonPlan.stages.map(s => s.stage_type).join('|')
                  const signatureMatches =
                    snapshotLessonStageProgress !== null &&
                    snapshotLessonStageProgress.conceptId === lessonPlan.concept_id &&
                    snapshotLessonStageProgress.planSignature === planSignature &&
                    snapshotLessonStageProgress.stageIndex < lessonPlan.stages.length
                  const resumeStageIndex = signatureMatches ? snapshotLessonStageProgress!.stageIndex : 0
                  lessonStageProgressHoisted = {
                    conceptId: lessonPlan.concept_id,
                    planSignature,
                    stageIndex: resumeStageIndex,
                    totalStages: lessonPlan.stages.length,
                  }
                  // NOTE: unlike buildTeachingActionBlock above, this block is
                  // NOT suppressed when the Brain owns decisions — the Brain
                  // (CUE/Decision Engine) does not run until later in this
                  // route, so which decision it will reach this turn is not
                  // yet known here; CONTINUE_LESSON's own Brain execution
                  // directive ("where the lesson plan above left off",
                  // execution.ts RENDER_ROLES) depends on this block still
                  // being present whenever that decision fires. Left
                  // unconditional (unchanged) rather than risk a dangling
                  // Brain directive with nothing to point at.
                  systemPrompt += buildLessonPlanBlock(lessonPlan, {
                    stageIndex: resumeStageIndex,
                    totalStages: lessonPlan.stages.length,
                  })
                } else {
                  systemPrompt += buildLessonPlanBlock(lessonPlan)
                }
              } catch {
                // non-fatal — lesson plan context is purely additive
              }
            }
          } catch {
            // non-fatal — teaching action context is purely additive
          }
        }
      }
    } catch (err) {
      console.warn('[learn/chat] teaching engine skipped:', err)
    }

    // ─── Wave 0 Steps 2–4: Educational Brain deterministic blocks ───────────
    // Library mode only (School Mode walks a board-prescribed sequence and
    // has its own checkpoint evidence pipeline). Injected AFTER all advisory
    // blocks so mandatory rules read last. Every block cites its Brain source.
    let placementProbeActive = false
    let placementLevelHoisted: 'intermediate' | 'advanced' | null = null
    let placementAskedProbeHoisted: 'below' | 'at' | 'above' | null = null
    // Red-team fix D3: placement state inherited across sessions (see below)
    let placementPrevHoisted: import('@/lib/teaching/placementVerification').PlacementVerificationState | null = snapshotPlacement
    let placementInheritedHoisted = false
    // Red-team fix D1: first-lesson turns must never be served from the
    // asset memory path (a static explanation+probe assembly cannot honor
    // first-lesson/04 §1's flow or 02 §1's never-quiz-first rule).
    let firstLessonActiveHoisted = false
    // Typed Turn Contract, Batch 1 (design doc §7.1): this was a `const`
    // declared inline at its one write site (~L2535 below), which the design
    // doc's own §7.1 table already shows as a `const`, not the usual
    // top-declared `let` — but a `const` scoped to that block is unreachable
    // from the contract-compile point ~3,200 lines later. Hoisted here,
    // matching every sibling local's pattern, so the SAME single computed
    // value (still computed exactly once, at the exact same call site) can
    // reach the contract. No behavior change: same call, same params, same
    // result — only the declaration's scope widens.
    let isFirstLessonContextHoisted = false
    // CTO iteration (session lifecycle — decision-engine/07 §1/§6/§8):
    // the episode state machine that makes per-session rules enforceable.
    let sessionEpisodeHoisted: import('@/lib/teaching/sessionLifecycle').SessionEpisode | null = null
    /**
     * The episode AS STORED at the start of this turn — the baseline the
     * write-back compares against. Hoisted because the comparison happens
     * ~3,940 lines after the value is read, and comparing against the
     * in-request value instead is what discarded an explicit stop.
     * See sessionLifecycle.episodeNeedsPersist.
     */
    let persistedEpisodeHoisted: import('@/lib/teaching/sessionLifecycle').SessionEpisode | null = null
    let sessionEpisodeFreshHoisted = false
    // CTO iteration (recovery guard — decision-engine/03 §0 preemption):
    // a failure-state utterance in the learner's message is detected
    // deterministically (Principle 20: stated state is ground truth) and
    // preempts calibration, assessment, and the asset memory path this turn.
    let recoveryKeyHoisted: import('@/lib/teaching/recoveryGuard').FailureStateKey | null = null
    /**
     * PHASE 3 — WHO OWNS THIS TURN (turnArbitration.ts).
     *
     * ONE verdict, computed ONCE (below, as soon as the episode is derived),
     * read by every site that previously re-derived a private subset of the
     * same precedence: the session-close block, the placement probe, the TURN
     * DIRECTIVE, the authored-probe gate, and the post-model filler repair.
     * Before Phase 3 there were three such subsets and every hole in them was a
     * Phase 2 REACHABLE finding.
     *
     * Null only before it is computed, and on the paths that never reach the
     * wave-0 block at all; consumers fall back to `arbitrationUnavailable()`,
     * which grants TEACH and denies every question/probe/repair capability.
     */
    let turnArbitrationHoisted: import('@/lib/teaching/turnArbitration').TurnArbitration | null = null
    /**
     * PHASE 4 — the concept the learner reported MISSING, when the curriculum
     * could name it (knowledgeGap.ts). Null on every ordinary turn, and null
     * for a bare "I don't know", which names nothing.
     */
    let knowledgeGapHoisted: import('@/lib/teaching/knowledgeGap').KnowledgeGap | null = null
    // Phases C–G (2026-07-14): server-side conversation state machine —
    // read pre-LLM (drives the TURN DIRECTIVE), folded post-AI with this
    // turn's evidence, persisted on the existing snapshot ride.
    let conversationStateHoisted: import('@/lib/teaching/conversationState').ConversationState | null = null
    /**
     * PHASE 5 (Case D) — was this turn's raw text filler-shaped
     * (detectFillerTurn), regardless of whether the repair actually
     * overwrote it? Feeds ConversationState.fillerRepairStreak so the
     * mechanism cannot repeat the identical canned sentence forever (see
     * shouldApplyFillerRepair).
     */
    let fillerDetectedHoisted = false
    // The chemistry CHECK-phase D2-ungradeable defect (2026-08-21 sweep,
    // 4/12 concepts): `withholdUngradedGateQuestion`'s scope was
    // `isMasteryGatePhase` (CHECK|PRACTICE) alone, a docblock left over from
    // before the A1 fix below widened where a gate question may be SOUGHT.
    // `isProbeAttachablePhase` (gateAssessment.ts) also allows GUIDE, exactly
    // because GUIDE→CHECK now advances on a graded probe success rather than
    // a self-reported SIGNAL — the same unverifiable-correctness problem this
    // whole file exists to close for CHECK/PRACTICE. A GUIDE turn where the
    // gate went looking for a probe (evidenceMoveHoisted === 'ask') and found
    // none left the model free to ask an ungraded prose question with zero
    // withhold protection, because the guard never even inspected GUIDE.
    // Hoisted here (computed alongside `phaseAllowsProbe` ~150 lines below,
    // read at the withhold call site ~1600 lines below) so both places agree
    // on exactly which turns the gate considered question-eligible.
    let phaseAllowsProbeHoisted = false
    // S4 OBSERVABILITY. The gate's own terms and the phase it saw, hoisted so
    // the end-of-turn TURN_EVENT line can carry them. Read-only for the turn:
    // nothing below branches on these, they exist to be logged. See
    // turnTelemetry.ts for why one joined line beats twenty object logs.
    let gateTermsHoisted: Record<string, boolean> | null = null
    let phaseBeforeTurnHoisted: string | null = null
    let legalityBlockHoisted: string | null = null
    let modelProbeVerdictHoisted: string | null = null
    // S5 LIVENESS. Computed once, just before the snapshot persist, and read
    // by exactly two places: the pending-probe write (rung 1) and the
    // end-of-turn TURN_EVENT line. Never recomputed — one verdict per turn.
    // S5: the question rung 1 released, so the teaching-history fold below can
    // record it as spent. See the release site for why releasing without
    // spending re-serves the identical probe.
    let releasedProbeQuestionHoisted: string | null = null
    // Rung 1 must take the probe off the SCREEN as well as out of the snapshot.
    // Persisting null while the response still carried the question would serve
    // a probe that cannot be graded next turn — the served-but-unpersisted
    // deadlock outstandingProbeStaysOnScreen.test.ts exists for, and exactly
    // what gateAssessmentRouteWiring caught in this change's first draft.
    let probeReleasedThisTurnHoisted = false
    // S7 rung 2 reads the stagnation the PREVIOUS turns already accrued, because
    // the ladder folds long before this turn's own verdict is computed. That is
    // the correct reading anyway: "the diagnostic has produced nothing for N
    // turns already".
    let priorStagnantTurnsHoisted = 0
    // PCD-007/008/011: consecutive turns on which the phase allowed an authored
    // probe and arbitration alone withheld it. Read from the PRE-turn snapshot
    // for the same reason `priorStagnantTurnsHoisted` is — the gate runs long
    // before this turn's own verdict folds.
    let priorProbeStarvedTurnsHoisted = 0
    let probeStarvationRelievedHoisted = false
    // Set when a relieved probe stepped aside for a clarifying question.
    let relievedProbeYieldedHoisted = false
    // Set when the one-question contract (gate-contract, stray-question-alongside-mcq)
    // cut the reply down to a stub; the stub repair below regenerates once.
    let gateContractStubHoisted: string | null = null
    // The mirror repair's verdict-only reply, repaired once further down (see there).
    let mirrorStubHoisted: string | null = null
    // TURN ASSEMBLY, Phase 1 — SHADOW (owner G2 2026-10-02). The slot call
    // started after grading; awaited and logged just before the reply.
    // The ladder fold's inputs, kept on shadowed turns so the assembled text's
    // effect on lesson completion can be measured (spec §2, §11).
    let ladderFoldForShadowHoisted: {
      before: import('@/lib/teaching/conversationState').ConversationState
      evidence: import('@/lib/teaching/conversationState').TurnEvidence
      after: import('@/lib/teaching/conversationState').ConversationState
    } | null = null
    // A tap on a MODEL-WRITTEN card (no authored key): the neutral reason
    // slot (neutralAssembly.ts, launch-readiness item 1, 2026-10-03).
    let neutralSlotHoisted: Promise<{
      facts: import('@/lib/teaching/neutralAssembly').NeutralTurnFacts
      raw: string; provider: string | null; ms: number; error: string | null; attempts: number
    }> | null = null
    let turnAssemblyShadowHoisted: Promise<{
      facts: import('@/lib/teaching/turnAssembly').GradedTurnFacts
      raw: string; provider: string | null; ms: number; error: string | null; attempts: number
    }> | null = null
    let arbitrationWasSoleBlockerHoisted = false
    let turnProgressHoisted: {
      outcome: import('@/lib/teaching/turnProgress').TurnOutcome
      stagnantTurns: number
      rung: number
      probeHeldTurns: number
    } | null = null
    let signalSuppressedReasonHoisted: string | null = null
    // The don't-know run INCLUDING this turn, for dontKnowCeiling.ts. Read from
    // the pre-turn snapshot and incremented here because the fold that persists
    // it runs after the text is built.
    let consecutiveDontKnowsHoisted = 0
    // CRITERION 5 (answerConfirmation.ts): how many answers this session has
    // already had confirmed, used only to rotate the phrasing so a run of
    // correct answers is not one canned sentence. Read from the pre-turn
    // snapshot so it is a pure function of persisted state, never of this
    // turn's own outcome.
    let priorConfirmationsHoisted = 0
    /** Diagnostic only: did this turn hand the authored explanation text to the
     *  model as retrieved context? Read by nothing; reported in the payload so a
     *  captured run can answer the C7 question. See the cache write below. */
    let retrievedExplanationInPrompt = false
    // EOS M1 (Evidence Spine): decision facts hoisted for the parallel spine
    // emitter — observation only, zero effect on the turn.
    let evidenceMoveHoisted: string | null = null
    // PHASE 0 — TURN DECISION PROVENANCE. Same contract as the Evidence Spine
    // hoists directly above: these capture values the turn ALREADY computed,
    // for one structured log line before the response. Nothing reads them to
    // make a decision, and a value that was never computed stays null rather
    // than being reconstructed later from the text that shipped.
    let decisionConceptIdHoisted: string | null = null
    let decisionGranularityHoisted:
      import('@/lib/teaching/teachingGranularity').TeachingLevel | null = null
    let decisionProbeIdHoisted: string | null = null
    // P1-1 (Phase 1 Stage 1): this turn's DECLARED AttemptVector, parsed from
    // the TEACHING INTENT tag. Null when the composer declared nothing — which
    // is "not captured", never an empty intent.
    let attemptVectorHoisted: import('@/lib/evidence-spine/types').AttemptVectorV2 | null = null
    // WP-8 / AH-1: this turn's DECLARED Adaptation State Vector. Null when no
    // dial was declared — "not set", never a default (§21.2: never fabricate a
    // state read). Captured only; no stage reads it on the live path.
    let adaptationStateHoisted: import('@/lib/teaching/adaptation/asv').AdaptationStateVector | null = null
    // K3 — the mapped kernel move + its budget, one owner, three consumers.
    let kernelPolicyMoveHoisted: import('@/lib/kernel/policyMove').MappedMove | null = null
    let kernelMaxQuestionsHoisted: 0 | 1 = 0
    let routeMaxParagraphsHoisted: number | null = null
    // K3 — parity between the route's decision and the shadow pipeline's.
    let kernelParityMetricsHoisted:
      import('@/lib/kernel/parity').ParityMetrics | null = null
    let kernelParityTagsHoisted: string[] = []
    // K4 — parity between the route's decision and the POLICY ENGINE's.
    // Separate from kernelParity above on purpose: that one measures whether
    // a stage extraction is behaviour-identical, this one measures whether
    // the rule pack would teach the same turn. Same shape, opposite fixes.
    let enginePolicyParityHoisted:
      import('@/lib/kernel/parity').ParityMetrics | null = null
    let enginePolicyTagsHoisted: string[] = []
    // K7 — Frustration machine state after this turn (persisted on snapshot).
    let frustrationAfterTurnHoisted:
      import('@/lib/kernel/frustration').FrustrationMachine | null = null
    let frustrationBandHoisted: 'calm' | 'strained' | 'flooded' | null = null
    // ISS-13 — re-derivations for the optimistic-concurrency retry.
    //
    // Every ACCUMULATIVE snapshot field is a fold over the snapshot read at
    // the start of this turn. If a concurrent turn commits before we persist,
    // that base no longer exists and re-applying the folded RESULT discards
    // the other turn's increment. Each fold therefore registers how to redo
    // itself against whatever the snapshot actually is at write time.
    //
    // Registered AT THE FOLD SITE, never in a central list: only the code
    // that folded knows how to re-fold, and a list here would be a second
    // owner of every fold in the turn.
    const snapshotRederivers: Array<(fresh: Record<string, unknown>) => Record<string, unknown>> = []
    // EOS v2 Capability Model — session-tier state + this concept's demands.
    let capabilityStateHoisted:
      import('@/lib/teaching/capabilityModel').CapabilityState | null = null
    let requiredCapabilitiesHoisted:
      import('@/lib/teaching/capabilityModel').CapabilityId[] = []
    // This turn's attributed capability observations — computed once by the
    // Capability Model, folded into the session tier, and handed to the spine
    // emitter. Never re-derived at the emit site.
    let capabilityObservationsHoisted:
      import('@/lib/teaching/capabilityModel').CapabilityObservation[] = []
    // EGRESS-1: did THIS turn hydrate the capability cache from the spine?
    // Persisted as a marker so an empty result is recorded as "looked, found
    // nothing" rather than being retried forever. See the replay site.
    let capabilitiesHydratedThisTurn = false
    // Band 2 (questionLegality.ts): which invariant, if any, removed ASK from
    // the legal set this turn. Folded into the session's legality metrics at
    // persist time — the automatically-measurable half of the layer.
    let legalityBlockedReasonHoisted:
      import('@/lib/teaching/questionLegality').LegalityReason | null = null
    let evidenceStageCeilingHoisted: number | null = null
    let evidenceWorkedExampleFirstHoisted = false
    let evidenceAutonomyHoisted = false
    let navigationRequestHoisted = false
    // ADVERSARIAL-STUDY FIX (phys.mech.conservation-of-momentum, 2026-09-13
    // real-account study): the prior turn asked a prose-only MCQ (no tag, so
    // no server answer key). `buildProseMcqReplyDirective` below tells the
    // model to restate it WITH the tag — but that instruction can only reach
    // an LLM call. Explanation Memory (`assembleLesson`, ~line 4139) can
    // answer the WHOLE turn from a stored asset with `llmCallCount: 0`, and
    // when it does, it serves a DIFFERENT explanation and a brand-new MCQ,
    // never engaging with the answer the learner just gave. No false credit
    // is written (there is no SIGNAL to suppress — memory-served text has
    // none), but the learner's attempt is silently abandoned rather than
    // resolved. Set alongside `priorProse` below; consumed at the
    // Explanation Memory gate to force the LLM path for exactly this one
    // turn, matching the existing `firstLessonActiveHoisted`/
    // `recoveryKeyHoisted` exclusions that already skip memory serving when
    // a stored asset would be the wrong thing to serve this turn.
    let priorTurnUnresolvedProseMcqHoisted = false
    // The learner's turn was a bare acknowledgement — a receipt ("got it") or
    // a forward request ("go", "continue", "ready"). Computed ONCE from
    // isLowSignalAcknowledgement() and reused by the turn directive and by
    // both conversation-state fold sites, so prompt assembly and the state
    // machine can never disagree about whether this turn was an
    // acknowledgement.
    let lowSignalAckHoisted = false
    // Mastery gate (server-authoritative lesson completion):
    // - masteryGatePendingHoisted: the learner asked to advance before
    //   mastery — the client renders Continue Learning / Skip Anyway.
    // - learnerRequestHoisted: deterministic diagram/example/explain-
    //   differently request detected this turn (forced TeachingAction +
    //   post-turn student-state fold).
    // - conversationStateAfterTurnHoisted: the state folded ONCE with this
    //   turn's evidence — used by the completion gate, the response's
    //   mastery summary, AND the snapshot persist (never folded twice).
    let masteryGatePendingHoisted = false
    let learnerRequestHoisted: import('@/lib/teaching/masteryGate').LearnerRequest | null = null
    // PHYS-021 / PHYS-003: the learner asked what the figure on screen shows.
    // Read beside the request kind, which it does not change (masteryGate.ts).
    let figureQuestionHoisted = false
    let conversationStateAfterTurnHoisted: import('@/lib/teaching/conversationState').ConversationState | null = null
    // S1 — this turn's appended entry into the history ring (V-DUP-*/
    // V-OSCILLATE rules' persisted state), merged into the final snapshot
    // delta alongside conversationStateUpdate below.
    let turnHistoryUpdateHoisted: Record<string, unknown> | null = null
    // STEP 2 — progression telemetry provenance atoms for this turn.
    let progressionTagsHoisted: string[] = []
    // RC-D — did the freeze-breaker fire this turn? Recorded as provenance.
    let signalRepairFiredHoisted = false
    // S2 — the objective ledger for the current concept (attempts,
    // assessments, completion, stall detection). Read pre-turn near
    // conversationStateHoisted above; folded with this turn's evidence and
    // persisted alongside conversationStateUpdate below.
    let objectiveStateHoisted: import('@/lib/teaching/objectiveModel').ObjectiveState | null = null
    // Loop 2: narrative arc tracking — gates lesson completion on core-taught milestone
    let narrativeStateHoisted: import('@/lib/teaching/narrativeTracker').NarrativeState | null = null
    let masteryCompletionSuppressedHoisted = false
    // Stance Enforcement (Claude Recommendation #6) — violations found on
    // this turn by enforceStance(), for provenance/telemetry only; never
    // used to rewrite prose (see stanceEnforcement.ts's module doc).
    let stanceViolationsHoisted: import('@/lib/teaching/stanceEnforcement').StanceViolationCode[] = []
    {
      try {
        const { detectFailureState } = await import('@/lib/teaching/recoveryGuard')
        // P0-3: the learner's immediately preceding message (already loaded,
        // newest-first, predates this turn's insert) — enables the repeated-
        // identical-answer frustration check. That prior message is now passed
        // to the single authoritative read at the top of the handler, so this
        // site no longer looks it up or re-detects anything.
        //
        // Phase 1: read from the ONE authoritative reading of this turn.
        recoveryKeyHoisted = turnIntent.failureState
        const { buildSignalInstruction } = await import('@/lib/teaching/signals')
        const { isFirstLessonContext, buildFirstLessonBlock, buildFirstLessonCloseBlock } = await import('@/lib/teaching/firstLessonGuard')
        const { emptyPlacementState, nextProbe, buildPlacementProbeBlock, buildPlacementAwaitBlock } = await import('@/lib/teaching/placementVerification')

        // Step 2: the OBSERVE signal (decision-engine/08 step 1; Blueprint Phase 3)
        systemPrompt += buildSignalInstruction()

        // P2: assessment questions are multiple choice by default. Sits beside
        // the OBSERVE signal because it is the same mechanism — one
        // machine-readable tag per turn, parsed and stripped server-side.
        const { buildMcqInstruction } = await import('@/lib/teaching/mcq')
        // The phase BEFORE this turn's fold — the phase the tutor is teaching
        // at right now. Read straight from the snapshot because
        // `conversationStateHoisted` is populated hundreds of lines later, and
        // a value that arrives after prompt assembly cannot shape the prompt.
        const gatePhaseNow = (() => {
          const cs = (snapshot as { conversationState?: { phase?: unknown } } | null)?.conversationState
          const phase = cs && typeof cs === 'object' ? (cs as { phase?: unknown }).phase : null
          return phase === 'CHECK' || phase === 'PRACTICE'
        })()
        systemPrompt += buildMcqInstruction({ atMasteryGate: gatePhaseNow })
        // Owner decision 2026-10-07: worked examples are computed and checked (factCheckPass.ts).
        systemPrompt += (await import('@/lib/teaching/factCheckPass')).WORKED_EXAMPLE_RULES
        // 2027-01-01: the tutor writes with the reviewed explanation in front of it, not from memory (lessonNotes.ts).
        const { buildLessonNotesBlock, notesWithin } = await import('@/lib/teaching/lessonNotes')
        systemPrompt += buildLessonNotesBlock(await notesWithin(lessonNotesPromise))
        // CHEM-042 / CHEM-073: the lesson's syllabus line, taught part by part.
        try {
          const { getKGNode: kgScope } = await import('@/lib/curriculum/knowledgeGraph')
          const nodeScope = resolvedConceptId ? kgScope(resolvedConceptId) : null
          systemPrompt += (await import('@/lib/teaching/lessonDriftGuard')).lessonScopeRule(nodeScope?.title, nodeScope?.description)
        } catch { /* the prompt is complete without it */ }

        // Prose-MCQ guard (defect observed live, 2026-08-16). When the tutor's
        // previous turn asked a multiple-choice question in prose WITHOUT the
        // MCQ tag, this turn's reply cannot be graded — no ground truth exists,
        // and asking the LLM to grade its own memory of the intended answer key
        // is exactly how "That is right!" ends up under a wrong choice. If the
        // prior turn shows the shape, tell the model not to claim correctness
        // this turn and to re-issue the question WITH the tag instead. The
        // deterministic backstop (correctness stripped from teachingSignal)
        // sits with the SIGNAL parse below, via answerableTurn.ts's
        // `shouldSuppressSignalCorrectness` (which itself calls
        // `hasProseMultipleChoice`); this is the prompt-level partner that
        // reduces the harm the LEARNER SEES.
        try {
          const { hasProseMultipleChoice, buildProseMcqReplyDirective } =
            await import('@/lib/teaching/proseMcqGuard')
          const priorAsstForProseCheck = learnSession.messages.find(
            (m: { role: string }) => m.role === MessageRole.ASSISTANT,
          )
          const pendingMcqPresent = (snapshot as { pendingMcq?: unknown } | null)?.pendingMcq != null
          const priorProse = !pendingMcqPresent
            && !!priorAsstForProseCheck
            && hasProseMultipleChoice((priorAsstForProseCheck as { content?: string }).content ?? '')
          if (priorProse) {
            systemPrompt += buildProseMcqReplyDirective(true)
            priorTurnUnresolvedProseMcqHoisted = true
          }
        } catch { /* non-fatal — falls through with no directive appended */ }

        // THE MIRROR: the tutor handed the learner their own sentence back and
        // asked them to ratify it, as the whole turn.
        //
        // MEASURED in 3 of 3 lessons studied as a learner on 2026-09-01, e.g.
        //   learner: "it slows down because of air and friction i guess…"
        //   tutor:   "So you're saying the swing slows because of air
        //             resistance and friction, and its swings get smaller each
        //             time—am I right?"
        // Cost, measured: a learner who answered correctly WITH reasoning at
        // T3 was not told they were right until T6, after demanding a verdict
        // twice.
        //
        // Detection only, plus a directive for THIS turn — the same shape as
        // the prose-MCQ directive above. The mirror cannot be repaired in
        // place: it is the entire turn, so stripping leaves nothing, and
        // composing a verdict would mean inventing one for a free-response
        // answer the server has no ground truth for. Regenerating is not
        // available either (one model call per turn). See attributionGuard's
        // note — the detector is logged so the rate becomes measurable.
        try {
          const { isMirrorTurn, buildMirrorReplyDirective } =
            await import('@/lib/teaching/attributionGuard')
          const priorAsst = learnSession.messages.find(
            (m: { role: string }) => m.role === MessageRole.ASSISTANT,
          )
          const priorLearner = learnSession.messages.filter(
            (m: { role: string }) => m.role === MessageRole.USER,
          )[0] as { content?: string } | undefined
          const mirror = isMirrorTurn(
            (priorAsst as { content?: string } | undefined)?.content ?? '',
            priorLearner?.content ?? '',
          )
          if (mirror.isMirror) {
            console.warn('[mirror] ' + JSON.stringify({
              event: 'prior-turn-was-a-mirror',
              conceptId: resolvedConceptId ?? null,
              overlap: Number(mirror.overlap.toFixed(2)),
            }))
            systemPrompt += buildMirrorReplyDirective(true)
          }
        } catch { /* non-fatal — falls through with no directive appended */ }

        // P3: the do-not-repeat contract — the questions already asked this
        // session, quoted back, plus the banned stock formulations and the
        // "confusion → explain, new example, new MCQ" rule that replaces
        // re-asking. Built from the persisted ledger read above.
        // The ledger is read HERE, from the session snapshot, rather than from
        // questionLedgerHoisted: that variable is populated further down (with
        // conversationState) and is still empty at prompt-build time, which
        // would have made this whole block inert. Same for the acknowledgement
        // flag — lowSignalAckHoisted is assigned after this point, so the
        // predicate is evaluated directly off `message` here. Both are pure
        // reads, so computing them early changes nothing else.
        // P6.5: the lesson summary, rendered from PERSISTED evidence rather
        // than from model memory. Reads the lesson attempt (the single owner of
        // lesson-scoped outcomes), so the summary survives a refresh and the
        // tutor can only verbalise concepts that were actually demonstrated —
        // it cannot invent coverage. Silent on failure: a summary is never
        // worth costing the learner their turn.
        try {
          const { lessonKeyFor } = await import('@/lib/teaching/lessonAttempt')
          const summaryLessonKey = lessonKeyFor({ lessonOrder: lessonCtx?.currentLesson ?? null })
          if (summaryLessonKey) {
            const { latestLessonAttempt } = await import('@/lib/teaching/lessonAttemptStore')
            const attempt = await latestLessonAttempt(prisma, {
              userId, subjectSlug: learnSession.subject.slug, lessonKey: summaryLessonKey,
            })
            if (attempt) {
              const { summaryFromAttempt } = await import('@/lib/teaching/lessonAttempt')
              const { buildLessonSummaryBlock } = await import('@/lib/teaching/lessonSummary')
              systemPrompt += buildLessonSummaryBlock(summaryFromAttempt(attempt))
              // P6.6: an already-completed lesson must not be taught into.
              // The learner starts the next lesson deliberately; the tutor
              // delivers the close and stops.
              if (attempt.status === 'COMPLETED') {
                lessonCompletedHoisted = true
                const { buildLessonCompleteBlock } = await import('@/lib/teaching/lessonCompletion')
                systemPrompt += buildLessonCompleteBlock()
              }
            }
          }
        } catch { /* summary is advisory — never blocks the turn */ }

        // P6: the lesson-flow contract — the purpose of the next question, the
        // never-repeat-the-failed-explanation recovery rule, and the concept
        // budget's close-and-move-on instruction when it is spent. Derived
        // purely from the conversation state the engine already maintains, so
        // it adds no second progress tracker. Read from the snapshot here for
        // the same ordering reason as the ledger below.
        {
          const { buildLessonFlowBlock } = await import('@/lib/teaching/conceptBudget')
          const { readConversationState: readCSForFlow } = await import('@/lib/teaching/conversationState')
          const flowConceptId = snapshotCurrentConceptId ?? resolvedConceptId ?? null
          systemPrompt += buildLessonFlowBlock(
            readCSForFlow(snapshot?.conversationState, flowConceptId),
          )
        }

        // P7: teaching memory — what has ALREADY been used on this concept, so
        // the tutor builds on it instead of restarting. Read from the SAME
        // owner that already records it (TeachingHistory); no new store.
        try {
          const { readTeachingHistory: readTHForPrompt, buildTeachingMemoryBlock } =
            await import('@/lib/teaching/teachingHistory')
          // PHASE B — THE STALE SNAPSHOT ID CAME FIRST, AND IT IS A TURN BEHIND.
          //
          // MEASURED IN PRODUCTION, first turn of a switched-to lesson
          // (2026-08-25, session cmt7oxj3a…, verbatim from `[ladder-reset]`):
          //
          //   snapshotCurrentConceptId: 'phys.em.ac-basics'        <- lesson A
          //   libraryConceptNodeId:     'phys.mech.kinematics-1d'  <- lesson B
          //
          // `currentConceptNodeId` is written at the END of a turn, so on the
          // first turn of lesson B it still names lesson A. Reading the ledger
          // under that id MATCHED lesson A's stored history, and
          // buildTeachingMemoryBlock then put lesson A's used strategies, shown
          // visuals and asked MCQs into lesson B's prompt — the leak this phase
          // exists to close, arriving through the key rather than the value.
          // The persist then wrote it back under lesson A's id too.
          //
          // The fix is the precedence this route already uses at its other two
          // concept-identity sites (`currentConceptForMastery`,
          // `activeConceptIdForDecide`) and at the OTHER reader of this very
          // store 1,180 lines below (`readTeachingHistory(…, convConceptId)`):
          // the LIVE library node first, the snapshot only as a fallback. This
          // site was the single outlier, and it disagreed with the second
          // reader of its own store within the same turn.
          //
          // School Mode leaves `libraryConceptNodeIdHoisted` null and so falls
          // through to exactly the previous expression — unchanged there.
          const memConceptId =
            libraryConceptNodeIdHoisted ?? snapshotCurrentConceptId ?? resolvedConceptId ?? null
          // Hoisted rather than discarded: this is the only UNCONDITIONAL read
          // of the teaching history on the turn (the other assignment, in the
          // 'explain_differently' branch below, fires on a small minority of
          // turns). The Explanation Memory already-read guard needs it on
          // every turn, and re-reading the same snapshot key twice would make
          // two readers of one owner. That later branch still reassigns with
          // its own conceptId exactly as before — unchanged.
          teachingHistoryHoisted = readTHForPrompt(snapshot?.teachingHistory, memConceptId)
          systemPrompt += buildTeachingMemoryBlock(teachingHistoryHoisted)
        } catch { /* memory is advisory — never blocks the turn */ }

        const { buildAntiRepetitionBlock, readQuestionLedger: readLedgerForPrompt } =
          await import('@/lib/teaching/repetitionGuard')
        const { isLowSignalAcknowledgement: isAckForPrompt } =
          await import('@/lib/teaching/conversationState')
        questionLedgerHoisted = readLedgerForPrompt(snapshot?.questionLedger)
        // Same snapshot, same turn — the pending MCQ rides the mechanism the
        // ledger already uses rather than introducing a second store.
        //
        // PHASE B: read through the identity guard. The structural validation
        // that used to be inlined here now lives in pendingQuestion.ts beside
        // the lesson-key check, because "is this well formed" and "is this
        // ours" are one question — a question from another lesson is not a
        // pending question at all, and grading a reply against it writes
        // permanent evidence the learner never produced.
        {
          const { lessonKeyFor } = await import('@/lib/teaching/lessonAttempt')
          const { readPendingQuestion } = await import('@/lib/teaching/pendingQuestion')
          lessonKeyThisTurnHoisted = lessonKeyFor({
            topicSlug: resolvedConceptId,
            lessonOrder: lessonCtx?.currentLesson ?? null,
          })
          pendingMcqHoisted = readPendingQuestion(
            (snapshot as { pendingMcq?: unknown } | null)?.pendingMcq,
            lessonKeyThisTurnHoisted,
          )
        }
        // Graded HERE rather than at the signal site, because the answer to
        // "did the learner just answer a question?" is needed BEFORE the
        // Explanation Memory serve decision, hundreds of lines earlier than
        // where the grade is folded into evidence.
        // Typed Turn Contract, I2 (render receipt) — Batch 1, SHADOW ONLY.
        // Logged once per turn with a pending probe, BEFORE grading runs, so
        // the observation is independent of whatever `gradeMcqAnswer` decides.
        // Nothing here reads the result — see `renderReceipt.ts`'s own header
        // for why enforcement is deliberately not wired yet.
        if (pendingMcqHoisted) {
          const { checkRenderReceipt } = await import('@/lib/teaching/renderReceipt')
          const receipt = checkRenderReceipt(pendingMcqHoisted, renderedMcqId)
          if (!receipt.consistent) {
            console.log('[learn/chat] RENDER_RECEIPT_EVENT=' + JSON.stringify({
              reason: receipt.reason,
              assetId: pendingMcqHoisted.assetId ?? null,
            }))
          }
        }
        if (pendingMcqHoisted) {
          const { gradeMcqAnswer, isVerbatimPendingOption } = await import('@/lib/teaching/mcq')
          const { isBareAcknowledgement } = await import('@/lib/teaching/masteryGate')
          // PHASE 7P — A REQUEST FOR A QUESTION IS NOT AN ANSWER TO THE LAST ONE.
          //
          // MEASURED IN PRODUCTION (2026-08-25, phys.opt.total-internal-
          // reflection). With an MCQ pending, the learner typed "one more
          // please" and the runtime recorded:
          //
          //   [mcq-grade] { asked:'Which of the following is true when light
          //                 travels from a den…', chosen: 0, correct: false }
          //   [topic-progress-evidence] { score: 25, outcome: 'applied' }
          //   [ladder] correctness:false  GUIDE -> DEMONSTRATE
          //
          // A request for another question was banked as a FAILED ATTEMPT
          // against the concept: it dropped the phase, spent the failure
          // budget, and wrote permanent evidence the learner never produced.
          //
          // `isBareAcknowledgement` was the only suppression here, and a
          // practice request is not an acknowledgement, so it fell straight
          // through to gradeMcqAnswer's fuzzy match. Reuses the SAME
          // suppression point and the SAME per-turn intent the move engine and
          // the completion escape hatch already read (Phases 7H / 7M-A) — no
          // new detector, no parallel grading path.
          //
          // NOTE ON SCOPE, measured rather than assumed: of the six practice
          // phrasings audited, only "one more please" was actually mis-graded;
          // the others already failed to match any option. This suppression is
          // therefore belt-and-braces for five of them and the actual fix for
          // one — and it is the correct place regardless, because whether a
          // request happens to resemble an option is not a property anything
          // should depend on.
          // THE 'K' COLLISION (2026-09-07): 'k' is chat-speak for "okay" AND,
          // on chem.bio.vitamins' own authored probe, the literal correct
          // option. `isBareAcknowledgement` was swallowing every verbatim-
          // correct "K" reply before `gradeMcqAnswer` ever ran — 100% of
          // attempts, confirmed live. An exact, byte-for-byte match against
          // one of THIS question's own options is the strongest, least
          // ambiguous signal `resolveMcqChoice` has (its own rule 0, "tapping
          // an option sends its text verbatim") and must never be suppressed
          // by a guard built for the weaker inference rules below it — see
          // `isVerbatimPendingOption`'s own header for the full incident.
          if (
            (!isBareAcknowledgement(message) || isVerbatimPendingOption(message, pendingMcqHoisted))
            && !turnIntent.wantsPractice
          ) {
            const g = gradeMcqAnswer(message, pendingMcqHoisted)
            if (g.correct !== null) mcqGradeHoisted = g
          }
        }
        // The verdict the server just computed, told to the model so a wrong
        // answer is EXPLAINED rather than paraphrased back (answerVerdictBlock.ts).
        try {
          const { buildAnswerVerdictBlock } = await import('@/lib/teaching/answerVerdictBlock')
          const { probeKeyIsAuthored: verdictKeyIsAuthored } = await import('@/lib/teaching/mcq')
          systemPrompt += buildAnswerVerdictBlock({
            grade: mcqGradeHoisted,
            mcq: pendingMcqHoisted,
            keyIsAuthored: verdictKeyIsAuthored(pendingMcqHoisted),
          })
          // ...and named again as the prompt's LAST line (see the main call).
          // MEASURED LIVE 2026-10-02 (chem.found.concentration): a correct
          // "No" to the NaOH 1 M item was answered "That's correct — you
          // recognized that ppm means mg per kg", i.e. about the PREVIOUS
          // question, with this block present thousands of tokens earlier.
          if (mcqGradeHoisted && typeof mcqGradeHoisted.correct === 'boolean' && pendingMcqHoisted?.question) {
            // A model-written key is a guess (owner option (b), 2026-10-03): the
            // model is not told a verdict it would then teach from.
            const { modelKeyIsolated: reminderKeyIsolated } = await import('@/lib/teaching/mcq')
            answeredQuestionReminderHoisted = !reminderKeyIsolated(pendingMcqHoisted, learnSession.subject.slug)
              ? `\n\nTHIS TURN'S ANSWER: the learner's message answered exactly this question — "${pendingMcqHoisted.question.trim().slice(0, 300)}" — ` +
                `and it was graded ${mcqGradeHoisted.correct ? 'CORRECT' : 'WRONG'}. Your feedback must be about THIS question only; every earlier question is already settled.`
              : `\n\nTHIS TURN'S ANSWER: the learner's message answered exactly this question — "${pendingMcqHoisted.question.trim().slice(0, 300)}". ` +
                `Its answer key was not reviewed, so do NOT tell the learner they are right or wrong and do NOT treat the answer as a misconception. ` +
                `Work the question through with them from the lesson's facts, so they can see for themselves which option holds. Your feedback must be about THIS question only.`
          }
        } catch { /* a missing verdict block only loses the explanation, never the turn */ }
        // Read once, from the same helper the grading branch above uses, so the
        // readiness guard further down cannot disagree with it.
        {
          const { isBareAcknowledgement: isBareAck } = await import('@/lib/teaching/masteryGate')
          isBareAckHoisted = isBareAck(message)
        }
        systemPrompt += buildAntiRepetitionBlock(questionLedgerHoisted, {
          learnerAcknowledged: isAckForPrompt(message),
        })

        // P1-1 (Phase 1 Stage 1): the TEACHING INTENT declaration. Sits beside
        // the OBSERVE signal because it is the same mechanism pointed the other
        // way — SIGNAL declares what was observed of the learner, ATTEMPT
        // declares what the composer intended. Capture only: nothing reads the
        // vector, so no teaching decision differs (§14.2 "No behaviour changes
        // at all"). Both tags are stripped before storage and before the client.
        // Kill switch (ENABLE_ATTEMPT_CAPTURE=0): when disabled the instruction
        // is not appended, so the prompt is byte-identical to pre-P1-1.
        // Stripping below is NOT gated — see the parse site.
        const { buildAttemptVectorInstruction, isAttemptCaptureEnabled } = await import('@/lib/teaching/attemptVectorSignal')
        if (isAttemptCaptureEnabled()) systemPrompt += buildAttemptVectorInstruction()

        // P0-1 (lesson introduction defect): computed once, ahead of the
        // session-opening block below, so a non-first lesson's OPENING can
        // require an explicit objective/why-it-matters/connection instead of
        // only the first-lesson block covering that ground (lesson one only).
        // Reused verbatim at Step 3 below — no duplicate isFirstLessonContext call.
        //
        // The stage machine has not run yet at this point in the turn, so the
        // phase is read from the SAME persisted state it will read
        // (readConversationState, keyed on the same resolved concept). No
        // second source of truth, and a concept change still resets to OBSERVE
        // — which correctly keeps the first-lesson protocol active for a
        // genuinely fresh lesson-one concept.
        const firstLessonPhase = await (async () => {
          try {
            const { readConversationState } = await import('@/lib/teaching/conversationState')
            return readConversationState(
              snapshot?.conversationState,
              resolvedConceptId ?? snapshotCurrentConceptId ?? null,
            ).phase
          } catch { return null }
        })()
        isFirstLessonContextHoisted = isFirstLessonContext({
          isSchoolMode: false,
          currentLevel: profile?.currentLevel,
          currentLessonOrder: lessonCtx?.currentLesson,
          completedLessonCount: studentProgress?.completedLessons?.length ?? 0,
          // The stage machine's phase — the missing "progress within lesson
          // one" dimension. Without it the protocol re-asserted itself on
          // every turn and D0c preempted the whole progression ladder. See
          // isFirstLessonContext()'s own note for the production evidence.
          phase: firstLessonPhase,
        })

        // ── OFF-LESSON CONCEPT EXCURSION — decided FIRST ─────────────────
        // Placed ahead of the session-lifecycle and prompt blocks below
        // because they must all know whether the lesson is paused. It used to
        // sit further down, next to the visual resolver, which is why the
        // SESSION CLOSE block (injected here, above it) could still order the
        // tutor to wrap the session up mid-excursion.
        // THE RETURN ANCHOR COMES FROM THE AUTHORITATIVE LESSON, NOT A POINTER.
        //
        // `resolvedConceptId` is this turn's answer from selectCurrentLesson —
        // activeLessonSlug -> StudentProgress.currentLesson -> placement entry
        // order -> first lesson, the same ladder /api/curriculum and the
        // dashboard walk. It is the only one of these three that is derived
        // from the learner's real position.
        //
        // `snapshotCurrentConceptId` is a per-session cache that can hold an
        // older concept (it is seeded from the module's ENTRY concept when a
        // session starts before any lesson identity resolves), and reading it
        // ahead of the authoritative value is how a stale pointer becomes the
        // lesson an excursion promises to return to. libraryConceptNodeIdHoisted
        // is itself `resolvedConceptId ?? snapshot ?? entry`, so this ordering
        // agrees with it in every case except that one — where this is right and
        // it is wrong.
        const excursionLessonConceptId =
          resolvedConceptId ?? libraryConceptNodeIdHoisted ?? snapshotCurrentConceptId ?? null
        const excursionPriorAskedQuestion = await (async () => {
          try {
            const { readConversationState } = await import('@/lib/teaching/conversationState')
            const prior = readConversationState(snapshot?.conversationState, excursionLessonConceptId)
            // 7N-1(ii): "did the assistant ask something and give nothing
            // since" — true for a MODEL-volunteered question too, which is what
            // this needs. `questionsAskedSinceTeach` now counts only
            // engine-sanctioned asks, so it is no longer the right signal here.
            // This is questionLegality.ts's existing idiom, not a new one.
            return (prior.teachSegmentsSinceQuestion ?? 0) === 0
              && (prior.taughtThisSession === true || (prior.questionsAskedSinceTeach ?? 0) > 0)
          } catch { return false }
        })()
        // ── OFF-LESSON CONCEPT EXCURSION ──────────────────────────────────
        // TWO IDENTITIES, decided here, before anything reads either:
        //
        //   convConceptId          — the curriculum LESSON. Owns progress.
        //   teachingTargetConceptId — what this turn TEACHES.
        //
        // They are the same value on an ordinary turn. They diverge when the
        // learner explicitly asks about another concept ("explain viscosity")
        // while sitting in a lesson: the Teaching Engine opens an excursion,
        // the turn teaches the requested concept, and the lesson is PAUSED —
        // StudentProgress, activeLessonSlug, TopicProgress and mastery are
        // all keyed to convConceptId and are untouched by any of this.
        //
        // Before this, one variable meant both things, so a learner's own
        // question could never become the turn's subject: the request was
        // resolved (if at all) inside the visual layer and discarded.
        const { resolveRequestedConceptId } = await import('@/lib/teaching/concept/requestedConcept')
        const { parseExcursionState, decideExcursion, buildExcursionDirective } =
          await import('@/lib/teaching/excursion')
        // What the tutor just said is lesson vocabulary: a term it used ("focal
        // length", "resultant") is asked about as the lesson's own term, not as a
        // request to travel to a concept that shares a word with it (L1).
        // The last three tutor messages, not one: the opening often introduces
        // the term and the latest reply may not repeat it (L3, 2026-09-30).
        const { recentAssistantTexts: recentTutorTextOf } = await import('@/lib/teaching/remediationOutputContract')
        const requestedConceptIdThisTurn = resolveRequestedConceptId(
          learnerAuthoredMessage, excursionLessonConceptId, subjectCode, undefined,
          recentTutorTextOf(learnSession.messages, MessageRole.ASSISTANT, 3),
        )
        // PHASE 4 — IS THIS A REPORTED KNOWLEDGE GAP RATHER THAN DISTRESS?
        //
        // Nothing new is read. The resolver above already ran on this exact
        // message on every turn, and its answer was already handed to
        // `decideExcursion`; what was missing is that nobody asked whether a
        // "don't know" turn had NAMED something. MEASURED before this existed:
        // "I don't know enough about the mole concept" resolved to
        // `chem.found.mole-concept` and opened nothing, because the branch that
        // opens a detour also demanded a request frame — so the learner named
        // exactly what to teach, was answered with a recovery script, and the
        // turn spent their affect budget for saying it.
        {
          const { classifyKnowledgeGap } = await import('@/lib/teaching/knowledgeGap')
          const { getKGNode } = await import('@/lib/curriculum/knowledgeGraph')
          knowledgeGapHoisted = classifyKnowledgeGap({
            failureState: recoveryKeyHoisted,
            resolvedConceptId: requestedConceptIdThisTurn,
            lessonConceptId: excursionLessonConceptId,
            lessonPrerequisites: excursionLessonConceptId
              ? (getKGNode(excursionLessonConceptId)?.prerequisites ?? null)
              : null,
          })
          if (knowledgeGapHoisted) {
            console.log('[knowledge-gap]', {
              concept: knowledgeGapHoisted.conceptId,
              relationship: knowledgeGapHoisted.relationship,
              signal: knowledgeGapHoisted.signal,
              lesson: excursionLessonConceptId,
            })
          }
        }
        // THE TOPIC THE CURRICULUM COULD NOT NAME.
        //
        // Only consulted when the resolver returned nothing. `namedTopicUnknownTo`
        // is deterministic and looks nothing up, so it names a topic the KG has
        // never heard of exactly as well as one it has — and it withholds a name
        // for anything about the topic ALREADY being taught, which is what keeps
        // "why?", "I am lost" and ordinary in-lesson follow-ups where they are.
        // See excursion.ts's UNRESOLVED TOPICS note.
        //
        // The comparison text is what this turn is actually teaching: the
        // lesson's own words, plus the open excursion's topic when there is one,
        // so a follow-up about the side topic continues it instead of restarting
        // it under a slightly different name.
        const priorExcursionState = parseExcursionState(
          (learnSession.contextSnapshot as Record<string, unknown> | null)?.excursion,
        )
        const requestedTopicTitleThisTurn = await (async () => {
          if (requestedConceptIdThisTurn) return null
          const { namedTopicUnknownTo } = await import('@/lib/teaching/visual/requestedTopic')
          const { getKGNode } = await import('@/lib/curriculum/knowledgeGraph')
          const lessonNode = excursionLessonConceptId ? getKGNode(excursionLessonConceptId) : null
          const activeTopic = priorExcursionState.active
            ? (priorExcursionState.targetTopicTitle
              ?? getKGNode(priorExcursionState.targetConceptId ?? '')?.title
              ?? '')
            : ''
          // WHAT WAS ACTUALLY TAUGHT includes the tutor's own last two replies
          // (2026-09-26). The KG description alone is one sentence, so a
          // follow-up about what the tutor had JUST explained ("why every term
          // is negative when n is the ground state", "the expected number of
          // isolated vertices") read as an unknown topic and opened a detour
          // that paused the lesson. Already-loaded rows; no new query. A topic
          // the tutor never mentioned still opens a detour exactly as before.
          const recentTutorText = learnSession.messages
            .filter((m) => m.role === MessageRole.ASSISTANT)
            .slice(0, 2)
            .map((m) => m.content.replace(/<!--[\s\S]*?-->/g, ' ').slice(0, 4000))
            .join(' ')
          // …and what the lesson's own authored figure labels (2026-09-30):
          // "what is the normal line?" in refraction opened a topic detour
          // because neither the KG sentence nor the last replies said
          // "normal", while the lesson figure labels exactly that line.
          // Labels AND stage narration (2026-09-30, phys.qm.wkb-approximation,
          // deployment c3183ed7): "why is the wave smaller after the barrier?"
          // opened a topic detour — "barrier" and the smaller wave are in the
          // figure's narration, not its labels — and Tier 3 replaced the
          // authored figure with a generated flowchart. Same definition the
          // visual continuity check in resolveVisual.ts reads.
          const { authoredFigureText } = await import('@/lib/teaching/visual/authoredFigureText')
          const taughtText = [
            lessonNode?.title ?? '',
            lessonNode?.description ?? '',
            activeTopic,
            recentTutorText,
            authoredFigureText(lessonNode ? excursionLessonConceptId : null),
          ].join(' ')
          return namedTopicUnknownTo(learnerAuthoredMessage, taughtText)?.title ?? null
        })()
        const excursionDecision = decideExcursion({
          state: priorExcursionState,
          message: learnerAuthoredMessage,
          lessonConceptId: excursionLessonConceptId,
          requestedConceptId: requestedConceptIdThisTurn,
          requestedTopicTitle: requestedTopicTitleThisTurn,
          // Phase 4: a reported gap is a third reason to open the SAME branch
          // an explicit request opens. It never changes WHICH concept opens —
          // excursion.ts requires it to equal `requestedConceptId`.
          knowledgeGapConceptId: knowledgeGapHoisted?.conceptId ?? null,
          // A DETOURED LEARNER ASKING TO BE ASSESSED IS ASKING TO GO BACK.
          // The same per-turn intent the move engine and the MCQ grader
          // already read — this consults it, never sets it. Closes a
          // PREREQUISITE detour only; see the branch in excursion.ts.
          wantsPractice: turnIntent.wantsPractice,
          lastAssistantAskedQuestion: excursionPriorAskedQuestion,
          // A TAP IS NOT A REQUEST. LessonScreen sends the full option TEXT, and
          // `looksLikeAnswer`'s length rule was calibrated for typed replies —
          // 3,098 of 4,280 live authored options exceed it, so tapping one could
          // be read as asking for a new topic (measured: a normal-force diagram
          // shown while teaching generalized coordinates). Passing the options
          // the server is offering lets that guard recognise a tap by exact
          // equality. `pendingMcqHoisted` is the CURRENT question only — it comes
          // from readPendingQuestion, which returns null on a lesson mismatch.
          offeredMcqOptions: pendingMcqHoisted?.options,
          // The lesson question on screen, and whether this message was graded
          // against it. An excursion records the question at opening; answering
          // exactly that question closes it as 'closed-answered-lesson' and the
          // turn counts for the lesson (see ExcursionState.heldQuestion).
          pendingQuestion: pendingMcqHoisted?.question ?? null,
          answeredPendingQuestion: mcqGradeHoisted !== null,
          // Phase 2: the turn read itself two contradictory ways. Hold the
          // teaching context rather than let either reading change it. This is
          // the ONE place ambiguity is given authority — everything else on
          // this axis (teaching target, mastery attribution, teaching title,
          // the visual target, the persisted excursion state) reads the
          // decision below, so one boundary governs all of it.
          ambiguous: turnIntent.ambiguous,
        })
        excursionDecisionHoisted = excursionDecision
        const teachingTargetConceptId = excursionDecision.targetConceptId ?? excursionLessonConceptId
        // Phase 0 provenance: the TEACHING TARGET, captured where it is decided.
        // Read-only copy; the const above remains the value everything uses.
        decisionConceptIdHoisted = teachingTargetConceptId
        // An excursion whose target is a topic the KG cannot name. It has no
        // concept id at all, so `teachingTargetConceptId` above has fallen back
        // to the LESSON's — correct for the blocks that need some concept to
        // exist, and wrong for anything that would then present the lesson's
        // material as the answer to the learner's question. The visual layer is
        // the one place that would, so it is given nothing to draw.
        const unresolvedTopicExcursion =
          excursionDecision.state.active && !excursionDecision.targetConceptId
        console.log('[excursion]', {
          lesson: excursionLessonConceptId,
          target: teachingTargetConceptId,
          requested: requestedConceptIdThisTurn,
          requestedTopic: requestedTopicTitleThisTurn,
          unresolvedTopic: excursionDecision.state.targetTopicTitle,
          transition: excursionDecision.transition,
          active: excursionDecision.state.active,
          returnTo: excursionDecision.returnToConceptId,
          turns: excursionDecision.state.turns,
        })
        // PREVALENCE MEASUREMENT — observability only, changes nothing.
        //
        // The pretty-printed line above is for reading one session by eye; it
        // cannot be aggregated and carries no session identity. This one is a
        // single JSON line per turn, so opens, closes, turns-held AND the
        // eligible-turn / eligible-session denominators all come from one
        // stream. `kind` separates the excursion LIFECYCLE from the turns it
        // spans, so a six-turn excursion is one open, not six.
        //
        // Instrumented HERE because this is the only site that calls
        // decideExcursion — the single owner of the transition — and it reads
        // the decision that has already been made. Nothing downstream consults
        // it. No database write; no learner text (see excursionTelemetry.ts).
        try {
          const { buildExcursionEvent, recordExcursionEvent } = await import('@/lib/teaching/excursionTelemetry')
          recordExcursionEvent(buildExcursionEvent({
            // The state as PERSISTED before this turn — the authority for how
            // long the excursion had been open, which the closing decision has
            // already reset to zero.
            priorState: priorExcursionState,
            decision: excursionDecision,
            lessonConceptId: excursionLessonConceptId,
            sessionId: learnSession.id,
            subject: subjectCode,
            turnReceivedAt,
          }))
        } catch { /* observability never breaks a turn */ }
        // ONE attribution question, asked once. Everything that would credit
        // THIS turn to the lesson — the phase/mastery ladder, the
        // TopicProgress checkpoint, the completion gate — reads this rather
        // than re-deciding. See excursion.ts's turnCountsForLesson().
        const { turnCountsForLesson } = await import('@/lib/teaching/excursion')
        const lessonTurnForLesson = turnCountsForLesson(excursionDecision)
        excursionActiveHoisted = !lessonTurnForLesson
        // The title of what this turn actually teaches. Null unless an
        // excursion is open, so ordinary turns keep the lesson's own title.
        // On an unresolved-topic excursion the title is the learner's own
        // words — there is no KG node to read one from, and reading the
        // lesson's would name the wrong thing in every block that uses this.
        excursionTeachingTitleHoisted = excursionDecision.state.active
          ? (excursionDecision.targetTopicTitle
            ?? (await import('@/lib/curriculum/knowledgeGraph')).getKGNode(teachingTargetConceptId ?? '')?.title
            ?? null)
          : null

        // Root-cause fix (completion-lock investigation): decide, once per
        // turn, whether a COMPLETED lesson's turn carries genuine new intent
        // distinct from the closed lesson. Reuses signals already computed
        // above/earlier this same turn — no new phrase list for the generic
        // cases, no subject-specific check:
        //   - an excursion is open/started this turn (decideExcursion, generic
        //     across every subject)
        //   - a requested concept/topic resolved this turn (also generic)
        //   - the message itself reads as a genuine question (the same test
        //     that fills conversationSummary.currentMessageIsQuestion)
        //   - F2 fix: the message reads as a distress/help-seeking utterance
        //     ("I still dont understand this", "I'm confused") — reuses
        //     `recoveryKeyHoisted` (recoveryGuard.ts's detectFailureState(),
        //     already computed for every turn above, completion state or
        //     not). PRODUCTION EVIDENCE: this exact phrase family was served
        //     the canned reflection question 3 times across two lessons in a
        //     real black-box session, because none of the other four signals
        //     fire on a plain confusion statement (no "?", no WH-opener, no
        //     concept/topic named, no excursion opened).
        //   - F2 fix: `isQuestionAnnouncement()` (lessonCompletion.ts) — a
        //     deliberately narrow, completion-only detector for "I have a/one
        //     question", the one production-observed phrasing none of the
        //     above five signals cover (it is neither a confusion statement
        //     nor itself interrogative). See that function's doc comment for
        //     why this is scoped here rather than broadening isGenuineQuestion.
        // When true, D0a (decisionEngine.ts) yields and the completion-block
        // "do NOT teach/ask" instruction gets the override addendum below, so
        // the learner's real question is routed and answered — the lesson
        // stays recorded COMPLETED regardless; nothing here reopens it.
        if (lessonCompletedHoisted) {
          const { isGenuineQuestion } = await import('@/lib/understanding/readers/conversationReader')
          const { isQuestionAnnouncement, asksWhetherLessonIsDone } = await import('@/lib/teaching/lessonCompletion')
          //   - PHASE 7M-A: the learner asks to PRACTISE or be QUIZZED on the
          //     lesson that just ended ("give me a practice problem", "quiz
          //     me"). Every signal above is about going ELSEWHERE (an
          //     excursion, a resolvable off-lesson concept, a named unknown
          //     topic) or about ASKING something (a question, a question
          //     announcement, distress). The one intent meaning "keep teaching
          //     me THIS" was structurally invisible, and Phase 7D made it more
          //     so: "practice problem" is deliberately resolved to NO concept
          //     and NO topic title, so disjuncts 2 and 3 can never fire for it.
          //
          //     PRODUCTION EVIDENCE (2026-08-25, phys.opt.total-internal-
          //     reflection): with the attempt COMPLETED at 0/0, "give me a
          //     practice problem" and then "no wait i dont want to stop, i want
          //     to practice" both returned the close script —
          //     newIntentAfterCompletion false, provider=deterministic,
          //     groq_invoked=false. A learner asking to keep working was told
          //     to press "Start next lesson".
          //
          //     Reuses Phase 7H's `wantsPractice`, read once per turn on the
          //     SAME object as `isQuestion` one line below. No new detector, no
          //     new state, and completion semantics are untouched: as this
          //     block's own header says, the lesson stays recorded COMPLETED
          //     and nothing here reopens it — D0a simply yields for this turn,
          //     exactly as it already does for a question or for distress.
          //   - A question about the lesson's OWN status ("is this lesson
          //     done?") is not new intent: the deterministic close answers it
          //     (live 2026-10-01 — the model said "not quite yet" on a
          //     COMPLETED lesson; see asksWhetherLessonIsDone).
          lessonCompletionRespectsNewIntentHoisted = excursionDecision.state.active
            || requestedConceptIdThisTurn != null
            || requestedTopicTitleThisTurn != null
            || (turnIntent.isQuestion && !asksWhetherLessonIsDone(message))
            || turnIntent.wantsPractice // Phase 7M-A
            || recoveryKeyHoisted !== null
            || isQuestionAnnouncement(message)
          if (lessonCompletionRespectsNewIntentHoisted) {
            const { buildLessonCompleteContinuationOverrideBlock } = await import('@/lib/teaching/lessonCompletion')
            systemPrompt += buildLessonCompleteContinuationOverrideBlock()
          }
        }

        // Session lifecycle (07 §8): boundary measured from real message
        // timestamps — the newest loaded message predates this turn's user
        // insert, so the gap is genuine learner inactivity, never LLM-claimed.
        {
          const { deriveEpisode, buildOpeningBlock, buildAffectCloseBlock, detectExplicitFinishRequest, forceClosing, shouldInjectAffectClose } = await import('@/lib/teaching/sessionLifecycle')
          const lastMsgAt = lastMessageAtMs
          const prevEpisode = (snapshot?.sessionEpisode && typeof snapshot.sessionEpisode === 'object')
            ? snapshot.sessionEpisode as import('@/lib/teaching/sessionLifecycle').SessionEpisode
            : null
          const prevLastSignal = (snapshot?.lastSignal && typeof snapshot.lastSignal === 'object')
            ? snapshot.lastSignal as { correctness?: boolean }
            : null
          // Computed once at the top of the turn, alongside the failure counter
          // it also scopes — see episodeBoundary's definition there.
          const boundary = episodeBoundary
          persistedEpisodeHoisted = prevEpisode
          sessionEpisodeHoisted = deriveEpisode(prevEpisode, boundary, turnReceivedAt, prevLastSignal)
          sessionEpisodeFreshHoisted = boundary
          // 07 §6 extension: an explicit, unambiguous "finish it now" outranks
          // the affect-failure-budget trigger — close immediately this turn
          // rather than waiting for a failure count to accumulate.
          if (turnIntent.wantsToStop) {   // Phase 1: the one authoritative read
            sessionEpisodeHoisted = forceClosing(sessionEpisodeHoisted)
          }

          // PHASE 3 — ARBITRATE THE TURN. Computed HERE because this is the
          // first point at which every claim is final: recovery was read at
          // the top of the turn, the learner's request likewise, completion is
          // known, and the episode has just taken its last mutation of the
          // turn. Everything downstream reads this verdict; nothing downstream
          // re-derives it.
          //
          // Claims only — no detector runs here. Each field is a value its
          // designated owner already produced.
          {
            // English reliability fix: the LEARNER_QUESTION claim reuses
            // `detectLearnerQuestion` — the SAME detector `buildTurnDirective`
            // (A.4, conversationState.ts:2282, "STUDENT QUESTION DETECTED:
            // address FIRST") already relies on for the identical concern.
            // Deliberately NOT `turnIntent.isQuestion` (`isGenuineQuestion`):
            // that reading is intentionally broader for ITS consumer
            // (`lessonCompletionRespectsNewIntentHoisted`, above) and, being
            // context-free, has a measured false positive here —
            // livenessEndToEnd.test.ts's real end-to-end L1 replay caught a
            // TYPED ANSWER, "where electrons are released", misread as a
            // genuine question because it opens with a WH-word.
            // `detectLearnerQuestion` requires an actual '?' AND a recognized
            // question-word pattern, which every one of that replay's typed
            // answers lacks. Belt and braces on top of that: `&&
            // pendingMcqHoisted === null`, so a hedged answer that DOES carry
            // a '?' ("is it the anode?") still can't claim this rung while a
            // probe from a PRIOR turn is genuinely pending — that case is
            // already, and more specifically, governed by
            // `noUnansweredProbeOnScreen`.
            const { detectLearnerQuestion, isLowSignalAcknowledgement } = await import('@/lib/teaching/conversationState')
            // Learner-Move Interpreter, Batch 6 (design doc §8 row 6, RECOVERY
            // rung ONLY — LEARNER_REQUEST is explicitly deferred to a future
            // commit per the doc's own "one rung per commit" instruction).
            // This is now the EARLIEST point in the turn that needs the
            // reading — earlier than Batch 5's own AUTONOMY/NAVIGATION site
            // (~L3227) — so stage A is hoisted here instead, and that later
            // site (and Batch 1's own shadow site, ~L7160+) reuse it via the
            // same `?? readLearnerMove(...)` fallback Batch 5 already
            // established, never recomputing. Its two inputs are both
            // already available: `isBareAckHoisted` is set at ~L2530 (well
            // above this block), `isLowSignalAcknowledgement` is pure and
            // message-only.
            //
            // DISTRESS fires iff `intent.failureState !== null`
            // (learnerMove.ts ~L243) — `intent` here is the SAME `turnIntent`
            // object `recoveryKeyHoisted = turnIntent.failureState` (~L2252)
            // already read. So `learnerMoveStageAHoisted.has('DISTRESS')` and
            // `recoveryKeyHoisted !== null` are the identical boolean by
            // construction, not by corpus — both are the same field on the
            // same object. This does NOT close design doc §4.4's gap
            // (`detectFailureState` vs `classifyConversation`'s wider
            // CONFUSION match) — DISTRESS is fed by the same
            // `detectFailureState` call `recoveryKeyHoisted` already was, so
            // whatever §4.4 misses, this still misses too. Widening that
            // detector is explicitly out of scope this batch (design doc
            // §8 row 6, "fixed separately").
            const { readsAsRequestToTutor } = await import('@/lib/teaching/mcq')
            const { readLearnerMove } = await import('@/lib/teaching/learnerMove')
            learnerMoveStageAHoisted = learnerMoveStageAHoisted ?? readLearnerMove(turnIntent, {
              isBareAcknowledgement: isBareAckHoisted,
              isLowSignalAcknowledgement: isLowSignalAcknowledgement(message),
            })
            // RC-C: see the declaration.
            spiralCloseQuizRequestHoisted = sessionEpisodeHoisted.phase === 'CLOSING'
              && sessionEpisodeHoisted.closedBy === 'spiral'
              && turnIntent.wantsPractice
            turnArbitrationHoisted = arbitrateTurn({
              knowledgeGapResolved: knowledgeGapHoisted !== null,
              recoveryActive: learnerMoveStageAHoisted.has('DISTRESS'),
              // Learner-Move Interpreter, Batch 7 (design doc §8 row 6's
              // second half, deferred by Batch 6 — that deferral's own stated
              // reason, "needs a new reading field/kind for ambiguity," was
              // WRONG: `LearnerMoveReading.ambiguous` already exists,
              // top-level, next to `.has()`). HELP_REQUEST fires iff
              // `intent.learnerRequest !== null` (learnerMove.ts) — the
              // identical field `turnIntent.learnerRequest !== null` already
              // read. `.ambiguous` is `intent.ambiguous` (= `turnIntent.
              // ambiguous`) carried through UNMODIFIED by both
              // `readLearnerMove` and `refineLearnerMove` — one assignment
              // site in the whole module, always a pass-through
              // (learnerMoveRequestEquivalence.test.ts proves both facts
              // structurally, not just by argument). `ambiguous` is still
              // the stop-carrying-a-question case Series A Phase 4 already
              // defers the close for — that rule is unchanged, only its
              // source moved from `turnIntent` to the reading that already
              // carries `turnIntent`'s own value forward.
              learnerRequestActive:
                learnerMoveStageAHoisted.has('HELP_REQUEST') || learnerMoveStageAHoisted.ambiguous,
              closing: sessionEpisodeHoisted.phase === 'CLOSING' && !spiralCloseQuizRequestHoisted,
              completionReady: lessonCompletedHoisted,
              // A REQUEST TO BE ASKED IS NOT A QUESTION TO ANSWER FIRST.
              // Synthetic-student after-run, 2026-09-24 (production 1f438cd,
              // phys.mech.displacement): "can we move faster? give me a
              // question" at CHECK and "can you check me with a question?" at
              // GUIDE carry a '?', so LEARNER_QUESTION owned the turn and
              // denied AUTHORED_PROBE ([arbitration] owner LEARNER_QUESTION,
              // [gate-eligibility] blockedBy arbitrationAllowsProbe) while the
              // same turn read PRACTICE_REQUEST. The learner asked for exactly
              // what the rung refused; answering "first" meant never.
              // + an explicit request to the tutor (2026-09-25, topos A/B: an
              // imperative follow-up was pre-empted by the probe gate). Same
              // reading the grader uses; see requestBeforeProbeGate.test.ts.
              genuineQuestionActive: (detectLearnerQuestion(turnIntent.message) || readsAsRequestToTutor(turnIntent.message))
                && pendingMcqHoisted === null
                && !turnIntent.wantsPractice,
            })
            const arb = turnArbitrationHoisted
            console.log('[arbitration]', {
              owner: arb.owner, overridden: arb.overridden, denied: arb.denied,
            })
          }

          if (boundary && sessionEpisodeHoisted.phase !== 'CLOSING') {
            // Spaced Retrieval Scheduler (Claude Recommendation #8, wired in
            // here per the follow-up recommendation): the session OPENING's
            // due-review count comes from the real forgetting-curve
            // scheduler (scheduleReviews/loadReviewQueue over Student
            // Intelligence). spacedRevision.ts's Library Mode call site
            // (the per-turn interval-ladder nudge that used to run above,
            // in the ADR 02 teaching-strategy section) has since been
            // removed as duplicated/conflicting responsibility — this
            // scheduler is now the ONLY review system for Library Mode.
            // School Mode's spacedRevision.ts call sites are untouched.
            // Fail-safe: a scheduler error never blocks the turn — it just
            // means no due-review nudge this opening.
            let dueReviewCount = 0
            try {
              const { loadReviewQueue } = await import('@/lib/teaching/retrieval/spacedRetrievalScheduler')
              const reviewQueue = await loadReviewQueue(userId, { now: new Date(turnReceivedAt) })
              dueReviewCount = reviewQueue.overdue.length + reviewQueue.dueToday.length
            } catch (err) {
              console.warn('[learn/chat] spaced retrieval scheduler unavailable — no due-review nudge this opening:', err)
            }
            // OPENING (07 §1 + §8 rules 2–3): engineered win first when
            // owed → one-breath continuity → due reviews BEFORE new content.
            //
            // NOT for a lesson that is already complete (2026-10-01, live,
            // mole concept): after a mastered lesson was closed, a reload
            // opened a fresh session, this block asked for "welcome, recap,
            // objective" — and "is this lesson done?" was answered "No, the
            // lesson isn't finished yet" while COMPLETE owned the turn.
            if (!lessonCompletedHoisted) systemPrompt += buildOpeningBlock({
              dueReviewCount,
              retroWinOwed: sessionEpisodeHoisted.retroWinOwed,
              isFreshBoundary: true,
              hadPreviousEpisode: prevEpisode !== null || lastMsgAt !== null,
              // P0-1: lesson one's objective/why-it-matters/connection is
              // fully owned by buildFirstLessonBlock (Step 3 below) — never
              // duplicate it here. For lesson 2+, only fire when a lesson
              // identity actually resolved this turn.
              lessonIntro: (!isFirstLessonContextHoisted && lessonCtx) ? {
                lessonTitle: lessonCtx.lessonTitle,
                lessonGoal: lessonCtx.lessonGoal,
                previousLessonTitle: studentProgress?.lastLessonTitle ?? null,
              } : null,
            })
          } else if (shouldInjectAffectClose({
            phase: sessionEpisodeHoisted.phase,
            excursionActive: excursionActiveHoisted,
            // Phase 4: an ambiguous turn defers the close for the same reason
            // an open excursion does — the learner has something outstanding.
            // See shouldInjectAffectClose for the production trace.
            ambiguousTurn: turnIntent.ambiguous,
            // PHASE 3 (defect D4): a distressed learner is met first. This
            // predicate carried no recovery term, so a CLOSING turn that was
            // ALSO a recovery turn emitted both blocks and let the model pick.
            // Deferred, never cancelled: the episode stays CLOSING (Phase 1),
            // so the close fires on the first turn that is not a rescue.
            arbitrationAllowsClose: (turnArbitrationHoisted ?? arbitrationUnavailable()).allows('SESSION_CLOSE')
              && !spiralCloseQuizRequestHoisted,
          })) {
            // Affect budget spent earlier this session (07 §6): the close
            // instruction holds until a boundary resets the episode.
            //
            // NOT while an excursion is open. This block orders the tutor to
            // stop and "forecast the next session", and mid-excursion that
            // rendered in production as "let's pause on that for today — next
            // time we will return to our lesson on scalar and vector
            // quantities", while the learner was still asking about the side
            // concept they had requested. The protection is DEFERRED, not
            // removed: the episode stays CLOSING, so the close fires on the
            // first lesson turn after the excursion ends.
            systemPrompt += buildAffectCloseBlock()
          }
        }

        // Step 4: placement verification — self-report is a hypothesis
        // (placement/01 §1). Scope: KG-backed subject, intermediate/advanced
        // claim, nothing completed yet, not yet verified (placementVerification.ts
        // header documents why beginners are excluded).
        const level = profile?.currentLevel === 'advanced' ? 'advanced'
          : profile?.currentLevel === 'intermediate' ? 'intermediate' : null
        const nothingCompleted = (studentProgress?.completedLessons?.length ?? 0) === 0

        // Root-cause fix (lesson-identity-corruption investigation):
        // `nothingCompleted` alone re-armed placement verification for a
        // learner who had already skip-advanced far past their placement
        // entry point (StudentProgress.currentLesson can move forward via
        // the skip/soft-advance path without ever writing to
        // completedLessons — Lesson 33 with completedLessons=[] is a
        // genuine, reachable state). A stale/mis-attributed probe result
        // then silently overwrote currentLesson with the level's entry
        // order (physics intermediate = "Dot and Cross Products", not a
        // coincidental index). Eligibility now also requires the learner's
        // ACTUAL current lesson to still be at-or-before their level's
        // placement entry point — the same authoritative curriculum-entry
        // computation already used for a brand-new learner's default
        // (line ~381 above), reused rather than reinvented, and no subject
        // is hardcoded. A genuinely fresh learner (no StudentProgress row,
        // or currentLesson still at the entry point) is completely
        // unaffected; a learner who has since progressed — by any means —
        // stops being eligible for downward placement adjustment.
        const placementEligible = level ? await (async () => {
          try {
            const { getKnowledgeGraph } = await import('@/lib/curriculum/knowledgeGraph')
            const { computeCurriculumEntryOrder } = await import('@/lib/curriculum/placement')
            const { isEligibleForPlacementVerification } = await import('@/lib/teaching/placementVerification')
            const graph = getKnowledgeGraph(subjectCode)
            const entryOrder = graph ? computeCurriculumEntryOrder(graph, level) : null
            return isEligibleForPlacementVerification({
              nothingCompleted, currentLesson: studentProgress?.currentLesson, entryOrder,
              taughtLesson: lessonCtx?.currentLesson ?? null,
            })
          } catch { return nothingCompleted } // degrade to the old behavior rather than block eligibility on an error
        })() : nothingCompleted

        // Red-team fix D3 (assessment/02 §1: "Placement… runs once, at
        // entry"): contextSnapshot is per-session, so without inheritance a
        // verified learner opening a NEW session before completing a lesson
        // would be re-probed. Inherit a CONCLUDED verification from the
        // learner's most recent other session in this subject. Narrow query:
        // only runs for the unverified-eligible population.
        if (level && placementEligible && !placementPrevHoisted) {
          try {
            const prevSession = await prisma.learnSession.findFirst({
              where: { userId, subjectId: learnSession.subjectId, id: { not: sessionId } },
              orderBy: { updatedAt: 'desc' },
              select: { contextSnapshot: true },
            })
            const prevSnap = prevSession?.contextSnapshot as Record<string, unknown> | null
            const prevPlacement = (prevSnap?.placementVerification && typeof prevSnap.placementVerification === 'object')
              ? prevSnap.placementVerification as import('@/lib/teaching/placementVerification').PlacementVerificationState
              : null
            if (prevPlacement?.verified) {
              placementPrevHoisted = prevPlacement
              placementInheritedHoisted = true
            }
          } catch { /* non-fatal — worst case is a redundant (bounded) re-verification */ }
        }

        // PHASE 3 (defect D6): this guard already excluded recovery, and nothing
        // else. A learner who had said "I'm done for today", or who had just
        // asked for a diagram, could still be handed a fresh placement probe.
        // Placement is a CONSUMER of the arbitration verdict rather than a rung
        // in it (see turnArbitration.ts for why), and it consumes NEW_QUESTION
        // because asking IS the action in conflict. The AWAIT branch below is
        // deliberately still reachable: a probe already on screen is being
        // GRADED, and dropping its tagging instruction would lose the answer.
        const placementMayAsk = (turnArbitrationHoisted ?? arbitrationUnavailable()).allows('NEW_QUESTION')
        if (level && resolvedConceptId && placementEligible && !(placementPrevHoisted?.verified) && !recoveryKeyHoisted) {
          const state = placementPrevHoisted ?? emptyPlacementState()
          if (snapshotPendingProbe) {
            // A probe question is already in flight — this turn's job is
            // tagging the answer, never stacking a second question
            // (conversation-engine/06 §1 question ceiling).
            systemPrompt += buildPlacementAwaitBlock(snapshotPendingProbe)
            placementProbeActive = true
            placementLevelHoisted = level
          } else if (placementMayAsk) {
            const probe = nextProbe(state)
            if (probe && lessonCtx) {
              systemPrompt += buildPlacementProbeBlock(probe, learnSession.subject.name, lessonCtx.lessonTitle)
              placementAskedProbeHoisted = probe
              placementLevelHoisted = level
            }
          }
        }

        // Step 3: deterministic first-lesson protocol (Blueprint Phase 1;
        // first-lesson/02 §2, 04 §1, 07). Last block = overriding rules.
        if (isFirstLessonContextHoisted) {
          systemPrompt += buildFirstLessonBlock(subjectCode)
          firstLessonActiveHoisted = true
        }

        // C.18-22: Math Speech layer — injected once for STEM subjects.
        {
          const { isStemSubject, buildMathSpeechBlock } = await import('@/lib/teaching/mathSpeech')
          if (isStemSubject(subjectCode)) {
            systemPrompt += buildMathSpeechBlock()
          }
        }

        // Phases C–G (2026-07-14): the conversation state machine. The
        // SERVER decides the teaching phase (OBSERVE→…→TRANSFER), whether
        // this turn teaches/shows/asks (Phase E counters), the question-
        // stage ceiling (no OBSERVE→calculation jumps), the response
        // length budget (Phase D — struggle shortens), worked-example-
        // first (Phase F), and whether a visual leads (Phase G). One
        // compact TURN DIRECTIVE carries the decisions; the LLM teaches
        // inside them instead of judging pacing itself.
        //
        // Mastery-gate rework: the state is read FIRST so the autonomy
        // path below can consult mastery evidence, and explicit learner
        // requests (diagram / real-life example / explain differently)
        // are detected deterministically and override the turn's move.
        {
          const {
            readConversationState, decideNextMove, responseBudget,
            buildTurnDirective, decideVisualFirst,
            buildAutonomyBlock,
            isLowSignalAcknowledgement,
            buildNavigationAcknowledgementBlock,
            detectLearnerQuestion, classifyAcknowledgementContext,
          } = await import('@/lib/teaching/conversationState')
          const {
            masteryVerified, buildMasteryGateBlock,
            detectLearnerRequest, buildLearnerRequestBlock,
            buildUnreadExplanationBlock,
          } = await import('@/lib/teaching/masteryGate')
          const { decideTeachingGranularity } = await import('@/lib/teaching/teachingGranularity')
          const convConceptId = libraryConceptNodeIdHoisted ?? snapshotCurrentConceptId ?? resolvedConceptId ?? null
          conversationStateHoisted = readConversationState(snapshot?.conversationState, convConceptId)

          // A2b — MEASURE THE SILENT RESET.
          //
          // readConversationState discards the whole ladder when the stored
          // concept differs from this turn's: phase back to OBSERVE,
          // `demonstrated` false, `correctAtCheck` 0. Correct when the learner
          // really moved on; an invisible lesson restart otherwise. A1 found
          // its footprint — 15 of 16 long OBSERVE sessions had `turnsOnConcept`
          // 0-1 after 11-29 learner turns — but could not name the cause,
          // because the per-turn concept id was never recorded.
          //
          // `convConceptId` is a three-way fallback, so WHICH source supplied
          // it is the first thing to know: if one turn is keyed on the Library
          // node and the next on the snapshot or the resolver, the ids differ
          // and the ladder is wiped without anything being wrong with the
          // learner. Logged, never acted on — this must not change what it
          // measures.
          try {
            const { inspectConversationStateRead } = await import('@/lib/teaching/conversationState')
            const diag = inspectConversationStateRead(snapshot?.conversationState, convConceptId)
            if (diag.reset) {
              console.log('[ladder-reset] ' + JSON.stringify({
                reason: diag.reason,
                storedConceptId: diag.storedConceptId,
                currentConceptId: diag.currentConceptId,
                conceptSource: libraryConceptNodeIdHoisted ? 'library-node'
                  : snapshotCurrentConceptId ? 'snapshot'
                  : resolvedConceptId ? 'resolver' : 'none',
                libraryConceptNodeId: libraryConceptNodeIdHoisted ?? null,
                snapshotCurrentConceptId: snapshotCurrentConceptId ?? null,
                resolvedConceptId: resolvedConceptId ?? null,
                sessionId: learnSession.id,
              }))
            }
          } catch { /* telemetry only — a measurement must never break a turn */ }


          // S2 (Runtime Redesign Mission Part 5): objective state resets on
          // the same conceptId change conversationState does — one
          // objective per concept, see objectiveModel.ts's scope note.
          const { readObjectiveState } = await import('@/lib/teaching/objectiveModel')
          objectiveStateHoisted = readObjectiveState(snapshot?.objectiveState, convConceptId)

          // Loop 2: read narrative state for this concept's teaching arc
          {
            const { readNarrativeState } = await import('@/lib/teaching/narrativeTracker')
            // PHASE B: keyed to the same concept objectiveState and
            // conversationState are keyed to, one line above. The arc belongs
            // to a LESSON (this module's own first line), and without a key it
            // was a session-wide monotonic flag — lesson B inherited lesson A's
            // completed arc and skipped its own hook.
            narrativeStateHoisted = readNarrativeState(snapshotNarrativeState, convConceptId)
          }

          // Learner-Move Interpreter, Batch 5 (design doc §8 row 5): stage
          // A's only inputs are `turnIntent` (read once, ~L377) and
          // `isBareAcknowledgement`/`isLowSignalAcknowledgement` (pure,
          // message-only). Reused, not recomputed, at Batch 1's own stage-A
          // site (~L7141+, below).
          //
          // SUPERSEDED BY BATCH 6 (design doc §8 row 6): this site is no
          // longer the EARLIEST consumer — `arbitrateTurn`'s RECOVERY rung
          // (~L2954, well above this block) now needs the reading first, so
          // stage A is computed there instead and this site reuses it via
          // the same `?? readLearnerMove(...)` fallback Batch 1's own site
          // already established, never recomputing. The fallback is purely
          // defensive (identical pure inputs, so a genuine second computation
          // here would equal the first) — kept in case a future edit ever
          // separates these two sites' reachability. Original assignment,
          // preserved for history:
          //
          //   const { readLearnerMove } = await import('@/lib/teaching/learnerMove')
          //   learnerMoveStageAHoisted = readLearnerMove(turnIntent, {
          //     isBareAcknowledgement: isBareAckHoisted,
          //     isLowSignalAcknowledgement: isLowSignalAcknowledgement(message),
          //   })
          const { readLearnerMove } = await import('@/lib/teaching/learnerMove')
          learnerMoveStageAHoisted = learnerMoveStageAHoisted ?? readLearnerMove(turnIntent, {
            isBareAcknowledgement: isBareAckHoisted,
            isLowSignalAcknowledgement: isLowSignalAcknowledgement(message),
          })

          // P3 — Learner autonomy, now mastery-gated (Bug 4): "next topic"
          // with verified mastery is honored as before; before mastery it
          // becomes an explicit Continue Learning / Skip Anyway choice —
          // the model is FORBIDDEN from emitting [LESSON_COMPLETE] (and the
          // response-side gate strips it regardless). Never a silent skip.
          if (learnerMoveStageAHoisted.has('AUTONOMY')) {
            evidenceAutonomyHoisted = true
            // An open excursion pauses the lesson, so "move on" cannot mean
            // "finish the lesson" this turn: both branches below invite
            // [LESSON_COMPLETE] (buildAutonomyBlock outright, the narrative
            // close as its precondition). The gate would strip the tag anyway
            // — this stops the tutor from writing the closing summary that
            // produced "That's SI Units and Measurement finished" on top of a
            // Viscosity figure. The excursion directive already tells it what
            // to do with the request.
            if (excursionActiveHoisted) {
              // nothing: the EXCURSION DIRECTIVE governs this turn.
            } else if (masteryVerified(conversationStateHoisted)) {
              // Loop 2: even with mastery verified, if the narrative arc is
              // incomplete, inject a close block instead of full autonomy —
              // the tutor must circle back before concluding.
              const { narrativeComplete, buildNarrativeCloseBlock } = await import('@/lib/teaching/narrativeTracker')
              if (!narrativeComplete(narrativeStateHoisted!)) {
                systemPrompt += buildNarrativeCloseBlock(lessonCtx?.lessonTitle ?? 'this concept')
              } else {
                systemPrompt += buildAutonomyBlock()
              }
            } else {
              systemPrompt += buildMasteryGateBlock()
              masteryGatePendingHoisted = true
            }
          } else if (learnerMoveStageAHoisted.has('NAVIGATION') && !excursionActiveHoisted) {
            // A.2: explicit navigation ("teach me about X", "go back to Y")
            // is acknowledged warmly; mastery-verified → auto-complete so
            // the system can navigate; otherwise note what's left.
            navigationRequestHoisted = true
            systemPrompt += buildNavigationAcknowledgementBlock()
          }

          const workedExampleFirst =
            snapshotSessionFailureCount >= 2 || strategyHoisted === 'FOUNDATION_REBUILD'
          const { decideNextMoveDetailed } = await import('@/lib/teaching/conversationState')
          // ── EOS v2 Capability Model (arch §4.2) ──────────────────────────
          // Session tier per CAPABILITY_MODEL_DESIGN §3.1: the state rides
          // contextSnapshot, read here and folded at persist. Stated inability
          // is server-detected from the learner's own words and trusted
          // instantly (design §2.1) — never LLM-detected.
          const capMod = await import('@/lib/teaching/capabilityModel')
          capabilityStateHoisted = capMod.readCapabilityState(snapshot?.capabilities)
          // Durable tier: contextSnapshot is per-LearnSession, so a new session
          // starts with an empty cache. Rehydrate it from the evidence spine —
          // the spine's projection is itself produced by foldCapability over
          // the durable log, so this cannot diverge from replay and cannot
          // double-count. Cold cache only: one extra read per NEW session, none
          // per turn.
          // ── EGRESS-1: THE COMMENT ABOVE WAS THE INTENT, NOT THE BEHAVIOUR ──
          //
          // "Cold cache only: one extra read per NEW session, none per turn."
          // That is what this was meant to do. What it did was replay the
          // learner's ENTIRE event log on EVERY TURN, because an empty
          // capability cache is indistinguishable from an unhydrated one:
          // `readCapabilityState` returns {} for both, and the persist below
          // only wrote `capabilities` when the result was NON-empty. So for
          // any learner who had never triggered a capability observation —
          // the common case — nothing was ever recorded, the guard stayed
          // true, and the next turn replayed again. The log grows every turn,
          // so the cost grew with it.
          //
          // MEASURED IN PRODUCTION (pg_stat_statements, since 2026-07-05):
          //   219,295 calls · 105,862,902 rows returned · ~46.9 GB
          //   from a table holding 44,323 rows — the whole table, 2,389 times
          //   over. That is ~23 GB/month against a 5.5 GB egress quota, and
          //   it is essentially the entire bill on its own.
          //
          // The fix is to record the ATTEMPT, not just a non-empty result.
          // `capabilitiesHydrated` is written below whether or not anything
          // was found, so "looked and found nothing" is remembered.
          //
          // ── EGRESS-2 (layered on EGRESS-1 above) ──────────────────────────
          // EGRESS-1 bounded this to once per genuinely-new session, but the
          // bounded call still replayed the learner's ENTIRE spine event log
          // to answer a question only ONE event type (CapabilityObserved) can
          // affect — see fold.ts's foldEvent switch. For a heavily-used
          // learner (hundreds of sessions), that one-time-per-session cost is
          // itself large and recurs on every new session. Replaced the full
          // (unfiltered) replay below with a type-filtered one, which
          // fetches only CapabilityObserved rows via the existing
          // @@index([learnerId, type]) index — provably identical result,
          // see spineCapabilityReplayScope.test.ts.
          if (Object.keys(capabilityStateHoisted).length === 0
              && snapshot?.capabilitiesHydrated !== true) {
            try {
              const { replayCapabilityProjection } = await import('@/lib/evidence-spine/replay')
              const capabilityProjection = await replayCapabilityProjection(prisma, userId)
              capabilityStateHoisted = capMod.hydrateFromProjection(capabilityProjection)
              capabilitiesHydratedThisTurn = true
            } catch {
              // Fail-open: an unavailable spine means no inherited capabilities,
              // never a broken turn. An empty state blocks nothing. The marker
              // is deliberately NOT set — a failed read must be retried, not
              // remembered as an answer.
            }
          }
          const statedNo = capMod.detectStatedInability(message)
          if (statedNo.length > 0) {
            const statedObs = statedNo.map((capabilityId) => ({
              capabilityId, direction: 'stated_no' as const, diagnostic: true,
            }))
            // Durable too: a learner saying "I can't divide" must survive the
            // session, so the observation goes to the spine as well as the cache.
            capabilityObservationsHoisted = statedObs
            capabilityStateHoisted = capMod.foldCapabilityState(capabilityStateHoisted, statedObs)
          }
          requiredCapabilitiesHoisted = capMod.requiredCapabilities(convConceptId)
          // Band 2 (questionLegality.ts): evidenced prior knowledge makes a
          // diagnostic question answerable even before anything is taught.
          // A resumed concept with real progress is exactly that case.
          const hasEvidencedPriorKnowledge =
            (studentProgress?.completedLessons?.length ?? 0) > 0
          const moveDecision = decideNextMoveDetailed(conversationStateHoisted, {
            recoveryTurn: recoveryKeyHoisted !== null,
            workedExampleFirst,
            // PHASE 7H: an explicit "quiz me" reaches the GUIDE branch of the
            // move heuristic, and nothing else. Read from turnIntent — the one
            // authoritative read of the message (Phase 1) — rather than
            // re-detecting here, so this can never disagree with the reading
            // every other consumer sees.
            practiceRequested: turnIntent.wantsPractice,
            legality: {
              hasEvidencedPriorKnowledge,
              capabilityState: capabilityStateHoisted ?? undefined,
              requiredCapabilities: requiredCapabilitiesHoisted,
            },
          })
          const nextMove = moveDecision.move
          legalityBlockedReasonHoisted = moveDecision.blockedReason
          // The length budget the route actually applies this turn. Hoisted so
          // the parity observer compares the REAL value rather than restating
          // the formula — a restated formula would agree with itself even if
          // the route changed.
          routeMaxParagraphsHoisted = firstLessonActiveHoisted
            ? 2
            : responseBudget(
                contentRegister,
                conversationStateHoisted.consecutiveFailures,
                // The success term. ConversationState is already the owner of
                // demonstrated mastery on this concept; the budget simply had
                // no input for it, so pacing could never respond to success.
                conversationStateHoisted.correctAtCheck + conversationStateHoisted.correctAtPractice,
              )
          // Single move owner (kernel/policyMove) — computed once here and
          // reused by the shadow pipeline and the verifier context, so the two
          // can never disagree about what move this turn is.
          {
            const { toPolicyMove, maxQuestionsFor } = await import('@/lib/kernel/policyMove')
            kernelPolicyMoveHoisted = toPolicyMove({
              recoveryKey: recoveryKeyHoisted,
              episodePhase: sessionEpisodeHoisted?.phase,
              ladderMove: nextMove,
            })
            kernelMaxQuestionsHoisted = maxQuestionsFor(kernelPolicyMoveHoisted)
          }
          // EOS M1: record the decision facts for the spine (observation only).
          evidenceMoveHoisted = nextMove
          evidenceWorkedExampleFirstHoisted = workedExampleFirst
          const { PHASE_MAX_QUESTION_STAGE } = await import('@/lib/teaching/conversationState')
          evidenceStageCeilingHoisted = PHASE_MAX_QUESTION_STAGE[conversationStateHoisted.phase]
          const { detectVisual } = await import('@/lib/school/visuals/detectVisual')
          const { getConceptVisualType, lookupConceptVisual } = await import('@/lib/teaching/visualRegistry')
          const registryVisual = getConceptVisualType(convConceptId)
          // Same lookup, same concept id — the legal set for this concept.
          allowedVisualsHoisted = lookupConceptVisual(convConceptId)?.all ?? null
          const availableVisual = registryVisual ?? detectVisual({
            subjectSlug: subjectCode,
            chapterTitle: lessonCtx?.unitTitle ?? '',
            lessonTitle: lessonCtx?.lessonTitle,
          })
          cueObservations.availableVisual = availableVisual
          cueObservations.visualDetectionRan = true
          availableVisualHoisted = availableVisual
          // VIE integration point (Visualization Migration, phase 1 — additive
          // only). Runs the Visualization Intelligence Engine against the VKR
          // for this turn's concept and records the result for observability.
          // Deliberately does NOT influence availableVisual/responseVisual —
          // ADR 12's live renderer selection above remains the sole rendering
          // authority until the VKR reaches coverage parity; see CueObservations
          // .visualizationIntent's own doc comment for why.
          {
            const { buildVisualIntentFromRegistry } = await import('@/lib/teaching/visualIntelligenceEngine')
            cueObservations.visualizationIntent = buildVisualIntentFromRegistry(convConceptId)
            cueObservations.vieExecuted = true
          }
          // D.23-30: Visual Intelligence block for the conversation state
          // machine path. ADR 15: alreadyShown now uses RRM ground truth
          // instead of the phase-counter heuristic.
          const { buildRenderedRealityBlock } = await import('@/lib/teaching/renderedRealityModel')
          // M1: buildVisualIntelligenceBlock() used to be injected here whenever
          // the resolver was disabled. It is built from detectVisual()'s keyword
          // match on the LESSON TITLE, so it could name a different figure than
          // the one actually being attached — two conflicting visual
          // instructions in one prompt, and the observed source of the tutor
          // describing a figure the learner is not looking at. The Visual
          // Contract is now the only visual instruction in the prompt, always.
          // ADR 15: inject RENDERED REALITY block — ground truth of what
          // the learner's screen currently shows.
          systemPrompt += buildRenderedRealityBlock(snapshotRRMLog)
          // Bugs 5/6/7 — explicit learner requests are detected in code and
          // dispatched as forced TeachingActions, injected AFTER the turn
          // directive so they override the phase's default move. A diagram
          // request also overrides Phase G's ask-turn visual suppression.
          learnerRequestHoisted = turnIntent.learnerRequest  // Phase 1
          figureQuestionHoisted = (await import('@/lib/teaching/masteryGate')).asksAboutTheFigure(learnerAuthoredMessage)
          // BIO-013 (2026-10-05, bio.sys.metabolic-network-modelling #161): a bare
          // "what is this?" with a figure on screen was answered "Do you mean the
          // FBA box or the Kinetic models box?" — it is a question about the
          // figure, answered from the figure (PHYS-021 contract). Only while a
          // figure is held; otherwise "this" is the lesson idea and nothing changes.
          if (!figureQuestionHoisted && /^\s*(?:and\s+)?what\s+(?:is|'s)\s+(?:this|that|it)\s*\??\s*$/i.test(learnerAuthoredMessage)
            && typeof ((learnSession.contextSnapshot as { visualSession?: { conceptId?: unknown } } | null)?.visualSession?.conceptId) === 'string') {
            figureQuestionHoisted = true
          }
          // Visualization Registry Phase 2: an explicit "show me a diagram"
          // request with a known visual is FORCED to render server-side —
          // never left to the LLM's discretion to emit (or skip) the tag.
          const { shouldForceVisualRender } = await import('@/lib/teaching/visualRegistry')
          // P1 (task 3): tier 3 of the explain_differently escalation ladder
          // ("Visualization, through the existing Visualization Registry") is
          // force-rendered exactly like an explicit diagram request once this
          // concept has needed remediation 3+ times this session — reuses the
          // same registry-first force-render mechanism, never a new pipeline.
          const remediationTier = conversationStateHoisted.remediationCount
          const explainDifferentlyNeedsVisual =
            learnerRequestHoisted === 'explain_differently' && remediationTier >= 3 && availableVisual !== null
          forceVisualRenderHoisted =
            shouldForceVisualRender(learnerRequestHoisted, availableVisual) || explainDifferentlyNeedsVisual

          // ── THE visual authority ──────────────────────────────────────────
          // Decide the turn's visualization here, BEFORE the LLM, from the
          // concept the learner actually asked about — never from the model's
          // prose. Runs unconditionally: there is no longer a second pipeline
          // for it to be switched against, so a flag choosing between
          // authorities would have nothing to choose.
          //
          // FAILS CLOSED. A throw is not a licence to guess: it yields the same
          // NO-FIGURE decision as an honest decline, so the learner sees text
          // and the tutor is told the screen is empty.
          {
            try {
              const { resolveVisualForTurn } = await import('@/lib/teaching/visual/resolveVisual')
              // Every generation attempt this turn makes — accepted or
              // rejected — is written down. Purely additive: the sink is read
              // by nothing on this path, and a failure inside it is swallowed,
              // so it can never change what the learner sees.
              // …and a figure a human already approved is served ahead of
              // generating a new one, which is what makes the review queue
              // reach a learner at all.
              //
              // The budget reader is what bounds generation now that
              // eligibility is a rule rather than a typed list of ids: an
              // unreadable count is treated as exhausted, so the bound fails
              // in the safe direction.
              const { prismaGenerationOutcomeSink, findActiveVisualFigure, hasActiveVisualFigure, prismaBudgetReader } =
                await import('@/lib/teaching/visual/generationOutcomeStore')
              const { buildVisualContractBlock } = await import('@/lib/teaching/visual/visualContract')
              // The SPECIFIC form the learner named, if any. Reported to the
              // contract only — it never selects or reorders a figure.
              const { requestedVisualForm } = await import('@/lib/teaching/masteryGate')
              const { parseVisualSession } = await import('@/lib/teaching/visual/session')
              // Visual continuity: the figure already on the learner's screen,
              // read back from contextSnapshot. Without this the resolver would
              // re-derive a visual from each message in isolation — which is how
              // an ANSWER ("the starting point") could swap a vector figure for
              // a geometry one mid-correction.
              const activeVisualSession = parseVisualSession(
                (learnSession.contextSnapshot as Record<string, unknown> | null)?.visualSession,
              )
              // THE PER-SESSION GENERATION BUDGET's counter.
              //
              // The daily budget is read from the outcome table because every
              // instance writes there. A SESSION has no such table, and adding
              // one would be a migration for a counter — so the count rides the
              // snapshot this route already writes every turn, which is
              // per-session by construction and survives across lambdas because
              // it is a database row.
              //
              // Read defensively: a missing, corrupt or negative value must not
              // hand the session an unbounded budget, so anything unusable
              // counts as zero spent ONLY when it is genuinely absent, and a
              // malformed number is treated as the cap rather than as zero.
              const rawGenCount = (learnSession.contextSnapshot as Record<string, unknown> | null)
                ?.visualGenerationCount
              const visualGenerationCount =
                rawGenCount === undefined || rawGenCount === null
                  ? 0
                  : typeof rawGenCount === 'number' && Number.isFinite(rawGenCount) && rawGenCount >= 0
                    ? Math.floor(rawGenCount)
                    : Number.MAX_SAFE_INTEGER
              visualGenerationCountHoisted = visualGenerationCount
              // ONE authority, including runtime generation: curated figure ->
              // engine-generated figure -> no figure. Awaited because the
              // engine may call the model; a cached or flag-off path returns
              // without any network at all.
              const decision = await resolveVisualForTurn({
                message,
                // THE TEACHING TARGET, not the lesson: on an excursion the
                // figure must depict what is being taught. The excursion's
                // return anchor and open/closed state come from the Teaching
                // Engine — the visual layer never decides either.
                //
                // NULL on an unresolved-topic excursion. The teaching target
                // there is a title the curriculum cannot name, so there is no
                // concept to depict; passing the fallback would let the
                // resolver introduce a NEW figure of the paused lesson while
                // the tutor answers about something else. A figure already on
                // the learner's screen is still left to continuity, and keeps
                // its own identity — see excursion.ts's directive rule (6).
                lessonConceptId: unresolvedTopicExcursion ? null : teachingTargetConceptId,
                excursionReturnToConceptId: excursionDecision.returnToConceptId,
                excursionActive: excursionDecision.state.active,
                // The same lesson vocabulary the excursion decision read, so the
                // figure cannot name a different concept than the teaching layer.
                recentTutorText: (await import('@/lib/teaching/remediationOutputContract'))
                  .recentAssistantTexts(learnSession.messages, MessageRole.ASSISTANT, 3),
                // The excursion just opened or switched onto a topic the KG
                // cannot name — release a held figure even though the
                // learner's own words didn't read as an EXPLICIT request
                // (requestLeavesActiveFigure's own narrower detector). The
                // excursion system already recognised the topic drift with
                // its wider, curriculum-aware detector; reuse that finding
                // rather than loosening the general-purpose one. See
                // ResolveVisualInput.excursionJustLeftFigure's doc.
                excursionJustLeftFigure:
                  unresolvedTopicExcursion
                  && (excursionDecision.transition === 'started'
                    || excursionDecision.transition === 'switched'),
                subject: subjectCode,
                learnerRequest: learnerRequestHoisted,
                remediationTier,
                activeSession: activeVisualSession,
                // 7N-1(ii): any question, ours or the model's — the visual
                // layer cares what the learner is responding to.
                lastAssistantAskedQuestion:
                  (conversationStateHoisted?.teachSegmentsSinceQuestion ?? 0) === 0
                  && conversationStateHoisted?.taughtThisSession === true,
                // A TAP IS NOT A REQUEST. LessonScreen sends the full option TEXT, and
                // `looksLikeAnswer`'s length rule was calibrated for typed replies —
                // 3,098 of 4,280 live authored options exceed it, so tapping one could
                // be read as asking for a new topic (measured: a normal-force diagram
                // shown while teaching generalized coordinates). Passing the options
                // the server is offering lets that guard recognise a tap by exact
                // equality. `pendingMcqHoisted` is the CURRENT question only — it comes
                // from readPendingQuestion, which returns null on a lesson mismatch.
                offeredMcqOptions: pendingMcqHoisted?.options,
              }, {
                outcomeSink: prismaGenerationOutcomeSink,
                findApprovedFigure: findActiveVisualFigure,
                // In-memory "does it have one?" — lets an approved figure beat a
                // subject-wide card without a per-turn read (resolveVisualForTurn step 1).
                hasApprovedFigure: (id: string) => hasActiveVisualFigure(id),
                budgetReader: prismaBudgetReader,
                // Without this the resolver's session cap was accepted and
                // never supplied, so `checkBudgets` skipped it entirely and one
                // learner could generate without a per-session bound.
                sessionGenerationCount: visualGenerationCount,
                // GROUNDING FOR AN OFF-CURRICULUM TOPIC. The lesson's own title
                // and description are what the tutor is teaching from, so they
                // are what a figure of it must be drawn from and judged
                // against. Absent or too thin, the engine declines rather than
                // guessing from a bare title.
                // The lesson's own title and goal — which is exactly the case
                // this path exists for: route.ts's own comment names "Subject
                // Library subjects without a knowledge graph (Spanish,
                // JavaScript, etc.)", and those have never been able to receive
                // a figure. Thin or missing text is declined by the identity
                // rule rather than guessed at.
                runtimeTopic: {
                  title: lessonCtx?.lessonTitle ?? null,
                  description: lessonCtx?.lessonGoal ?? null,
                },
                // GROUNDING FOR A TOPIC THE LEARNER NAMED THAT THE CURRICULUM
                // DOES NOT CONTAIN. Their OWN earlier messages, oldest first —
                // never the tutor's, because judging generated output against
                // generated prose asks a model whether it agrees with itself.
                // Thin or absent, the engine declines; it never writes a
                // description in order to have one.
                priorLearnerMessages: [...learnSession.messages]
                  .reverse()
                  .filter((m) => m.role === MessageRole.USER)
                  .map((m) => m.content),
              })
              visualDecisionHoisted = decision
              // The contract tells the model what is ALREADY on screen, so it
              // teaches to that figure instead of deciding whether one exists.
              // The learner asked to be shown something. When no figure is
              // available the contract now says so out loud instead of letting
              // the turn read as though nothing was asked.
              systemPrompt += buildVisualContractBlock(decision, {
                learnerAskedForAVisual: learnerRequestHoisted === 'diagram',
                learnerAskedAboutTheFigure: figureQuestionHoisted,
                requestedForm: turnIntent.visualForm,  // Phase 1
              })
              if (decision.payload?.renderer === 'card') {
                // Keep the legacy hoisted vars coherent for the RRM log and the
                // canonical-ownership clamp further down.
                availableVisualHoisted = decision.payload.visualType
                allowedVisualsHoisted = decision.allowed
              }
              console.log('[visual-v2]', {
                concept: decision.conceptId,
                excursion: decision.excursion,
                purpose: decision.purpose,
                representation: decision.representation,
                renderer: decision.payload?.renderer ?? 'none',
                graphical: decision.graphical,
                provenance: decision.provenance,
                continuity: decision.continuityReason,
                heldTurns: decision.session?.turns ?? 0,
              })
            } catch (err) {
              // FAIL CLOSED. Previously this set the decision to null, which
              // handed the turn to four prose-keyword pipelines — a resolver
              // crash was the most likely way to get a WRONG figure. Now the
              // failure is itself a decision: no figure, and a contract that
              // tells the tutor the screen is empty.
              console.warn('[visual] resolver failed — no figure this turn:', err)
              try {
                const { noFigureDecision } = await import('@/lib/teaching/visual/types')
                const { buildVisualContractBlock } = await import('@/lib/teaching/visual/visualContract')
                const decision = {
                  ...noFigureDecision('resolver-error', teachingTargetConceptId, null, 'explain' as const),
                  continuityReason: 'resolver-error',
                  session: null,
                }
                visualDecisionHoisted = decision
                // A resolver crash is still a turn where the learner asked to
                // be shown something. They get the same acknowledgement they
                // would get from an honest decline — the failure is ours, and
                // silence would read to them exactly like being ignored.
                systemPrompt += buildVisualContractBlock(decision, {
                  learnerAskedForAVisual: learnerRequestHoisted === 'diagram',
                  learnerAskedAboutTheFigure: figureQuestionHoisted,
                })
              } catch {
                // Even the no-figure path failed. Leave the decision null; the
                // unconditional clamp below still clears every visual channel,
                // so the turn degrades to text rather than to a guessed figure.
                visualDecisionHoisted = null
              }
            }
          }
          // Brain SHADOW MODE (production migration Phase 1/4). Runs the
          // completed Brain alongside the legacy path and LOGS ONLY: no value
          // computed here is read by any production code path, no LLM call is
          // made, and captureShadow() never throws. Gated on
          // BRAIN_RUNTIME_MODE, which defaults to off — with the flag unset
          // this block does nothing at all.
          // ── V2 IS THE ONLY SOURCE OF "WHAT CAN BE SHOWN" ───────────────────
          // `availableVisual` above is the LEGACY answer — the raw registry card
          // or a chapter-title keyword guess — and it knows nothing of
          // retirement, domain safety or scope. It was only overwritten when
          // the V2 decision was a card, so on a NO-FIGURE decision it survived
          // into the learner-request directive: phys.em.lc-circuits (retired —
          // its card has neither an inductor nor a capacitor) told the model
          // "Lead with the visual: emit the VISUAL:circuit_diagram tag first,
          // then … pointing at what to look at", and the clamp then served no
          // figure. Every downstream consumer now reads the decision's own
          // card, or nothing: a scene/spec figure is reported through
          // `visualAlreadyAttached`, and no decision means no figure — the same
          // rule the authority clamp applies at assembly.
          {
            const d = visualDecisionHoisted
            const card = d?.graphical === true && d.payload?.renderer === 'card' ? d.payload : null
            availableVisualHoisted = card ? card.visualType : null
            allowedVisualsHoisted = card ? (d?.allowed ?? [card.visualType]) : null
          }
          const { currentBrainMode, BrainMode } = await import('@/lib/teaching/runtime/brainRuntimeEntry')
          if (currentBrainMode().mode !== BrainMode.OFF) {
            try {
              const { captureShadow, compareToLegacy, summariseShadow } =
                await import('@/lib/teaching/runtime/brainShadow')
              const shadow = captureShadow({
                message,
                activeLessonConceptId: convConceptId,
                subjectSlug: subjectCode,
                language: teachingLang,
                previousConceptId: snapshotCurrentConceptId,
                learnerRequest: learnerRequestHoisted,
              })
              if (shadow) {
                const mismatches = compareToLegacy({
                  conceptId: convConceptId,
                  visualResolved: availableVisual !== null,
                  learnerRequest: learnerRequestHoisted,
                }, shadow)
                console.log(summariseShadow(shadow, mismatches))
                for (const m of mismatches) {
                  console.log(`[brain/shadow] mismatch ${m.kind}: legacy=${m.legacy} brain=${m.brain} — ${m.note}`)
                }
              }
            } catch {
              // Shadow mode must never affect a turn.
            }
          }
          // One detection, two consumers: the turn directive below and the
          // conversation-state fold after the LLM call.
          lowSignalAckHoisted = isLowSignalAcknowledgement(message)
          // THIS turn's server grade, when it was against an authored key, is
          // what the acknowledgement must answer — not the previous turn's
          // SIGNAL. Synthetic run 2026-09-25 (phys.mech.force, beginner): a
          // right answer after two misses was told "This is genuinely tricky —
          // let me try a completely different angle". A model-invented key is
          // left out, as everywhere else that states a verdict.
          const { probeKeyIsAuthored: ackKeyIsAuthored } = await import('@/lib/teaching/mcq')
          const ackThisTurnCorrect: boolean | null =
            mcqGradeHoisted && typeof mcqGradeHoisted.correct === 'boolean' && ackKeyIsAuthored(pendingMcqHoisted)
              ? mcqGradeHoisted.correct
              : null
          systemPrompt += buildTurnDirective({
            state: conversationStateHoisted,
            nextMove,
            // PHASE 3 — the input this block never had. It opens by claiming it
            // "overrides any earlier advisory pacing" and is appended ~580 lines
            // AFTER the session-close block, while conversationState.ts contains
            // zero references to CLOSING or the episode. That is Phase 2's C1 and
            // C2, and it is a missing argument rather than a model failure.
            arbitration: turnArbitrationHoisted,
            // First-lesson protocol mandates 2-sentence bursts; the regular
            // responseBudget(beginner)=4 paragraphs conflicts with that and
            // must be overridden for every first-lesson turn.
            maxParagraphs: routeMaxParagraphsHoisted,
            // Teaching granularity (L1/L2/L3). Decided from the SAME evidence
            // the rest of this block already has — the state machine's failure
            // counters, the learner's own request, the remediation tier and the
            // recovery guard — so it introduces no new detector and no new
            // signal. REMEDIAL is unreachable without evidenced confusion.
            //
            // F3: plus the previous turn's SIGNAL confusion read, taken from
            // the snapshot the same way the misconception gate above takes it
            // (`lastSignalForRemediation`). Still no new detector — this value
            // was already being parsed and persisted; it simply never reached
            // a teaching decision, so a learner who said "too fast" or "that
            // went over my head" was answered at unchanged granularity.
            // Phase 0 provenance: the assignment captures the SAME value this
            // property already received, in the SAME evaluation position — the
            // expression is unchanged and is still evaluated exactly once here.
            granularity: (decisionGranularityHoisted = decideTeachingGranularity({
              state: conversationStateHoisted,
              learnerRequest: learnerRequestHoisted,
              remediationTier,
              recoveryKey: recoveryKeyHoisted,
              signalConfusion: (snapshot?.lastSignal && typeof snapshot.lastSignal === 'object')
                ? (snapshot.lastSignal as { confusion?: boolean }).confusion ?? null
                : null,
            })),
            // The value the route already computed for the verifier context and
            // the parity facts — now also reaching the SERVED prompt, through
            // the same owner that carries the length budget.
            maxNewTerms: contentRegister === 'beginner' ? 1 : 2,
            workedExampleFirst,
            // V2's card, never the legacy guess — see "V2 IS THE ONLY SOURCE OF
            // WHAT CAN BE SHOWN" above. A "Visual-first: … lead with it (emit
            // the VISUAL tag)" line for a figure the clamp will never serve is a
            // phantom-figure claim written into the prompt.
            visualType: (learnerRequestHoisted === 'diagram' || explainDifferentlyNeedsVisual)
              ? availableVisualHoisted
              : decideVisualFirst(availableVisualHoisted, conversationStateHoisted, nextMove),
            firstLessonActive: firstLessonActiveHoisted,
            legalityRationale: moveDecision.rationale,
            directiveJustIssued: recoveryKeyHoisted === 'too_many_questions',
            // Bug 1: anchor OBSERVE hook to the concept being taught.
            //
            // On an excursion that is the EXCURSION TARGET, not the lesson.
            // Passing the lesson title here while the tutor was teaching a
            // side concept is what produced "The anchor MUST be drawn from
            // 'SI Units and Measurement' itself" in the middle of a viscosity
            // explanation — the directive and the learner's own question
            // pulling in opposite directions inside one prompt.
            lessonTitle: excursionTeachingTitleHoisted ?? lessonCtx?.lessonTitle ?? null,
            // Bug 2: flag bare acknowledgements so the directive forces a
            // concrete check question rather than a repeat of the same prose.
            lowSignalAcknowledgement: lowSignalAckHoisted,
            // Recovery routing: a learner blocked on an OPERATION is not
            // stuck on the idea, and re-explaining the concept cannot help.
            capabilityRepair: (() => {
              if (!capabilityStateHoisted || requiredCapabilitiesHoisted.length === 0) return null
              const cls = capMod.classifyFailure(capabilityStateHoisted, requiredCapabilitiesHoisted)
              return cls.kind === 'capability_missing' ? cls.blockingCapabilities : null
            })(),
            learnerAskedQuestion: detectLearnerQuestion(message),
            // A.4b (2026-09-26): a follow-up on the lesson's own, already-taught
            // idea — never on an excursion (a new topic keeps the sequencing
            // law) and never an explicit example/diagram/re-explain request.
            followUpOnTaughtIdea: (detectLearnerQuestion(message) || (await import('@/lib/teaching/mcq')).readsAsRequestToTutor(message))
              && !excursionActiveHoisted
              && conversationStateHoisted.taughtThisSession === true
              && learnerRequestHoisted === null
              && !(await import('@/lib/teaching/conversationState')).asksForEverydayFraming(message),
            conceptPreviouslyMastered: conceptPreviouslyMasteredHoisted,
            phaseJustAdvanced: (conversationStateHoisted.turnsInCurrentPhase ?? 0) === 0
              && conversationStateHoisted.phase !== 'OBSERVE',
            acknowledgementContext: (() => {
              const prevSig = (snapshot?.lastSignal && typeof snapshot.lastSignal === 'object')
                ? (snapshot.lastSignal as { correctness?: boolean }).correctness ?? null
                : null
              return classifyAcknowledgementContext(
                conversationStateHoisted, ackThisTurnCorrect ?? prevSig, recoveryKeyHoisted !== null, navigationRequestHoisted,
              )
            })(),
          })
          if (learnerRequestHoisted) {
            const hasEstablishedExample =
              conversationStateHoisted.exampleRequests > 0 || conversationStateHoisted.remediationCount > 2
            if (learnerRequestHoisted === 'explain_differently') {
              const { readTeachingHistory, selectNextStrategy, hasExceededExplanationLimit } = await import('@/lib/teaching/teachingHistory')
              const sessionSnap = learnSession.contextSnapshot as Record<string, unknown> | null
              teachingHistoryHoisted = readTeachingHistory(sessionSnap?.teachingHistory, convConceptId)
              selectedStrategyHoisted = selectNextStrategy(teachingHistoryHoisted)
              if (selectedStrategyHoisted === -1) selectedStrategyHoisted = 6
              if (hasExceededExplanationLimit(teachingHistoryHoisted) && selectedStrategyHoisted <= 1) {
                selectedStrategyHoisted = Math.max(2, selectNextStrategy(teachingHistoryHoisted))
                if (selectedStrategyHoisted < 2) selectedStrategyHoisted = 4
              }
              // PHYS-021: confusion ABOUT the figure on screen is answered from
              // that figure — STRATEGY 3 (visual demonstration) teaches to it —
              // never by simpler wording (a definition of "showing"), an
              // analogy, or guided discovery ("tell me what you see").
              if (figureQuestionHoisted && visualDecisionHoisted?.graphical) selectedStrategyHoisted = 3
              systemPrompt += buildLearnerRequestBlock(
                learnerRequestHoisted, availableVisualHoisted, remediationTier,
                hasEstablishedExample, selectedStrategyHoisted,
                teachingHistoryHoisted.prerequisiteAttempts.length > 0 ? null : (convConceptId ?? null),
                visualDecisionHoisted?.graphical ?? false,
              )
            } else {
              // The FORM of an example request (everyday vs a concrete instance
              // in the subject's own terms) — prompt text only; the request
              // kind every authority reads is unchanged. See requestedExampleForm.
              const { requestedExampleForm } = await import('@/lib/teaching/masteryGate')
              systemPrompt += buildLearnerRequestBlock(
                learnerRequestHoisted, availableVisualHoisted, remediationTier, hasEstablishedExample,
                undefined, undefined, visualDecisionHoisted?.graphical ?? false,
                requestedExampleForm(learnerAuthoredMessage),
              )
            }
          }
          // Bug 8 — the client reports whether the previous long (collapsed)
          // explanation was ever expanded; unread text is never assumed read.
          if (lastExplanationRead === false) {
            systemPrompt += buildUnreadExplanationBlock()
          }

          // A.1: when mastery is already verified and the learner keeps
          // answering correctly in TRANSFER, prompt natural conclusion
          // rather than generating transfer questions indefinitely.
          if (!evidenceAutonomyHoisted && !navigationRequestHoisted && !recoveryKeyHoisted && !learnerRequestHoisted) {
            const { shouldConcludeNaturally, buildNaturalConclusionBlock } = await import('@/lib/teaching/masteryGate')
            // Surplus evidence on the LESSON cannot conclude it while the
            // learner is mid-excursion — the evidence is about a concept they
            // stepped away from, and the block's whole instruction is to
            // append [LESSON_COMPLETE].
            if (!excursionActiveHoisted && shouldConcludeNaturally(conversationStateHoisted)) {
              systemPrompt += buildNaturalConclusionBlock()
            }
          }
        }

        // First-lesson summit close — injected after TURN DIRECTIVE when the
        // learner reaches PRACTICE phase in lesson one (first-lesson/04 §1
        // "solo summit" rule: close now, never [LESSON_COMPLETE] this session).
        if (firstLessonActiveHoisted && conversationStateHoisted.phase === 'PRACTICE') {
          systemPrompt += buildFirstLessonCloseBlock()
        }

        // RECOVERY preemption (decision-engine/03 §0; foundations/01 §3
        // scripts; first-lesson/05 deltas) — injected LAST of all blocks:
        // the affect band outranks every teaching instruction above it.
        // PHASE 4: the recovery script is now a CONSUMER of the arbitration
        // verdict, exactly like every other Axis-1 block since Phase 3. It was
        // the last one injected unconditionally on its own trigger, which is
        // why a resolved knowledge gap could not be taught: the script's whole
        // content ("no new content this turn, validate and shrink") is the one
        // instruction that forbids teaching the prerequisite the learner just
        // named. Nothing about how recovery answers DISTRESS changes — on any
        // turn where RECOVERY owns, it allows its own script.
        if (recoveryKeyHoisted
            && (turnArbitrationHoisted ?? arbitrationUnavailable()).allows('RECOVERY_SCRIPT')) {
          const { buildRecoveryBlock } = await import('@/lib/teaching/recoveryGuard')
          // P2: pass session failure count so the script escalates on repeated struggle.
          // Rule 2 (pre-demonstration escalation): when nothing has been
          // demonstrated for this concept yet, dont_know/confused scripts
          // explain directly instead of shrinking to another question.
          systemPrompt += buildRecoveryBlock(
            recoveryKeyHoisted, firstLessonActiveHoisted, snapshotSessionFailureCount,
            conversationStateHoisted?.demonstrated !== true,
            // Recovery still owns HOW to answer distress and still preempts
            // every teaching instruction. It must not also decide to abandon
            // a concept the learner asked for — see RecoveryScopeOptions.
            {
              excursionTargetTitle: excursionTeachingTitleHoisted,
              figureOnScreenQuestion: figureQuestionHoisted && visualDecisionHoisted?.graphical === true,
              // PHYS-013: a "?" in the learner's own words is a question to
              // answer, whatever failure state it also voices.
              learnerAskedAQuestion: /\?/.test(learnerAuthoredMessage)
                || (await import('@/lib/teaching/conversationState')).detectLearnerQuestion(learnerAuthoredMessage),
              plainEnglish: (await import('@/lib/teaching/languageSupport')).needsPlainEnglish(
                String(message ?? ''),
                (learnSession.messages as Array<{ role: unknown; content?: unknown }>).filter((m) => m.role === MessageRole.USER && typeof m.content === 'string').map((m) => m.content as string),
              ),
            },
          )
        }

        // RC-D freeze-breaker — the runtime refuses to wait for a second
        // dropped observation. Injected after recovery so a genuine affect
        // state still outranks it (a flooded learner is not asked to confirm
        // a restatement), but ahead of everything advisory. See
        // progressionIntegrity.buildSignalRepairBlock for why this changes
        // the TURN rather than repeating the instruction that just failed.
        // Never on a turn whose message is itself a question or a request to
        // the tutor (2026-09-27, live QA): there is no answer to restate, and
        // the block's "restate … and ask them to confirm" produced the mirror
        // ("So you're wondering whether … have I got that right?").
        // Nor on a turn the server GRADED (2026-10-01, live, mole concept): a
        // graded tap IS this turn's observation, and the block turned a
        // correct answer into "I understand that you're saying … Is that
        // right?" with no verdict.
        if (!recoveryKeyHoisted
          && !(mcqGradeHoisted && typeof mcqGradeHoisted.correct === 'boolean')
          && !((await import('@/lib/teaching/conversationState')).detectLearnerQuestion(message)
            || (await import('@/lib/teaching/mcq')).readsAsRequestToTutor(message))
          && needsSignalRepair(
          readProgressionMetrics(snapshot?.progressionMetrics),
        )) {
          const { buildSignalRepairBlock } = await import('@/lib/teaching/progressionIntegrity')
          systemPrompt += buildSignalRepairBlock()
          signalRepairFiredHoisted = true
        }

        // THE EXCURSION DIRECTIVE — injected LAST, after RECOVERY.
        //
        // Ordering is the fix, not a preference. RECOVERY declares itself
        // "PREEMPTS EVERYTHING ABOVE", and the excursion directive used to sit
        // above it — so on the two turns that matter most (a learner voicing
        // confusion about the concept they asked for) the last word the model
        // read was an instruction to shrink, defer and pivot away.
        //
        // The two blocks answer different questions and both keep their
        // authority: RECOVERY still owns HOW to respond to distress (validate,
        // shrink, no new content, no question), and this owns WHICH concept
        // that response is about. Nothing here softens the affect band.
        //
        // It is also independent of the VISUAL CONTRACT, so an excursion works
        // for the ~99% of concepts that have no authored figure.
        systemPrompt += buildExcursionDirective({
          decision: excursionDecision,
          targetTitle: excursionTeachingTitleHoisted
            ?? (await import('@/lib/curriculum/knowledgeGraph')).getKGNode(
              excursionDecision.state.targetConceptId ?? '',
            )?.title
            ?? null,
          lessonTitle: lessonCtx?.lessonTitle ?? null,
        })
      } catch (err) {
        console.warn('[learn/chat] wave-0 brain blocks skipped:', err)
      }
    }

    // Messages arrive newest-first (capped query above) — restore chronological
    // order for the AI payload.
    //
    // ── PHASE C: THE MODEL'S TRANSCRIPT IS THE LESSON'S TRANSCRIPT ──────────
    //
    // This is the ONE reader of `learnSession.messages` that becomes the
    // model's prompt, and it was the only one that ignored `lessonKey` — it
    // read the column off the row and dropped it in the `.map()` below, so the
    // model could answer from turns the learner cannot see (GET
    // /api/sessions/history already scopes the SCREEN by lessonKey).
    //
    // The other ELEVEN readers of this array are deliberately untouched: they
    // reason about the SESSION, not the lesson (the 30-minute episode boundary
    // at `messages[0].createdAt`, last-assistant latency, the prose-MCQ check,
    // the filler-repair check, evidence timing). Narrowing the QUERY would
    // silently change all of them — see lessonHistoryScope.ts.
    //
    // THE KEY MUST MATCH THE WRITERS. Resolved from the SAME expression the two
    // message write sites use (the user stamp ~3,000 lines up and the assistant
    // write below), and the same one the restore route resolves — NOT from
    // `lessonKeyThisTurnHoisted`, which is built from `resolvedConceptId` for
    // the pending-question identity and is a different expression. A mismatch
    // here would not fail loudly; it would hand every turn an empty history.
    // Pinned by lessonHistoryScope.test.ts against this file's own source.
    const { lessonKeyFor: lessonKeyForHistory } = await import('@/lib/teaching/lessonAttempt')
    const historyLessonKey = lessonKeyForHistory({
      topicSlug: activeLessonSlugHoisted,
      lessonOrder: studentProgress?.currentLesson ?? null,
    })
    const { scopeHistoryToLesson } = await import('@/lib/teaching/lessonHistoryScope')
    const historyScope = scopeHistoryToLesson(
      [...learnSession.messages].filter((m) => m.role !== MessageRole.SYSTEM),
      historyLessonKey,
    )
    if (historyScope.dropped > 0) {
      console.log('[history-scope] ' + JSON.stringify({
        lessonKey: historyLessonKey,
        reason: historyScope.reason,
        kept: historyScope.messages.length,
        dropped: historyScope.dropped,
        droppedUntagged: historyScope.droppedUntagged,
      }))
    }
    // CRITERION 7 — the model cannot recite what it cannot see.
    //
    // An authored explanation served by Explanation Memory becomes an assistant
    // message, and the transcript is the model's context on every later turn, so
    // it copies the text back. Measured across the physics sweep: 52 of 58
    // verbatim-repeat pairs are exactly that, AFTER the advisory "do NOT repeat"
    // line moved affected sessions 65% -> 31% and stalled. This compacts those
    // turns OUT OF THE MODEL'S VIEW ONLY — the stored Message row is untouched,
    // so the learner's own transcript still shows the full explanation where it
    // was served. See historyCompaction.ts.
    const { compactServedExplanations } = await import('@/lib/teaching/historyCompaction')
    const historyMessages = compactServedExplanations(
      [...historyScope.messages]
        .reverse()
        .map((m) => ({
          role: m.role === MessageRole.USER ? ('user' as const) : ('assistant' as const),
          content: m.content,
          provider: m.provider,
        })),
    )

    // K3 (EOS Kernel Pipeline) — shadow-mode invocation. Off by default;
    // ENABLE_KERNEL_PIPELINE=1 activates read-only shadow. The pipeline
    // observes this turn's facts (already computed above), threads them
    // through stages 1–10 + VERIFY(passthrough), and produces a trace for
    // parity measurement / golden-transcript capture. Fire-and-forget:
    // suppresses all errors and never affects the response or the DB.
    if (process.env.ENABLE_KERNEL_PIPELINE && process.env.ENABLE_KERNEL_PIPELINE !== '0') {
      try {
        const { runShadowPipeline } = await import('@/lib/kernel/shadow')
        const shadowResult = await runShadowPipeline({
          learnerId: userId,
          sessionId,
          subjectSlug: subjectCode,
          message,
          isSchoolMode: false,
          fold: {
            contentRegister,
            profileLevel: (profile?.currentLevel === 'beginner' || profile?.currentLevel === 'intermediate' || profile?.currentLevel === 'advanced')
              ? profile.currentLevel : null,
            sessionFailureCount: snapshotSessionFailureCount,
            currentConceptId: libraryConceptNodeIdHoisted ?? snapshotCurrentConceptId ?? resolvedConceptId ?? null,
            hasVerifiedPlacement: placementPrevHoisted?.verified === true,
            pendingPlacementProbe: snapshotPendingProbe ?? null,
            isFirstLessonContext: firstLessonActiveHoisted,
          },
          schedule: {
            freshBoundary: sessionEpisodeFreshHoisted,
            boundaryGapMs: null,
            retroWinOwed: sessionEpisodeHoisted?.retroWinOwed === true,
            dueReviewCount: libraryDueRevisionCountHoisted,
          },
          // Promotion 1: the stage now DERIVES phase/ceiling/demonstrated/
          // failures from the ladder state instead of being handed them.
          tsm: { conversationState: conversationStateHoisted },
          // Promotion 2: the stage DECIDES the move (Band-2 legality + the
          // authority-ordered mapping) instead of being handed it, and
          // derives maxQuestions/maxNewTerms from that decision. These are
          // the same inputs the route used to reach kernelPolicyMoveHoisted,
          // so parity is an equality check on two independent evaluations.
          policy: {
            conversationState: conversationStateHoisted,
            legality: {
              hasEvidencedPriorKnowledge: (studentProgress?.completedLessons?.length ?? 0) > 0,
              capabilityState: capabilityStateHoisted ?? undefined,
              requiredCapabilities: requiredCapabilitiesHoisted,
            },
            contentRegister,
            episodePhase: sessionEpisodeHoisted?.phase,
            recoveryKey: recoveryKeyHoisted,
            workedExampleFirst:
              snapshotSessionFailureCount >= 2 || strategyHoisted === 'FOUNDATION_REBUILD',
            actionClass: null,
            availableVisualType: availableVisualHoisted,
            learnerRequestedVisual: learnerRequestHoisted === 'diagram',
            vocabularyBans: [],
            provenance: [
              ...(recoveryKeyHoisted ? [`recovery:${recoveryKeyHoisted}`] : []),
              ...(firstLessonActiveHoisted ? ['first-lesson'] : []),
            ],
          },
          resolve: { objective: '' },
          plan: {
            systemPrompt,
            history: historyMessages,
          },
        })
        // The parity observer (masterplan K3 DoD: "byte-similar outputs on the
        // golden set"). Awaited rather than fire-and-forget because stages
        // 1–10 are pure and do no I/O — the cost is microseconds, and a
        // discarded result cannot prove anything. Read-only: it can change no
        // field of the response.
        if (shadowResult.invoked && shadowResult.state?.policy) {
          const { compareDecisions, foldParityMetrics, parityTags } = await import('@/lib/kernel/parity')
          const k = shadowResult.state.policy
          // The decision the route ACTUALLY made this turn. Named once and
          // reused by both comparisons below: restating it would let the two
          // parities disagree about what the baseline was, which is the exact
          // drift kernel/policyMove.ts exists to prevent.
          const routeFacts = {
            move: kernelPolicyMoveHoisted,
            stageCeiling: evidenceStageCeilingHoisted ?? null,
            maxQuestions: kernelMaxQuestionsHoisted,
            maxNewTerms: contentRegister === 'beginner' ? 1 : 2,
            maxParagraphs: routeMaxParagraphsHoisted,
            phase: conversationStateHoisted?.phase ?? null,
            recoveryActive: recoveryKeyHoisted !== null,
          }
          const parity = compareDecisions(
            routeFacts,
            {
              move: k.move,
              stageCeiling: k.stageCeiling,
              maxQuestions: k.budgets.maxQuestions,
              maxNewTerms: k.budgets.maxNewTerms,
              maxParagraphs: k.budgets.maxParagraphs,
              phase: shadowResult.state.teachingState?.phase ?? null,
              recoveryActive: shadowResult.state.interrupt?.active === true,
            },
          )
          kernelParityMetricsHoisted = foldParityMetrics(
            snapshot?.kernelParity as never, parity,
          )
          kernelParityTagsHoisted = parityTags(parity)
          snapshotRederivers.push((fresh) => ({
            kernelParity: foldParityMetrics(fresh.kernelParity as never, parity),
          }))

          // K4 — the Policy Engine's production consumer. Runs the 7-band
          // engine over the runtime pack (BASE_PACK + any activated C4
          // overlays) on THIS turn's kernel artifacts, compares its decision
          // to the one the route actually made, and discards it. Shadow by
          // construction: policyGate never returns a path to the response,
          // and the engine is pure, so the whole measurement costs
          // microseconds. This is what makes K4's "replay diff vs pre-pack
          // behaviour" a number instead of an intention — and the promotion
          // criterion is the same as K3's: divergences to zero first.
          const { readEosFlags, policyGate } = await import('@/lib/eos-runtime')
          if (readEosFlags().policyMode !== 'off') {
            // The D1-grid inputs. Same snapshot field the LAST-ANSWER READ
            // prompt overlay reads (~700 lines up) — the engine's Band-4 grid
            // rules and that overlay encode the SAME two quadrants, so they
            // must read the same source or the shadow decision would be
            // measured against a grid the route never applied.
            const enginePrevSignal = (snapshot?.lastSignal && typeof snapshot.lastSignal === 'object')
              ? snapshot.lastSignal as { correctness?: boolean; confidence?: string }
              : undefined
            const gate = policyGate({
              state: shadowResult.state,
              // The Band-2 verdict the route ITSELF applied this turn,
              // computed once by questionLegality inside the ladder and
              // hoisted. Passed in rather than recomputed so the engine is
              // measured against the same legality call the learner got.
              caller: {
                askLegal: legalityBlockedReasonHoisted === null,
                blockedReason: legalityBlockedReasonHoisted,
                // Same expression the route feeds decideNextMoveDetailed, so
                // Band 4's worked-example-first rule sees what the ladder saw.
                workedExampleFirst:
                  snapshotSessionFailureCount >= 2 || strategyHoisted === 'FOUNDATION_REBUILD',
              },
              lastSignal: {
                correct: enginePrevSignal?.correctness ?? null,
                confidence: (enginePrevSignal?.confidence === 'low' || enginePrevSignal?.confidence === 'medium' || enginePrevSignal?.confidence === 'high')
                  ? enginePrevSignal.confidence : null,
              },
            })
            if (gate.decision) {
              const engineParity = compareDecisions(routeFacts, {
                move: gate.decision.move,
                stageCeiling: gate.decision.stageCeiling,
                maxQuestions: gate.decision.budgets.maxQuestions,
                maxNewTerms: gate.decision.budgets.maxNewTerms,
                maxParagraphs: gate.decision.budgets.maxParagraphs,
                // Phase and recovery are INPUTS to the engine, not outputs —
                // it reads them off the same artifacts the route produced, so
                // comparing them measures the input path, not the rules.
                phase: routeFacts.phase,
                recoveryActive: routeFacts.recoveryActive,
              })
              enginePolicyParityHoisted = foldParityMetrics(
                snapshot?.enginePolicyParity as never, engineParity,
              )
              enginePolicyTagsHoisted = parityTags(engineParity, 'engine')
              snapshotRederivers.push((fresh) => ({
                enginePolicyParity: foldParityMetrics(fresh.enginePolicyParity as never, engineParity),
              }))
            }
          }
        }
      } catch { /* strangler: kernel failure never affects the turn */ }
    }

    try {
      // Explanation Memory / Teaching Action Repository (approved exception to
      // ADR 14's implementation gate — see WAVE_0_APPROVAL_CHECKLIST.md W1-4/
      // W4-1/W4-3). Tries to assemble the turn from previously reviewed,
      // ACTIVE Knowledge Assets before paying for an LLM call.
      //
      // NOT a no-op. src/instrumentation.ts seeds the authored corpus
      // (brainSeedAssets + authoredSeedAssets — mathematics, physics, english)
      // as ACTIVE/HUMAN_CURATOR on cold start, so this path serves authored
      // content for any seeded concept without per-asset review. The admin
      // promote/reject endpoint governs the separate AI_AUTHORED DRAFT lineage
      // produced by live capture, not the seeded corpus.
      //
      // An earlier version of this comment claimed nothing is ever ACTIVE and
      // assembleLesson() always returns null. That predated the bootstrap
      // actually running (its Next.js instrumentation hook was never enabled,
      // so the module was dead code in production) and it is what sent a
      // release audit to the wrong conclusion. Corrected alongside the merge
      // that enabled the hook.
      //
      // Canonical serving path (see EDUCATIONAL_BRAIN_BIBLE.md §6.3): this IS
      // the canonical authored-content serving path — the only one that can
      // skip the LLM call entirely for a turn. It is now also the ONLY
      // authored-content serving path in this route: the Package Runtime
      // PoC's route-level wiring (`buildLessonContextForConcept`, ~140 lines
      // up) was removed as obsolete, never-activated prompt-context
      // augmentation — it never competed with this decision even before
      // removal, since it only ever ran before the LLM call, not instead of it.
      // K6 — EOS Runtime: lazy-init brain packs before the LLM call so
      // any compiled Band-3 dispatch rules can influence policy this
      // turn. Idempotent (loads once per process). Off by default via
      // ENABLE_BRAIN_PACKS / ENABLE_EOS_RUNTIME.
      try {
        const { readEosFlags, ensureBrainPacksLoaded } = await import('@/lib/eos-runtime')
        if (readEosFlags().brainPacks) ensureBrainPacksLoaded()
      } catch { /* pack loading is strictly parallel — never breaks a turn */ }

      let memoryState: StudentState | null = null
      let assembled: AssembledLesson | null = null
      // P0 (Explanation Memory routing fix): the one authoritative reason
      // this turn did NOT come from Explanation Memory — computed
      // deterministically, never left implicit. Logged on every turn below
      // (never silently swallowed) so "Groq was called" always comes with
      // a real, specific reason a reviewer can act on.
      let memoryFallbackReason: string | null = null
      // Red-team fix D1: never serve a first-lesson turn from the asset
      // memory path — a static explanation+probe assembly cannot honor the
      // first-lesson flow (demonstrate-first, echo-before-solo, never open
      // with a quiz; first-lesson/02 §1 + 04 §1). Lesson one is delivered by
      // the LLM under the mandatory protocol block injected above.
      // Recovery guard: same exclusion when a failure state fired this turn
      // — no content enters a flooded mind (foundations/04 P5); serving a
      // stored explanation+quiz to a learner who just said "I give up" is
      // the exact violation the preemption rule exists to prevent.
      if (!isExplanationMemoryEnabled()) {
        memoryFallbackReason = 'Explanation Memory disabled (DISABLE_EXPLANATION_MEMORY)'
      } else if (!resolvedConceptId) {
        memoryFallbackReason = 'No concept'
      } else if (firstLessonActiveHoisted) {
        memoryFallbackReason = 'First lesson'
        // A lesson-one "quiz me" gets a reviewed question (unit-1 cert,
        // 2026-09-28, phys.meas.units): memoryState feeds the gate only, as
        // on the prose-MCQ branch below. See firstLessonPracticeRequest.test.ts.
        if (turnIntent.wantsPractice) {
          try {
            memoryState = buildStudentState({
              conceptId: resolvedConceptId,
              subjectSlug: learnSession.subject.slug,
              teachingLanguage: teachingLang,
              grade: profile?.grade,
              currentLevel: profile?.currentLevel,
              targetLevel: profile?.targetLevel,
              userMessage: message,
            })
          } catch (err) {
            console.warn('[learn/chat] buildStudentState failed (first-lesson practice path):', err)
          }
        }
      } else if (recoveryKeyHoisted) {
        memoryFallbackReason = 'Recovery mode'
      } else if (priorTurnUnresolvedProseMcqHoisted) {
        // See `priorTurnUnresolvedProseMcqHoisted` above: a stored asset would
        // silently abandon the learner's attempt at the prior turn's untagged
        // prose MCQ. Force the LLM path so `buildProseMcqReplyDirective`
        // (already in the prompt this turn) has a generation to act on.
        //
        // `memoryState` is STILL computed here, unlike the first-lesson/
        // recovery exclusions above: it feeds the deterministic mastery GATE
        // (`gateEligible && memoryState` below selects an authored probe
        // independently of Explanation Memory), and that gate is exactly the
        // mechanism that can turn this turn into a real, gradeable, tagged
        // MCQ instead of another ungradeable prose one. Only `assembleLesson`
        // — the canned-explanation-plus-MCQ substitute for the whole turn —
        // is skipped.
        memoryFallbackReason = 'Prior turn asked an unresolved prose MCQ'
        try {
          memoryState = buildStudentState({
            conceptId: resolvedConceptId,
            subjectSlug: learnSession.subject.slug,
            teachingLanguage: teachingLang,
            grade: profile?.grade,
            currentLevel: profile?.currentLevel,
            targetLevel: profile?.targetLevel,
            userMessage: message,
          })
        } catch (err) {
          console.warn('[learn/chat] buildStudentState failed (prose-MCQ exclusion path):', err)
        }
      } else {
        try {
          memoryState = buildStudentState({
            conceptId: resolvedConceptId,
            subjectSlug: learnSession.subject.slug,
            teachingLanguage: teachingLang,
            grade: profile?.grade,
            currentLevel: profile?.currentLevel,
            targetLevel: profile?.targetLevel,
            userMessage: message,
          })
          // D1, SECOND PATH. The gate is not the only selector: assembleLesson
          // calls the SAME findBestProbe and forwards its own options to it.
          // This call passed none, so `excludeProbeStem` was undefined here and
          // a spent probe could be re-served from Explanation Memory however
          // carefully the gate excluded it.
          //
          // Measured on the pre-fix build (session cmtaulkav…, 2026-08-27): the
          // labelled probe 0c6f384c-… was served at turn 6 as provider=memory
          // and again at turns 8 and 10 as provider=gate — three `pass` rows
          // for one question, closing the concept verified=true.
          //
          // The already-read guard immediately below covers EXPLANATIONS
          // (hasServedExplanation); the probe attached alongside had nothing.
          // Same ledger, same normalisation as the gate — see the gate's own
          // comment for why the key is stripped here rather than inside
          // hasAskedMcq. Null history yields `undefined`, i.e. exactly the
          // prior behaviour, never a predicate that silently excludes nothing.
          const { hasAskedMcq: hasAskedMcqForMemory, recordMcqAsked: recordMcqAskedForMemory } =
            await import('@/lib/teaching/teachingHistory')
          const { stripAuthoringLabel: stripLabelForMemory } = await import('@/lib/teaching/gateProbeContract')
          // Same grading-turn fold as the gate below: this selector must not
          // hand back the probe whose answer is being graded on this very turn.
          const historyForMemory = teachingHistoryHoisted
            && mcqGradeHoisted && pendingMcqHoisted?.question
            ? recordMcqAskedForMemory(teachingHistoryHoisted, pendingMcqHoisted.question)
            : teachingHistoryHoisted
          assembled = await assembleLesson(memoryState, {
            excludeProbeStem: historyForMemory
              ? (stem) => hasAskedMcqForMemory(historyForMemory, stripLabelForMemory(stem))
              : undefined,
          })
          // ALREADY-READ GUARD. Explanation Memory was the only authored
          // channel without one: TeachingHistory already stops a visual being
          // replayed (visualsShown) and an MCQ being re-asked (mcqAsked), but
          // nothing recorded that the learner had already been shown a stored
          // explanation. Production 2026-08-02T13:53-13:54Z: the same
          // 787-character sig-figs asset was served verbatim on three
          // consecutive turns, each in reply to "Got it", because re-serving
          // looked correct to every layer involved.
          // Serving it a second time teaches nothing, so the turn falls
          // through to the LLM to move the lesson on. Same owner, same
          // concept scope, same reset-on-concept-change lifecycle as its two
          // sibling guards — no new store and no new state.
          let alreadyServedThisConcept = false
          if (assembled && teachingHistoryHoisted) {
            const { hasServedExplanation } = await import('@/lib/teaching/teachingHistory')
            const explanationId = assembled.explanationAssetId
            if (explanationId && hasServedExplanation(teachingHistoryHoisted, explanationId)) {
              assembled = null
              alreadyServedThisConcept = true
              memoryFallbackReason = 'Already served this concept'
            }
          }
          if (assembled && retrievalCacheHoisted) {
            const { CACHE_KEY_EXPLANATION } = await import('@/lib/teaching/retrievalCache')
            retrievalCacheHoisted.set(CACHE_KEY_EXPLANATION, assembled.text)
            // INSTRUMENTATION, not a fix. `historyCompaction.ts` removed the
            // authored explanation from the model's view of the TRANSCRIPT and
            // the verbatim-repeat rate did not move (20 -> 18 across the shared
            // concepts of the 2026-08-30 sweep). This is the only other path by
            // which `assembled.text` reaches the model: cached here, truncated
            // to ~500 chars by buildRetrievedContext, and appended to the SYSTEM
            // PROMPT inside the BRAIN EXECUTION block.
            //
            // The already-served guard directly above should stop it firing on a
            // repeat turn — but that guard is skipped entirely when
            // `teachingHistoryHoisted` is null, and I could not establish from
            // the source alone whether that happens on the turns that recite.
            // Reading the code twice has already produced one confidently wrong
            // fix here, so this records the fact in the RESPONSE (the harness
            // captures payloads; this session cannot read Vercel logs) and the
            // next run answers it as evidence instead of inference.
            retrievedExplanationInPrompt = true
          }
          // MEASUREMENT DEFECT FIXED 2026-08-17 (`!alreadyServedThisConcept`).
          // The already-served guard above sets `assembled = null`, which made
          // this block true and OVERWROTE its reason with the count-derived
          // one. Since an already-served concept by definition has ACTIVE
          // authored assets, activeCount > 0 always held and every such turn
          // was recorded as 'Confidence failed'. Measured consequence: of the
          // 36 instrumented provider calls in production, 14 (39%) were
          // labelled `confidence_failed` — pointing the next optimization at
          // the matcher's threshold, which was never the blocker. The real
          // cause is the already-read guard, and that is correct teaching
          // behaviour, not a tuning problem.
          //
          // Instrumentation only: which reason string is recorded. Nothing
          // decides differently, no provider call is added or removed.
          if (!assembled && !alreadyServedThisConcept) {
            // Distinguish "nothing authored for this concept/language" from
            // "an asset exists but didn't clear the confidence threshold" —
            // a single cheap, indexed count query, not a re-run of matching.
            const activeCount = await prisma.assetIdentity.count({
              where: { conceptId: resolvedConceptId, language: teachingLang, family: 'EXPLANATION', status: 'ACTIVE' },
            }).catch(() => -1)
            memoryFallbackReason = activeCount === 0 ? 'No asset'
              : activeCount > 0 ? 'Confidence failed'
              : 'No asset (lookup error)'
          }
        } catch (err) {
          console.warn('[learn/chat] explanation memory lookup failed, falling back to LLM:', err)
          memoryFallbackReason = 'Explanation Memory lookup error'
        }
      }

      // ── DETERMINISTIC MASTERY-GATE ASSESSMENT ──────────────────────────
      //
      // At CHECK and PRACTICE the ladder advances ONLY on graded correctness,
      // and the only deterministic grader needs the turn to declare its own
      // answer key (an MCQ). Producing that key was delegated to the model,
      // which is under no obligation — measured by the engine sweep as E6 × 17
      // across six topics, with 0 of 6 reaching `verified`. The prompt lever
      // was tried first (09a25296) and did not close it.
      //
      // So the server selects the assessment itself, from the reviewed
      // authored corpus it already holds, and the model writes only the
      // lead-in. See gateAssessment.ts for the full reasoning; this block is
      // the wiring. Returns null — and behaviour is exactly as before — when
      // nothing authored is available, which is an honest content gap rather
      // than a server-invented question.
      let gateMcqHoisted: import('@/lib/teaching/mcq').TutorMCQ | null = null
      // What the gate learned about THIS concept's authored probes, published
      // for the model-probe decision below. `null` means the selector never
      // ran, which is ignorance and must not be read as "none exist".
      let authoredProbesExistHoisted: boolean | null = null
      // Set only by the selector's own callback, on a turn it RAN: the concept's
      // authored probes exist but are all spent this lesson. See
      // inventedProbeGuard.ts's `authoredPoolExhausted`.
      let authoredPoolExhaustedHoisted = false
      // Issue B follow-up (2026-10-10): the card served this turn is a re-ask
      // of a question already seen, and whether one is still waiting for its
      // re-ask (quizRequest.ts — wording only, allocation unchanged).
      let reaskServedQuestionHoisted: string | null = null
      let reaskWaitingHoisted = false
      let gateDeclinedByPolicyHoisted = false
      // R1 — THE TOPIC-PROGRESS EVIDENCE WRITE MUST FINISH BEFORE THE RESPONSE.
      //
      // MEASURED in production (2026-09-04, Supabase postgres logs, batch 4 of
      // the Tier A certification run). The write below is issued inside an
      // async IIFE that nothing awaited, so the response returned while the
      // statement was still in flight. A serverless instance freezes once its
      // response is sent, so the implicit transaction stayed OPEN and held its
      // row lock on topic_progress (userId, subjectSlug, topicSlug):
      //
      //   INSERT INTO "topic_progress" (...) ON CONFLICT DO NOTHING
      //   $2 = <one learner>  $3 = 'physics'  $4 = 'phys.em.mutual-inductance'
      //   eight backends blocked on ShareLock, 1s -> 9.8s -> 31s -> 42s -> 44s
      //   -> 71s -> 73s -> 84s, all released within 20ms of each other
      //
      // ON CONFLICT DO NOTHING still waits on an UNCOMMITTED conflicting tuple,
      // so the learner's NEXT turn blocked on their OWN previous turn — every
      // blocked statement in that window carried the same userId and topicSlug.
      // With lock_timeout unset those waits are bounded only by the database's
      // statement_timeout, the client gives up at socket_timeout and withRetry
      // re-issues, and each retry adds another blocked backend holding a pool
      // slot until P2024 surfaces as a 500. route.ts already states this rule
      // for a sibling write ~L299: "an un-awaited write on a serverless runtime
      // can be reclaimed the moment this invocation ends".
      //
      // AWAITED AT THE RESPONSE BOUNDARY, NOT INLINE. Roughly a thousand lines
      // of awaited work run between the launch site and the reply, so by the
      // time this is settled it has almost always finished already — the fix
      // buys the guarantee without serialising the write ahead of that work.
      // The promise is total (its own .then/.catch handle both outcomes), so
      // settling it can never fail the turn.
      let topicProgressEvidenceWrite: Promise<void> | null = null
      // R1, applied to student_progress (2026-10-02). Both writes to the
      // learner's student_progress row below were fire-and-forget, so a frozen
      // instance kept that row locked and the learner's NEXT request blocked on
      // it. MEASURED in production: lesson-init for math.trig.unit-circle, sent
      // right after a math.geom.pythagorean-theorem turn, failed all three
      // activeLessonSlug upserts with 55P03 "lock timeout", the pointer stayed
      // on the old lesson, and every turn of "Unit Circle" taught Pythagoras.
      // Settled at the same response boundary as topicProgressEvidenceWrite.
      const studentProgressWrites: Promise<void>[] = []
      // GUIDE or a mastery gate — the ORIGINAL isProbeAttachablePhase, never
      // the gate's E1-widened copy. See ModelProbeInput.probeWouldCountThisPhase.
      let probeWouldCountThisPhaseHoisted = false
      // R82: was this turn's kernel-decided move NOT 'ask' at OBSERVE — the
      // exact case conversationState.ts's 'teach'/'show' directive strings
      // instruct as "Ask NO questions this turn"? See the withholding site
      // below (~L5390) for the full rationale and the R81-14-residual
      // evidence this closes.
      let observeAskViolationHoisted = false
      // The model's own item when it was WITHHELD, kept so its prose copy can
      // be stripped too — a withheld widget with the question still written
      // out above it leaves an unanswerable question on the learner's screen.
      let withheldModelMcqHoisted: import('@/lib/teaching/mcq').TutorMCQ | null = null
      // Phase 2: the deterministic lead-in for this turn, or null when the
      // model must keep it. Non-null is the ONLY condition under which the
      // provider call below is skipped for a gate turn.
      let gateLeadInHoisted: string | null = null
      try {
        const { isProbeAttachablePhase, isMasteryGatePhase, probeToMcq, buildGateAssessmentBlock } =
          await import('@/lib/teaching/gateAssessment')
        // Imported separately, and deliberately: the destructure above is
        // asserted line-for-line by gateAssessmentRouteWiring's "the whole
        // block is guarded" test, which exists to prove this gate can never
        // cost the learner their turn. Widening that line to carry one more
        // name would have silently blinded that guard.
        const { closingTurnWithholdsQuestion } = await import('@/lib/teaching/gateAssessment')
        // R83 — READ THE PHASE readConversationState ALREADY RESOLVED, NOT A
        // SECOND, UNDEFAULTED RE-DERIVATION OF IT.
        //
        // MEASURED: on turn 1 of a genuinely fresh session (no persisted
        // snapshot yet — `[ladder-reset] {"reason":"no-stored-state",...}`),
        // `snapshot?.conversationState?.phase` is `undefined` — the raw field
        // simply does not exist yet — so EVERY string comparison against it
        // below (`phaseBeforeTurn === 'OBSERVE'`, `'GUIDE'`, `'DEMONSTRATE'`,
        // `isMasteryGatePhase(phaseBeforeTurn)`) silently fails, and
        // `phaseAllowsProbe`/`probeAttachablePhase` come back false —
        // `[gate-eligibility]` even DROPS its own "phase" key that turn
        // (`JSON.stringify` omits an undefined value), which is why that log
        // line was silently missing "phase" on exactly the turns this broke.
        // R81's OBSERVE substitution and R82's askViolation withhold — both
        // conditioned on `phaseBeforeTurn === 'OBSERVE'` — therefore NEVER
        // fire on a session's true first turn, regardless of what the model
        // does that turn. Confirmed live: `phys.mech.conservative-forces`
        // turn 1, `[ladder] {"move":"ask","mcqAsked":true,"phaseBefore":
        // "OBSERVE","phaseAfter":"DEMONSTRATE",...}` alongside
        // `[turn-decision] {"divergences":["QUESTION_SHIPPED_WITHOUT_PROBE"]}`
        // — the LADDER's own fold correctly knew this was OBSERVE; the gate's
        // separate read of the raw snapshot did not.
        //
        // `conversationStateHoisted` (~L2843, `readConversationState(snapshot
        // ?.conversationState, convConceptId)`) is the SAME snapshot field,
        // already resolved through the SAME fallback the rest of the ladder
        // relies on: `readConversationState` returns
        // `initialConversationState(currentConceptId)` — phase 'OBSERVE' —
        // whenever the raw field is missing or invalid, exactly the
        // fresh-session case above. It is computed earlier in this same
        // request and never reassigned before this point (only read). Reading
        // it here instead of re-deriving from the raw snapshot makes this the
        // ONE place that decides "the phase before this turn", matching what
        // route.ts already does at its OWN other two `?? 'OBSERVE'` fallback
        // (~L5845) rather than adding a third, disagreeing convention. The raw
        // read survives as a fallback only for the case `conversationStateHoisted`
        // itself is unexpectedly null.
        {
          const prior = (snapshot as { turnProgress?: { stagnantTurns?: unknown } } | null)
            ?.turnProgress?.stagnantTurns
          priorStagnantTurnsHoisted =
            typeof prior === 'number' && Number.isFinite(prior) && prior >= 0 ? Math.floor(prior) : 0
        }
        {
          const prior = (snapshot as { turnProgress?: { probeStarvedTurns?: unknown } } | null)
            ?.turnProgress?.probeStarvedTurns
          priorProbeStarvedTurnsHoisted =
            typeof prior === 'number' && Number.isFinite(prior) && prior >= 0 ? Math.floor(prior) : 0
        }
        const phaseBeforeTurn = conversationStateHoisted?.phase
          ?? (snapshot as { conversationState?: { phase?: unknown } } | null)
            ?.conversationState?.phase
        {
          const cs = (snapshot as {
            conversationState?: { correctAtCheck?: number; correctAtPractice?: number }
          } | null)?.conversationState
          const n = (cs?.correctAtCheck ?? 0) + (cs?.correctAtPractice ?? 0)
          priorConfirmationsHoisted = Number.isFinite(n) && n >= 0 ? n : 0
        }
        {
          const prior = (snapshot as { conversationState?: { consecutiveDontKnows?: number } } | null)
            ?.conversationState?.consecutiveDontKnows
          const base = typeof prior === 'number' && Number.isFinite(prior) && prior >= 0 ? prior : 0
          const { isDontKnowSignal } = await import('@/lib/teaching/recoveryGuard')
          consecutiveDontKnowsHoisted = isDontKnowSignal(recoveryKeyHoisted) ? base + 1 : 0
        }
        // The same exclusions the memory path already applies, for the same
        // reasons: no content into a flooded mind (foundations/04 P5), lesson
        // one never opens with a quiz (first-lesson/02 §1), and an excursion
        // deliberately freezes the lesson's ladder — attaching its gate
        // question mid-excursion would ask about a concept the learner walked
        // away from two turns ago.
        // A PROBE ALREADY ON SCREEN IS NOT REPLACED.
        //
        // Measured in the end-user smoke test: the learner asked "which one
        // should I answer?" — not a gradeable reply, so `mcqGradeHoisted`
        // stayed null and the pending probe was never consumed — and the gate
        // ran again and selected a DIFFERENT authored probe. The tutor then
        // referred them to a question that was no longer on screen. Across
        // three turns the learner was shown three different questions while
        // being told to answer the first.
        //
        // `findBestProbe`'s `excludeProbeStem` guarantees a FRESH probe every
        // time it runs, which is correct for "never re-ask" and exactly wrong
        // here. So the gate does not run at all while an unanswered probe is
        // outstanding; the widget keeps rendering it from `pendingMcq`, which
        // is the same object the next turn will grade against.
        const unansweredProbeOnScreen = pendingMcqHoisted !== null && mcqGradeHoisted === null
        // A2a — GUIDE joins CHECK/PRACTICE, but only on a turn that was already
        // going to ASK.
        //
        // At GUIDE the engine chooses between teaching and asking
        // (decideNextMove: `teachSegmentsSinceQuestion >= 2 ? 'ask' : 'teach'`).
        // Attaching a question to a TEACH turn would override a teaching
        // decision the ladder made for good reasons, so the authored probe is
        // offered only where the turn already carries a question — it replaces
        // a model-invented question with a reviewed, gradeable one rather than
        // adding a question that was not wanted.
        //
        // `evidenceMoveHoisted` is decided ~800 lines above this block, so it
        // is the same move the rest of the turn is built from; this reads it,
        // never sets it. At CHECK/PRACTICE the move is always 'ask', so those
        // phases are unaffected by the extra condition and behave exactly as
        // they did before.
        // E1 — CRITERION 4. Measured in the 2026-08-31 re-measurement: only
        // 114 of 456 questions put to the learner carried an answer key (25%),
        // so three quarters of what the tutor asks cannot be graded and the
        // learner answers into a void. DEMONSTRATE is where the largest block
        // of those sit.
        //
        // This was scheduled SECOND in the blueprint and would have been
        // harmful then: at a pool of exactly three, spending a probe below the
        // mastery gates makes mastery unreachable, which is the defect that
        // held physics at 79%. Probe depth is now complete in both subjects
        // (physics 261/261, chemistry 186/186 at five or more), so the surplus
        // this needs exists for the first time. The surplus itself is enforced
        // at the SERVING site below, where the pool size is known —
        // `mayAttachProbeBelowGuide`.
        //
        // Same 'ask'-only condition as GUIDE, for the same reason: attaching a
        // question to a TEACH turn would override a teaching decision the
        // ladder made deliberately. OBSERVE is untouched — it is a DIAGNOSTIC
        // phase (observeDiagnosticConcludes.test.ts), and the one previous
        // attempt to alter its ladder behaviour broke seven behavioural tests
        // and was reverted.
        //
        // ── E1 WAS UNREACHABLE, AND THIS LINE IS WHY ────────────────────────
        //
        // The 'ask' condition was applied to GUIDE and DEMONSTRATE together,
        // "for the same reason". At GUIDE the move alternates, so it is a
        // restriction. At DEMONSTRATE `decideNextMove` returns 'show' or
        // 'teach' and NEVER 'ask' — proven over 1,536 combinations of the real
        // decider in e1DemonstrateProbeUnreachable.test.ts — so there it was
        // not a restriction but a prohibition, and E1 could never fire.
        //
        // THE HARM, MEASURED from the learner's side (confidently-wrong
        // learner, three concepts, deployed app):
        //   phys.opt.mirrors  3 gradeable questions of 12 turns, 5 of those
        //                     12 turns spent at DEMONSTRATE
        // Roughly half a struggling learner's turns sat in the phase where an
        // authored probe was unreachable, so they could not demonstrate
        // recovery however much they learned.
        //
        // WHY DROPPING IT IS SAFE, rather than merely desirable:
        //  1. The real guard already exists and is purpose-built. The SURPLUS
        //     rule below (`mayAttachProbeBelowGuide`) fires only at
        //     DEMONSTRATE and only while poolSize - 1 >= CREDITS_REQUIRED_FOR_
        //     MASTERY, so a concept at the bare contract is untouched and
        //     mastery stays reachable. route.ts's own note says it lives there
        //     "because the pool size is not known until the selector has run"
        //     — the design already delegates DEMONSTRATE safety to it.
        //  2. This REPLACES a question rather than adding one. Measured in the
        //     same transcripts, every DEMONSTRATE turn already asked something
        //     ungradeable: "How did you get 40 N?", "What is the frictional
        //     force on a 5.0 kg crate...?". The learner was answering into a
        //     void; now the same turn carries an authored, gradeable item.
        //
        // ── WHY THE STRUGGLING-LEARNER SCOPE IS GONE (R3, 2026-09-04) ───────
        //
        // SUPERSEDED, NOT FORGOTTEN. The paragraph this replaces argued that
        // DEMONSTRATE should open "only once this concept has actually produced
        // a failure", because a2LadderGateReachability.test.ts states a real
        // teaching principle — "a teach turn must not have a question stapled
        // onto it" — and because a progressing learner "reaches verified mastery
        // today without E1 (eight live runs, four concepts)". The principle
        // still stands. The empirical premise did not survive measurement.
        //
        // MEASURED, physics Tier A batch 5 (2026-09-04, 25 concepts re-run from
        // the 63 that had returned UNMEASURED, production, 4 workers):
        //
        //   19 of 25 ended UNMEASURED, every one `no-authored-match`
        //   18 of 19 persisted a pendingMcq carrying NO assetId — i.e. the
        //      MODEL's own invented question became the graded item
        //   15 of those 19 were sitting at DEMONSTRATE, move 'show', with
        //      `strugglingOnThisConcept` FALSE — the progressing learner
        //   all 19 concepts hold 4-6 ACTIVE gradeable authored probes at the
        //      served band, and 19/19 satisfy the surplus rule below
        //
        // So the progressing learner's DEMONSTRATE turn was NOT a quiet show
        // turn. It already carried a question — an ungradeable one the model
        // wrote, graded next turn against a key the model also wrote
        // (`unauthoredKeyGrades`), on a concept holding reviewed alternatives.
        // That is the harm inventedProbeGuard.ts names in its own header and
        // could not prevent below GUIDE: "it cannot stop the learner being told
        // they are wrong when they are right."
        //
        // This is therefore still a SUBSTITUTION, exactly as E1 argued — the
        // same turn, the same question slot, a server-keyed item instead of an
        // invented one. It does not staple a question onto a turn that was not
        // going to ask one: when the gate declines, nothing is fabricated, and
        // the model keeps its turn unchanged.
        //
        // WHAT STILL PROTECTS MASTERY, unchanged: `mayAttachProbeBelowGuide`
        // at the serving site below, which spends an early probe only while
        // poolSize - 1 >= CREDITS_REQUIRED_FOR_MASTERY. A bare-contract concept
        // (pool 3) is untouched and mastery stays reachable. That rule is now
        // the SOLE guard on early attachment, which is what masteryReachability
        // .ts's own header says the design always delegated to it.
        //
        // OBSERVE IS NOT TOUCHED, and not for want of probes: it is a
        // DIAGNOSTIC phase (observeDiagnosticConcludes.test.ts), and an earlier
        // attempt to change its ladder behaviour broke seven behavioural tests
        // and was reverted. GUIDE keeps its 'ask' condition exactly as before.
        //
        // ── R81 (2026-09-07): OBSERVE, scoped to its own 'ask' turn only ────
        // MEASURED: 79 of 238 Mohd Physics Tier-A concepts terminated
        // UNMEASURED at turn 1, phaseBeforeTurn='OBSERVE' (the fold's own
        // initial state, initialConversationState), 100% `phase-does-not-
        // count` in inventedProbeGuard.ts terms — every one had 4-12 ACTIVE
        // production probes (queried directly), so this was never a content
        // gap. `decideModelProbe` already withholds the model's own MCQ the
        // instant `gateServedAuthoredProbe` is true (its FIRST check, before
        // the phase check ever runs) — so substituting an authored probe
        // here needs no change to that module at all; it only needs this
        // gate to be willing to select one.
        //
        // WHY THIS IS NOT THE REVERTED CHANGE. The prior attempt (see
        // masteryReachability.ts) altered OBSERVE's LADDER — transitions,
        // conclusion counters, phase semantics. This does not: OBSERVE's
        // 'ask' move is unchanged (decideNextMove decides it exactly as
        // before), observeFailures/the 2-failure conclusion escape are
        // untouched (they read TurnEvidence shape, not probe origin), and no
        // mastery counter can move here — CHECK/PRACTICE increment nowhere
        // else in conversationState's switch. This SUBSTITUTES which
        // question fills an 'ask' turn the ladder already decided to take,
        // exactly as DEMONSTRATE's line below already does — never staples a
        // question onto a 'teach'/'show' turn.
        //
        // WHY REACHABILITY STILL HOLDS if a session spends here AND at
        // DEMONSTRATE: `mayAttachProbeBelowGuide` re-reads the CURRENT pool
        // before each spend. A pool of exactly 4 spent once at OBSERVE
        // leaves 3, and `3 - 1 = 2 < CREDITS_REQUIRED_FOR_MASTERY` correctly
        // refuses a second early spend at DEMONSTRATE — the same guarantee
        // that already protects DEMONSTRATE alone, extended by reusing the
        // identical arithmetic rather than a second threshold.
        // TRANSFER below the verified bar (owner-approved, 2026-09-24): the
        // ladder can reach TRANSFER on plain credit with verified evidence
        // short of the bar, and TRANSFER is not a mastery-gate phase, so no
        // authored question was ever attached there again and the lesson could
        // never certify. Until the bar is met, TRANSFER keeps assessing with
        // authored questions; a server-graded right answer then tops up the
        // lowest unmet verified counter (conversationState's TRANSFER case).
        const { transferBelowVerifiedBar } = await import('@/lib/teaching/conversationState')
        const transferNeedsVerifiedCredit = transferBelowVerifiedBar(conversationStateHoisted)
        const phaseAllowsProbe =
          isMasteryGatePhase(phaseBeforeTurn) ||
          (phaseBeforeTurn === 'GUIDE' && evidenceMoveHoisted === 'ask') ||
          (phaseBeforeTurn === 'DEMONSTRATE') ||
          (phaseBeforeTurn === 'OBSERVE' && evidenceMoveHoisted === 'ask') ||
          transferNeedsVerifiedCredit ||
          // Issue B (2026-10-10): an explicit "quiz me" is answered with an
          // authored card in any phase. Credit is unchanged — whether the
          // answer counts is still `isProbeAttachablePhase` (probeWouldCount…).
          turnIntent.wantsPractice
        phaseAllowsProbeHoisted = phaseAllowsProbe
        // R82: the mirror image of the OBSERVE disjunct just above. R81
        // measured 79/238 concepts failing certification because OBSERVE's
        // first 'ask' turn served an unresolvable model-invented question;
        // extending R81 resolved 65 of them. The remaining 14 all share one
        // shape (turns:1, finalPhase:DEMONSTRATE): QL-1 (questionLegality.ts)
        // legitimately ruled ASK illegal on that same turn — nothing had
        // been taught yet — so decideNextMoveDetailed returned 'teach' or
        // 'show', R81's ask-scoped condition correctly did not fire, and the
        // model asked its own unkeyed question ANYWAY, in direct violation
        // of the explicit "Ask NO questions this turn" instruction those two
        // move strings carry (conversationState.ts TURN_DIRECTIVE). That is
        // exactly what this codebase's own instrumentation names an
        // askViolation (questionLegality.ts's LegalityMetrics) — a real
        // defect reaching real learners, not a certification-instrument
        // artifact: the runtime currently SERVES it, because
        // `decideModelProbe`'s withhold logic gates on PHASE (does this
        // question count toward mastery?), never on MOVE (did the kernel
        // forbid asking at all?) — two genuinely different axes.
        //
        // Scoped to OBSERVE only, deliberately narrow and symmetric with
        // R81 — NOT a blanket "any non-ask turn" rule. DEMONSTRATE's own E1
        // substitution is unconditional on move BY DESIGN (R3: the model
        // reliably asks at DEMONSTRATE regardless, so E1 substitutes an
        // authored probe there instead of suppressing the question) and
        // must not be touched. GUIDE/CHECK/PRACTICE/TRANSFER are unaffected
        // — none of the 14 residual concepts showed a failure there, and
        // widening past what is measured would be exactly the "smuggled in"
        // change inventedProbeGuard.ts's own history warns against.
        observeAskViolationHoisted =
          phaseBeforeTurn === 'OBSERVE'
          && evidenceMoveHoisted !== null
          && evidenceMoveHoisted !== 'ask'
        // PHASE 3. Three of the terms this conjunction used to spell out by hand
        // — recovery, closing, and the learner-request term it was MISSING —
        // are now one question asked of the single precedence authority. What
        // stays inline is what is genuinely local to this gate: the phase, the
        // asset, the probe already on screen, and lesson one.
        //
        // The missing term was defect D3 / Phase 2 C6: a learner who explicitly
        // asked to be SHOWN something could have that request answered with a
        // graded quiz, because this list had no learner-request column. It also
        // spent a scarce authored probe to do it.
        //
        // `closingTurnWithholdsQuestion` is deliberately KEPT alongside the
        // verdict rather than replaced by it. It is consulted at the OTHER
        // question source too (the model's own MCQ tag, post-model, where no
        // arbitration verdict is in scope), and having one function answer
        // "is this a closing turn?" for both sources is what stops those two
        // sources drifting apart again. Belt and braces, on purpose.
        // PHASE 7Q — WHY THE GATE DID NOT OPEN.
        //
        // `[gate-assessment]` is emitted INSIDE `if (gateEligible)`, so a gate
        // that never opened was silent: the only observable difference between
        // "no authored probe exists" and "the phase was wrong" and "arbitration
        // gave the turn to something else" was the absence of a log line. Every
        // live investigation from 7K onward had to re-derive the closed case by
        // reading the source and guessing which conjunct fell over.
        //
        // Each conjunct is now named once, evaluated once, and reported on
        // EVERY turn. `gateEligible` is the AND of exactly these eight — it is
        // not re-spelled below, so the log and the decision cannot drift.
        // ── PCD-007 / PCD-008 / PCD-011: THE STARVATION CEILING ────────────
        //
        // MEASURED end-to-end (pcd007AssessmentLifecycle.test.ts), and it
        // refutes the original audit's own attribution. A chemistry learner
        // asking a help question every turn runs ten turns at OBSERVE ->
        // DEMONSTRATE -> GUIDE with five ACTIVE authored probes and is served
        // nothing gradeable. `phaseAllowsProbe` is TRUE on all ten — R81/R82/E1
        // closed the phase axis the audit blamed (`D4b`, `phaseAllowsProbe:
        // false`). The sole blocker is THIS term: LEARNER_REQUEST and
        // LEARNER_QUESTION each deny AUTHORED_PROBE, correctly, for their own
        // turn — and nothing bounds the run. `learnerRequestHonoured` is
        // classified PRODUCTIVE by turnProgress (it IS teaching), so stagnation
        // stays 0 and rungs 1-3 never fire. An inquisitive learner was
        // assessable only by accident.
        //
        // The relief is deliberately the narrowest thing that restores the
        // liveness property, and it is a SUBSTITUTION, never an addition:
        //  · It fires only after the question has owned TWO consecutive turns
        //    outright (PROBE_STARVATION_RELIEF_AT), so D4b/ANSWER-STUDENT-FIRST
        //    keeps everything it was written to protect.
        //  · It fires only when arbitration was the SOLE blocker — every other
        //    gate term already true — so it can never paper over a different
        //    refusal.
        //  · It fires only for the two rungs that merely SEQUENCE the turn.
        //    RECOVERY, KNOWLEDGE_GAP, CLOSE and COMPLETE are never relieved:
        //    their suppression protects the learner (distress, a named
        //    prerequisite, a session ending), not the ordering of a reply.
        //  · The model's answer to the learner is untouched. The probe rides
        //    alongside it, replacing the ungradeable question the model writes
        //    on these turns anyway (`unauthoredKeyGrades`, inventedProbeGuard).
        //  · Mastery reachability is unchanged: `mayAttachProbeBelowGuide` at
        //    the serving site still re-reads the live pool before any spend
        //    below GUIDE, so a bare-contract concept is untouched.
        const probeArbitration = turnArbitrationHoisted ?? arbitrationUnavailable()
        const arbitrationRawAllowsProbe = probeArbitration.allows('AUTHORED_PROBE')
        const gateTerms = {
          phaseAllowsProbe,
          // E1 adds DEMONSTRATE to THIS gate's scope only. `isProbeAttachablePhase`
          // is deliberately left alone: its other caller is the ungraded-question
          // withhold, and widening that too would suppress the model's own
          // questions at DEMONSTRATE — a different change, with a real risk of
          // making lessons passive (blueprint 7), which must be measured on its
          // own rather than smuggled in beside this one.
          // R81 adds OBSERVE too, scoped to its own 'ask' turn exactly as
          // phaseAllowsProbe is above — this local override, never
          // isProbeAttachablePhase itself, so the ungraded-question withhold
          // caller this comment already protects is unaffected.
          probeAttachablePhase:
            isProbeAttachablePhase(phaseBeforeTurn) || phaseBeforeTurn === 'DEMONSTRATE' ||
            (phaseBeforeTurn === 'OBSERVE' && evidenceMoveHoisted === 'ask') ||
            transferNeedsVerifiedCredit || turnIntent.wantsPractice,
          hasMemoryState: memoryState !== null,
          noUnansweredProbeOnScreen: !unansweredProbeOnScreen,
          // A learner's own "quiz me" is honoured in lesson one too — see the
          // first-lesson practice path at the memory-serving decision.
          notFirstLesson: !firstLessonActiveHoisted || turnIntent.wantsPractice,
          // The one closing turn that is NOT a detour for the gate: the
          // learner asked to be assessed, and that request is what closed it
          // (closed-wants-practice). Reading the closing turn's attribution
          // here left "quiz me" with no quiz (2026-09-30 learner baseline, P4).
          // Lesson credit is unchanged: the probe is answered next turn.
          // Any OTHER close counts too when the same message asks for a question: "ok lets go back. next question please" closes as
          // 'closed-returned' and was told there was no practice question (2027-01-02, math.found.equivalence-relation).
          notExcursion: !excursionActiveHoisted || excursionDecisionHoisted?.transition === 'closed-wants-practice'
            || (turnIntent.wantsPractice && excursionDecisionHoisted?.state.active === false),
          // The session is ending: no question is attached, and no authored
          // probe is spent. See closingTurnWithholdsQuestion.
          arbitrationAllowsProbe: arbitrationRawAllowsProbe,
          notClosingTurn: !closingTurnWithholdsQuestion(sessionEpisodeHoisted?.phase) || spiralCloseQuizRequestHoisted,
        }
        // "Sole blocker" is read FROM the terms object the gate itself decides
        // on — never a second copy of the same conditions, which is precisely
        // how two guards drift apart. Only the relievable rungs qualify;
        // RECOVERY, KNOWLEDGE_GAP, CLOSE and COMPLETE never do.
        {
          const relievableOwner =
            probeArbitration.owner === 'LEARNER_REQUEST' || probeArbitration.owner === 'LEARNER_QUESTION'
          arbitrationWasSoleBlockerHoisted =
            !arbitrationRawAllowsProbe && relievableOwner
            && Object.entries(gateTerms).every(([k, v]) => k === 'arbitrationAllowsProbe' || v === true)
          probeStarvationRelievedHoisted =
            arbitrationWasSoleBlockerHoisted
            && shouldRelieveProbeStarvation(priorProbeStarvedTurnsHoisted)
          // The relief is applied to the SAME object the log prints and the
          // decision is taken from, so the two can never disagree.
          if (probeStarvationRelievedHoisted) gateTerms.arbitrationAllowsProbe = true
        }
        const gateEligible = Object.values(gateTerms).every(Boolean)
        gateTermsHoisted = gateTerms
        phaseBeforeTurnHoisted = typeof phaseBeforeTurn === 'string' ? phaseBeforeTurn : null
        // Read from the SAME terms object the log prints, so the decision and
        // the evidence for it can never disagree. See inventedProbeGuard.
        {
          const { gateRefusedOnPolicy } = await import('@/lib/teaching/inventedProbeGuard')
          gateDeclinedByPolicyHoisted = gateRefusedOnPolicy(gateTerms)
          probeWouldCountThisPhaseHoisted = isProbeAttachablePhase(phaseBeforeTurn) || transferNeedsVerifiedCredit
        }
        console.log('[gate-eligibility] ' + JSON.stringify({
          phase: phaseBeforeTurn,
          move: evidenceMoveHoisted,
          eligible: gateEligible,
          // PCD-007/008/011. `arbitrationAllowsProbe` above is the DECISION;
          // these two say whether it came from arbitration itself or from the
          // starvation ceiling, so the log can never imply the former when the
          // latter is what opened the gate.
          arbitrationRawAllowsProbe,
          probeStarvationRelieved: probeStarvationRelievedHoisted,
          probeStarvedTurnsBefore: priorProbeStarvedTurnsHoisted,
          // The terms that were FALSE, in declaration order. Empty on an
          // eligible turn. This is the field to read first.
          blockedBy: Object.entries(gateTerms).filter(([, v]) => !v).map(([k]) => k),
          ...gateTerms,
        }))
        if (gateEligible && memoryState) {
          const { findBestProbe } = await import('@/lib/teaching/assets')
          const { hasAskedMcq, recordMcqAsked: recordMcqAskedForGate, isMissedAndReaskable, memoryFingerprint } =
            await import('@/lib/teaching/teachingHistory')
          const { stripAuthoringLabel } = await import('@/lib/teaching/gateProbeContract')
          const history = teachingHistoryHoisted
          // ── THE GRADING TURN'S OWN GAP ──────────────────────────────────
          //
          // A probe is spent when it is ANSWERED, and `recordMcqAsked` runs at
          // the END of this turn in the teaching-history fold. The gate selects
          // HERE, near the start. So on the turn that grades a probe it is not
          // yet in `mcqAsked` — and it is not covered by `unansweredProbeOnScreen`
          // either, because it is no longer unanswered. It was answered THIS turn.
          //
          // Measured from the gate's own logs (session cmtayc5c3…, 2026-08-27,
          // on the build already carrying the key-normalisation fix):
          //   03:18:46  move=ask    [gate-assessment] assetId 0c6f384c-…
          //   03:19:06  [mcq-grade] { chosen: 0, correct: true }
          //   03:19:06  move=teach  [gate-assessment] assetId 0c6f384c-…  ← again
          // Same shape for 182becc3-… and 0e0e5ef4-…: three distinct probes,
          // six PROBE_OUTCOME rows, two `pass` per asset. One question, two
          // pieces of evidence.
          //
          // So the gate reads the ledger AS IT WILL BE at the end of this turn.
          // Folded with the REAL writer rather than a local fingerprint compare:
          // a second definition of "spent" is the exact defect class this whole
          // investigation has been about, and it could drift from the ledger.
          //
          // This prevents duplicate PRESENTATION. No evidence is suppressed,
          // deduped or reweighed, and grading, the mastery bar, CLOSE, the
          // budget, the ladder and probe-eligibility policy are untouched.
          const historyForGate = history && mcqGradeHoisted && pendingMcqHoisted?.question
            ? recordMcqAskedForGate(history, pendingMcqHoisted.question)
            : history
          const probe = await findBestProbe(memoryState, {
            // CHEM-005: prefer a card about what this lesson has already taught.
            taughtText: learnSession.messages
              .filter((m) => m.role === MessageRole.ASSISTANT && typeof m.content === 'string'
                && (m as { lessonKey?: string | null }).lessonKey === lessonKeyThisTurnHoisted)
              .map((m) => m.content as string).join('\n'),
            // Never re-ask a question this concept has already spent. 145 of
            // physics's 238 concepts carry only two gradeable authored probes
            // while closing a concept needs three graded answers, so running
            // dry is the COMMON case, not the edge case — and running dry must
            // hand the turn back to the model, not repeat itself.
            //
            // ── D1: THE LEDGER HAD TWO KEYS AND THIS WAS THE WRONG ONE ───────
            // Measured (phys.mech.generalized-coordinates, session cmtan7xg5…,
            // 2026-08-26): the SAME authored probe was served four times in one
            // lesson — four byte-identical assistant messages — and three
            // PROBE_OUTCOME rows carrying the SAME assetId closed the concept
            // check=1 practice=2 verified=true. One question, counted as three
            // pieces of independent evidence. Across production, 15 of the 73
            // sessions that used this gate re-served an identical probe.
            //
            // The write side records `pendingMcqHoisted.question`, and
            // `probeToMcq` set that to `stripAuthoringLabel(probe.stem)`. This
            // side looked up the RAW stem. `memoryFingerprint` keeps the
            // label's words as extra tokens, so for a labelled probe the two
            // keys can never match and the ledger never saw it. 425 of the
            // 1,860 authored probes carry a label, and all 425 fingerprint
            // differently raw — none was accidentally safe.
            //
            // Normalising HERE and not inside hasAskedMcq/recordMcqAsked is
            // deliberate: this input is known to be an authored stem, the write
            // side already stores the stripped form (so ledger entries recorded
            // before this shipped now match — no migration), and the writer also
            // stores MODEL questions, whose persisted keys must not shift.
            // `stripAuthoringLabel` is idempotent and the identity on any stem
            // without a label, so an unlabelled probe is untouched.
            excludeProbeStem: historyForGate ? (stem) => hasAskedMcq(historyForGate, stripAuthoringLabel(stem)) : undefined,
            // The gate can ONLY use a probe that becomes the turn's MCQ — it is
            // graded by gradeMcqAnswer against the authored key, and there is
            // no prose path here. Measured 2026-08-17: without this, 7 of 9
            // gate selections returned a short_answer probe with no choices,
            // which probeToMcq then refused, spending the turn on the model
            // anyway. Scoped to this call site only: assembleLesson still
            // accepts non-MCQ probes and renders them as prose follow-ups.
            requireMcq: true,
            onAllCandidatesSpent: () => { authoredPoolExhaustedHoisted = true },
            // Where the answer banks credit (CHECK on) spend a certifying card; where it banks none (GUIDE and earlier) spend a 2-option one.
            creditPhase: phaseBeforeTurn === 'CHECK' || phaseBeforeTurn === 'PRACTICE' || phaseBeforeTurn === 'TRANSFER' ? true
              : phaseBeforeTurn === 'OBSERVE' || phaseBeforeTurn === 'DEMONSTRATE' || phaseBeforeTurn === 'GUIDE' ? false : undefined,
            // Owner-approved (G2, 2026-09-24): once every unasked question is
            // spent, a question the learner got WRONG may be asked once more.
            // Read from the ledger as it stood BEFORE this turn, so a question
            // missed on this very turn is never asked straight back. Below
            // GUIDE the surplus rule already refuses a pool this small.
            // The question graded THIS turn is never the one re-asked.
            allowMissedStem: history && phaseBeforeTurn !== 'OBSERVE' && phaseBeforeTurn !== 'DEMONSTRATE'
              ? (stem) => {
                const q = stripAuthoringLabel(stem)
                const gradedNow = mcqGradeHoisted && pendingMcqHoisted?.question
                  ? memoryFingerprint(pendingMcqHoisted.question) === memoryFingerprint(q) : false
                return !gradedNow && isMissedAndReaskable(history, q)
              }
              : undefined,
          })
          // THE SURPLUS RULE. Spending a probe below the mastery gates is only
          // safe while three remain afterwards, because mastery needs three
          // credits and a spent probe is never re-asked. Enforced here rather
          // than in `gateTerms` because the pool size is not known until the
          // selector has run. A concept still at the bare contract therefore
          // behaves EXACTLY as it did before this change.
          const { mayAttachProbeBelowGuide } = await import('@/lib/teaching/masteryReachability')
          // R81: OBSERVE now reaches this site too (phaseAllowsProbe above),
          // so it must pass through the SAME surplus check DEMONSTRATE
          // already does — mayAttachProbeBelowGuide re-reads the current
          // pool on every call, so two early spends across OBSERVE and
          // DEMONSTRATE in one session can never both fire when doing so
          // would leave fewer than CREDITS_REQUIRED_FOR_MASTERY.
          const reservationBlocks =
            (phaseBeforeTurn === 'DEMONSTRATE' || phaseBeforeTurn === 'OBSERVE')
            && !(probe ? mayAttachProbeBelowGuide(phaseBeforeTurn, probe.poolSize) : false)
          // Issue B (2026-10-10, owner product decision in the campaign brief):
          // an explicit "quiz me" outranks keeping this card for the mastery
          // check. Never silent: the spend and what it leaves for the check
          // are logged, and the card is recorded as asked like any other, so
          // later selection never re-asks it. Whether this answer earns credit
          // is unchanged (below GUIDE it does not).
          const quizRequestSpendsReserved = reservationBlocks && probe !== null && turnIntent.wantsPractice
          if (quizRequestSpendsReserved) {
            console.log('[gate-assessment] ' + JSON.stringify({
              event: 'quiz-request-spends-reserved-card',
              phase: phaseBeforeTurn,
              poolSize: probe?.poolSize ?? 0,
              leftForMasteryCheck: Math.max(0, (probe?.poolSize ?? 0) - 1),
              assetId: probe?.assetId ?? null,
            }))
          }
          const belowGuideBlocked = reservationBlocks && !quizRequestSpendsReserved
          if (belowGuideBlocked) {
            console.log('[gate-assessment] ' + JSON.stringify({
              declined: 'below-guide-no-surplus',
              phase: phaseBeforeTurn,
              poolSize: probe?.poolSize ?? 0,
            }))
          }
          const converted = probe && !belowGuideBlocked ? probeToMcq(probe) : null
          // A re-ask arrives from the selector with its options already rotated.
          if (converted && probe?.reask) {
            console.log('[gate-assessment] ' + JSON.stringify({ event: 'missed-probe-reasked', phase: phaseBeforeTurn, assetId: probe.assetId }))
            reaskServedQuestionHoisted = converted.question
          }
          reaskWaitingHoisted = Boolean(history && history.mcqMissed.some((fp) => !history.mcqReasked.includes(fp)))
          if (converted) {
            gateMcqHoisted = converted
            // The block still goes in: if the deterministic renderer refuses
            // below, the model serves this turn and needs its instruction.
            // On a relieved turn (a learner question/request owns it) the
            // model answers first; see buildGateAssessmentBlock.
            // I8 (2026-09-27, live): also when the learner's message needs a
            // reply — a false claim got "LEAD-IN ONLY … do NOT give a new
            // definition", so the correction never happened.
            systemPrompt += buildGateAssessmentBlock(converted, {
              answerLearnerFirst: probeStarvationRelievedHoisted
                || (await import('@/lib/teaching/learnerEngagement')).learnerMessageNeedsModelReply(
                  message, { answeredPendingQuestion: mcqGradeHoisted !== null }),
            })
            // Phase 2 — DETERMINISTIC LEAD-IN. The question, choices,
            // correctIndex and grading are already server-owned by this point;
            // the model's only remaining job is the sentence above the
            // question. renderGateLeadIn writes it, or returns null and the
            // model keeps the turn. It refuses whenever the turn is not purely
            // a lead-in — an answer still to react to, a figure on screen, or
            // a non-English lesson — so an assessment is never degraded to buy
            // a saved call. See gateAssessmentRenderer.ts for each refusal.
            try {
              const { renderGateLeadIn } = await import('@/lib/teaching/gateAssessmentRenderer')
              const { getKGNode } = await import('@/lib/curriculum/knowledgeGraph')
              gateLeadInHoisted = renderGateLeadIn({
                question: converted.question,
                conceptTitle: resolvedConceptId ? (getKGNode(resolvedConceptId)?.title ?? null) : null,
                teachingLanguage: teachingLang,
                hasPendingAnswerToReactTo: mcqGradeHoisted !== null,
                hasAttachedFigure: visualDecisionHoisted?.graphical === true,
                // Computed ~800 lines above for the teaching-action dispatch;
                // read here, never set. A learner who asked for a diagram, an
                // example, or a different explanation gets the model's turn,
                // and the authored probe is still attached beneath it.
                learnerMadeARequest: learnerRequestHoisted !== null
                  // A relieved probe rides on a question-owned turn: the
                  // model answers it (2026-09-26, live QA).
                  || probeStarvationRelievedHoisted
                  // I8 (2026-09-27): any message with content — a claim like
                  // "…they must travel faster than light" got the canned
                  // lead-in and was never addressed. See learnerEngagement.ts.
                  || (await import('@/lib/teaching/learnerEngagement')).learnerMessageNeedsModelReply(
                    message, { answeredPendingQuestion: mcqGradeHoisted !== null }),
              })
            } catch (err) {
              // Rendering is an optimisation; the model path is the contract.
              console.warn('[gate-assessment] deterministic lead-in skipped:', err)
              gateLeadInHoisted = null
            }
          }
          // Phase 0 provenance: the probe the gate actually selected, captured
          // where it is known. Null when none was selected — including when the
          // gate deliberately withheld one.
          decisionProbeIdHoisted = probe?.assetId ?? null
          // The selector RAN, so this is knowledge rather than inference: an
          // authored probe either was or was not available for this concept.
          authoredProbesExistHoisted = probe !== null
          console.log('[gate-assessment] ' + JSON.stringify({
            phase: phaseBeforeTurn,
            move: evidenceMoveHoisted,
            probeFound: probe !== null,
            converted: converted !== null,
            assetId: probe?.assetId ?? null,
          }))
        }
      } catch (err) {
        // A gate question is worth a turn to nobody if it costs the turn.
        console.warn('[learn/chat] gate assessment skipped:', err)
      }

      // CUE (Conversation Understanding Engine) — Milestone 1 of the
      // Educational Brain Runtime. Runs for EVERY student turn, school and
      // Library, BEFORE the response below is produced (memory-served or
      // LLM). Perception only: unifies what the existing detectors and
      // engines already read this turn into ONE StudentTurnUnderstanding
      // object. Perception has no behavior of its own — it writes nothing
      // and is logged for observability — but its output IS consumed: the
      // Decision Engine below reads it, and the dispatcher acts on the
      // result. It can never break a turn
      // (understandStudentTurn never throws; this guard is belt-and-braces).
      // Milestone 3: the decision is hoisted so the Runtime Dispatcher below
      // can consume it after this block.
      let cueDecisionHoisted: import('@/lib/understanding/decisionEngine').TeachingDecision | null = null
      try {
        const { understandStudentTurn } = await import('@/lib/understanding')
        // THIS TURN'S EVIDENCE OUTRANKS LAST TURN'S.
        //
        // Measured in production, corpus audit Topic 3. The learner chose
        // "Systematic errors and calibration flaws" for "what does averaging
        // reduce?" — flatly wrong, and the server graded it so:
        //
        //   [mcq-grade] { chosen: 1, correct: false }
        //   [ladder]    { correctness: false, CHECK -> GUIDE }
        //
        // and in the SAME turn the decision layer said:
        //
        //   CUE decision = ADVANCE_DIFFICULTY (D6-MASTERY-ADVANCE)
        //   rationale: "Correct AND confident with no failures banked"
        //   conversation decision = SUCCESS
        //
        // The tutor was told the learner was right and instructed to raise the
        // demand, so it did: it paraphrased a true-but-irrelevant fragment of
        // the wrong answer back and asked the learner to confirm it. A learner
        // leaves that turn believing they were correct.
        //
        // The cause is that `lastSignal` is the PREVIOUS turn's signal, and it
        // was the only evidence this layer had. That was invisible while no
        // reliable per-turn signal existed at all; deterministic MCQ grading
        // now produces one, and it is strictly fresher than the snapshot.
        // Preferred here, so the ladder and the decision layer cannot disagree
        // about whether the learner just got it right.
        const cueSnapshotSignal = (snapshot?.lastSignal && typeof snapshot.lastSignal === 'object')
          ? snapshot.lastSignal as { correctness?: boolean; confidence?: string }
          : null
        // A model-written key is not evidence (owner option (b), 2026-10-03):
        // measured, its wrong grade of a right answer fired D2b-CONFIDENT-WRONG.
        const { modelKeyIsolated: cueKeyIsolated } = await import('@/lib/teaching/mcq')
        const cueLastSignal = mcqGradeHoisted && mcqGradeHoisted.correct !== null
          ? (cueKeyIsolated(pendingMcqHoisted, learnSession.subject.slug)
              ? null
              : { correctness: mcqGradeHoisted.correct, confidence: cueSnapshotSignal?.confidence })
          : cueSnapshotSignal
        const understanding = understandStudentTurn({
          // P13: a runtime fact the CUE records and the ladder acts on.
          lessonCompleted: lessonCompletedHoisted,
          newIntentAfterCompletion: lessonCompletionRespectsNewIntentHoisted,
          // P1 lesson-opening fix: an ephemeral instruction is not learner
          // speech (see learnerAuthoredMessage's own comment). readConversation
          // runs its OWN confusion/tentative-answer/deixis checks directly on
          // this field, independent of the isQuestion/helpRequestKind overrides
          // below, so it must see the same safe value turnIntent already does.
          message: learnerAuthoredMessage,
          history: historyMessages,
          recoveryKey: recoveryKeyHoisted,
          // Phase 3: the turn was already read authoritatively at the top of
          // this handler. The CUE consumes that reading instead of re-deriving
          // its own from the raw message — the same way it has always consumed
          // `recoveryKey` above.
          isQuestion: turnIntent.isQuestion,
          helpRequestKind: turnIntent.learnerRequest,
          firstLessonActive: firstLessonActiveHoisted,
          lastSignal: cueLastSignal,
          sessionFailureCount: snapshotSessionFailureCount,
          episode: sessionEpisodeHoisted,
          freshBoundary: sessionEpisodeFreshHoisted,
          // P0-4: conversationState.ts's own counter — read, never recomputed.
          consecutivePriorKnowledgeProbes: conversationStateHoisted?.consecutivePriorKnowledgeProbes ?? 0,
          lastSuccessfulTeachingStyle,
          conceptId: resolvedConceptId ?? snapshotCurrentConceptId ?? libraryConceptNodeIdHoisted ?? null,
          placement: placementPrevHoisted,
          pendingPlacementProbe: snapshotPendingProbe,
          dueReviewCount: libraryDueRevisionCountHoisted,
          strategyType: strategyHoisted,
          evidenceMove: evidenceMoveHoisted,
          assembled,
          memoryFallbackReason,
          observations: cueObservations,
        })
        console.log('[learn/chat] CUE understanding=' + JSON.stringify(understanding))
        // Decision Engine v1 (Milestone 2): consumes the understanding,
        // produces a typed TeachingDecision, and logs it so decisions stay
        // comparable against what the runtime actually did. The decision is
        // ACTED ON by the dispatcher block below whenever the Brain runtime
        // is enabled (the default); with it disabled the log is all it is.
        const { decideTeaching } = await import('@/lib/understanding/decisionEngine')
        const teachingDecision = decideTeaching(understanding)
        // D2b READS A STALE SIGNAL, AND AN OPEN EXCURSION MUST STILL OWN ITS
        // OWN TURN. `masteryState` (studentMemoryReader.ts) is a per-turn READ
        // of the LAST GRADED signal, not a state machine — it does not clear
        // itself while the learner is off on an unrelated excursion tangent,
        // because no new signal is produced there. So D2b re-fired
        // "elicit → commit → collide" on every excursion turn, fighting the
        // excursion's own "answer the question first" directive.
        //
        // MEASURED (production, 2026-08-27): masteryState stayed 'misconceiving'
        // and DETECT_MISCONCEPTION kept dispatching through an unrelated
        // arithmetic tangent (phys.rel.postulates), producing a stitched turn —
        // an "elicit the reasoning" opener concatenated with a leftover
        // question ("How did you decide that it was the second postulate? \n\n
        // If you have 7 pencils and you find 3 more, how many pencils do you
        // have now?").
        //
        // Deferred, not dropped: only D2b (the stale-signal rule) is
        // overridden, only while `excursionDecisionHoisted` reports the
        // excursion genuinely open this turn. D-2 (an engine-catalogued HIGH
        // confidence misconception, a stronger and freshly-evidenced signal)
        // is untouched. The underlying `lastSignal` this reads is unchanged by
        // this override, so the very next non-excursion turn re-reads the same
        // stale 'misconceiving' state and D2b fires again — nothing here lets
        // a real misconception drop, it only stops fighting the excursion for
        // the turns the excursion itself owns.
        if (
          teachingDecision.decision === 'DETECT_MISCONCEPTION'
          && teachingDecision.ruleId === 'D2b-CONFIDENT-WRONG'
          && excursionDecisionHoisted?.state.active === true
        ) {
          cueDecisionHoisted = {
            ...teachingDecision,
            decision: 'ESCALATE_TO_LLM',
            ruleId: 'D2b-DEFERRED-TO-EXCURSION',
            rationale: [
              ...teachingDecision.rationale,
              'An excursion is open this turn — deferred to open escalation so the excursion\'s own directive answers the learner\'s actual question; the underlying signal is unchanged, so this repairs again the moment the excursion closes.',
            ],
            parameters: {},
          }
        } else {
          cueDecisionHoisted = teachingDecision
        }
        console.log('[learn/chat] CUE decision=' + JSON.stringify(cueDecisionHoisted))

        // Conversation Decision — classify the student's message BEFORE
        // any teaching decision. Every student message must first produce
        // a conversation decision that the renderer acknowledges before
        // teaching. Pipeline: Student → Understand → ConvDecision → TeachDecision → Render
        try {
          const { classifyConversation } = await import('@/lib/teaching/conversationDecision')
          // P1 lesson-opening fix: classifyConversation runs its OWN
          // CONFUSION_RE/BOREDOM_RE/CURIOSITY_RE/TENTATIVE_RE/QUESTION_END
          // checks directly on this argument — independent of the
          // studentIntent override passed below — so an ephemeral
          // instruction must not reach it either.
          conversationDecisionHoisted = classifyConversation(learnerAuthoredMessage, {
            recoveryKey: recoveryKeyHoisted,
            studentIntent: understanding.studentIntent.value,
            lastAssistantAskedQuestion: understanding.conversationSummary.lastAssistantAskedQuestion,
            lastSignalCorrectness: understanding.confidence.source === 'signals:lastSignal'
              ? (cueLastSignal?.correctness ?? null)
              : null,
            hedged: understanding.conversationSummary.hedged,
            helpRequestKind: understanding.conversationSummary.helpRequestKind,
          })
          console.log('[learn/chat] conversation decision=' + conversationDecisionHoisted.type)
        } catch (err) {
          console.warn('[learn/chat] conversation decision skipped:', err)
        }
      } catch (err) {
        console.warn('[learn/chat] CUE understanding skipped (never affects the turn):', err)
      }

      // Runtime Dispatcher (Milestone 3) — the ONE place a TeachingDecision
      // is mapped onto an existing execution path. Flag-gated:
      // ENABLE_BRAIN_RUNTIME on (default) = the plan DRIVES the
      // serve-from-state-vs-LLM fork (two externally visible forks at this
      // point in the route: the Explanation Memory serve and the P13
      // completed-lesson serve); every other decision
      // executes through the engine blocks already injected above, with the
      // LLM in the renderer role (see dispatcher.ts executor honesty note).
      // Fallback law: a missing/inconsistent plan always degrades to the
      // legacy behavior — the dispatcher can never strand a turn.
      let brainRuntimeActive = false
      // AN ANSWER IS NOT A REQUEST FOR AN EXPLANATION.
      //
      // Measured in production. The learner tapped an MCQ option; the reply was
      // a stored asset, served whole:
      //
      //   [ladder] { mcqAsked: false, askedQuestion: false,
      //              phaseBefore: 'GUIDE', phaseAfter: 'CHECK' }
      //   provider=memory asset_ids=[f22e5673-…] servingMode=exact_match
      //
      // `admitForLearner`'s relevance test could not stop it, and its own
      // reasoning says why: a turn that "names nothing specific" carries no
      // topic to contradict, so it cannot fail — which is right for "ok" or
      // "go on", and wrong for an ANSWER. The very next log line was the same
      // asset being REFUSED as `irrelevant-to-question` on a turn where the
      // learner did use words. The guard works; a bare answer is simply
      // invisible to it.
      //
      // The deeper point is not asset quality. A learner who has just answered
      // a question is owed FEEDBACK ON THAT ANSWER — right or wrong, and why.
      // A canned explanation, however good, is the wrong move on that turn.
      const answersPendingQuestion = mcqGradeHoisted !== null
      // A READINESS CONFIRMATION IS NOT A REQUEST FOR AN EXPLANATION.
      //
      // Measured in the end-user smoke test: the tutor said "let's do 2
      // practice questions together — ready?", the learner said "yes ok im
      // ready", and the runtime served a stored explanation essay instead of
      // the practice it had just promised. In the telemetry that turn looked
      // like a SAVED CALL (provider=memory, 0 calls); to the learner it was
      // being ignored, and the register jumped from a warm tutor to a dense
      // lecture in one turn.
      //
      const { isMasteryGatePhase: isGatePhase } = await import('@/lib/teaching/gateAssessment')
      const readinessAtGate = isBareAckHoisted && isGatePhase(
        (snapshot as { conversationState?: { phase?: unknown } } | null)?.conversationState?.phase,
      )
      const { answersProseQuestion } = await import('@/lib/teaching/masteryGate')
      const { repliesWithQuestion, isLowSignalAcknowledgement } = await import('@/lib/teaching/conversationState')
      const lastAssistantText = learnSession.messages.find(
        (m) => m.role === MessageRole.ASSISTANT,
      )?.content ?? null
      const answersProse = answersProseQuestion({
        lastAssistantText,
        learnerMessage: message,
        pendingQuestionOnScreen: pendingMcqHoisted !== null,
      })
      const ackToQuestion = isLowSignalAcknowledgement(message)
        && (pendingMcqHoisted !== null || (!!lastAssistantText && repliesWithQuestion(lastAssistantText)))
      // I8 (2026-09-27): a stored explanation may not REPLACE a reply the
      // learner's message needs ("which levels shift?" was answered with a
      // generic paragraph). One predicate, ANDed into every decision point
      // below exactly like the guards beside it. See learnerEngagement.ts.
      const learnerNeedsReply = (await import('@/lib/teaching/learnerEngagement'))
        .learnerMessageNeedsModelReply(message, { answeredPendingQuestion: mcqGradeHoisted !== null })
      if (learnerNeedsReply && assembled !== null && memoryFallbackReason === null) {
        memoryFallbackReason = 'Learner message needs a reply'
      }
      // A PRACTICE REQUEST IS NOT A REQUEST FOR AN ESSAY (live, 2026-10-02,
      // stoichiometry): "give me another problem" at DEMONSTRATE had its
      // authored probe declined by the surplus rule (pool 3), and D1 then
      // served a stored Brain explanation with no question at all. With no
      // authored quiz attached, the model answers — its own question at a
      // non-gate phase cannot touch mastery (inventedProbeGuard).
      const practiceWithoutQuiz = turnIntent.wantsPractice && gateMcqHoisted === null
      // Nor with one (live batch, 2027-01-01): "next question please" got a stored 1,593-character note above the card, which also held
      // the card's answer. The card with its short lead-in is the reply.
      const practiceWithQuiz = turnIntent.wantsPractice
        // … and the same when the card is one the learner has not answered yet, shown again (live, math.stats.estimator).
        && (gateMcqHoisted !== null || (pendingMcqHoisted !== null && mcqGradeHoisted === null))
      if (practiceWithoutQuiz && assembled !== null && memoryFallbackReason === null) {
        memoryFallbackReason = 'Practice requested and no authored question attached'
      }
      let serveFromMemory = assembled !== null && !answersPendingQuestion && !readinessAtGate && !answersProse && !ackToQuestion && !learnerNeedsReply && !practiceWithoutQuiz && !practiceWithQuiz
      let serveLessonComplete = false
      let dispatchPlanHoisted: import('@/lib/understanding/dispatcher').DispatchPlan | null = null
      try {
        const { isBrainRuntimeEnabled, planDispatch } = await import('@/lib/understanding/dispatcher')
        brainRuntimeActive = isBrainRuntimeEnabled()
        if (cueDecisionHoisted) {
          dispatchPlanHoisted = planDispatch(cueDecisionHoisted, { assembledAvailable: assembled !== null })
          console.log(
            '[learn/chat] CUE dispatch=' + JSON.stringify(dispatchPlanHoisted) +
            ` mode=${brainRuntimeActive ? 'ACTIVE' : 'shadow'}`
          )
          if (brainRuntimeActive) {
            serveFromMemory = dispatchPlanHoisted.executor === 'EXPLANATION_MEMORY' && assembled !== null && !answersPendingQuestion && !readinessAtGate && !answersProse && !ackToQuestion && !learnerNeedsReply && !practiceWithoutQuiz && !practiceWithQuiz
            // P13: the plan — not this route — decides that no provider is
            // needed. Acting on plan.executor is the SAME pattern as
            // serveFromMemory above, not a bypass of the engine.
            serveLessonComplete = dispatchPlanHoisted.executor === 'LESSON_COMPLETE'
            // P1 reasoning: a direct student question outranks canned
            // content (D4b) — when the Brain routes an assembled turn to
            // the LLM, record the real reason so the provider log never
            // claims a bug.
            if (!serveFromMemory && assembled !== null && memoryFallbackReason === null) {
              memoryFallbackReason = 'Brain decision'
            }
            // Milestone 4 (Brain Execution): the decision is authoritative.
            // For renderer-executed decisions, scope the LLM to the RENDERER
            // role for the engine the Brain selected — an additive block
            // (the same mechanism every engine already uses) that points at
            // the engine blocks already injected above; it introduces no new
            // content and forbids the LLM from choosing a different action.
            // Empty for memory serves (no LLM at all) and open escalation.
            const { buildBrainExecutionBlock } = await import('@/lib/understanding/execution')
            const { STRATEGY_LABELS } = await import('@/lib/teaching/strategyDirective')
            const { buildRetrievedContext } = await import('@/lib/teaching/retrievalCache')
            const execOpts: import('@/lib/understanding/execution').ExecutionBlockOptions = {}
            if (selectedStrategyHoisted !== null && selectedStrategyHoisted >= 0) {
              execOpts.strategyLabel = STRATEGY_LABELS[selectedStrategyHoisted] ?? `Strategy ${selectedStrategyHoisted}`
            }
            if (retrievalCacheHoisted) {
              const conceptForCtx = resolvedConceptId ?? snapshotCurrentConceptId ?? libraryConceptNodeIdHoisted ?? ''
              execOpts.retrievedSnippet = buildRetrievedContext(retrievalCacheHoisted, conceptForCtx)
            }
            if (conversationDecisionHoisted && conversationDecisionHoisted.type !== 'RECOVERY') {
              const { buildConversationDirective } = await import('@/lib/teaching/conversationDecision')
              // PHASE 3 — the SECOND call site, and it was missed on the first
              // pass. The BRAIN EXECUTION block embeds the conversation
              // directive on LLM_RENDERER turns, so fixing only the standalone
              // site at the CUE branch would have left "then teach" leaking into
              // a close for exactly the turns the Brain drives. Same defect,
              // different trigger — the pattern this route's own history records
              // more than once.
              execOpts.conversationDirective = buildConversationDirective(
                conversationDecisionHoisted, turnArbitrationHoisted,
              )
            }
            systemPrompt += buildBrainExecutionBlock(dispatchPlanHoisted, cueDecisionHoisted, execOpts)
          }
        }
        // Brain runtime metrics — in-process observability only (no DB).
        const { recordDispatch } = await import('@/lib/understanding/brainMetrics')
        recordDispatch(dispatchPlanHoisted, brainRuntimeActive)
      } catch (err) {
        console.warn('[learn/chat] dispatcher skipped (legacy serving choice retained):', err)
        serveFromMemory = assembled !== null && !answersPendingQuestion && !readinessAtGate && !answersProse && !ackToQuestion && !learnerNeedsReply && !practiceWithoutQuiz && !practiceWithQuiz
      }

      // Conversation Decision — standalone block for turns where the Brain
      // execution block is empty (ESCALATE_TO_LLM, LLM_OPEN, brain off).
      // The conversation directive must reach the LLM on EVERY turn that
      // goes through a model, not just Brain-renderer turns.
      if (conversationDecisionHoisted && conversationDecisionHoisted.type !== 'RECOVERY' && !serveFromMemory) {
        const brainBlockFired = brainRuntimeActive && dispatchPlanHoisted?.executor === 'LLM_RENDERER'
        if (!brainBlockFired) {
          const { buildConversationDirective } = await import('@/lib/teaching/conversationDecision')
          systemPrompt += '\n\n' + buildConversationDirective(conversationDecisionHoisted, turnArbitrationHoisted)
        }
      }

      // ── H6: CURATED REMEDIATION CARD ────────────────────────────────────
      //
      // THE SEAM THIS CLOSES. H1-H5 fixed detection, routing, arbitration and
      // grounding, and the live runs still ended factually wrong — because the
      // model was still AUTHORING the re-explanation. A card is a human's
      // account of one concept; when one exists and has been PROMOTED, the
      // turn is built from it instead of written by the model.
      //
      // THE AUTHORITY BOUNDARY IS THE LOOKUP, NOT THIS BLOCK. It
      // returns `servable: false` for anything that is not ACTIVE and
      // human-approved, so a DRAFT card cannot reach a learner through this
      // path or any other — every pilot card is DRAFT today, so this block is
      // a no-op in production until a human promotes one in a reviewed commit.
      //
      // TWO TURNS, ONE ACCOUNT. First serve: the card's own words, no provider
      // call. After that the SAME card stays authoritative but must not be
      // repeated verbatim, so it is handed to the model as CONSTRAINED SOURCE
      // — it may re-voice, shorten or question the account, never replace it.
      // The already-served guard is the EXISTING `explanationsServed` list
      // (a synthetic `card:<conceptId>` id), so no new learner state exists.
      if (conversationDecisionHoisted) {
        try {
          const { isRemediationTurn } = await import('@/lib/teaching/remediationOutputContract')
          const remediationTurn = isRemediationTurn(conversationDecisionHoisted.type)
          const conceptForCard =
            excursionDecisionHoisted?.targetConceptId
            ?? libraryConceptNodeIdHoisted
            ?? snapshotCurrentConceptId
            ?? resolvedConceptId
            ?? null
          if (conceptForCard) {
            const {
              findRemediationCard, renderRemediationCard, buildRemediationCardSourceBlock,
              buildRemediationCardHoldBlock, remediationWindowOpen,
            } = await import('@/lib/teaching/remediationCards')
            // THE CARD MUST BELONG TO THIS LESSON, OR NEXT TO IT.
            //
            // Measured 2026-08-31 in a real lesson: "what does that angle
            // bracket thing even mean?" during phys.qm.perturbation-theory
            // resolved to phys.opt.total-internal-reflection and served its
            // owner-promoted card — swimming pools and optical fibres — mid-way
            // through quantum mechanics, then again when the learner objected.
            //
            // The resolver handed this block a confident wrong id and nothing
            // downstream could tell. Three resolver-side fixes were rejected by
            // measurement (see conceptAdjacency.ts and
            // docs/architecture/WRONG_CONCEPT_RETRIEVAL.md); this asks the
            // knowledge graph instead, which vocabulary coincidence cannot fake.
            //
            // The ordinary remediation turn is untouched — there the card's
            // concept IS the lesson concept. Only a card reached for some other
            // concept is tested, and a prerequisite detour stays adjacent.
            //
            // THE ANCHOR IS WHAT THIS TURN TEACHES, NOT THE LESSON, and the
            // sentence above — "a prerequisite detour stays adjacent" — was an
            // assumption I never checked. MEASURED (phys.mech.friction,
            // 2026-09-01, real account): the learner said "what is the normal
            // force... i dont get it", the engine correctly opened a
            // knowledge-gap excursion to phys.mech.normal-force, and this guard
            // then withheld the normal-force card on EVERY turn of it:
            //
            //   [remediation-card] withheld — off-topic for this lesson
            //     { lesson: 'phys.mech.friction', card: 'phys.mech.normal-force' }
            //
            // The two concepts are SIBLINGS, not prerequisites — both require
            // phys.mech.free-body-diagram — so `neighbours()`, which walks
            // prerequisite edges in both directions, was right to say they are
            // not adjacent. Widening it to siblings would admit most of a
            // domain and gut the protection this guard exists for.
            //
            // The anchor was simply the wrong one. `decisionConceptIdHoisted`
            // is the excursion target when one is open and the lesson concept
            // otherwise — already computed, already the thing being taught —
            // so an authored card FOR the detour is on-topic by construction,
            // and a card for anything else is still tested exactly as before.
            const cardLessonAnchor =
              decisionConceptIdHoisted ?? libraryConceptNodeIdHoisted ?? snapshotCurrentConceptId ?? null
            const { cardConceptIsOnTopic } = await import('@/lib/teaching/conceptAdjacency')
            const cardOnTopic = cardConceptIsOnTopic(cardLessonAnchor, conceptForCard)
            if (!cardOnTopic) {
              console.log('[remediation-card] withheld — off-topic for this turn', {
                teaching: cardLessonAnchor, card: conceptForCard,
              })
            }
            const lookup = cardOnTopic
              ? findRemediationCard(conceptForCard)
              : { servable: false as const, reason: 'off-topic-for-lesson' as const }
            // PHYS-002 / PHYS-014 / PHYS-019: a learner who asks for an example,
            // numbers, a calculation or the steps has named the help they want;
            // the card cannot give it, so it does not own this turn (no verbatim
            // serve, no hold, no notation bound). See asksForWorkedDetail.
            const { asksForWorkedDetail } = await import('@/lib/teaching/remediationOutputContract')
            const workedDetailAsked = asksForWorkedDetail(learnerAuthoredMessage, learnerRequestHoisted)
            if (lookup.servable && workedDetailAsked) {
              console.log('[remediation-card] ' + JSON.stringify({
                event: 'yielded-to-learner-request', conceptId: lookup.card.conceptId, learnerRequest: learnerRequestHoisted,
              }))
            } else if (lookup.servable) {
              const cardId = `card:${lookup.card.conceptId}`
              const { hasServedExplanation } = await import('@/lib/teaching/teachingHistory')
              const already = teachingHistoryHoisted
                ? hasServedExplanation(teachingHistoryHoisted, cardId)
                : false
              // THE WINDOW. Read-only over counters this route already keeps —
              // a graded correct answer closes it, an acknowledgement cannot.
              // Measured defect: "ok sir" handed the concept back to the
              // ordinary engine, which taught the exact three things the owner
              // excluded when approving this card.
              const holding = !remediationTurn && remediationWindowOpen({
                cardServed: already,
                correctAtCheck: conversationStateHoisted?.correctAtCheck ?? 0,
                correctAtPractice: conversationStateHoisted?.correctAtPractice ?? 0,
                // A correct answer at GUIDE moves no mastery counter by
                // design, so the two above cannot see it. See the field's
                // note in RemediationWindowInput.
                correctAnswersTotal: conversationStateHoisted?.correctAnswersTotal ?? 0,
              })
              if (remediationTurn || holding) remediationSource = 'CURATED_CARD'
              if (remediationTurn && already) {
                systemPrompt += buildRemediationCardSourceBlock(lookup.card)
                // THE REPEAT REMEDIATION TURN HAD THE WEAKEST ENFORCEMENT OF
                // ALL, AND IT IS THE TURN THAT NEEDS THE MOST.
                //
                // `remediationHoldCardText` used to be set only in the `holding`
                // branch below, because that is where the prompt-side hold was
                // measured losing. This branch — the learner asking a SECOND
                // time, with the card already served — passed the card to the
                // prompt as a constrained source and told the output floor
                // nothing. So `went-beyond-card` could not fire here, and the
                // floor's fallback had no card to reach for.
                //
                // MEASURED (production, phys.particle.antimatter, 2026-08-27):
                // "sir i still not understand can you explain again" came back
                // as, in full, after a repair had already run once —
                //
                //     "You're saying you still don't understand how a particle
                //      and its antiparticle can have the same mass but opposite
                //      charge and then annihilate into energy. Is that right?"
                //
                // The detector DID reject that, twice. The turn shipped anyway
                // because with no card here the fallback found nothing and the
                // model's draft stood. The card governs this turn at least as
                // much as it governs a held one.
                remediationHoldCardText = lookup.card.plainExplanation
              } else if (remediationTurn) {
                remediationCardText = renderRemediationCard(lookup.card)
                remediationCardServedId = cardId
              } else if (holding) {
                systemPrompt += buildRemediationCardHoldBlock(lookup.card)
                // The prompt-side hold LOST in production — it fired and the
                // model taught F_f = mu N anyway. The card text travels to the
                // output floor so the rule is checked, not merely requested.
                remediationHoldCardText = lookup.card.plainExplanation
              }
              if (remediationTurn || holding) {
                console.log('[remediation-card]', {
                  conceptId: lookup.card.conceptId,
                  remediationSource,
                  mode: holding ? 'hold' : already ? 'constrained-source' : 'deterministic-serve',
                })
              }
            } else if (remediationTurn) {
              console.log('[remediation-card]', {
                conceptId: conceptForCard,
                remediationSource: 'not-card-backed',
                reason: lookup.reason,
              })
            }
          }
        } catch (err) {
          // A card must never take a turn down: absent is the safe outcome,
          // and the turn is then exactly what it was before this phase.
          console.warn('[remediation-card] skipped:', err)
        }
      }

      // ── H5: AUTHORITATIVE GROUNDING FOR A RE-EXPLANATION ────────────────
      //
      // Scoped to remediation turns only (CONFUSION / REPHRASE_REQUEST), and
      // injected here so it sits beside the conversation directive it
      // qualifies — both before the provider call, both on the LLM_OPEN path
      // where the Brain execution block is empty.
      //
      // WHAT IT ADDS: the concept's own authored anti-analogies, read from the
      // hand-authored Educational Brain entry. Nothing is generated; a concept
      // with none authored gets NO block at all and the turn is byte-identical
      // to before this phase. H4 named this field the highest-priority content
      // gap for the false-analogy failures; H5's investigation found 182 of
      // the 654 authored ones were unreachable by their parser, which
      // parseEBAntiAnalogies now reads.
      //
      // WHAT IT IS NOT: verification. It constrains what the tutor is TOLD,
      // never checks what the tutor WROTE — H4's boundary is unmoved, and
      // remediationGrounding.ts's own header says so. H3's structural floor
      // still runs afterwards, unchanged.
      // H6 adds one condition: a card serving deterministically makes no
      // provider call, so there is no prompt for grounding to qualify.
      //
      // H6.3 ADDS THE SECOND, AND IT IS THE POINT OF THAT PHASE. When a
      // PROMOTED card owns this turn, this block is withheld even though a
      // provider call is coming — because it is a competing teaching source.
      // It quotes the KG description to the model, and in H6.2's live run that
      // is exactly where "friction opposes relative motion" came from: a true
      // sentence, in the curriculum, absent from the approved card, taught to a
      // learner as though the card had authorised it. TRUE IS NOT AUTHORISED.
      // Source isolation, not another instruction: the sentence is not sent.
      const cardOwnsThisTurn = (
        await import('@/lib/teaching/remediationCards')
      ).cardIsSoleTeachingSource(remediationSource)
      if (conversationDecisionHoisted && !serveFromMemory && !remediationCardText && !cardOwnsThisTurn) {
        try {
          const { isRemediationTurn } = await import('@/lib/teaching/remediationOutputContract')
          if (isRemediationTurn(conversationDecisionHoisted.type)) {
            const { buildRemediationGrounding, buildRemediationGroundingBlock } =
              await import('@/lib/teaching/remediationGrounding')
            const conceptForGrounding =
              excursionDecisionHoisted?.targetConceptId
              ?? libraryConceptNodeIdHoisted
              ?? snapshotCurrentConceptId
              ?? resolvedConceptId
              ?? null
            if (conceptForGrounding) {
              const grounding = buildRemediationGrounding(conceptForGrounding)
              const block = buildRemediationGroundingBlock(grounding)
              console.log('[remediation-grounding]', {
                conceptId: grounding.conceptId,
                status: grounding.status,
                antiAnalogies: grounding.mustNotUse.length,
                canonicalIdea: grounding.sources.canonicalIdea,
                injected: block.length > 0,
              })
              // H6 observability: the three sources stay distinct. A card-
              // backed turn already claimed CURATED_CARD above and never
              // reaches here; everything else is grounded prose or plain
              // generation, and the two are never merged into one number.
              if (remediationSource === null) {
                remediationSource = block.length > 0 ? 'EXISTING_GROUNDING' : 'LLM_GENERATED'
              }
              systemPrompt += block
            }
          }
        } catch (err) {
          // Grounding never takes a turn down.
          console.warn('[remediation-grounding] skipped:', err)
        }
      }

      // P1 FIX — FACTUAL CONTENT INTEGRITY: the learner is challenging a
      // claim the tutor just made. See claimChallengeGuard.ts's own header
      // for the full defect (a false etymology, defended with MORE fabricated
      // detail once challenged, instead of acknowledged as possibly wrong).
      //
      // Independent of the remediation-turn gate above: a challenge is not
      // necessarily an "explain differently" turn, and must fire whenever it
      // happens. Still requires an actual LLM generation this turn (a served
      // card/memory hit has no prompt to add this to) — same precondition as
      // the block above, checked fresh rather than reusing its narrower
      // `isRemediationTurn` scoping.
      // Hoisted so the post-generation V-CHALLENGE check (below, near
      // V-AFFIRM) and the mastery-integrity fold (near the end of the turn)
      // can both read whether THIS turn's learner message was a claim
      // challenge, without re-running the detector against a message string
      // that may have been consumed/transformed by then.
      let claimChallengeActiveHoisted = false
      if (conversationDecisionHoisted && !serveFromMemory && !remediationCardText && !cardOwnsThisTurn) {
        try {
          const { isClaimChallenge, buildClaimChallengeBlock } = await import('@/lib/teaching/claimChallengeGuard')
          if (isClaimChallenge(message)) {
            claimChallengeActiveHoisted = true
            const { buildRemediationGrounding, buildRemediationGroundingBlock } =
              await import('@/lib/teaching/remediationGrounding')
            const conceptForChallenge =
              excursionDecisionHoisted?.targetConceptId
              ?? libraryConceptNodeIdHoisted
              ?? snapshotCurrentConceptId
              ?? resolvedConceptId
              ?? null
            // Grounding is a BONUS when it happens to cover the exact concept
            // being challenged — most challenged claims (an etymology, a
            // historical aside) are not KG concepts at all, so '' (no
            // grounding) is the ordinary case and the humility instruction
            // alone still applies.
            const groundingBlock = conceptForChallenge
              ? buildRemediationGroundingBlock(buildRemediationGrounding(conceptForChallenge))
              : ''
            console.log('[claim-challenge]', {
              conceptId: conceptForChallenge ?? null,
              groundingAvailable: groundingBlock.length > 0,
            })
            systemPrompt += buildClaimChallengeBlock(groundingBlock)
          }
        } catch (err) {
          // Never takes a turn down — the ordinary prompt stands unchanged.
          console.warn('[claim-challenge] skipped:', err)
        }
      }

      // OUTPUT LANGUAGE — must be the LAST block appended, after every
      // teaching block including the two that assert they override
      // everything above them (FIRST LESSON PROTOCOL, RECOVERY). The
      // language contract is stated once at the very top of the base prompt
      // and is then outnumbered by ~60 English instruction blocks; restating
      // it here is what stops Russian learners receiving English or
      // half-English turns. Renders '' for English — see outputLanguage.ts.
      //
      // Hoisted because the verifier's constrained re-render appends its own
      // English violation appendix AFTER this whole prompt (see the rerender
      // callback below). Re-appending the SAME string there is what keeps the
      // contract last on repair turns too; sharing one variable is what makes
      // it impossible for the two positions to carry different text.
      let plainEnglishHoisted = false
      let outputLanguageBlockHoisted = ''
      {
        const { buildOutputLanguageBlock } = await import('@/lib/teaching/outputLanguage')
        outputLanguageBlockHoisted = buildOutputLanguageBlock(teachingLang)
        // The reply-length rule goes BEFORE the language block: the language contract must stay the last instruction (promptAssemblyLanguageGuard).
        systemPrompt += (await import('@/lib/teaching/adaptationRequest')).workedProblemBlock(learnerAuthoredMessage, excursionTeachingTitleHoisted ?? lessonCtx?.lessonTitle ?? null)
        systemPrompt += (await import('@/lib/teaching/replyLength')).REPLY_LENGTH_BLOCK
        // A learner who says their English is weak (or asks for easier words) gets plain English for the rest of the lesson (languageSupport.ts).
        try {
          const ls = await import('@/lib/teaching/languageSupport')
          const earlierLearner = (learnSession.messages as Array<{ role: unknown; content?: unknown }>)
            .filter((m) => m.role === MessageRole.USER && typeof m.content === 'string').map((m) => m.content as string)
          if (ls.needsPlainEnglish(String(message ?? ''), earlierLearner)) {
            systemPrompt += ls.PLAIN_ENGLISH_BLOCK
            plainEnglishHoisted = true
          }
        } catch { /* optional */ }
        systemPrompt += outputLanguageBlockHoisted
      }

      // Initialised so the compiler can see every branch is covered once the
      // P13 deterministic branch was added. These placeholders are always
      // overwritten: the lesson-complete branch, the memory branch and the
      // provider branch each assign both before use, and the lesson-complete
      // branch clears its own flag if it cannot produce text.
      let text: string = ''
      let provider: string = 'fallback'
      // Phase 1 instrumentation. Counts PROVIDER CALLS spent on this turn, not
      // whether one happened: the primary generation is one call, and the
      // verifier-gate and definition-agreement repairs each add another on the
      // same turn. `provider` cannot express that (it names the driver that
      // answered), which is exactly why the repair paths were unsized in the
      // dependency audit. Incremented at every routeAI() call site in this
      // route; a memory- or degraded-served turn correctly ends at 0.
      let llmCallCount = 0
      // TURN ASSEMBLY, Phase 1 — SHADOW (docs/architecture/TURN_ASSEMBLY_PHASE1_SPEC.md).
      // Placed after the gate has selected its card and before every serving
      // branch, so memory-served graded turns are shadowed too.
      // On a turn graded against an authored key, ask for the two slots in
      // PARALLEL with the rest of the turn. Nothing it returns reaches the
      // learner; it is logged as [assembled-turn] beside the reply actually served.
      if (mcqGradeHoisted && typeof mcqGradeHoisted.correct === 'boolean'
        && typeof mcqGradeHoisted.chosenIndex === 'number' && pendingMcqHoisted) {
        try {
          const ta = await import('@/lib/teaching/turnAssembly')
          const { probeKeyIsAuthored } = await import('@/lib/teaching/mcq')
          const assemblyMode = ta.turnAssemblyMode()
          // Serve (Phase 3, owner approval 2026-10-03) assembles every graded
          // turn; shadow keeps its sample rate.
          if (probeKeyIsAuthored(pendingMcqHoisted)
            && (assemblyMode === 'serve' || (assemblyMode === 'shadow' && ta.shadowSampled()))) {
            const facts: import('@/lib/teaching/turnAssembly').GradedTurnFacts = {
              question: pendingMcqHoisted.question,
              options: pendingMcqHoisted.options,
              chosenIndex: mcqGradeHoisted.chosenIndex,
              correctIndex: pendingMcqHoisted.correctIndex,
              correct: mcqGradeHoisted.correct,
              rationales: pendingMcqHoisted.rationales,
              earlierOptions: ta.previousCardOptions(historyMessages.filter((m) => m.role === 'assistant').map((m) => m.content)),
            }
            // PHYS-011: the concept's authored misconceptions, never to be
            // stated as true. The same cached per-concept query the fact-check
            // shadow below already runs (one small read a concept per instance).
            if (resolvedConceptId) {
              try {
                facts.knownWrong = await (await import('@/lib/teaching/factCheck')).loadFalseStatements(resolvedConceptId, teachingLang)
              } catch { /* the slots work without it */ }
            }
            const startedAt = Date.now()
            // NO CONVERSATION HISTORY. Measured in shadow (2026-10-02, physics
            // sample): with the recent turns sent as chat, the model continued
            // their pattern and wrote a new quiz instead of the JSON (2 of 15
            // unparseable, 6 of 15 needing a retry). Every fact the slots need
            // is already in the system prompt, so the call gets one instruction.
            const slotRequest = [{ role: 'user' as const, content: 'Write the JSON object for this answer now.' }]
            turnAssemblyShadowHoisted = (async () => {
              // Spec §4: one regeneration, naming what failed. Both attempts go
              // through this one call site. The second attempt's increment can
              // land after the row is written, so `attempts` is logged as well.
              let raw = ''
              let provider: string | null = null
              let codes: string[] = []
              let attempts = 0
              try {
                for (let attempt = 0; attempt < 2; attempt++) {
                  attempts++
                  llmCallCount++ // a real provider call, counted like every other (shadow only)
                  const routed = await routeAI(
                    slotRequest,
                    ta.buildSlotSystemPrompt(facts) + (attempt === 0 ? '' : ta.retryInstruction(codes)),
                    country, 700, teachingLang,
                    { userId, subject: learnSession.subject.slug },
                    groqModelOverride, undefined, forceProvider,
                  )
                  raw = routed.text ?? ''
                  provider = routed.provider ?? null
                  const parsed = ta.parseSlots(raw)
                  codes = parsed ? ta.validateSlots(parsed, facts) : ['V1-unparseable']
                  if (codes.length === 0) break
                }
                return { facts, raw, provider, ms: Date.now() - startedAt, error: null, attempts }
              } catch (err) {
                return { facts, raw, provider, ms: Date.now() - startedAt, error: err instanceof Error ? err.message : String(err), attempts }
              }
            })()
          } else if (!probeKeyIsAuthored(pendingMcqHoisted) && assemblyMode !== 'off') {
            // MODEL-WRITTEN card. MEASURED since serve: 2 taps got only "Here is
            // your next question." — the unauthored-key repair (below) strips
            // the model's verdict on purpose, and nothing was left. Ask for a
            // reason that judges nothing (neutralAssembly.ts); the route serves
            // it only when the live reply is a stub.
            const na = await import('@/lib/teaching/neutralAssembly')
            const nFacts: import('@/lib/teaching/neutralAssembly').NeutralTurnFacts = {
              question: pendingMcqHoisted.question,
              options: pendingMcqHoisted.options,
              chosenIndex: mcqGradeHoisted.chosenIndex,
            }
            const startedAt = Date.now()
            const slotRequest = [{ role: 'user' as const, content: 'Write the JSON object for this answer now.' }]
            neutralSlotHoisted = (async () => {
              let raw = ''
              let provider: string | null = null
              let codes: string[] = []
              let attempts = 0
              try {
                for (let attempt = 0; attempt < 2; attempt++) {
                  attempts++
                  llmCallCount++
                  const routed = await routeAI(
                    slotRequest,
                    na.buildNeutralSlotSystemPrompt(nFacts) + (attempt === 0 ? '' : ta.retryInstruction(codes)),
                    country, 500, teachingLang,
                    { userId, subject: learnSession.subject.slug },
                    groqModelOverride, undefined, forceProvider,
                  )
                  raw = routed.text ?? ''
                  provider = routed.provider ?? null
                  const parsed = ta.parseSlots(raw)
                  codes = parsed ? na.validateNeutralSlots(parsed, nFacts) : ['V1-unparseable']
                  if (codes.length === 0) break
                }
                return { facts: nFacts, raw, provider, ms: Date.now() - startedAt, error: null, attempts }
              } catch (err) {
                return { facts: nFacts, raw, provider, ms: Date.now() - startedAt, error: err instanceof Error ? err.message : String(err), attempts }
              }
            })()
          }
        } catch (err) {
          console.warn('[assembled-turn] shadow start skipped:', err)
        }
      }
      // Typed Turn Contract, Batch 1 — SHADOW ONLY, read by nothing this
      // batch. `turnContractShadow` is compiled just before the primary
      // `routeAI` call below (design doc §6 Batch 1); `turnDeliveryShadow`
      // just after the tag parse, before the first `cleanText` rewrite. Both
      // stay null on any turn that does not reach the model (lesson-complete,
      // remediation, memory-served, gate-rendered) — this batch instruments
      // only the LLM-calling path, the highest-complexity one the whole
      // contract exists for.
      let turnContractShadow: TurnContract | null = null
      let turnDeliveryShadow: TurnDelivery | null = null
      // Phase 10 — mandatory-protocol compliance for this turn. Written by the
      // compliance check further down (which runs BEFORE the message create) and
      // persisted alongside the Phase 1/8 telemetry. Measurement only.
      let protocolComplianceStatus: string | null = null
      let protocolComplianceViolation: string | null = null
      // The provider's own reason the completion ended ('stop', 'length',
      // etc.) — 'n/a' for memory-served responses, which never call a
      // model. Logged below so a future empty-response failure carries
      // real evidence instead of requiring another guess (see the
      // "Sorry, I got cut off" investigation this was added for).
      let finishReason: string | null = 'n/a (memory-served)'
      // P0 (Explanation Memory serving metadata — observability only, does
      // NOT introduce new provider values; `provider` stays exactly one of
      // memory/groq/yandex/fallback). Populated below for every turn —
      // memory* fields describe HOW a memory hit was reached; for a
      // non-memory turn they're null/false and memoryFallbackReasonCode
      // captures WHY memory didn't serve at all (a superset of the
      // memory-internal grade_band/confidence/none reasons: also
      // disabled/no_concept/first_lesson/recovery_mode/no_asset/
      // confidence_failed/lookup_error — mapped from the existing
      // human-readable memoryFallbackReason string this route already
      // computes above, never a second source of truth).
      let memoryServingMode: string | null = null
      let memoryConfidence: number | null = null
      let memoryAssetId: string | null = null
      let memoryConceptId: string | null = null
      let memoryExactGradeMatch: boolean | null = null
      let memoryFallbackUsed: boolean | null = null
      let memoryFallbackReasonCode: string = 'none'
      // P13 — LESSON ALREADY COMPLETE. Answered entirely from the persisted
      // LessonAttempt: no Gemini, no Groq, no OpenRouter, no prompt sent. The
      // learner still gets a real, specific response naming what they
      // mastered — it is read from evidence rather than regenerated.
      if (serveLessonComplete) {
        try {
          const { latestLessonAttempt } = await import('@/lib/teaching/lessonAttemptStore')
          const { lessonKeyFor, summaryFromAttempt } = await import('@/lib/teaching/lessonAttempt')
          const key = lessonKeyFor({ lessonOrder: lessonCtx?.currentLesson ?? null })
          const attempt = key
            ? await latestLessonAttempt(prisma, {
                userId, subjectSlug: learnSession.subject.slug, lessonKey: key,
              })
            : null
          if (attempt) {
            const summary = summaryFromAttempt(attempt)
            // Same builder the finalising turn uses, so the two closes cannot
            // drift into two different messages.
            const { buildLessonCloseText, buildCompletionPayload } = await import('@/lib/teaching/lessonCompletion')
            text = buildLessonCloseText(attempt.lessonTitle, summary, {
              alreadyFinished: true, lang: teachingLang, conceptId: resolvedConceptId,
            })
            // THE STUCK-LOOP FIX: `lessonCompletionHoisted` used to be set only
            // on the ONE turn that finalizes a lesson (see the P6.6 outcome
            // block below, guarded on `!lessonCompletedHoisted` — which is why
            // it never re-fires here). Every LATER "already complete" turn
            // therefore carried only the close TEXT, with no `data.lessonComplete`
            // payload — so a client that never captured that one finalizing
            // response (a reload, a resumed session, or simply not having been
            // on screen for it) has no `lessonCompletion` state and nothing
            // ever reconstructs it: the learner sees the same "on pause" text
            // repeat forever with no button to act on, since the button only
            // exists inside that ephemeral card. Rebuilding the identical
            // payload from the SAME persisted attempt + summary this text was
            // just built from re-attaches the actionable card to every re-serve
            // — reusing buildCompletionPayload exactly as the finalizing turn
            // does, so the two can never disagree.
            lessonCompletionHoisted = buildCompletionPayload(
              attempt, summary, lessonCtx?.currentLesson ?? null,
              { lang: teachingLang, conceptId: resolvedConceptId },
            )
            provider = 'memory'
            memoryFallbackReasonCode = 'lesson_complete'
            try { (await import('@/lib/understanding/brainMetrics')).recordServe('memory') } catch { /* observability only */ }
            console.log(
              '[learn/chat] RESPONSE provider=deterministic source=LessonAttempt' +
              ` lessonKey=${key} groq_invoked=false reason=lesson_already_complete`
            )
          } else {
            // No persisted attempt to answer from — fall through to the normal
            // path rather than inventing a completion the runtime cannot back.
            serveLessonComplete = false
          }
        } catch (err) {
          console.warn('[learn/chat] lesson-complete serve failed, falling through:', err)
          serveLessonComplete = false
        }
      }

      // H6 — THE CARD IS THE TURN. Ahead of Explanation Memory deliberately:
      // this is a CONFUSION turn, meaning the previous account did not land,
      // and re-serving a general explanation asset is the failure the learner
      // just reported. Nothing is generated, so the provider is not called.
      if (!serveLessonComplete && remediationCardText) {
        // CHEM-003: authored emphasis capitals and "covered earlier" pointers are
        // reviewer notes, not learner text.
        text = (await import('@/lib/teaching/authoredProseForLearner')).authoredProseForLearner(remediationCardText)
        provider = 'memory'
        memoryFallbackReasonCode = 'curated_remediation_card'
        try { (await import('@/lib/understanding/brainMetrics')).recordServe('memory') } catch { /* observability only */ }
        console.log(
          '[learn/chat] RESPONSE provider=memory' +
          ` resolvedConceptId=${resolvedConceptId ?? 'unknown'}` +
          ` subject=${learnSession.subject.slug}` +
          ` source=RemediationCard` +
          ` remediationSource=${remediationSource}` +
          ` groq_invoked=false` +
          ` chars=${text.length}`
        )
      } else if (!serveLessonComplete && assembled && serveFromMemory) {
        text = (await import('@/lib/teaching/authoredProseForLearner')).authoredProseForLearner(assembled.text)
        // The authored probe is this turn's ACTUAL question when it is a
        // multiple-choice item: tappable for the learner, and gradeable next
        // turn against the authored key. It used to be appended to the asset
        // text as prose, which no grader can read — so the one serving path
        // holding a reviewed assessment produced no evidence from it. The
        // route's normal MCQ plumbing (persist as pendingMcq, grade on the
        // reply, record in TeachingHistory) takes it from here unchanged.
        if (assembled.probeMcq) mcqHoisted = assembled.probeMcq
        provider = 'memory'
        memoryServingMode = assembled.explanationServingMode
        memoryConfidence = assembled.explanationConfidence
        memoryAssetId = assembled.explanationAssetId
        memoryConceptId = resolvedConceptId
        memoryExactGradeMatch = assembled.explanationExactGradeMatch
        memoryFallbackUsed = assembled.explanationFallbackUsed
        memoryFallbackReasonCode = assembled.explanationFallbackReason
        // Milestone 4 metrics: an Explanation Memory serve — Groq NOT called.
        try { (await import('@/lib/understanding/brainMetrics')).recordServe('memory') } catch { /* observability only */ }
        // Structured provider log — visible in Vercel logs, never sent to
        // client. Proves Explanation Memory is being served without Groq.
        // Never silent: every field the P0 routing audit asked for, on
        // every turn.
        console.log(
          '[learn/chat] RESPONSE provider=memory' +
          ` resolvedConceptId=${resolvedConceptId ?? 'unknown'}` +
          ` subject=${learnSession.subject.slug}` +
          ` source=ExplanationMemory` +
          ` asset_ids=[${assembled.usedAssetIds.join(',')}]` +
          ` confidence=${assembled.explanationConfidence?.toFixed(3) ?? 'n/a'}` +
          ` fallback_reason=n/a` +
          ` groq_invoked=false` +
          ` chars=${text.length}` +
          ` memoryServingMode=${memoryServingMode}` +
          ` memoryExactGradeMatch=${memoryExactGradeMatch}` +
          ` memoryFallbackUsed=${memoryFallbackUsed}` +
          ` memoryFallbackReason=${memoryFallbackReasonCode}`
        )
      } else if (!serveLessonComplete && gateLeadInHoisted && gateMcqHoisted) {
        // PHASE 2 — SERVER-RENDERED GATE ASSESSMENT. Zero provider calls.
        //
        // Everything the learner is graded on was already decided before this
        // branch: `gateMcqHoisted` IS the authored probe, already converted and
        // already refused if it was not unambiguously gradeable. It is attached
        // to the turn further down by the same `mcqHoisted = gateMcqHoisted ??
        // mcqParse.mcq` line the model path uses, so the question, the choices,
        // their order, the correctIndex, `gradeMcqAnswer`, the evidence write
        // and the ladder transition are byte-for-byte the model path's.
        //
        // The ONLY difference is which sentence sits above the question.
        text = gateLeadInHoisted
        provider = 'gate'
        try { (await import('@/lib/understanding/brainMetrics')).recordServe('memory') } catch { /* observability only */ }
        console.log(
          '[learn/chat] RESPONSE provider=gate' +
          ` resolvedConceptId=${resolvedConceptId ?? 'unknown'}` +
          ` subject=${learnSession.subject.slug}` +
          ` source=GateAssessmentRenderer` +
          ` groq_invoked=false` +
          ` chars=${text.length}`
        )
      } else if (!serveLessonComplete) {
        // P13: a completed lesson was already answered from persisted
        // evidence above, so the provider path is skipped entirely — this is
        // the branch that would otherwise have paid for the model call.
        // Maps the existing human-readable memoryFallbackReason string
        // (computed earlier in this route, unchanged) onto a stable snake_
        // case code for the new observability field — additive only, does
        // not change what that string says or when it's set.
        memoryFallbackReasonCode = memoryFallbackReason === 'Explanation Memory disabled (DISABLE_EXPLANATION_MEMORY)' ? 'disabled'
          : memoryFallbackReason === 'No concept' ? 'no_concept'
          : memoryFallbackReason === 'First lesson' ? 'first_lesson'
          : memoryFallbackReason === 'Recovery mode' ? 'recovery_mode'
          : memoryFallbackReason === 'Prior turn asked an unresolved prose MCQ' ? 'unresolved_prose_mcq'
          : memoryFallbackReason === 'No asset' ? 'no_asset'
          : memoryFallbackReason === 'Already served this concept' ? 'already_served'
          : memoryFallbackReason === 'Confidence failed' ? 'confidence_failed'
          : memoryFallbackReason === 'No asset (lookup error)' ? 'lookup_error'
          : memoryFallbackReason === 'Explanation Memory lookup error' ? 'lookup_error'
          : memoryFallbackReason === 'Brain decision' ? 'brain_decision'
          : memoryFallbackReason === 'Learner message needs a reply' ? 'learner_needs_reply'
          : memoryFallbackReason === 'Practice requested and no authored question attached' ? 'practice_without_quiz'
          : 'no_asset'
        // K6 — Degraded deterministic mode (RS P-3). When EVERY provider in
        // the failover chain has thrown, the turn is served by a K5 template
        // instead of an HTTP 500: the learner gets a teaching-shaped,
        // verifier-clean-by-construction turn, banner-free ("learner not
        // told 'AI down'"). AIBudgetExceededError still propagates — budget
        // exhaustion is load management with a deliberate 429, not an outage.
        // Typed Turn Contract, Batch 1 — build TurnContract HERE, immediately
        // before the primary model call, per design doc §6 Batch 1: "every
        // contract-class local has had its last pre-model write" by this
        // point. Every field below is a direct copy of an already-computed
        // Hoisted local (or, for the two probe/grade fields, a pure function
        // of one) — see docs/architecture/TYPED_TURN_CONTRACT_DESIGN.md §7
        // for the exact source line of each. SHADOW ONLY: nothing reads
        // `turnContractShadow` this batch.
        {
          const { probeKeyIsAuthored } = await import('@/lib/teaching/mcq')
          const identifyProbe = (mcq: typeof pendingMcqHoisted): IdentifiedProbe | null => {
            if (mcq === null) return null
            const keyProvenance = probeKeyIsAuthored(mcq) ? 'authored' : 'model-invented'
            return { mcq, keyProvenance, assetId: keyProvenance === 'authored' ? (mcq.assetId ?? null) : null }
          }
          const gradeInput = mcqGradeHoisted
          const grade: ServerGrade | null =
            gradeInput === null || gradeInput.correct === null || gradeInput.chosenIndex === null
              ? null
              : {
                  kind: 'graded', chosenIndex: gradeInput.chosenIndex, correct: gradeInput.correct,
                  keyProvenance: probeKeyIsAuthored(pendingMcqHoisted) ? 'authored' : 'model-invented',
                }
          const contractInput: TurnContractInput = {
            identity: {
              sessionId, userId, subjectSlug: learnSession.subject.slug,
              activeLessonSlug: activeLessonSlugHoisted, lessonKeyThisTurn: lessonKeyThisTurnHoisted,
              conceptId: resolvedConceptId, libraryConceptNodeId: libraryConceptNodeIdHoisted,
              turnReceivedAt, learnerAuthoredMessage,
            },
            authority: {
              arbitration: turnArbitrationHoisted, recoveryKey: recoveryKeyHoisted,
              firstLessonActive: firstLessonActiveHoisted,
              excursion: {
                active: excursionActiveHoisted, decision: excursionDecisionHoisted,
                teachingTitle: excursionTeachingTitleHoisted,
              },
              knowledgeGap: knowledgeGapHoisted, learnerRequest: learnerRequestHoisted,
              navigationRequest: navigationRequestHoisted, claimChallengeActive: claimChallengeActiveHoisted,
            },
            ladder: {
              state: conversationStateHoisted,
              phaseBeforeTurn: phaseBeforeTurnHoisted as TeachingPhase | null,
              evidenceMove: evidenceMoveHoisted, objective: objectiveStateHoisted,
              lessonCompletedBefore: lessonCompletedHoisted,
              lessonCompletionRespectsNewIntent: lessonCompletionRespectsNewIntentHoisted,
              conceptPreviouslyMastered: conceptPreviouslyMasteredHoisted,
              teachingHistory: teachingHistoryHoisted, questionLedger: questionLedgerHoisted,
            },
            episode: {
              current: sessionEpisodeHoisted, persisted: persistedEpisodeHoisted,
              fresh: sessionEpisodeFreshHoisted,
            },
            inbound: {
              isBareAck: isBareAckHoisted, lowSignalAck: lowSignalAckHoisted,
              pendingProbe: identifyProbe(pendingMcqHoisted), grade,
              priorTurnUnresolvedProseMcq: priorTurnUnresolvedProseMcqHoisted,
            },
            assessment: {
              gateProbe: identifyProbe(gateMcqHoisted), gateLeadIn: gateLeadInHoisted,
              authoredProbesExist: authoredProbesExistHoisted, declinedByPolicy: gateDeclinedByPolicyHoisted,
              phaseAllowsProbe: phaseAllowsProbeHoisted, probeWouldCountThisPhase: probeWouldCountThisPhaseHoisted,
              observeAskViolation: observeAskViolationHoisted, gateTerms: gateTermsHoisted,
              legalityBlockedReason: legalityBlockedReasonHoisted, legalityBlock: legalityBlockHoisted,
            },
            figure: {
              decision: visualDecisionHoisted, availableVisual: availableVisualHoisted,
              allowedVisuals: allowedVisualsHoisted, forceRender: forceVisualRenderHoisted,
              generationCountBefore: visualGenerationCountHoisted,
            },
            liveness: {
              priorStagnantTurns: priorStagnantTurnsHoisted, priorProbeStarvedTurns: priorProbeStarvedTurnsHoisted,
              probeStarvationRelieved: probeStarvationRelievedHoisted,
              arbitrationWasSoleBlocker: arbitrationWasSoleBlockerHoisted,
              consecutiveDontKnows: consecutiveDontKnowsHoisted, priorConfirmations: priorConfirmationsHoisted,
            },
            placement: {
              level: placementLevelHoisted, askedProbe: placementAskedProbeHoisted,
              previous: placementPrevHoisted, inherited: placementInheritedHoisted,
            },
            strategy: {
              teachingStrategy: strategyHoisted, outputBias: outputBiasHoisted, hintBias: hintBiasHoisted,
              strategyTopicSlug: strategyTopicSlugHoisted, selectedStrategy: selectedStrategyHoisted,
              conversationDecision: conversationDecisionHoisted, cueDecision: cueDecisionHoisted,
              dispatchPlan: dispatchPlanHoisted, retrievalCache: retrievalCacheHoisted,
              outputLanguageBlock: outputLanguageBlockHoisted, kernelMaxQuestions: kernelMaxQuestionsHoisted,
              routeMaxParagraphs: routeMaxParagraphsHoisted, kernelPolicyMove: kernelPolicyMoveHoisted,
              evidenceStageCeiling: evidenceStageCeilingHoisted,
              evidenceWorkedExampleFirst: evidenceWorkedExampleFirstHoisted,
              evidenceAutonomy: evidenceAutonomyHoisted, libraryDueRevisionCount: libraryDueRevisionCountHoisted,
              teachingStepUpdate: teachingStepUpdateHoisted,
            },
            capability: { stateBefore: capabilityStateHoisted, required: requiredCapabilitiesHoisted },
            provenance: {
              decisionConceptId: decisionConceptIdHoisted, decisionGranularity: decisionGranularityHoisted,
              decisionProbeId: decisionProbeIdHoisted, kernelParityMetrics: kernelParityMetricsHoisted,
              kernelParityTags: kernelParityTagsHoisted, enginePolicyParity: enginePolicyParityHoisted,
              enginePolicyTags: enginePolicyTagsHoisted, signalRepairFired: signalRepairFiredHoisted,
              isFirstLessonContext: isFirstLessonContextHoisted,
            },
          }
          turnContractShadow = compileTurnContract(contractInput)
        }
        let routed: { text: string; provider: string; finishReason: string | null }
        // ── PCD-002: THE CHAIN'S CLOCK IS NOT THE REQUEST'S CLOCK ──────────
        //
        // `AI_CHAIN_DEADLINE_MS` starts when `complete()` is called, so every
        // second already spent on session load, history, profile and asset
        // assembly is invisible to it: 20s of DB work plus a 45s chain is 65s
        // against `maxDuration: 60`, and the platform kills the invocation
        // before any catch below can run. That is the raw 504 this defect
        // recorded — the chain never overran ITS budget, the request overran
        // the function's.
        //
        // The chain is therefore granted `min(45s, remaining - reserve)`. The
        // reserve is not discretionary: the snapshot delta and the assistant
        // message are awaited on purpose (a serverless instance freezes the
        // moment the response returns, so a dropped write loses the turn's
        // entire learning state), and they have to be affordable AFTER the
        // model replies. When even the reserve is unaffordable the provider is
        // not called at all — a degraded reply that is saved beats a real one
        // killed mid-write — and the catch below serves the template it
        // already serves for a dead chain. Nothing about the chain's own
        // deadline is weakened; this only refuses to sell it time the request
        // does not own.
        const aiBudgetMs = providerBudgetMs(deadline.remainingMs(), AI_CHAIN_DEADLINE_MS)
        try {
          if (aiBudgetMs <= 0) {
            recordBudgetEvent({
              outcome: 'provider-deadline', label: 'ai-chain', grantedMs: 0,
              elapsedMs: deadline.elapsedMs(), budgetMs: deadline.budgetMs,
            })
            throw new RouteDeadlineError(deadline.elapsedMs(), deadline.budgetMs)
          }
          llmCallCount++ // instrumentation only — counted before the await so a
          // throw still records the call that was actually spent.
          routed = await routeAI(
            [...historyMessages, { role: 'user', content: message }],
            systemPrompt + answeredQuestionReminderHoisted,
            country,
          // Was 1024. gpt-oss-20b is a reasoning model — it spends output
          // tokens on internal reasoning BEFORE the final answer, so a tight
          // completion budget can be exhausted mid-reasoning, yielding an
          // empty `content` (not an error). route.ts then returns a 502
          // ("Empty response from model"), which the client renders as the
          // "Sorry, I got cut off" recovery message — this is the root
          // cause of that message recurring every few turns rather than
          // reflecting a genuine provider outage each time. Raised to give
          // real headroom for reasoning + this app's long teaching replies.
          2048,
          teachingLang,
            { userId, subject: learnSession.subject.slug },
            groqModelOverride,
            aiBudgetMs,
            forceProvider,
          )
        } catch (aiError) {
          if (aiError instanceof AIBudgetExceededError) throw aiError
          // The chain reports its own exhaustion (`AIChainDeadlineError`), so
          // this records WHICH budget it was measured against — the request's
          // remaining time, not the constructed 45s — which is the number that
          // explains a short chain on a slow-database turn.
          if (aiError instanceof Error && aiError.name === 'AIChainDeadlineError') {
            recordBudgetEvent({
              outcome: 'provider-deadline', label: 'ai-chain', grantedMs: aiBudgetMs,
              elapsedMs: deadline.elapsedMs(), budgetMs: deadline.budgetMs,
            })
          }
          console.error('[learn/chat] all providers down — serving degraded template (RS P-3):',
            aiError instanceof Error ? aiError.message : String(aiError))
          captureError(aiError, { route: 'api/learn/chat', tags: { stage: 'ai-degraded' } })
          const { degradedTurn } = await import('@/lib/eos-runtime')
          const degraded = degradedTurn({ register: contentRegister, learnerText: message })
          // Escalate rather than repeat. Repeating the identical content-free
          // template is what made the tutor look broken while the learner was
          // actively asking it to start; by the third consecutive outage the
          // learner is told plainly that something is wrong on our side.
          const prevOutages = typeof snapshot?.consecutiveOutages === 'number' ? snapshot.consecutiveOutages : 0
          // CHEM-107 / MATH-006 / BIO-008 (ten concurrent learners: up to 8
          // degraded turns in a row, "Let's take one small step together…"):
          // with every provider down, the concept's own authored explanation
          // the learner has not yet seen is real teaching that needs no
          // model. It is served first; the outage copy only when none is left.
          let authoredOutage: { assetId: string; content: string } | null = null
          if (resolvedConceptId) {
            try {
              const { findUnseenExplanationContent } = await import('@/lib/teaching/assets/explanationMemory')
              authoredOutage = await findUnseenExplanationContent({
                conceptId: resolvedConceptId,
                language: teachingLang,
                userMessage: message,
                priorTutorTexts: learnSession.messages
                  .filter((m) => m.role === MessageRole.ASSISTANT && typeof m.content === 'string')
                  .map((m) => m.content as string),
                preferKinds: [],
              })
            } catch { authoredOutage = null }
          }
          consecutiveOutagesHoisted = authoredOutage ? prevOutages : prevOutages + 1
          const { renderOutage, chooseFallback } = await import('@/lib/kernel/verifier/templateFallback')
          const outageText = authoredOutage
            ? authoredOutage.content.trim()
            : renderOutage(
              consecutiveOutagesHoisted,
              chooseFallback(['SHOW_EASIEST_LEGAL']),
              { register: contentRegister, learnerText: message },
            )
          console.log('[outage-authored] ' + JSON.stringify({ conceptId: resolvedConceptId ?? null, served: authoredOutage !== null, assetId: authoredOutage?.assetId ?? null }))
          routed = { text: outageText, provider: degraded.provider, finishReason: degraded.finishReason }
        }
        text = routed.text
        provider = routed.provider
        finishReason = routed.finishReason
        text = (await import('@/lib/teaching/cutOffReply')).dropCutOffTail(text, finishReason)
        // Milestone 4 metrics: an LLM-rendered turn (a provider was called).
        try { (await import('@/lib/understanding/brainMetrics')).recordServe('llm') } catch { /* observability only */ }
        // Structured provider log — shows when Groq IS called and the exact,
        // never-silent reason Explanation Memory didn't serve this turn
        // instead (memoryFallbackReason is always set to a real value by
        // this point — see the gate above: it is never left null once the
        // memory path was skipped or came back empty).
        console.log(
          `[learn/chat] RESPONSE provider=${provider}` +
          ` resolvedConceptId=${resolvedConceptId ?? 'unknown'}` +
          ` subject=${learnSession.subject.slug}` +
          // `source` names the SERVING PATH, as it does at the other three
          // sites (LessonAttempt / ExplanationMemory / GateAssessmentRenderer).
          // This one used to read `Groq`, naming a provider instead — and
          // Phase G caught it printing `source=Groq` on a turn independently
          // proven to have been served by Gemini. The provider is already on
          // this line as `provider=${provider}`; the path is what this field is
          // for. Key unchanged so existing log consumers still match.
          ` source=LLM` +
          ` fallback_reason=${memoryFallbackReason ?? 'unknown (bug: reason not set)'}` +
          // Was hardcoded true. It asserts a specific provider, so it must read
          // the one actually used — the deterministic paths above keep their
          // literal `false` because they make no model call at all.
          ` groq_invoked=${provider === 'groq'}` +
          ` finish_reason=${finishReason}` +
          ` chars=${text ? text.length : 0}` +
          ` memoryServingMode=null memoryFallbackReason=${memoryFallbackReasonCode}`
        )
      }

      // Content Quality Intelligence layer (analytics only — see
      // MemoryServingEvent's schema comment). Fire-and-forget: never
      // awaited, wrapped in .catch(), so a write failure or slow insert can
      // never delay or fail this turn's response. Persists exactly the
      // memory*/provider fields already decided above — reads nothing,
      // writes nothing that any serving-path function (matcher.ts,
      // explanationMemory.ts, teachingActionRepository.ts) will ever read
      // back. resolvedConceptId is only null when Explanation Memory was
      // never in play at all (no KG for this subject) — skip the write
      // rather than log a conceptId-less row that couldn't be aggregated.
      if (resolvedConceptId) {
        void trackWrite(prisma.memoryServingEvent.create({
          data: {
            conceptId: resolvedConceptId,
            subjectSlug: learnSession.subject.slug,
            language: teachingLang,
            provider,
            servingMode: memoryServingMode,
            confidence: memoryConfidence,
            fallbackReason: memoryFallbackReasonCode,
            assetId: memoryAssetId,
          },
        }).catch((err) => console.warn('[learn/chat] MemoryServingEvent write failed (non-fatal):', err)))
      }

      // Wave 0 Step 2/4 (Blueprint Phase 3): extract and strip the SIGNAL
      // tag FIRST — before asset capture and every other tag parser — so
      // the tag never leaks into stored messages, captured assets, or the
      // client. The parsed signal drives evidence + placement below.
      const { parseSignalTag } = await import('@/lib/teaching/signals')
      const signalParse = parseSignalTag(text)
      let teachingSignal = signalParse.signal
      text = signalParse.cleanText
      // P2: parse + strip the MCQ tag in the same place and for the same
      // reason — before asset capture and every other parser, so the markup
      // can never leak into a stored message, a captured asset, or the client.
      // A malformed tag yields null and is still stripped: the turn degrades
      // to an ordinary typed reply rather than rendering a broken question.
      const { parseMcqTag } = await import('@/lib/teaching/mcq')
      const mcqParse = parseMcqTag(text)
      // THE SERVER'S GATE QUESTION WINS.
      //
      // When the engine selected an authored assessment for this turn, that is
      // the question the learner is being graded on, and the model was told
      // not to write one. If it emitted a tag anyway, taking the model's would
      // hand the learner a different question from the one the lead-in was
      // written around — and would put an unreviewed item at the exact rung
      // where a wrong answer key costs the learner their progress. The tag is
      // still STRIPPED either way (mcqParse.cleanText), so nothing leaks.
      // THE MODEL DOES NOT GET TO ASK THE GRADED QUESTION WHEN A REVIEWED ONE
      // EXISTS. The `??` below already prefers the gate's probe, and the
      // comment above says why. But it only helps on turns where the gate
      // SUPPLIES one — every other turn fell straight through to the model's
      // item, and that is where all three measured defects landed.
      //
      // phys.mech.friction holds FIVE authored gradeable probes. Across two
      // sessions studied as a learner (2026-09-01) the model wrote three
      // incline items of its own and ALL THREE were broken — twice keying
      // μ·mg·sin30 where the normal force needs cos30, with the correct answer
      // absent from its own options, and once in prose with no tag at all.
      // A learner tapped its keyed answer and was told "That's right."
      //
      // unauthoredKeyGrades stops such a grade CERTIFYING. It cannot stop the
      // learner being told they are wrong when they are right. The only way to
      // do that is not to ask the question. See inventedProbeGuard.ts for the
      // rule and for what it deliberately does NOT do — a concept with no
      // authored probe at all still gets the model's question, because
      // "teaching without certification is a degraded outcome; teaching not at
      // all is a failure" (masteryReachability).
      let modelProbeWithheld: import('@/lib/teaching/inventedProbeGuard').ModelProbeVerdict | null = null
      {
        const { decideModelProbe, AUTHORED_CARDS_ONLY } = await import('@/lib/teaching/inventedProbeGuard')
        // A LEARNER'S EXACT QUESTION MUST NOT COME BACK VERBATIM. Real-
        // student session (2026-09): the model confirmed a just-graded
        // correct answer and, in the SAME reply, wrote out the identical
        // question it had asked two turns earlier — word for word. Reuses
        // the exact fingerprint check `excludeProbeStem` already applies to
        // AUTHORED probe selection; see `modelProbeAlreadyAsked`'s own doc
        // comment in inventedProbeGuard.ts for why that check never covered
        // a model-WRITTEN tag until now.
        const { hasAskedMcq: hasAskedMcqForModelProbe } = await import('@/lib/teaching/teachingHistory')
        const d = decideModelProbe({
          authoredCardsOnly: AUTHORED_CARDS_ONLY,
          // The ORIGINAL predicate, deliberately NOT the gate's E1-widened
          // copy: GUIDE and the mastery gates only. See the field's own note.
          probeWouldCountThisPhase: probeWouldCountThisPhaseHoisted,
          gateServedAuthoredProbe: gateMcqHoisted !== null,
          modelOfferedProbe: mcqParse.mcq !== null,
          authoredProbesExist: authoredProbesExistHoisted,
          gateDeclinedByPolicy: gateDeclinedByPolicyHoisted,
          authoredPoolExhausted: authoredPoolExhaustedHoisted,
          modelProbeAlreadyAsked: mcqParse.mcq !== null && teachingHistoryHoisted !== null
            && hasAskedMcqForModelProbe(teachingHistoryHoisted, mcqParse.mcq.question),
        })
        modelProbeVerdictHoisted = d.reason
        if (!d.serve && mcqParse.mcq !== null && gateMcqHoisted === null) {
          modelProbeWithheld = d.reason
          withheldModelMcqHoisted = mcqParse.mcq
          console.warn('[gate-assessment] ' + JSON.stringify({
            event: 'model-probe-withheld',
            reason: d.reason,
            conceptId: resolvedConceptId ?? null,
            asked: mcqParse.mcq.question.slice(0, 70),
          }))
        }
      }
      mcqHoisted = gateMcqHoisted ?? mcqParse.mcq
      // CHEM-002 (2026-10-05, every completed lesson observed): "You've already
      // finished Aromaticity… Press 'Start next lesson'" arrived WITH a new
      // card for the finished lesson — the gate had still picked a probe. The
      // close is the whole turn; re-opening is lesson-init's job (restart/review).
      if (serveLessonComplete) mcqHoisted = null
      // Separate override, same shape and same reason as the CLOSING one just
      // below. See inventedProbeGuard.ts.
      if (modelProbeWithheld) mcqHoisted = null
      // CHEM-001 (live re-drive, 2026-10-05): "too many words" drew a MODEL-written
      // card in 4 of 10 lessons ("Which coloured label marks the point…?") — the
      // explain-again rung already denies the authored probe; the model's own
      // card is the same "more to read", so it is held back too.
      if (mcqHoisted !== null && gateMcqHoisted === null && mcqHoisted === mcqParse.mcq
        && (await import('@/lib/teaching/adaptationRequest')).adaptationKind(learnerAuthoredMessage) === 'shorter') {
        console.warn('[gate-assessment] ' + JSON.stringify({ event: 'model-probe-withheld', reason: 'learner-asked-for-shorter', conceptId: resolvedConceptId ?? null }))
        mcqHoisted = null
      }
      // A RELIEVED PROBE YIELDS TO A CLARIFYING QUESTION (2026-09-26, live QA).
      // Relief rides on a question-owned turn; when the model answered with
      // ONLY a clarifying question, the ungraded-question withhold deleted it
      // and the learner saw "Let me check your thinking with this." + the
      // quiz. The probe steps aside for this turn instead: never shown, so
      // never spent, and the starvation counter keeps its value, so relief
      // fires again next turn. See replyIsOnlyAQuestion.
      if (probeStarvationRelievedHoisted && mcqHoisted !== null && mcqHoisted === gateMcqHoisted) {
        const { replyIsOnlyAQuestion } = await import('@/lib/teaching/gateAssessment')
        if (replyIsOnlyAQuestion(mcqParse.cleanText)) {
          mcqHoisted = null
          relievedProbeYieldedHoisted = true
          console.log('[gate-assessment] ' + JSON.stringify({
            event: 'relieved-probe-yielded-to-clarification',
            conceptId: resolvedConceptId ?? null,
            assetId: gateMcqHoisted?.assetId ?? null,
          }))
        }
      }
      // R82 — withhold an OBSERVE askViolation, mirroring the override above.
      //
      // `decideModelProbe` (inventedProbeGuard.ts) already ran and, at
      // OBSERVE, its PHASE-based check returns `serve:true, reason:
      // 'phase-does-not-count'` — correct on ITS OWN axis (an invented key
      // here cannot corrupt mastery) but silent on the MOVE axis this block
      // checks: whether the kernel forbade asking on this turn at all. Both
      // axes must independently agree to serve; either can withhold. This is
      // therefore a SEPARATE override, not a change to that module's own
      // logic — inventedProbeGuard.ts's own history already documents why
      // its phase check must not be widened ("the undo").
      //
      // Guarded against the empty-turn trap the comment atop the
      // `!text.trim()` degraded-response check documents (~L5470-5520): if
      // the model wrote its ENTIRE reply into the MCQ tag with no prose,
      // stripping it here would leave `text` empty and misroute the turn
      // into the degraded/outage branch — a real turn stamped as an
      // infrastructure failure. So this withholds only when clean prose
      // survives the strip; the rarer whole-turn-was-a-tag case is left to
      // existing behaviour rather than risking that regression.
      if (observeAskViolationHoisted && mcqParse.mcq !== null && gateMcqHoisted === null
        && mcqParse.cleanText.trim().length > 0) {
        withheldModelMcqHoisted = mcqParse.mcq
        mcqHoisted = null
        console.warn('[gate-assessment] ' + JSON.stringify({
          event: 'observe-ask-violation-withheld',
          conceptId: resolvedConceptId ?? null,
          asked: mcqParse.mcq.question.slice(0, 70),
        }))
      }
      // A CLOSING turn withholds BOTH question sources. The gate is already
      // excluded above, so this covers the model emitting an MCQ tag anyway,
      // against the close block's explicit instruction. Written as a separate
      // override rather than folded into the line above so that the attach
      // line's precedence rule — the server's gate question outranks the
      // model's — stays exactly as it was, and this reads as what it is: the
      // session is over, so the question is dropped. The tag is still stripped
      // from the text either way, so nothing leaks.
      {
        const { closingTurnWithholdsQuestion } = await import('@/lib/teaching/gateAssessment')
        // RC-C: the one authored probe a spiral-closed learner asked for
        // survives; the model's own question never does.
        if (closingTurnWithholdsQuestion(sessionEpisodeHoisted?.phase)
          && !(spiralCloseQuizRequestHoisted && mcqHoisted !== null && mcqHoisted === gateMcqHoisted)) mcqHoisted = null
        // PHASE 3 — MEASURED IN PRODUCTION, and the Step 0 matrix missed it.
        //
        // Live run, disposable account: the learner typed "I'm lost. I don't
        // understand any of this." and received a tappable graded question,
        // "Which of the following is a pure substance?".
        //
        // The matrix recorded RECOVERY x ASSESS as already prevented, and for
        // the AUTHORED probe it is — `gateEligible` excludes recovery. What it
        // did not check is the OTHER question source: the model's own MCQ tag,
        // which until now was withheld for CLOSING and for nothing else. So
        // recovery's own block ("No new content this turn. No assessment. No
        // calibration questions.") was advisory against a channel with no
        // server-side enforcement at all, and a distressed learner got a quiz.
        //
        // Generalised to the authority rather than special-cased to recovery:
        // ANY owner that denies NEW_QUESTION drops the model's tag. That is
        // one rule covering RECOVERY, CLOSE and COMPLETE, and it covers the
        // next authority added to the ladder without a fourth incident.
        // `closingTurnWithholdsQuestion` stays above it deliberately — it is
        // shared with the authored-probe gate, and keeping one function
        // answering "is this a closing turn?" for both sources is what stops
        // them drifting apart.
        if (!(turnArbitrationHoisted ?? arbitrationUnavailable()).allows('NEW_QUESTION') && mcqHoisted) {
          console.warn('[arbitration] ' + JSON.stringify({
            event: 'model-mcq-tag-withheld',
            owner: (turnArbitrationHoisted ?? arbitrationUnavailable()).owner,
          }))
          mcqHoisted = null
        }
      }
      text = mcqParse.cleanText
      // P1-1: strip the TEACHING INTENT tag in the same place and for the same
      // reason — before asset capture and every other parser, so it can never
      // leak into a stored message, a captured asset, or the client. The vector
      // is carried to this turn's single emitTurn() call and read by nothing
      // else. PROXY honesty class: a declaration of intent, never an instrument.
      const { parseAttemptVectorTag, parseAdaptationStateTag, isAttemptCaptureEnabled } =
        await import('@/lib/teaching/attemptVectorSignal')
      // Capture is gated; STRIPPING IS NOT. A model can still emit the tag from
      // conversation context after the instruction is removed, so the text is
      // cleaned on every path regardless of the switch — a disabled feature
      // must never be able to expose a tag.
      const attemptCaptureOn = isAttemptCaptureEnabled()
      // WP-8 / AH-1: the ASV is read from the SAME tag, before the strip.
      // One declaration channel, one capture path, one writer.
      if (attemptCaptureOn) adaptationStateHoisted = parseAdaptationStateTag(text).vector
      const attemptVectorParse = parseAttemptVectorTag(text)
      if (attemptCaptureOn) attemptVectorHoisted = attemptVectorParse.vector
      text = attemptVectorParse.cleanText
      // The reply must not answer the graded question it is about to ask
      // (owner-approved, G2, 2026-09-24). Only for the server's own question
      // attached THIS turn. Emptying the text is safe: the guard just below
      // treats a question on screen as content, never as an outage.
      // HELD QUESTION TOO (owner-approved 2026-09-25, option A). Measured
      // (synthetic run, phys.mech.acceleration): the authored question
      // "Acceleration is defined as the rate of change of which quantity?"
      // stayed on screen unanswered; the learner asked "will this be on the
      // exam?" and the reply said "…acceleration — how velocity changes with
      // time…". A question still on screen is being asked just as much as one
      // attached this turn. Help and recovery turns are exempt: when the
      // learner asks to be taught, the teaching stays even if it names the
      // answer.
      const { probeKeyIsAuthored: heldKeyIsAuthored } = await import('@/lib/teaching/mcq')
      const heldQuestionOnScreen = !mcqHoisted && mcqGradeHoisted === null && pendingMcqHoisted !== null
        && heldKeyIsAuthored(pendingMcqHoisted)
        && learnerRequestHoisted === null && recoveryKeyHoisted === null
      const leakGuardMcq = mcqHoisted && mcqHoisted === gateMcqHoisted
        ? mcqHoisted
        : heldQuestionOnScreen ? pendingMcqHoisted : null
      if (leakGuardMcq) {
        const { dropAnswerLeaks } = await import('@/lib/teaching/gateAssessment')
        const { getKGNode: kgNodeForLeak } = await import('@/lib/curriculum/knowledgeGraph')
        const leak = dropAnswerLeaks(text, leakGuardMcq, resolvedConceptId ? (kgNodeForLeak(resolvedConceptId)?.title ?? null) : null)
        if (leak.dropped.length > 0) {
          console.warn('[answer-leak] ' + JSON.stringify({
            conceptId: resolvedConceptId ?? null,
            assetId: leakGuardMcq.assetId ?? null,
            held: leakGuardMcq !== mcqHoisted,
            dropped: leak.dropped.map((d) => d.slice(0, 120)),
          }))
          text = leak.text
        }
      }

      // A verdict on an answer nobody gave (production, 2026-10-21): the engine attached its own card to "Got it. Can I try a practice question?"
      // and the lead-in opened "That's correct — you've seen …". Only where nothing was graded and the model was told to write a lead-in only.
      unearnedVerdictScopeHoisted = !!mcqHoisted && mcqHoisted === gateMcqHoisted && mcqGradeHoisted === null && !probeStarvationRelievedHoisted
        && !(await import('@/lib/teaching/learnerEngagement')).learnerMessageNeedsModelReply(message, { answeredPendingQuestion: false })
      if (unearnedVerdictScopeHoisted) {
        const { dropUnearnedVerdict } = await import('@/lib/teaching/unearnedVerdict')
        const unearned = dropUnearnedVerdict(text)
        if (unearned.dropped.length > 0) {
          console.warn('[unearned-verdict] ' + JSON.stringify({ conceptId: resolvedConceptId ?? null, dropped: unearned.dropped.map((d) => d.slice(0, 120)) }))
          text = unearned.text
        }
      }

      // C-A — THE SINGLE DEFINITION OF "usable assistant response", and the
      // only degraded-response path. It sits HERE, after both tag strips,
      // because those strips can remove content: a reply consisting only of
      // the mandatory tags is non-empty when the model returns it and empty
      // once they are removed. This guard previously ran BEFORE the strips,
      // tested the pre-strip body, never fired, and a blank assistant message
      // was persisted and rendered with nothing logged.
      //
      // `!text.trim()` rather than `!text`: whitespace surviving a strip is
      // not a usable response either. There is no second implementation —
      // this is the same block, moved, so a degraded turn is byte-for-byte
      // what it was, and an originally-empty body still reaches it unchanged
      // (an empty string is empty through both strips).
      //
      // RS P-3, the second half. A provider that THROWS is handled at the
      // routeAI call site above; a provider that returns an EMPTY body is
      // the same failure — no usable model output — and this path returned
      // a 502 the client renders as "Sorry, I got cut off". By the comment
      // on the maxTokens argument above, that is not a rare outage: it
      // recurs whenever a reasoning model exhausts its budget mid-thought.
      // So the most FREQUENT degraded case was still shipping the learner a
      // banner, which is exactly what P-3 forbids. Same remedy, same owner.
      //
      // A TURN IS NOT EMPTY WHEN ITS QUESTION IS IN A STRUCTURED CHANNEL.
      //
      // Measured in production, corpus audit Topic 3:
      //
      //   [learn/chat] empty response from model, finish_reason: STOP
      //   provider: "degraded"   [ladder] { mcqAsked: true }
      //
      // The model put the whole turn into the MCQ tag and wrote no prose —
      // arguably over-compliance with `buildMcqInstruction`'s "do NOT also
      // re-type the question and its options in your visible message". The tag
      // parses and strips FIRST, so `text` is empty by the time this runs, and
      // the learner was handed an OUTAGE template ("Let's take one small step
      // together… we can continue whenever you're ready") beside a perfectly
      // good tappable question. There was no outage.
      //
      // The second harm is quieter and worse: the turn is then marked
      // `provider: 'degraded'`, and `degradedTurn` is exactly the flag that
      // stops a turn counting as a give — so `demonstrated` and
      // `taughtThisSession` stay false and the ladder does not move. A turn
      // that DID teach was recorded as one that taught nothing.
      //
      // This is the THIRD guard found judging emptiness from `cleanText` alone,
      // after the filler detector and the affirmation floor. The standing rule
      // it implies: a turn's content is its text PLUS its structured payloads,
      // and any check for "nothing here" must look at both.
      //
      // AMP-A: "ON SCREEN" IS NOT "ATTACHED THIS TURN".
      //
      // This guard read `mcqHoisted`, which is only the probe attached on THIS
      // turn. A probe carried FORWARD — pending, ungraded, still rendered — is
      // equally on the learner's screen, and `mcqToServe` is the single owner
      // of that question: it is what the response actually serves (the `mcq`
      // field is `mcqForClient(mcqToServe(…))`) and what the snapshot persists.
      //
      // MEASURED (P-9, ledger §9m/§9l). At PRACTICE with an unanswered probe
      // displayed, the model put its whole turn in an MCQ tag; the tag parsed
      // and stripped, `decideModelProbe` declined the model's question by
      // policy (an unanswered probe was already up), and `mcqHoisted` was
      // nulled twelve lines earlier. So `text` was empty, `mcqHoisted` was
      // null, and this guard fell through to the degraded branch — stamping
      // `provider: 'degraded'` on a turn a model HAD answered and whose probe
      // the learner could still see. That is what reached the certification
      // harness as FAILED_INFRASTRUCTURE on phys.em.resistivity, twice.
      //
      // The post-strip backstop further down already uses exactly this
      // expression for the same decision about `cleanText`; it just runs far
      // too late to correct the provider identity. Using the same owner here
      // makes the two agree instead of disagreeing by ~3,700 lines.
      //
      // NOT widened any further, deliberately: `withheldModelMcqHoisted` is
      // NOT consulted. A probe the gate refused is not on screen, and treating
      // it as content would launder a policy decision this guard has no
      // business reopening.
      //
      // Typed Turn Contract, Batch 4 — "question-artifact cluster" (design
      // doc §6 Batch 4, closing D4). `resolvedQuestionServed` is
      // `mcqToServe(mcqHoisted, pendingMcqHoisted, mcqGradeHoisted)`,
      // computed ONCE here and reused by every consumer below that runs
      // before the lesson-close override far below (~L10400) — the TurnDelivery
      // shadow's own `question.served` field, the ungraded-question withhold,
      // and the snapshot persist. Provably safe to share across all of them:
      // `pendingMcqHoisted`/`mcqGradeHoisted` are each single-write
      // CONTRACT-stable locals (proved in Batch 3), and nothing writes
      // `mcqHoisted` again between here and the lesson-close override — every
      // one of those four sites reads the identical raw value `mcqToServe`
      // would have returned had it been called fresh at each site (verified
      // by write-site trace, not assumed; see the batch's commit message).
      // A SECOND resolved value, `resolvedQuestionServedFinal`, exists further
      // down for the three consumers that run AFTER the lesson-close override
      // — see its own comment for why one shared value is not correct there.
      const { mcqToServe } = await import('@/lib/teaching/mcq')
      const resolvedQuestionServed = mcqToServe(mcqHoisted, pendingMcqHoisted, mcqGradeHoisted)
      const servedProbeThisTurn = resolvedQuestionServed
      // Typed Turn Contract, I3 — Batch 2, OBSERVATION ONLY.
      //
      // V2's own text: "every graded artifact comes from the corpus by id
      // with a stored key; prose may never introduce an option list or
      // question." Read literally this forbids the model's own `<!--MCQ-->`
      // fallback (`mcqHoisted = gateMcqHoisted ?? mcqParse.mcq` above)
      // entirely — but that fallback is a DELIBERATE, already-shipped product
      // decision (`masteryReachability.ts`: "teaching without certification
      // is a degraded outcome; teaching not at all is a failure"), and the
      // mastery-SAFETY half of I3 is already closed independently —
      // `unauthoredKeyGrades` (conversationState.ts) counts a model-invented
      // key without ever crediting it toward mastery, proved over 49,152
      // states (masteryCounterInvariant.test.ts).
      //
      // Enforcing I3 as written would remove assessment outright for every
      // concept below asset-contract coverage (biology/CS at 0%, parts of
      // english/math) — a real behaviour change that conflicts with an
      // existing deliberate decision, not a safe shadow-batch change. This
      // is therefore observation only: how often a served question actually
      // has no authored identity, so a future session/owner can decide
      // whether and how to narrow it, with real prevalence data rather than
      // a guess. Nothing here changes what is served or graded.
      if (servedProbeThisTurn && !servedProbeThisTurn.assetId) {
        console.log('[learn/chat] MODEL_INVENTED_PROBE_EVENT=' + JSON.stringify({
          conceptId: resolvedConceptId ?? null,
        }))
      }
      if (!text.trim() && servedProbeThisTurn) {
        // Not degraded — introduce the question the learner can already see.
        // Deterministic, claims nothing, and leaves the MCQ to carry the turn.
        console.log('[empty-with-mcq] model wrote no prose but a probe is on screen — introducing it instead of degrading')
        text = 'Here is a question to check your understanding:'
      } else if (!text.trim()) {
        console.error('[learn/chat] empty response from model, finish_reason:', finishReason ?? 'unknown')
        const { degradedTurn } = await import('@/lib/eos-runtime')
        const degraded = degradedTurn({ register: contentRegister, learnerText: message })
        // PHYS-022: the same honest outage copy as the all-providers-down path,
        // never the content-free "one small step together" template.
        const { degradedCopy } = await import('@/lib/teaching/degradedCopy')
        text = degradedCopy({ channel: 'server_degraded', consecutiveFailures: 1 }) ?? degraded.text
        provider = degraded.provider
        finishReason = degraded.finishReason
      }
      // Bug 2 (mastery gate): a bare acknowledgement ("got it", "ok",
      // "next", "thanks", "👍"…) is not an answer. The prompt forbids the
      // model from emitting a SIGNAL for non-answers, but that is
      // advisory — this is the deterministic guard. Discarding the signal
      // here keeps acknowledgements out of the phase ladder, mastery
      // evidence, TopicProgress, and misconception records in one place.
      if (teachingSignal) {
        // ── TWO WIDTHS OF "ACKNOWLEDGEMENT", AND THE LADDER USED THE OTHER ──
        //
        // MEASURED live (phys.mech.friction, 2026-09-01, disposable account).
        // At CHECK, with an authored keyed probe on screen, the learner typed
        // "ok i think i understand" — they acknowledged, they did NOT answer:
        //
        //   [gate-assessment] { probeFound: true, assetId: '27a4749c-…' }
        //   [mcq-grade] { asked: 'A 10 kg box sits on a rough floor (μ_s =
        //                 0.4)…', chosen: null, correct: null }
        //   [ladder] { signalTag: true, correctness: false, ack: true,
        //              phaseBefore: 'CHECK', phaseAfter: 'GUIDE' }
        //
        // The server had NO grade (`chosen: null`). The MODEL self-reported the
        // learner wrong, the fold took its `failed` branch, and the learner was
        // DEMOTED for saying they understood.
        //
        // `shouldSuppressSignalCorrectness` cannot catch this: its first line
        // returns `suppress: false` whenever a structured MCQ is pending, which
        // is exactly the situation here — pending, and unanswered.
        //
        // This guard's own stated purpose is the one that failed: "keeps
        // acknowledgements out of the phase ladder, mastery evidence,
        // TopicProgress, and misconception records IN ONE PLACE." It used
        // `isBareAcknowledgement` (an exact ACK_PHRASES match), while the
        // ladder's own acknowledgement branch reads
        // `isLowSignalAcknowledgement`. Two predicates for one idea, and the
        // gap between them is where the demotion lived.
        //
        // Reading the LADDER's predicate here makes the two agree by
        // construction. It cannot destroy a real answer: deterministic MCQ
        // grading is a separate, later, authoritative path — a learner who
        // actually picks an option produces `chosen: <n>` and is graded from
        // the answer key, whatever this discards. What is discarded is only
        // the MODEL's unverified claim about a turn that answered nothing.
        //
        // And it cannot manufacture progress: with the signal gone the fold
        // takes its acknowledgement branch, whose CHECK / PRACTICE / TRANSFER
        // cases are empty. The learner stays at CHECK — neither advanced nor
        // demoted, which is what "I understand" actually evidences.
        const { isLowSignalAcknowledgement, detectLearnerQuestion } = await import('@/lib/teaching/conversationState')
        if (isLowSignalAcknowledgement(message)) {
          teachingSignal = null
        } else if (
          // ── A LEARNER QUESTION IS NOT AN ANSWER ──────────────────────────
          //
          // The sibling of the acknowledgement guard above, for the other
          // shape of non-answer. When the tutor asked a gradeable question and
          // the learner replies with a QUESTION instead of answering, the
          // model's SIGNAL correctness is a claim about an answer that was not
          // given. `shouldSuppressSignalCorrectness` (answerableTurn.ts) cannot
          // catch it — its first line returns suppress:false whenever a
          // structured MCQ is pending, which is exactly this turn: pending, and
          // unanswered — the same reason the ack guard lives here rather than
          // there. Gated on `mcqGradeHoisted === null` so a learner who ACTUALLY
          // answered (tapped an option -> a server grade resolved) is untouched;
          // that authoritative grade sets correctness a few lines below.
          //
          // Only `correctness` (and `phrase`, below) is dropped. `confusion`/`confidence` are the
          // model's read of the learner's BEHAVIOUR, not a claim about an
          // answer, so they survive and the clarification still routes to
          // teaching (never fabricated: this records no correctness, never a
          // wrong answer). With correctness gone the fold takes its non-answer
          // path — no plain counter, no verified counter, no mastery credit —
          // so a question cannot become gradeable evidence.
          //
          // + the misconception `phrase` (2026-09-26, live QA): the SIGNAL
          // contract says a question carries no tag at all (signals.ts), yet
          // "why is that term zero?" became a MISCONCEPTION_DETECTED row whose
          // text was the question itself. Dropped with correctness, and also
          // when the model sent a phrase without correctness.
          teachingSignal
          && (teachingSignal.correctness !== undefined || teachingSignal.phrase !== undefined)
          && mcqGradeHoisted === null
          // + an explicit request to the tutor / claim challenge (2026-09-26):
          // "Give me the second-order energy correction…" (no '?') let the
          // model's SIGNAL become a PROBE_OUTCOME row in the intent A/B rerun.
          && (detectLearnerQuestion(message) || (await import('@/lib/teaching/mcq')).readsAsRequestToTutor(message))
        ) {
          console.log('[learner-asked-question]', { learnerMessage: message.slice(0, 40) })
          teachingSignal = { ...teachingSignal, correctness: undefined, phrase: undefined }
        }
      }

      // ── DETERMINISTIC MCQ GRADING ────────────────────────────────────────
      //
      // The ladder's only source of correctness was the LLM's own SIGNAL tag.
      // Measured in production on a correct answer the tutor itself called
      // "spot-on": `[ladder] { signalTag: false, correctness: null }` — the tag
      // was simply never emitted, and the instruction for it is appended to
      // every prompt unconditionally, so this is non-compliance rather than a
      // wiring gap. Hanging the whole mastery system off one optional-looking
      // tag means a model that skips it silently freezes every learner, with no
      // error anywhere.
      //
      // An MCQ is the one form where correctness is not a judgement: the tutor
      // declared the right answer when it wrote the question. So when the
      // PREVIOUS turn asked one, this reply is graded against the stored
      // `correctIndex` — real instrumentation, no model call, no cost.
      //
      // It WINS over the tag when it resolves, because ground truth beats
      // self-report; it returns null (never "wrong") when the reply cannot be
      // matched to an option, leaving the existing path untouched. Fabricating
      // an answer the learner did not give would write false evidence into a
      // permanent record, which is worse than the freeze this repairs.
      const mcqGradedThisTurn = mcqGradeHoisted
      if (pendingMcqHoisted) {
        try {
          if (mcqGradedThisTurn) {
            const { signalFromGrade, modelKeyIsolated: signalKeyIsolated } = await import('@/lib/teaching/mcq')
            const lastAsst = learnSession.messages.find((m: { role: string }) => m.role === 'ASSISTANT')
            const latencyMs = lastAsst
              ? Math.max(0, turnReceivedAt - new Date((lastAsst as { createdAt: Date }).createdAt).getTime())
              : null
            // In Mathematics only an authored key moves the learner (owner
            // option (b), 2026-10-03): a model-written key leaves the signal
            // neutral — no phase move, no counter, no misconception. See signalFromGrade.
            teachingSignal = signalFromGrade(teachingSignal, mcqGradedThisTurn, signalKeyIsolated(pendingMcqHoisted, learnSession.subject.slug), latencyMs)
            // Ground truth beats self-report for the phrase too: a correct
            // tap is not misconception evidence (see phraseRestatesCorrectChoice).
            const { phraseRestatesCorrectChoice } = await import('@/lib/teaching/mcq')
            if (phraseRestatesCorrectChoice(teachingSignal.phrase, pendingMcqHoisted, mcqGradedThisTurn, message)) {
              console.log('[mcq-grade] correct-answer-phrase-dropped', { phrase: teachingSignal.phrase?.slice(0, 40) })
              teachingSignal = { ...teachingSignal, phrase: undefined }
            }
          }
          console.log('[mcq-grade]', {
            asked: pendingMcqHoisted.question.slice(0, 60),
            chosen: mcqGradedThisTurn?.chosenIndex ?? null,
            correct: mcqGradedThisTurn?.correct ?? null,
          })
        } catch (err) { console.warn('[mcq-grade] failed:', err) }
      }

      // ── AN UNRESOLVED PENDING MCQ MUST NOT LEAK THROUGH THE SIGNAL TAG ──────
      //
      // MEASURED (chem.bio.vitamins Tier-A certification, three consecutive
      // FAILED_PRODUCT/D4-not-verified runs, 2026-09-07). Production log,
      // closing turn of a real run:
      //
      //   [mcq-grade] { asked: 'The four fat-soluble vitamins…',
      //                 chosen: null, correct: null }
      //   [ladder]    { signalTag: true, correctness: true,
      //                 phaseBefore: 'PRACTICE', phaseAfter: 'TRANSFER',
      //                 check: 1, practice: 2 }
      //
      // `pendingMcqHoisted` WAS a real authored probe this turn — the server
      // attempted to grade it and `gradeMcqAnswer` could not resolve the
      // learner's reply to any option (`mcqGradedThisTurn` is falsy, exactly
      // the same shape as "no MCQ was pending at all"). Neither existing
      // suppression covers this: the acknowledgement guard above only fires
      // on a bare ack, the learner-question guard only fires when
      // `detectLearnerQuestion` matches, and the unauthored-key check further
      // below is itself gated on `mcqGradedThisTurn` being truthy — so it
      // never even asks whether the pending key was authored when grading
      // failed. With every guard silent, the model's own self-reported
      // SIGNAL correctness for this turn flows through untouched, banks a
      // PLAIN mastery credit and advances the phase ladder on a turn the
      // server never verified at all.
      //
      // `serverGraded`/`gradedAgainstServerKeyHoisted` (computed below)
      // correctly stays false for such a turn, so the STRICT counters never
      // credit it — which is why `verified` correctly read false in the
      // production run above. But the PLAIN counters and the phase ladder
      // still moved on zero evidence, contaminating the record and (since
      // `recordMcqAsked` is separately gated on the same `mcqGradedThisTurn`
      // flag) leaving the same probe unmarked as spent, so it can be
      // re-served and re-attempt the same gap on a later turn.
      //
      // Fix: treat "an authored (or unauthored) MCQ was pending and the
      // server could not resolve it" as NO EVIDENCE this turn — the same
      // class of suppression the ack/question guards above already apply,
      // dropping only `correctness` and leaving `confidence`/`confusion`
      // untouched (they describe the learner's behaviour, not a verified
      // claim about this specific answer). This can only REMOVE a credit the
      // server never earned; it cannot suppress a genuine graded answer,
      // because that path sets `teachingSignal.correctness` from the grade
      // itself a few lines above and is therefore never falsy here.
      if (pendingMcqHoisted && !mcqGradedThisTurn && teachingSignal && teachingSignal.correctness !== undefined) {
        console.warn('[mcq-grade] ' + JSON.stringify({
          event: 'unresolved-pending-mcq-signal-suppressed',
          conceptId: resolvedConceptId ?? null,
          asked: pendingMcqHoisted.question.slice(0, 70),
          claimedCorrectness: teachingSignal.correctness,
        }))
        teachingSignal = { ...teachingSignal, correctness: undefined }
      }

      // Architectural Root Cause Fix: cross-check the SIGNAL against
      // independently observable evidence before it drives mastery state.
      // A CONTRADICTED signal is overridden (text wins over tag); a
      // SUSPICIOUS signal still drives the teaching flow but is excluded
      // from strict mastery (completion authority).
      let signalVerificationStatusHoisted: 'CLEAN' | 'SUSPICIOUS' | 'CONTRADICTED' = 'CLEAN'
      // Typed Turn Contract Batch 8 Part 2 (2026-09-15): `unauthoredKeyGradeHoisted`
      // (declared here as `let unauthoredKeyGradeHoisted = false`, written
      // true a few lines below) was deleted — confirmed by exhaustive grep to
      // have zero real reads left anywhere in this file (every remaining
      // mention beyond its own declaration+write was a comment). Batch 3
      // (see the comments still below referencing it, and turnContract.ts's
      // own header) had already migrated every real consumer onto
      // `gradeForVerdict`/`resolvedGrade`, which derive the identical fact
      // from `gradedAgainstServerKeyHoisted` instead; this local's write was
      // never wired into `contractInput`/`deliveryInput` by name, so nothing
      // else in the compile-input architecture held it live either. Its
      // sibling write, the CLEAN-to-SUSPICIOUS signal downgrade a few lines
      // below, and the `console.warn` right after it are UNCHANGED — both
      // are still real, read, CONTRACT-relevant work; only the one dead
      // boolean assignment
      // was removed.
      // Thread 1: the POSITIVE provenance the verified mastery counters require —
      // this turn's correctness came from `gradeMcqAnswer` against an AUTHORED
      // key. Hoisted so the fold evidence (below) can require it; a CLEAN
      // self-report on ungraded prose is NOT this and must not certify mastery.
      let gradedAgainstServerKeyHoisted = false

      // ── VERIFICATION MAY NOT OVERRULE THE SERVER'S OWN ANSWER KEY ──────────
      //
      // Three lines up, the MCQ grade is described as winning over the tag
      // "because ground truth beats self-report" — and then `verifySignal`
      // cross-checked that ground truth against the MODEL'S PROSE and two
      // heuristics, and `resolveContradiction` was allowed to overwrite it.
      //
      // MEASURED against the real modules, all three on a learner who picked
      // the RIGHT option on an AUTHORED probe:
      //
      //   prose hedges ("Not quite — remember...")
      //     -> CONTRADICTED, correctness FLIPPED true -> false. The learner
      //        answered correctly and the fold's `failed` branch DEMOTES them.
      //   short option text ("Static friction", 2 words, no digit)
      //     -> SUSPICIOUS via bare-content-at-advanced-phase, verified counter
      //        withheld. An MCQ answer is short BY CONSTRUCTION.
      //   fast correct tap (<2s)
      //     -> SUSPICIOUS via implausibly-fast-correct, verified counter
      //        withheld. Answering quickly is what knowing the answer looks
      //        like.
      //
      // Every one of those heuristics exists to catch the MODEL fabricating a
      // correctness claim it was never entitled to make. When the SERVER holds
      // the key, they are estimating a fact already known, and losing.
      //
      // SCOPE, deliberately narrow: this skips verification ONLY when the
      // correctness came from `gradeMcqAnswer` resolving against an AUTHORED
      // probe's stored `correctIndex`. A key the MODEL invented is not ground
      // truth, so it still runs the full check and still cannot certify (see
      // the unauthored-key block below, and the strict-counter guard in
      // conversationState). A turn with no resolved MCQ grade is unchanged in
      // every respect — that is the ordinary prose turn, where the heuristics
      // are the only defence there is and they keep working.
      gradedAgainstServerKeyHoisted = await (async () => {
        if (!mcqGradedThisTurn || !pendingMcqHoisted) return false
        if (mcqGradedThisTurn.correct === null || mcqGradedThisTurn.correct === undefined) return false
        const { probeKeyIsAuthored } = await import('@/lib/teaching/mcq')
        return probeKeyIsAuthored(pendingMcqHoisted)
      })()

      if (!gradedAgainstServerKeyHoisted && teachingSignal && teachingSignal.correctness !== undefined) {
        try {
          const { verifySignal, resolveContradiction } = await import('@/lib/teaching/signalVerification')
          const lastAsstForLatency = learnSession.messages.find((m: { role: string }) => m.role === 'ASSISTANT')
          const learnerLatencyMs = lastAsstForLatency
            ? Math.max(0, turnReceivedAt - new Date((lastAsstForLatency as { createdAt: Date }).createdAt).getTime())
            : null
          const verification = verifySignal(teachingSignal, {
            assistantText: text,
            learnerMessage: message,
            phase: conversationStateHoisted?.phase ?? 'OBSERVE',
            turnLatencyMs: learnerLatencyMs,
          })
          signalVerificationStatusHoisted = verification.status
          if (verification.status === 'CONTRADICTED') {
            teachingSignal = resolveContradiction(teachingSignal, verification)
          }
        } catch { /* non-fatal — fall through with CLEAN */ }
      }

      // AN INVENTED ANSWER KEY CANNOT CERTIFY MASTERY.
      //
      // MEASURED live on 2026-09-01, real account, phys.mech.friction, as a
      // learner. The tutor served this as a tappable graded question:
      //
      //   "A 5 kg block on a 30° incline, μ_s = 0.5. Maximum static friction?"
      //    A) 5 N   B) 12.5 N   C) 25 N   D) 49 N      keyed answer: B
      //
      // N = mg·cos30 = 42.4 N, so f_max = μN = 21.2 N. The keyed 12.5 is
      // μ·mg·**sin**30 — the down-slope component used where the normal force
      // belongs — and the correct answer is not among the four options at all.
      // The item does not exist as an authored asset: the model wrote the
      // question, the options AND the `correct=` index. `gradeMcqAnswer` reads
      // `correctIndex` as ground truth and would have marked a correct learner
      // wrong, then written that into their permanent record.
      //
      // route.ts already names this danger one screen up, where it prefers the
      // gate's probe over a model tag: taking the model's "would put an
      // unreviewed item at the exact rung where a wrong answer key costs the
      // learner their progress." That preference only helps when the gate HAS
      // a probe. When it has none, `mcqParse.mcq` is served and graded, which
      // is the hole this closes.
      //
      // SUSPICIOUS, NOT SUPPRESSED, and the distinction is the whole design.
      // The existing verification layer already means exactly this — "still
      // drives the teaching flow but is excluded from strict mastery
      // (completion authority)" — so the lesson keeps moving, the learner
      // still gets an answer, and only CERTIFICATION is withheld. Suppressing
      // the grade instead would leave a learner who just answered staring at
      // silence, which is a defect of its own.
      //
      // WHAT THIS DOES NOT FIX, stated rather than implied: with a wrong key
      // the learner is still told "Correct!" or "Not quite" wrongly on that
      // turn. Fixing that means verifying the key, which means solving the
      // physics. This makes the RECORD honest, not the feedback.
      //
      // Never upgrades: a CONTRADICTED signal stays CONTRADICTED.
      if (mcqGradedThisTurn && pendingMcqHoisted) {
        const { probeKeyIsAuthored } = await import('@/lib/teaching/mcq')
        if (!probeKeyIsAuthored(pendingMcqHoisted)) {
          if (signalVerificationStatusHoisted === 'CLEAN') signalVerificationStatusHoisted = 'SUSPICIOUS'
          console.warn('[mcq-grade] ' + JSON.stringify({
            event: 'unauthored-key-not-certifying',
            conceptId: resolvedConceptId ?? null,
            asked: pendingMcqHoisted.question.slice(0, 70),
            correct: mcqGradedThisTurn.correct,
          }))
        }
      }

      // Typed Turn Contract, Batch 1 — build TurnDelivery HERE, immediately
      // after the tag parse (signal + MCQ tags stripped, the gate-vs-model
      // question precedence resolved, `signalVerificationStatusHoisted`
      // settled) and BEFORE the first `cleanText` rewrite — design doc §6
      // Batch 1. Only for turns that reached the model (`turnContractShadow`
      // is null otherwise). SHADOW ONLY: nothing reads `turnDeliveryShadow`
      // this batch except the assertion below, whose only effect is a log
      // line. `after`/`completion` and the still-unset provenance fields
      // hold their natural not-yet-computed defaults, matching this object's
      // own "compiled BEFORE any repair pass" definition — none of A1-A8
      // depend on them.
      if (turnContractShadow !== null) {
        const { probeKeyIsAuthored } = await import('@/lib/teaching/mcq')
        const { isDegradedProvider } = await import('@/lib/eos-runtime/degradedMode')
        const identifyProbe = (mcq: typeof mcqHoisted): IdentifiedProbe | null => {
          if (mcq === null) return null
          const keyProvenance = probeKeyIsAuthored(mcq) ? 'authored' : 'model-invented'
          return { mcq, keyProvenance, assetId: keyProvenance === 'authored' ? (mcq.assetId ?? null) : null }
        }
        const questionSource: 'gate-authored' | 'model-parsed' | 'none' =
          mcqHoisted === null ? 'none' : (mcqHoisted === gateMcqHoisted ? 'gate-authored' : 'model-parsed')
        const deliveryInput: TurnDeliveryInput = {
          generation: {
            provider, llmCallCount, finishReason, degraded: isDegradedProvider(provider),
            consecutiveOutages: consecutiveOutagesHoisted,
            memory: {
              servingMode: memoryServingMode, confidence: memoryConfidence, assetId: memoryAssetId,
              conceptId: memoryConceptId, exactGradeMatch: memoryExactGradeMatch,
              fallbackUsed: memoryFallbackUsed, fallbackReasonCode: memoryFallbackReasonCode,
            },
          },
          question: {
            source: questionSource, attached: identifyProbe(mcqHoisted),
            withheldModelProbe: withheldModelMcqHoisted, modelProbeVerdict: modelProbeVerdictHoisted,
            // Not yet decided at this point — liveness release (rung 1) runs
            // near the snapshot persist, well after this compile point. Their
            // still-default false/null here is the honest "not yet" state,
            // not a placeholder standing in for a real value.
            released: probeReleasedThisTurnHoisted, releasedQuestionText: releasedProbeQuestionHoisted,
            // Typed Turn Contract Batch 4: `resolvedQuestionServed`, declared
            // once above (~L6259) — the exact value `mcqToServe` would return
            // if called fresh right here, since nothing writes `mcqHoisted`/
            // `pendingMcqHoisted`/`mcqGradeHoisted` between the two points.
            served: resolvedQuestionServed,
          },
          // Not yet decided — the visual resolver's post-model derived locals
          // (visualFired/figureOnScreen/figureIntroducedThisTurn) are computed
          // ~2,000 lines further down. False here is accurate: nothing has
          // been attached to the screen yet at this point in the turn.
          figure: { attachedThisTurn: false, introducedThisTurn: false, onScreen: false },
          verdict: {
            grade: turnContractShadow.inbound.grade,
            signalVerification: signalVerificationStatusHoisted,
            // The EXISTING codebase's own rule (route.ts L8296/8449/10271,
            // `evidence.serverGraded: gradedAgainstServerKeyHoisted`) — used
            // here rather than `certifies(grade)` precisely so A3 checks the
            // NEW pure derivation against the OLD one it is meant to replace,
            // not against itself.
            serverGraded: gradedAgainstServerKeyHoisted,
            // Declared far above, but not yet WRITTEN at this point — its
            // real write site (answerableTurn's suppression decision) sits
            // ~50 lines further down, past this compile point. Reads as its
            // own default (null) here, same as the explicitly-defaulted
            // fields below; called out separately only because it is
            // otherwise declared early enough to look settled.
            signalSuppressedReason: signalSuppressedReasonHoisted,
            // Not yet declared at this point in the function (its `let` sits
            // further down) — `false` is its own eventual default, i.e. the
            // honest "not yet fallen through" state at this compile point.
            teachingIntegrityFellThrough: false,
          },
          after: {
            ladder: null, episode: null, capability: null, capabilityObservations: [],
            narrative: null, frustration: null, frustrationBand: null,
            turnHistoryUpdate: null, turnProgress: null,
          },
          completion: { payload: null, masteryGatePending: false, masteryCompletionSuppressed: false },
          provenance: {
            hint: hintHoisted, fillerDetected: fillerDetectedHoisted, stanceViolations: stanceViolationsHoisted,
            // Not yet declared at this point in the function (their `let`s
            // sit further down) — their own eventual defaults, null/[].
            eosVerifierMetrics: null, eosVerifierTags: [],
            progressionTags: progressionTagsHoisted, attemptVector: attemptVectorHoisted,
            adaptationState: adaptationStateHoisted,
          },
        }
        turnDeliveryShadow = compileTurnDelivery(turnContractShadow, deliveryInput)
        const violations = assertDeliverySatisfiesContract(turnDeliveryShadow)
        if (violations.length > 0) {
          console.warn('[learn/chat] CONTRACT_ASSERT=' + JSON.stringify({
            violations: violations.map((v) => v.code),
            detail: violations.map((v) => `${v.code}:${v.detail}`),
            sessionId, conceptId: resolvedConceptId ?? null,
          }))
        }
      }

      // Typed Turn Contract, Batch 2 — "provenance cluster" (design doc §6
      // Batch 2). Resolved ONCE here, right after the shadow objects exist,
      // and reused by every downstream logging site below instead of each
      // reading its own `Hoisted` local directly. Each is provably
      // equivalent to its `Hoisted` twin for every remaining read of it in
      // this file: all 14 are either CONTRACT-classified (no write after
      // the contract's own compile point, L5859-ish above) or a
      // RESULT-classified local whose one real write happens BEFORE this
      // delivery-compile point (L6655) — verified individually, not
      // assumed, by tracing every write site. `?? xHoisted` covers turns
      // that never reached the model (turnContractShadow/turnDeliveryShadow
      // stay null there), so the value is unchanged on every turn shape.
      //
      // The remaining fields named in design doc §6 Batch 2 (`hint`,
      // `fillerDetected`, `progressionTags`, `stanceViolations`,
      // `eosVerifierMetrics`, `eosVerifierTags`, `signalSuppressedReason`)
      // are deliberately NOT resolved here: each has a real write that
      // happens AFTER this compile point, so the shadow snapshot is stale
      // relative to their downstream readers — migrating those would swap
      // a live value for a frozen earlier one, a real behavior change this
      // batch is not supposed to make. Their consumers keep reading the
      // `Hoisted` local directly, unchanged. `isFirstLessonContext` has no
      // downstream consumer left to migrate — its only two readers
      // (L2955/L3083 in this file) both run before the contract exists.
      const resolvedDecisionConceptId = turnContractShadow?.provenance.decisionConceptId ?? decisionConceptIdHoisted
      const resolvedDecisionGranularity = turnContractShadow?.provenance.decisionGranularity ?? decisionGranularityHoisted
      const resolvedDecisionProbeId = turnContractShadow?.provenance.decisionProbeId ?? decisionProbeIdHoisted
      const resolvedKernelParityMetrics = turnContractShadow?.provenance.kernelParityMetrics ?? kernelParityMetricsHoisted
      const resolvedKernelParityTags = turnContractShadow?.provenance.kernelParityTags ?? kernelParityTagsHoisted
      const resolvedEnginePolicyParity = turnContractShadow?.provenance.enginePolicyParity ?? enginePolicyParityHoisted
      const resolvedEnginePolicyTags = turnContractShadow?.provenance.enginePolicyTags ?? enginePolicyTagsHoisted
      const resolvedGateTerms = turnContractShadow?.assessment.gateTerms ?? gateTermsHoisted
      // Typed Turn Contract, Batch 4 — three of the "question-artifact
      // cluster"'s twelve locals (design doc §6 Batch 4) that ARE already
      // correctly captured in `contract.assessment` (Batch 0/1, unchanged —
      // all three are CONTRACT-classified, single write site each, well
      // before the contract's own compile point) but whose LATE downstream
      // readers (past this resolved-const block) still read the raw
      // `Hoisted` local. `gateMcqHoisted` needs `.mcq` since
      // `assessment.gateProbe` is the wrapped `IdentifiedProbe`, not the raw
      // `TutorMCQ`. The other four locals this cluster names
      // (`authoredProbesExistHoisted`, `gateDeclinedByPolicyHoisted`,
      // `probeWouldCountThisPhaseHoisted`, `observeAskViolationHoisted`) are
      // deliberately NOT resolved here: each has exactly ONE downstream
      // consumer, immediately below (~L6070-6111, inside the
      // `decideModelProbe` call), which runs BEFORE this block — resolving
      // them would need a second, earlier declaration point for a single
      // read site each, which the collapse this batch exists for does not
      // justify. Left on the Hoisted local, as Batch 2's own rule requires.
      const resolvedGateMcq = turnContractShadow?.assessment.gateProbe?.mcq ?? gateMcqHoisted
      const resolvedGateLeadIn = turnContractShadow?.assessment.gateLeadIn ?? gateLeadInHoisted
      const resolvedPhaseAllowsProbe = turnContractShadow?.assessment.phaseAllowsProbe ?? phaseAllowsProbeHoisted
      // `withheldModelMcqHoisted` is RESULT-classified (writes at ~L6078/6113)
      // but both writes happen BEFORE the delivery-compile point (~L6600) —
      // the same "safe to migrate" shape as `resolvedModelProbeVerdict` above.
      // `probeReleasedThisTurnHoisted`/`releasedProbeQuestionHoisted` are
      // deliberately NOT resolved: both write AFTER the delivery-compile
      // point (~L10241-10242), so the shadow's own fields are the honest
      // "not yet decided" default at compile time — their consumers all run
      // after the real write and correctly keep reading the Hoisted local.
      const resolvedWithheldModelProbe = turnDeliveryShadow?.question.withheldModelProbe ?? withheldModelMcqHoisted
      const resolvedPhaseBeforeTurn = turnContractShadow?.ladder.phaseBeforeTurn ?? phaseBeforeTurnHoisted
      const resolvedLegalityBlock = turnContractShadow?.assessment.legalityBlock ?? legalityBlockHoisted
      const resolvedSignalRepairFired = turnContractShadow?.provenance.signalRepairFired ?? signalRepairFiredHoisted
      const resolvedModelProbeVerdict = turnDeliveryShadow?.question.modelProbeVerdict ?? modelProbeVerdictHoisted
      const resolvedAttemptVector = turnDeliveryShadow?.provenance.attemptVector ?? attemptVectorHoisted
      const resolvedAdaptationState = turnDeliveryShadow?.provenance.adaptationState ?? adaptationStateHoisted
      // Typed Turn Contract, Batch 5 — "figure cluster" (design doc §6 Batch 5,
      // `contract.figure`). All 5 locals are single-epoch CONTRACT-classified —
      // verified by tracing every write site by hand (not trusting the design
      // doc's own line numbers, which Batch 4 found drift): `visualDecisionHoisted`
      // writes at ~L3559/3601/3613, `availableVisualHoisted` at ~L3365/3572,
      // `allowedVisualsHoisted` at ~L3357/3573, `forceVisualRenderHoisted` at
      // ~L3409, `visualGenerationCountHoisted` at ~L3473 — all cluster well
      // before this block and before the contract's own compile point
      // (~L5829), and NONE has a second write anywhere later in the file.
      // Unlike Batch 4's `mcqHoisted`/`pendingMcqHoisted`/`mcqGradeHoisted`,
      // which needed two resolved consts for two genuinely separate epochs,
      // there is only one epoch here for every one of these 5 — one resolved
      // const each is correct and sufficient, not a shortcut.
      const resolvedVisualDecision = turnContractShadow?.figure.decision ?? visualDecisionHoisted
      const resolvedAvailableVisual = turnContractShadow?.figure.availableVisual ?? availableVisualHoisted
      const resolvedAllowedVisuals = turnContractShadow?.figure.allowedVisuals ?? allowedVisualsHoisted
      const resolvedForceVisualRender = turnContractShadow?.figure.forceRender ?? forceVisualRenderHoisted
      const resolvedVisualGenerationCountBefore =
        turnContractShadow?.figure.generationCountBefore ?? visualGenerationCountHoisted
      // The three un-suffixed derived locals the design doc also names
      // (`visualFired`, `figureOnScreen`, `figureIntroducedThisTurn`) are
      // deliberately NOT given a resolved-shadow form here: each is declared
      // exactly once, at ~L8880-8973 below — hundreds of lines AFTER both the
      // contract compile point (~L5829) and the delivery compile point
      // (~L6643, where `figure: { attachedThisTurn: false, introducedThisTurn:
      // false, onScreen: false }` is a placeholder "not yet decided" default,
      // same pattern as Batch 4's `probeReleasedThisTurnHoisted`). Resolving
      // them against `turnDeliveryShadow?.figure.X` would silently swap each
      // turn's REAL, freshly-computed value for that frozen false default —
      // exactly the live behavior regression Batch 2's own rule exists to
      // prevent. They stay their own named locals; only their internal reads
      // of `visualDecisionHoisted` migrate to `resolvedVisualDecision` below,
      // same as every other post-compile consumer in this file.
      // Typed Turn Contract, Batch 6 — "authority cluster" (design doc §6
      // Batch 6, `contract.authority` — feeds turnArbitration.ts's Phase 3
      // precedence ladder, RECOVERY > LEARNER_REQUEST > CLOSE > COMPLETE >
      // TEACH, per CLAUDE.md's "Architecture hardening — Series B" section;
      // treated as safety-relevant, not just representation plumbing). All
      // 12 locals traced by hand, both for the write-site pattern AND for a
      // bare trailing `=` (Batch 5's own lesson — a multi-line assignment's
      // RHS can sit on the next line): `turnArbitrationHoisted` writes at
      // ~L2910, `recoveryKeyHoisted` at ~L2234 (its ONE write — the high
      // reference count, 49 by the design doc's own count, is read volume,
      // not multiple epochs; one comment at ~L1827 mentions the name 155
      // lines before the declaration, which the design doc itself already
      // flags as a stale-inflation artifact of whatever produced its
      // table, not a real write), `excursionActiveHoisted` at ~L2774,
      // `excursionDecisionHoisted` at ~L2717, `excursionTeachingTitleHoisted`
      // at ~L2780, `knowledgeGapHoisted` at ~L2634, `firstLessonActiveHoisted`
      // at ~L3091, `learnerRequestHoisted` at ~L3396, `navigationRequestHoisted`
      // at ~L3221, `claimChallengeActiveHoisted` at ~L5496. Every one of the
      // 12 has exactly ONE real write, all well before this block and before
      // the contract compile point (~L5865) — single-epoch throughout,
      // unlike Batch 4's `mcqHoisted`.
      //
      // A real design-doc/reality mismatch found by tracing (not assumed):
      // `isBareAckHoisted` (write ~L2512) and `lowSignalAckHoisted` (write
      // ~L3653) are named in the design doc's Batch 6 table row, but the
      // ACTUAL TurnContract shape Batch 0 built (turnContract.ts) already
      // placed both under `contract.inbound`, not `contract.authority` — the
      // route's own contractInput construction (~L5817) confirms this:
      // `inbound: { isBareAck: isBareAckHoisted, lowSignalAck:
      // lowSignalAckHoisted, ... }`. Per this program's standing non-goal
      // ("do not redesign the TurnContract/TurnDelivery shape"), resolved
      // against the shape as it actually exists — `contract.inbound.X` —
      // not moved into `contract.authority`.
      //
      // Two of the twelve have ZERO downstream consumers past this block —
      // verified by grepping every occurrence, not the design doc's own
      // per-local counts (which happen to agree here: both read "0" in its
      // table): `excursionTeachingTitleHoisted`'s three real reads (~L3710,
      // ~L3812, ~L3847) and `navigationRequestHoisted`'s two (~L3730,
      // ~L3769) all run BEFORE this block. Per Batch 2's own rule ("only
      // migrate where a genuine downstream reader exists"), neither gets a
      // resolved const — there is nothing for one to serve.
      const resolvedTurnArbitration = turnContractShadow?.authority.arbitration ?? turnArbitrationHoisted
      const resolvedRecoveryKey = turnContractShadow?.authority.recoveryKey ?? recoveryKeyHoisted
      const resolvedExcursionActive = turnContractShadow?.authority.excursion.active ?? excursionActiveHoisted
      const resolvedExcursionDecision = turnContractShadow?.authority.excursion.decision ?? excursionDecisionHoisted
      const resolvedKnowledgeGap = turnContractShadow?.authority.knowledgeGap ?? knowledgeGapHoisted
      const resolvedFirstLessonActive = turnContractShadow?.authority.firstLessonActive ?? firstLessonActiveHoisted
      const resolvedLearnerRequest = turnContractShadow?.authority.learnerRequest ?? learnerRequestHoisted
      const resolvedClaimChallengeActive = turnContractShadow?.authority.claimChallengeActive ?? claimChallengeActiveHoisted
      const resolvedIsBareAck = turnContractShadow?.inbound.isBareAck ?? isBareAckHoisted
      const resolvedLowSignalAck = turnContractShadow?.inbound.lowSignalAck ?? lowSignalAckHoisted

      // Typed Turn Contract, Batch 7a — "episode cluster" (design doc §6
      // Batch 7, D3: `sessionEpisodeHoisted` is one of the three fields the
      // design doc calls out as genuinely double-duty — read pre-model AND
      // overwritten post-model, so a read's meaning depends on its line
      // number relative to the ONE post-model reassignment
      // (`sessionEpisodeHoisted = applySignalToEpisode(...)`, ~L9781, inside
      // the recovery-signal fold). Traced every reference by hand:
      //
      //   - `persistedEpisodeHoisted` (one real write, ~L2870, "the episode
      //     AS STORED at turn start" per its own docblock) and
      //     `sessionEpisodeFreshHoisted` (one real write, ~L2872) are each
      //     single-epoch — every consumer, however late in the file, reads
      //     the SAME pre-model value, because neither is ever reassigned.
      //   - `sessionEpisodeHoisted` itself is reassigned exactly three times:
      //     twice before the contract compiles (~L2871 derive, ~L2877
      //     force-close — both part of the initial pre-model derivation) and
      //     once after (~L9781). Every reader between the contract's compile
      //     point (~L5865, above) and ~L9781 is reading the PRE-model value
      //     and is migrated below. Every reader at or after ~L9781
      //     (~L10072-10083, ~L11516) is reading the POST-model value and is
      //     LEFT UNMIGRATED — see the finding below.
      //
      // THE FINDING THIS BATCH TURNS ON, stated once here rather than
      // repeated in 7b/7c: `TurnDeliveryInput.after.episode` (and every
      // other `after.*`/`completion.*` field) is compiled EXACTLY ONCE, at
      // ~L6680 — immediately after tag-parse, deliberately BEFORE the fold
      // that computes these very locals' post-model values (~L9781 for the
      // episode, further still for ladder/capability/completion). Batch 1's
      // own `deliveryInput` literal hardcodes `after: { ladder: null,
      // episode: null, capability: null, ... }` and
      // `completion: { payload: null, masteryGatePending: false,
      // masteryCompletionSuppressed: false }` — "not yet decided at this
      // point," by design, and nothing anywhere else in the file re-compiles
      // or patches `turnDeliveryShadow` afterward (verified: exactly one
      // `compileTurnDelivery(` call in the whole file). So
      // `turnDeliveryShadow.after.episode` is a PERMANENT placeholder, not a
      // live value — there is no principled way to route a post-model
      // `sessionEpisodeHoisted` read through it. For a nullable field this
      // would be a silent no-op (`null ?? x` always falls through to `x`),
      // which is safe but misrepresents the read as "migrated" when it can
      // never diverge from the raw local; for a boolean field defaulted
      // `false` (Batch 7b/7c will hit this) it would be an active
      // regression, since `false ?? x` is `false` regardless of `x`. Per
      // this document's own rule 2 ("populate, then migrate consumers, then
      // delete") a field must be POPULATED before consumers migrate to it —
      // `after`/`completion` are not, so no consumer of any post-model half
      // of a Batch 7 local is migrated this session. This is reported, not
      // guessed around; see the final status report for the follow-up
      // decision this leaves open.
      const resolvedSessionEpisode = turnContractShadow?.episode.current ?? sessionEpisodeHoisted
      const resolvedPersistedEpisode = turnContractShadow?.episode.persisted ?? persistedEpisodeHoisted
      const resolvedSessionEpisodeFresh = turnContractShadow?.episode.fresh ?? sessionEpisodeFreshHoisted

      // Typed Turn Contract, Batch 7b — "capability cluster" (design doc §6
      // Batch 7, D3: `capabilityStateHoisted` is the second of the three
      // genuinely double-duty fields). Traced every reference by hand:
      // three pre-model writes (~L3234 read from the snapshot, ~L3280
      // conditional hydrate-from-projection, ~L3297 an in-request fold with
      // this turn's own stated observations — all three before the contract
      // compiles, ~L5865) and exactly ONE post-model write (~L8089,
      // `capMod2.foldCapabilityState(capabilityStateHoisted, obs)` inside
      // the K5 output-verifier gate — itself entirely conditioned on
      // `runFullVerifier` (`eosFlags.outputVerifier`, OFF in production; the
      // one `if (runFullVerifier)` block runs from ~L7991 through this
      // fold). Every reader between the contract's compile point and that
      // one reassignment (~L8025-8026, ~L8079, and the reassignment's own
      // first argument at ~L8089) is migrated below to
      // `resolvedCapabilityStateBefore`. The one reader at or after it
      // (~L10660-10661) is left on the raw local — same reasoning as
      // `resolvedSessionEpisode`'s own block comment above: there is no
      // live `delivery.after.capability` to route it through, whether or
      // not the verifier flag happens to be on for a given request.
      //
      // `turnProgressHoisted` and the two `frustration*` locals (design
      // doc's Batch 7 row includes them in this sub-commit) get ZERO
      // resolved consts this batch: each is written exactly once, and every
      // one of those writes is itself post-model (`turnProgressHoisted`
      // ~L10224; `frustrationAfterTurnHoisted`/`frustrationBandHoisted`
      // ~L7428/7431) — there is no pre-model half to migrate, and their
      // only representation, `delivery.after.turnProgress`/`.frustration`/
      // `.frustrationBand`, is exactly the permanently-unpopulated
      // placeholder this same finding already names. Left entirely
      // unmigrated, deliberately, not by oversight.
      const resolvedCapabilityStateBefore = turnContractShadow?.capability.stateBefore ?? capabilityStateHoisted

      // Typed Turn Contract, Batch 7c — "ladder cluster" (design doc §6
      // Batch 7, the final and largest sub-commit). Traced all seven named
      // locals by hand — `conversationStateHoisted` (86 references, the
      // widest in the file) turned out NOT to be a D3 double-duty field
      // itself: it has exactly ONE write, ~L3131, well before the contract
      // compiles, and is NEVER reassigned again anywhere in the file — every
      // one of its 85 remaining references reads that same pre-model value.
      // The "before/after" split for the ladder is realised across TWO
      // SEPARATE locals, not one field mutated in place:
      // `conversationStateAfterTurnHoisted` (declared null ~L2203, written
      // ~L8746/~L10654) is ALREADY the hand-made post-model twin — exactly
      // what `persistedEpisodeHoisted` was for the episode cluster in 7a.
      // Checked every one of its ~19 references: all read the POST-fold
      // value, none read it before its own first write, so it needed no
      // work this batch — it already IS what `delivery.after.ladder` would
      // be if that field were live.
      //
      // `evidenceMoveHoisted` (~one write, ~L3349) and `objectiveStateHoisted`
      // (one write, ~L3173) are each single-epoch exactly like
      // `persistedEpisodeHoisted`/`sessionEpisodeFreshHoisted` turned out to
      // be in 7a — every read, however late in the file, is the same
      // pre-model value. Fully migrated below to `resolvedEvidenceMove` /
      // `resolvedObjectiveState`.
      //
      // The remaining four get ZERO resolved consts, for the SAME reason
      // `masteryGatePendingHoisted`'s sibling boolean got none in the block
      // above, and `turnProgressHoisted`/`frustration*` got none in 7b — no
      // corresponding CONTRACT field exists for any of them (verified
      // against turnContract.ts's actual `ladder` group: it has no
      // `masteryGatePending`, `masteryCompletionSuppressed`,
      // `turnHistoryUpdate`, or `lessonCompletion` field at all — their only
      // representation is `delivery.completion.*`/`delivery.after.*`, the
      // same permanently-unpopulated placeholder this whole finding names):
      //   - `masteryGatePendingHoisted`: one pre-model write (~L3215) and two
      //     post-model writes (~L8787, ~L8991); its one read (~L11284) sits
      //     after every write. A boolean defaulted `false` on the shadow —
      //     routing it through `?? ` would be an active regression exactly
      //     like `resolvedCapabilityStateBefore`'s own boolean warning above.
      //   - `masteryCompletionSuppressedHoisted`: three post-model writes
      //     (~L8786, ~L8984, ~L8990), both reads (~L11053, ~L11283) after
      //     all three. Same boolean risk.
      //   - `turnHistoryUpdateHoisted`: one post-model write (~L8369), both
      //     reads (~L11173, ~L11183) after it. Nullable, so `?? ` would be
      //     safe but a permanent no-op — left unmigrated rather than
      //     misrepresented as wired.
      //   - `lessonCompletionHoisted`: one write on the deterministic-serve
      //     branch (~L5636, where `turnContractShadow` stays null — "only
      //     for turns that reach the model," Batch 1's own rule, so this
      //     write's turn never has a live shadow to route through anyway)
      //     and one post-model write on the main path (~L10606); its one
      //     read (~L11800) sits after both. Same nullable-no-op reasoning.
      // All four left entirely on their raw locals, deliberately, not by
      // oversight — reported in this session's status report rather than
      // guessed around.
      const resolvedConversationState = turnContractShadow?.ladder.state ?? conversationStateHoisted
      const resolvedEvidenceMove = turnContractShadow?.ladder.evidenceMove ?? evidenceMoveHoisted
      const resolvedObjectiveState = turnContractShadow?.ladder.objective ?? objectiveStateHoisted

      // Typed Turn Contract, Batch 3 — "answer-verdict cluster" (design doc §6
      // Batch 3). `resolvedGrade` collapses `mcqGradeHoisted` +
      // `gradedAgainstServerKeyHoisted` into the exact `ServerGrade` value
      // `turnContractShadow.inbound.grade` was already compiled from at
      // L5773-5780 above — computed fresh here (not read off the shadow)
      // because this D1 block, unlike the contract compile, runs on every
      // turn shape, including the gate/memory-served branches where
      // `turnContractShadow` stays null. Provably equivalent to the shadow's
      // own field: both derive from the SAME two CONTRACT-stable locals
      // (`mcqGradeHoisted` — single write, L2499; `pendingMcqHoisted` —
      // single write, L2443) via the same `probeKeyIsAuthored` fact, and
      // `mcqGradeHoisted !== null` here always implies `pendingMcqHoisted !==
      // null` (the only write site is nested inside `if (pendingMcqHoisted)`)
      // and `.correct`/`.chosenIndex` both non-null (gradeMcqAnswer's own
      // return-shape invariant — `correct !== null` iff `chosenIndex !==
      // null`) — so the `kind: 'graded'` branch is the only one this route
      // ever constructs, matching the contract's own construction exactly.
      //
      // `gradeForVerdict` is the ONE check every downstream consumer below
      // used to reimplement separately as `typeof mcqGradeHoisted.correct
      // === 'boolean' && !unauthoredKeyGradeHoisted` (`justGraded` L8261-ish,
      // `graded` L9039-ish, `correctForConfirmation`'s own predecessor) —
      // named once, using `mayStateVerdict`, the function this design exists
      // to make load-bearing.
      const resolvedGrade: ServerGrade | null =
        mcqGradeHoisted === null || mcqGradeHoisted.correct === null || mcqGradeHoisted.chosenIndex === null
          ? null
          : {
              kind: 'graded', chosenIndex: mcqGradeHoisted.chosenIndex, correct: mcqGradeHoisted.correct,
              keyProvenance: gradedAgainstServerKeyHoisted ? 'authored' : 'model-invented',
            }
      const gradeForVerdict: { readonly correct: boolean } | null =
        resolvedGrade !== null && resolvedGrade.kind === 'graded' && mayStateVerdict(resolvedGrade)
          ? resolvedGrade
          : null
      // CHEM-004 / BIO-019 (owner, 2026-10-07): a 2-option card is practice only
      // where the concept holds enough 3+-option authored cards to reach
      // verified mastery without it. Read only when a 2-option card was graded.
      let threePlusOptionPoolHoisted: number | null = null
      if (gradeForVerdict !== null && resolvedConceptId && Array.isArray(pendingMcqHoisted?.options)
        && pendingMcqHoisted.options.length < 3) {
        threePlusOptionPoolHoisted = await (await import('@/lib/teaching/assets/probePool'))
          .countThreePlusOptionProbes(resolvedConceptId, teachingLang)
      }
      // The ONE derivation of "this turn may bank a verified mastery credit",
      // read by both folds and the [ladder] log: certifies(resolvedGrade),
      // narrowed by the 2-option rule above.
      const certifiedForMastery: boolean = (await import('@/lib/teaching/turnContract'))
        .certifiesMastery(resolvedGrade, pendingMcqHoisted?.options?.length ?? null, threePlusOptionPoolHoisted)
      // `signalVerificationStatusHoisted` is RESULT-classified but both its
      // writes (L6514/L6562-ish, both inside this same D1 block) happen
      // BEFORE the delivery-compile point — the same "safe to migrate"
      // shape Batch 2 established for `resolvedPhaseBeforeTurn` et al.
      const resolvedSignalVerificationStatus =
        turnDeliveryShadow?.verdict.signalVerification ?? signalVerificationStatusHoisted
      // CONTRACT-classified (single write each, L4430/L4437-ish, both well
      // before the contract's own compile point).
      const resolvedPriorConfirmations = turnContractShadow?.liveness.priorConfirmations ?? priorConfirmationsHoisted
      const resolvedConsecutiveDontKnows = turnContractShadow?.liveness.consecutiveDontKnows ?? consecutiveDontKnowsHoisted
      // Typed Turn Contract Batch 8 (2026-09-15): the residue sweep. Every
      // const below is CONTRACT-classified, single-epoch (its only write(s)
      // sit strictly before L5865's `compileTurnContract(` call — verified
      // by anchored grep across the whole file, not assumed), so each is
      // provably equivalent to its raw `Hoisted` twin for the rest of the
      // turn. Seven CONTRACT locals from the same residue list are NOT here
      // because they have ZERO consumers after this block (their only
      // reference besides their own write is the `contractInput` line
      // itself): `conceptPreviouslyMasteredHoisted`, `kernelMaxQuestionsHoisted`,
      // `kernelPolicyMoveHoisted`, `libraryDueRevisionCountHoisted`,
      // `priorTurnUnresolvedProseMcqHoisted`, `retrievalCacheHoisted`,
      // `routeMaxParagraphsHoisted` — a resolved const with no reader would
      // be dead code, so none was added for them.
      const resolvedActiveLessonSlug = turnContractShadow?.identity.activeLessonSlug ?? activeLessonSlugHoisted
      const resolvedLessonKeyThisTurn = turnContractShadow?.identity.lessonKeyThisTurn ?? lessonKeyThisTurnHoisted
      const resolvedLibraryConceptNodeId = turnContractShadow?.identity.libraryConceptNodeId ?? libraryConceptNodeIdHoisted
      const resolvedLessonCompleted = turnContractShadow?.ladder.lessonCompletedBefore ?? lessonCompletedHoisted
      const resolvedLessonCompletionRespectsNewIntent =
        turnContractShadow?.ladder.lessonCompletionRespectsNewIntent ?? lessonCompletionRespectsNewIntentHoisted
      // `teachingHistoryHoisted` has two consumers (~L6072-ish) that run
      // BEFORE this block — same "not worth a second declaration point for
      // an earlier single read site" shape Batch 4 documented for
      // `authoredProbesExistHoisted` et al. Those two stay on the raw local;
      // every consumer from here down uses the resolved const.
      const resolvedTeachingHistory = turnContractShadow?.ladder.teachingHistory ?? teachingHistoryHoisted
      const resolvedQuestionLedger = turnContractShadow?.ladder.questionLedger ?? questionLedgerHoisted
      const resolvedLegalityBlockedReason = turnContractShadow?.assessment.legalityBlockedReason ?? legalityBlockedReasonHoisted
      const resolvedPriorStagnantTurns = turnContractShadow?.liveness.priorStagnantTurns ?? priorStagnantTurnsHoisted
      const resolvedPriorProbeStarvedTurns = turnContractShadow?.liveness.priorProbeStarvedTurns ?? priorProbeStarvedTurnsHoisted
      const resolvedProbeStarvationRelieved = turnContractShadow?.liveness.probeStarvationRelieved ?? probeStarvationRelievedHoisted
      const resolvedArbitrationWasSoleBlocker =
        turnContractShadow?.liveness.arbitrationWasSoleBlocker ?? arbitrationWasSoleBlockerHoisted
      const resolvedPlacementLevel = turnContractShadow?.placement.level ?? placementLevelHoisted
      const resolvedPlacementAskedProbe = turnContractShadow?.placement.askedProbe ?? placementAskedProbeHoisted
      const resolvedPlacementPrev = turnContractShadow?.placement.previous ?? placementPrevHoisted
      const resolvedPlacementInherited = turnContractShadow?.placement.inherited ?? placementInheritedHoisted
      const resolvedStrategy = turnContractShadow?.strategy.teachingStrategy ?? strategyHoisted
      const resolvedOutputBias = turnContractShadow?.strategy.outputBias ?? outputBiasHoisted
      const resolvedHintBias = turnContractShadow?.strategy.hintBias ?? hintBiasHoisted
      const resolvedStrategyTopicSlug = turnContractShadow?.strategy.strategyTopicSlug ?? strategyTopicSlugHoisted
      const resolvedSelectedStrategy = turnContractShadow?.strategy.selectedStrategy ?? selectedStrategyHoisted
      const resolvedConversationDecision = turnContractShadow?.strategy.conversationDecision ?? conversationDecisionHoisted
      const resolvedCueDecision = turnContractShadow?.strategy.cueDecision ?? cueDecisionHoisted
      const resolvedDispatchPlan = turnContractShadow?.strategy.dispatchPlan ?? dispatchPlanHoisted
      const resolvedOutputLanguageBlock = turnContractShadow?.strategy.outputLanguageBlock ?? outputLanguageBlockHoisted
      const resolvedEvidenceStageCeiling = turnContractShadow?.strategy.evidenceStageCeiling ?? evidenceStageCeilingHoisted
      const resolvedEvidenceWorkedExampleFirst =
        turnContractShadow?.strategy.evidenceWorkedExampleFirst ?? evidenceWorkedExampleFirstHoisted
      const resolvedEvidenceAutonomy = turnContractShadow?.strategy.evidenceAutonomy ?? evidenceAutonomyHoisted
      const resolvedRequiredCapabilities = turnContractShadow?.capability.required ?? requiredCapabilitiesHoisted
      const resolvedTeachingStepUpdate = turnContractShadow?.strategy.teachingStepUpdate ?? teachingStepUpdateHoisted
      // RESULT-classified (`deliveryInput.generation.consecutiveOutages`,
      // ~L6618). Single write (~L5941) sits before the delivery-compile
      // point (L6680) and is never reassigned again — the same
      // "safe to migrate" shape as `resolvedSignalVerificationStatus` above,
      // just read from `turnDeliveryShadow` instead of the contract.
      const resolvedConsecutiveOutages = turnDeliveryShadow?.generation.consecutiveOutages ?? consecutiveOutagesHoisted
      // Provably equivalent to `unauthoredKeyGradeHoisted ? null :
      // (mcqGradeHoisted?.correct ?? null)` — see design doc §6 Batch 3 and
      // the commit message for the case-by-case proof. Reused below by both
      // `confirmCorrectAnswer` and `stateCorrectionForWrongAnswer`.
      const correctForConfirmation = gradeForVerdict?.correct ?? null

      // Learner-Move Interpreter, Batch 1 — SHADOW ONLY
      // (docs/architecture/LEARNER_MOVE_INTERPRETER_DESIGN.md §8 Batch 1).
      // Computed HERE because this is the first point in the turn where
      // every input `readLearnerMove`/`refineLearnerMove` need is already
      // resolved: `turnIntent` (read once at ~L377), `resolvedIsBareAck` /
      // `resolvedLowSignalAck` (Batch 6's authority cluster, above),
      // `resolvedLibraryConceptNodeId` (Batch 8's identity cluster, above),
      // `pendingMcqHoisted` (single write ~L2449, stable well before here).
      // No consumer of the reading exists until Batch 4 — this block reads
      // nothing back and changes no teaching decision. No database write —
      // the 2026-08-31 egress incident is the standing reason a shadow
      // measurement is a log line, never a table.
      //
      // Batch 5: stage A may already have been computed earlier this turn
      // (~L3220, the AUTONOMY/NAVIGATION steering site) with the IDENTICAL
      // inputs — `turnIntent` (single-write, never reassigned),
      // `isBareAckHoisted` (single-write, so `resolvedIsBareAck` can only
      // ever equal it), and a fresh call to `isLowSignalAcknowledgement`
      // that is provably equal to what `resolvedLowSignalAck` resolves to
      // once `lowSignalAckHoisted` is written (~L3670-ish, a pure function
      // of the same unchanged `message`). Reusing it here is therefore NOT
      // a behavior change — see learnerMoveSteeringEquivalence.test.ts —
      // and it keeps this file at exactly one `readLearnerMove(` call
      // rather than two. Falls back to a fresh call only if, for some
      // reason, the earlier site did not run this turn.
      try {
        const { readLearnerMove, refineLearnerMove } = await import('@/lib/teaching/learnerMove')
        const { buildLearnerMoveEvent, recordLearnerMoveEvent } = await import('@/lib/teaching/learnerMoveTelemetry')
        const learnerMoveStageA = learnerMoveStageAHoisted ?? readLearnerMove(turnIntent, {
          isBareAcknowledgement: resolvedIsBareAck,
          isLowSignalAcknowledgement: resolvedLowSignalAck,
        })
        // A SIMPLER `taughtText` than excursion.ts's own (title + description
        // only — no open-excursion topic folded in; that state is local to
        // excursion.ts's own call site, ~L2664, and out of scope here).
        // Sufficient for a shadow measurement; not claimed to be the
        // identical string excursion.ts computes for its own purpose.
        const { getKGNode: getKGNodeForLearnerMoveShadow } = await import('@/lib/curriculum/knowledgeGraph')
        const learnerMoveShadowLessonNode = resolvedLibraryConceptNodeId
          ? getKGNodeForLearnerMoveShadow(resolvedLibraryConceptNodeId)
          : null
        const learnerMoveShadowTaughtText = learnerMoveShadowLessonNode
          ? [learnerMoveShadowLessonNode.title ?? '', learnerMoveShadowLessonNode.description ?? ''].join(' ')
          : null
        const learnerMoveStageB = refineLearnerMove(learnerMoveStageA, {
          pendingProbe: pendingMcqHoisted,
          taughtText: learnerMoveShadowTaughtText,
          lessonConceptId: resolvedLibraryConceptNodeId,
        })
        // Batch 4: carry the reading out of this block for TURN_EVENT (see
        // the hoisted declaration's own comment, ~L846). Assigned once,
        // never recomputed.
        learnerMoveStageBHoisted = learnerMoveStageB
        recordLearnerMoveEvent(buildLearnerMoveEvent({
          reading: learnerMoveStageB,
          sessionId: learnSession.id,
          subject: subjectCode,
          lessonConceptId: resolvedLibraryConceptNodeId,
          turnReceivedAt,
        }))

        // Learner-Move Interpreter, Batch 2 — AGREEMENT ASSERTION, STILL
        // SHADOW (design doc §8 Batch 2: "Log a violation when the reading
        // and an existing layer disagree — the §4.4 shape. Hold here for a
        // real observation window."). Reuses `learnerMoveStageB` (just
        // built above — DISTRESS is a stage-A signal, unaffected by
        // refinement, so no second `readLearnerMove` call) and
        // `resolvedConversationDecision` (Batch 6's own resolved const,
        // already in scope). Guarded: null on any turn that never reached
        // `classifyConversation` (e.g. a gate-rendered or memory-served
        // turn, where `understandStudentTurn`'s own try block at ~L4950
        // never ran) — nothing to compare on those turns.
        if (resolvedConversationDecision) {
          const { detectLearnerMoveAgreementViolation, buildLearnerMoveAgreementEvent, recordLearnerMoveAgreementEvent } =
            await import('@/lib/teaching/learnerMoveAgreement')
          const agreementViolation = detectLearnerMoveAgreementViolation({
            reading: learnerMoveStageB,
            conversationDecisionType: resolvedConversationDecision.type,
          })
          if (agreementViolation) {
            recordLearnerMoveAgreementEvent(buildLearnerMoveAgreementEvent({
              reading: learnerMoveStageB,
              conversationDecisionType: resolvedConversationDecision.type,
              kind: agreementViolation,
              sessionId: learnSession.id,
              subject: subjectCode,
              lessonConceptId: resolvedLibraryConceptNodeId,
              turnReceivedAt,
            }))
          }
        }
      } catch { /* observability never breaks a turn */ }

      // ANSWERABLE-TURN EVIDENCE GUARD (see answerableTurn.ts).
      //
      // Two live defects, one precondition. A SIGNAL correctness value is
      // evidence only if the learner was answering something: with no
      // structured MCQ pending there is no server-side answer key, so the
      // model is grading its own memory of a question it also asked.
      //
      // 2026-08-16 — the prior turn asked a prose-only MCQ; a wrong "C" came
      // back as correctness="true". 2026-08-17 — the prior turn asked NOTHING
      // (it worked through its own answer), the learner said "i see", and
      // correctness="true" advanced CHECK -> PRACTICE and wrote 65 % to
      // topic_progress. The second is strictly more ungradeable than the
      // first: there is not even a question to compare an answer against.
      //
      // Deterministic backstop for both. The prompt directive below is
      // advisory; the model is under no obligation to honour it.
      //
      // Ordering is load-bearing: this runs BEFORE the ladder fold and the
      // topic_progress write, and both are gated on
      // `correctness !== undefined`, so a suppressed turn advances no counter
      // and performs no evidence write — one suppression, no side effects.
      //
      // NOT a substitute for signalVerification above: that layer FLAGS
      // (SUSPICIOUS withholds the verified counters) while the unverified
      // counters still drive the ladder. Measured on the 2026-08-17 turn:
      // `correctAtCheck 1` with `verifiedCorrectAtCheck 0`. Detection without
      // suppression does not hold the gate, which is why this exists.
      // A REQUEST IS NOT AN ANSWER. Synthetic-student after-run 2, 2026-09-24
      // (production TURN_EVENT, phys.mech.velocity): on "ok, next question
      // please" the model's own SIGNAL said correct, nothing suppressed it
      // (`gradeSource: none`, `signalSuppressedReason: null`), and the plain
      // practice counter carried the lesson PRACTICE -> TRANSFER below the
      // verified bar, where it could never certify. The MCQ grader already
      // refuses to grade a practice request (`&& !turnIntent.wantsPractice`);
      // the self-report path now agrees.
      if (teachingSignal && teachingSignal.correctness !== undefined && turnIntent.wantsPractice && !mcqGradeHoisted) {
        signalSuppressedReasonHoisted = 'practice-request-not-an-answer'
        console.log('[practice-request-not-an-answer]', { claimed: teachingSignal.correctness, learnerMessage: message.slice(0, 40) })
        teachingSignal = { ...teachingSignal, correctness: undefined }
      }
      if (teachingSignal && teachingSignal.correctness !== undefined) {
        try {
          const { shouldSuppressSignalCorrectness } = await import('@/lib/teaching/answerableTurn')
          const priorAsstForEvidence = learnSession.messages.find(
            (m: { role: string }) => m.role === MessageRole.ASSISTANT,
          )
          const priorContent = priorAsstForEvidence
            ? ((priorAsstForEvidence as { content?: string }).content ?? '')
            : ''
          const decision = shouldSuppressSignalCorrectness({
            priorAssistantText: priorContent,
            hasPendingStructuredMcq: Boolean(pendingMcqHoisted),
          })
          if (decision.suppress) {
            signalSuppressedReasonHoisted = decision.reason
            console.log(`[${decision.reason}]`, {
              claimed: teachingSignal.correctness,
              learnerMessage: message.slice(0, 40),
              signalVerificationStatus: resolvedSignalVerificationStatus,
            })
            // ONLY `correctness` is dropped. `confidence` / `confusion` /
            // `chosenPhrase` are the model's read of the learner's behaviour,
            // not a claim about an answer, and stay. Nothing is fabricated:
            // this records no correctness, never a wrong answer.
            teachingSignal = { ...teachingSignal, correctness: undefined }
          }
        } catch { /* non-fatal — fall through unchanged */ }
      }

      // Phase 2/5 capture: decompose a successful LLM generation into
      // whichever labelled sections and assessment items it actually
      // contains and persist each as a DRAFT for future reuse. Fire-and-
      // forget — never awaited, never blocks the turn.
      // A degraded turn is NOT a successful LLM generation. degradedTurn()
      // renders a content-free outage template (templateFallback.ts: "no
      // fabricated pedagogy"), and this capture path existed with no consumer
      // of `provider` at all, so those templates were decomposed and written
      // as DRAFT ExplanationAssets exactly like model output. Production holds
      // five such rows across five concepts and three languages — including
      // the English template stored as the RUSSIAN core_explanation for
      // chem.atomic.orbitals. They sit in the admin review queue, and
      // approving one makes it the single ACTIVE asset for its canonicalSlug,
      // after which findBestExplanation() serves that boilerplate to every
      // matching learner forever — turning a transient outage into permanent
      // repetition that no state-machine fix can reach.
      // Phase 2 adds a SECOND non-generated provider, and it lands in exactly
      // the trap described above: a gate turn has a memoryState by
      // construction, so without this the fixed six-word lead-in template
      // would be decomposed and written as a DRAFT core_explanation, and
      // approving one would make that template the ACTIVE asset served to
      // every matching learner forever. `provider === 'gate'` is server-
      // rendered text, not a generation, and there is nothing to capture.
      if (memoryState && !assembled && provider !== 'gate') {
        const { isDegradedProvider } = await import('@/lib/eos-runtime/degradedMode')
        if (!isDegradedProvider(provider)) {
          void trackWrite(ingestGeneratedLesson({
            conceptId: memoryState.conceptId,
            subjectSlug: memoryState.subjectSlug,
            language: memoryState.language,
            gradeBand: memoryState.gradeBand,
            rawContent: text,
            authorId: 'SYSTEM_AI',
            // The gate needs this to reject a captured personal address
            // exactly rather than by shape. Measured: an asset opening
            // "Mohammad Suaib, …" was captured, stored and served twice.
            learnerName: profile?.displayName ?? session.user.name ?? null,
          }))
        }
      }

      // Sprint BW: extract and strip VISUAL:<type> tag before persisting/returning.
      // The tag is additive — stripping it keeps stored messages clean.
      let responseVisual: string | null = null
      let cleanText = text
      // VISUAL:<type> extraction for SUBJECT_LIBRARY subjects — Sprint BW
      // parseVisualTag(). Additive; strips the tag from the persisted/
      // returned text either way.
      try {
        const { parseVisualTag } = await import('@/lib/school/visuals/detectVisual')
        const parsed = parseVisualTag(text)
        responseVisual = parsed.visual
        cleanText = parsed.cleanText
      } catch { /* non-fatal */ }
      // Visualization Registry Phase 2 — server-authoritative attachment:
      // an explicit learner diagram request with a known available visual
      // renders it REGARDLESS of whether the LLM emitted (or correctly
      // spelled) the VISUAL:<type> tag. The LLM's own tag is honored when
      // present (it may legitimately pick a more specific match); this
      // only fills the gap when the model described the diagram in prose
      // instead of rendering it — the exact failure mode this closes.
      // UI/UX P0: also force-render when the model's OWN text promises a
      // visual ("here's a visual example...") that never got attached —
      // see textPromisesUnfulfilledVisual()'s comment for why the prior
      // force-render trigger (student asked) missed this case entirely.
      {
        const { resolveResponseVisual, textPromisesUnfulfilledVisual, stripPhantomVisualClaims } = await import('@/lib/teaching/visualRegistry')
        // Typed Turn Contract Batch 5: reuses `resolvedAvailableVisual`/
        // `resolvedForceVisualRender`/`resolvedAllowedVisuals` — same values.
        const forceForPromise = !responseVisual && resolvedAvailableVisual !== null && textPromisesUnfulfilledVisual(cleanText)
        responseVisual = resolveResponseVisual(
          responseVisual as import('@/lib/school/visuals/visualTypes').VisualType | null,
          resolvedForceVisualRender || forceForPromise,
          resolvedAvailableVisual as import('@/lib/school/visuals/visualTypes').VisualType | null,
          resolvedAllowedVisuals as readonly import('@/lib/school/visuals/visualTypes').VisualType[] | null,
        )
        // GROUNDING CONTRACT, defense-in-depth (real-learner QA, 2026-09-21).
        // Everything above either attached a real visual or determined none
        // is coming this turn. If nothing is attached — neither this legacy
        // registry path NOR the V2 SceneSpec authority (`visualDecisionHoisted`
        // was set, if at all, back when resolveVisualForTurn ran) — the model
        // is not entitled to tell the learner a diagram/picture/figure is on
        // their screen. The VISUAL CONTRACT prompt block already instructs it
        // not to; this is the measured fact that the instruction alone is not
        // an invariant (see stripPhantomVisualClaims's own doc for the real
        // production transcripts this closes). Sentence-scoped, so an
        // otherwise-correct explanation is not discarded over one bad clause.
        // The V2 decision alone — the same fact the authority clamp enforces at
        // assembly. `responseVisual` here can still be the MODEL'S OWN
        // `VISUAL:` tag, which the clamp discards when the decision has no
        // figure; reading it let a model that claimed a figure switch off the
        // very strip that catches the claim.
        const anyVisualAttachedThisTurn = visualDecisionHoisted?.graphical === true
        if (!anyVisualAttachedThisTurn) {
          const beforeStrip = cleanText
          cleanText = stripPhantomVisualClaims(cleanText)
          if (cleanText !== beforeStrip) {
            console.warn('[visual-v2] stripped a phantom visual claim — no figure was attached this turn')
          }
        }
      }

      // Sprint W gap A: extract the [HINT] tag's text (if the model emitted
      // one) and strip it from the persisted/returned text. Enforced even
      // under a SUPPRESSED bias — if the model ignores the "do not use
      // [HINT]" instruction, the tag is still stripped from the visible text
      // but its content is discarded rather than surfaced, the same
      // defense-in-depth pattern as the SUPPRESS_OPTIONAL visual checks below.
      try {
        const { parseHintTag } = await import('@/lib/school/tutoring/hintTag')
        const parsedHint = parseHintTag(cleanText)
        cleanText = parsedHint.cleanText
        hintHoisted = resolvedHintBias === 'SUPPRESSED' ? null : parsedHint.hint
      } catch { /* non-fatal */ }

      // Beginner IPA/phonetic-notation safety net: buildTutorSystemPrompt's
      // NOTATION RULES block (gated on contentRegister above) is the primary
      // fix — this catches the rare case where the model ignores it anyway,
      // for beginners only. Intermediate/expert responses are left untouched
      // since IPA is allowed (optionally/fully) at those registers.
      //
      // EXCEPT where the notation IS the lesson. Pilot, 2026-09-24,
      // eng.phonics.blending-segmenting: "break it into its three sounds —
      // /d/ /ɒ/ /g/" reached the learner as "…three sounds —   ." — the strip
      // removed the only content of the sentence. Phonics and phonetics teach
      // exactly these symbols, so the beginner strip does not run on them.
      const notationIsTheLesson = /^eng\.(?:phonics|phonetics)\./.test(resolvedConceptId ?? '')
      if (contentRegister === 'beginner' && !notationIsTheLesson) {
        cleanText = stripIpaNotation(cleanText)
      }

      // Bug 4 — filler turn detection: a turn with no explanation, no question,
      // and no concrete content is a wasted turn. Replace it with a minimum
      // viable teaching move (one concrete check question) so the learner gets
      // something actionable. Runs on Library turns only (assembled turns are
      // human-curated and never filler).
      //
      // AND NOT WHEN THE TURN'S QUESTION LIVES IN A STRUCTURED CHANNEL.
      //
      // Measured in production twice, byte-identically, on `phys.meas.errors`:
      // the learner saw "Let me ask you something concrete about Measurement
      // Errors and Uncertainty: what's one thing you notice or find surprising
      // about what we just covered?" WHILE a tappable MCQ sat beside it asking
      // something completely different and concrete ("Can you eliminate all
      // error if you are extremely careful?"). Two questions, mismatched, one
      // of them generic.
      //
      // The two rules contradict each other. `buildMcqInstruction` tells the
      // model: "Write the question ONCE: put it in the tag, and do NOT also
      // re-type the question and its options in your visible message — the app
      // renders them as tappable buttons." A model that OBEYS that leaves a
      // short lead-in with no "?" in it — and the MCQ tag has already been
      // parsed and stripped by this point, so `detectFillerTurn` sees exactly
      // the shape it is built to catch and overwrites the turn.
      //
      // So compliance with the assessment contract was being punished, and the
      // better the model behaved the more often the learner got filler. The
      // turn is not content-free; its content is in `mcqHoisted`.
      // Root-cause fix (completion-lock investigation): production evidence
      // showed this swap firing on every message after lesson completion —
      // thermodynamics, radiation, periodic-table questions all got the
      // SAME static reflection text, because the model, still bound by the
      // (pre-override) completion block, produced terse filler regardless
      // of what was asked. resolvedLessonCompletionRespectsNewIntent means
      // the override addendum was injected and the model was told to
      // actually answer this specific request — never replace that answer
      // with the generic template.
      //
      // SECOND ROOT-CAUSE FIX ("got it" after completion, live-reproduced
      // 2026-08-22): see `shouldRepairFillerTurn`'s doc comment
      // (lessonCompletion.ts) for the full trace — extracted there as a
      // pure, testable predicate rather than left as an inline boolean.
      // PHASE 3: this predicate's three exclusions were the third independent
      // re-derivation of the same precedence order (see turnArbitration.ts).
      // They are kept — each was added after a live defect and each is still
      // true — and the verdict is now asked ALONGSIDE them, so a future
      // authority added to the ladder protects this site automatically instead
      // of waiting for a fourth production incident to add a fourth boolean.
      if (!assembled && !mcqHoisted
        // Typed Turn Contract Batch 6: reuses `resolvedTurnArbitration`.
        && (resolvedTurnArbitration ?? arbitrationUnavailable()).allows('FILLER_REPAIR')
        && (await import('@/lib/teaching/lessonCompletion')).shouldRepairFillerTurn({
        lessonCompleted: resolvedLessonCompleted,
        respectsNewIntent: resolvedLessonCompletionRespectsNewIntent,
        // A close is the third turn-shape that looks empty and is not — see
        // shouldRepairFillerTurn. Live: "I'm done for today." was honoured all
        // the way through forceClosing and the close directive, then overwritten
        // here with "Let me ask you something concrete…".
        closingTurn: resolvedSessionEpisode?.phase === 'CLOSING',
        // A recovery script is ordered to ask nothing, and is written in the
        // exact calming vocabulary the filler detector keys on. Without this,
        // a learner who said "I give up" could be answered with a quiz
        // question. See shouldRepairFillerTurn.
        recoveryTurn: resolvedRecoveryKey !== null,
      })) {
        try {
          const { detectFillerTurn, shouldApplyFillerRepair } = await import('@/lib/teaching/conversationState')
          // PHASE 5 (Case D): bound the repair — see shouldApplyFillerRepair's
          // doc comment (conversationState.ts) for why this cannot loop forever.
          const priorFillerStreak = resolvedConversationState?.fillerRepairStreak ?? 0
          const isFillerThisTurn = detectFillerTurn(cleanText)
          fillerDetectedHoisted = isFillerThisTurn
          if (isFillerThisTurn && shouldApplyFillerRepair(priorFillerStreak)) {
            const conceptHint = lessonCtx?.lessonTitle ? ` about ${lessonCtx.lessonTitle}` : ''
            cleanText = `Let me ask you something concrete${conceptHint}: what's one thing you notice or find surprising about what we just covered?`
          }
        } catch { /* non-fatal */ }
      }

      // D.28: strip markdown image links and raw image URLs the LLM may have
      // emitted — they render as broken images or expose internal URLs. The
      // VISUAL tag pipeline renders visuals; no other image mechanism is used.
      try {
        const { stripRawImageUrls } = await import('@/lib/teaching/visualIntelligence')
        cleanText = stripRawImageUrls(cleanText)
      } catch { /* non-fatal */ }

      // MATHS THE LEARNER CAN READ. Models write inline maths as `$…$`; the
      // renderer typesets `$$…$$` and `\(…\)` and deliberately ignores single
      // dollars because they collide with currency. So the two conventions
      // disagreed and the learner read the markup — measured on screen:
      // "$T = 2\pi\sqrt{\frac{L}{g}}$". This translates one convention into
      // the other so the EXISTING KaTeX path typesets it; nothing new renders
      // anything, and `$5` is left alone.
      //
      // Applied here so it covers every source of learner-visible text on this
      // route, including content served straight from Explanation Memory.
      try {
        const { normalizeMathDelimiters } = await import('@/lib/text/mathDelimiters')
        cleanText = normalizeMathDelimiters(cleanText)
      } catch { /* non-fatal — raw text is still better than no answer */ }

      // THE FIELD-LINE SIGN CONTRACT — the same guard the opening turn runs.
      //
      // L3 was MEASURED at lesson-init (1 inversion in 22 openings) and wired
      // there first, because that is where it was observed. This route was
      // sampled 8 times with a question aimed straight at the sign and
      // inverted 0 times — which at a ~4.5% base rate is "no evidence", not
      // "proven safe": 8 samples cannot distinguish 0% from 4.5%.
      //
      // What IS established is that this route generates the same class of
      // prose about the same concept. Measured in the same sampling run, real
      // production replies from here included "The arrows you see labeled
      // **Electric Field Lines (E)** are showing the direction of the electric
      // field **E**…" and "The field lines also show where the field starts
      // and ends…". A route that teaches field-line direction can get its sign
      // backwards exactly as the opening turn did.
      //
      // The SAME function, not a second implementation — one contract, one
      // definition, so the two paths cannot drift about what is true. It is
      // concept-scoped to phys.em.electric-field, idempotent, and a no-op for
      // every other lesson and for text it does not govern.
      try {
        const { repairFieldLineSign } = await import('@/lib/teaching/fieldLineSignGuard')
        const sign = repairFieldLineSign(cleanText, resolvedDecisionConceptId)
        if (sign.repaired.length > 0) {
          console.warn('[learn/chat] ' + JSON.stringify({
            event: 'field-line-sign-repaired',
            conceptId: resolvedDecisionConceptId,
            repaired: sign.repaired,
          }))
          cleanText = sign.text
        }
      } catch { /* non-fatal — a repair must never break a turn */ }

      // A TRUNCATED, NEVER-ANSWERABLE LETTERED OPTION MUST NOT REACH THE
      // LEARNER. Real-student report, Chemistry Lesson 2 (States of Matter):
      // a correct-answer confirmation was immediately followed by a single,
      // un-continued "A) <option text>" fragment — the model free-associating
      // a new, unauthorized multiple-choice item that never continued past
      // its first option. `hasProseMultipleChoice`'s existing policy
      // deliberately leaves a COMPLETE 2-4-option prose MCQ visible (see
      // proseMcqGuard.ts's header); a single dangling option is never a real
      // question and is stripped outright. See stripDanglingLeadingOption's
      // own doc comment for the full root-cause trace.
      try {
        const { stripDanglingLeadingOption } = await import('@/lib/teaching/proseMcqGuard')
        const stripped = stripDanglingLeadingOption(cleanText)
        if (stripped !== cleanText) {
          console.warn('[learn/chat] ' + JSON.stringify({
            event: 'dangling-mcq-option-stripped',
            conceptId: resolvedDecisionConceptId,
          }))
          cleanText = stripped
        }
      } catch { /* non-fatal — a repair must never break a turn */ }

      // A TEACHING TURN CANNOT TEACH THE EMISSION THEORY OF VISION.
      //
      // Sibling of the field-line repair above, ported to this route for the
      // same reason it was: a repair added to one endpoint does not reach the
      // other. The defect was captured on the OPENING turn (lesson-init, 2 of 2
      // openings of phys.opt.reflection), but the mirror-and-your-face anchor
      // recurs whenever the tutor re-explains, so the claim is reachable here
      // too. Concept-scoped to phys.opt.reflection, idempotent, and a no-op for
      // every other lesson and for text it does not govern.
      try {
        const { repairVisionDirection } = await import('@/lib/teaching/visionDirectionGuard')
        const vision = repairVisionDirection(cleanText, resolvedDecisionConceptId)
        if (vision.repaired.length > 0) {
          console.warn('[learn/chat] ' + JSON.stringify({
            event: 'vision-direction-repaired',
            conceptId: resolvedDecisionConceptId,
            repaired: vision.repaired,
          }))
          cleanText = vision.text
        }
      } catch { /* non-fatal — a repair must never break a turn */ }

      // DETERMINISTIC PHYSICS VERIFIER — SHADOW ONLY (Batch 3).
      //
      // Design: DETERMINISTIC_PHYSICS_VERIFIER_DESIGN.md §5.6/§6 row 3.
      // Same family as the two repairs immediately above (runs after both,
      // so it reads the text the learner will actually see), and — per
      // §5.6's own explicit ordering reasoning — before vAffirm below, so a
      // future regeneration there sees already-repaired text once Batch 5
      // wires a repair here. This batch computes and logs only: it never
      // repairs the sentence, never rejects the turn, never changes
      // `cleanText`. Only `phys.mech.*` concepts are bound
      // (dimensionBindings.ts, Batch 2) — every other concept's `binding`
      // is `undefined`, which `dimensionalViolation` treats as a total
      // no-op (Gate B's own first check).
      try {
        const { CONCEPT_DIMENSION_BINDINGS } = await import('@/lib/teaching/physics/dimensionBindings')
        const { diagnosePhysicsDim } = await import('@/lib/teaching/physics/dimensionalVerifier')
        const { buildPhysicsDimEvent, recordPhysicsDimEvent } = await import('@/lib/teaching/physicsDimTelemetry')
        const physicsDimBinding = resolvedDecisionConceptId
          ? CONCEPT_DIMENSION_BINDINGS[resolvedDecisionConceptId] ?? null
          : null
        const physicsDimDiagnosis = diagnosePhysicsDim(cleanText, physicsDimBinding)
        recordPhysicsDimEvent(buildPhysicsDimEvent({
          diagnosis: physicsDimDiagnosis,
          sessionId: learnSession.id,
          route: 'chat',
          subject: subjectCode,
          conceptId: resolvedDecisionConceptId,
          hasBinding: physicsDimBinding !== null,
          turnReceivedAt,
        }))
      } catch { /* observability never breaks a turn */ }

      // AN UNAUTHORED KEY MUST NOT BE CELEBRATED OR CORRECTED WITH FULL
      // CONFIDENCE — REAL-ACCOUNT FINDING, 2026-09-14.
      //
      // Both `confirmCorrectAnswer` (below) and `stateCorrectionForWrongAnswer`
      // (ENG-D11, a few screens down) document themselves as firing "only on a
      // server grade against an AUTHORED, human-reviewed key" — but neither call
      // site actually enforced that: both passed `mcqGradeHoisted?.correct`
      // directly, which is `true`/`false` whenever ANY probe was graded,
      // authored or model-invented. `unauthoredKeyGradeHoisted` (set above, ~6430)
      // is exactly the flag that already exists to know the difference — it is
      // what drives `unverifiedReason: 'invented-key'` in the mastery payload —
      // and nothing downstream of it consulted it.
      //
      // Reproduced live driving this account through phys.meas.units: the model
      // asked its own unkeyed question, self-graded the answer, and the reply
      // opened "🎉 Great job!" while the payload simultaneously carried
      // `unverifiedReason: invented-key`, `completionSuppressed: true` — the
      // learner is told they got it right; the system cannot confirm that. The
      // sibling risk is worse: `phys.mech.friction`'s own documented incident
      // (inventedProbeGuard.ts) shows a model-invented key can be
      // mathematically WRONG, in which case `stateCorrectionForWrongAnswer`
      // would confidently tell a CORRECT learner "Not quite — the answer is:
      // <the model's own wrong answer>", stated as fact.
      //
      // This does not attempt to determine whether the invented key is
      // actually right (that needs solving the underlying problem, explicitly
      // out of scope — see wrongAnswerCorrection.ts's own "what this does not
      // fix"). It only stops the reply from asserting a certainty the system
      // itself has already flagged as unverifiable: `correctForConfirmation`
      // (Typed Turn Contract Batch 3, declared above as `gradeForVerdict?.correct
      // ?? null`) is `null` (a no-op input to both enforcers, per their own
      // "correct !== true"/"correct !== false" early returns) whenever the key
      // was unauthored, so NEITHER enforcer can inject new confident text.
      //
      // The model's own SPONTANEOUS celebratory claim (the "🎉 Great job!"
      // case — never server-injected, so gating the enforcers above cannot
      // touch it) is stripped the same way `stripLeadingFalseConfirmation`
      // already strips one elsewhere in this file: opening sentence only, per
      // its own header's reasoning, so ordinary teaching prose mentioning
      // "correct"/"exactly" mid-reply is never touched.
      //
      // `resolvedGrade !== null && !certifies(resolvedGrade)` — provably
      // equivalent to `unauthoredKeyGradeHoisted` (a grade exists, and its key
      // was not authored); see the commit message for the case-by-case proof.
      if (resolvedGrade !== null && !certifies(resolvedGrade)) {
        try {
          const { stripLeadingFalseConfirmation } = await import('@/lib/teaching/answerConfirmation')
          const deClaimed = stripLeadingFalseConfirmation(cleanText)
          if (deClaimed !== cleanText) {
            console.log('[unauthored-key-confirmation-stripped] the model\'s own opening claim was removed — the grade came from an invented key')
            cleanText = deClaimed
          }
        } catch { /* non-fatal — a repair must never break a turn */ }
      }
      // CHEM-075 (2026-10-05): nothing was graded and the learner answered
      // nothing — "ok", "give me example" — yet replies opened "That's
      // correct—…", "That calculation is spot-on", "Great, you've followed the
      // calculations so far". Same opening-sentence strip. A typed "yes"/"no"
      // can be a real answer to the model's own question, so it is left alone.
      if (resolvedGrade === null && !/^\s*(?:yes|yeah|yep|no|nope)\b/i.test(learnerAuthoredMessage)) {
        try {
          const { isBareAcknowledgement } = await import('@/lib/teaching/masteryGate')
          const { readsAsRequestToTutor } = await import('@/lib/teaching/mcq')
          if (isBareAcknowledgement(learnerAuthoredMessage) || readsAsRequestToTutor(learnerAuthoredMessage)) {
            const { stripLeadingFalseConfirmation } = await import('@/lib/teaching/answerConfirmation')
            const deClaimed = stripLeadingFalseConfirmation(cleanText)
            if (deClaimed !== cleanText && deClaimed.trim()) {
              console.log('[non-answer-praise-stripped] opening praise removed — the learner gave no answer this turn')
              cleanText = deClaimed
            }
          }
        } catch { /* non-fatal — a repair must never break a turn */ }
      }

      // CRITERION 5 — A CORRECT ANSWER IS TOLD IT WAS CORRECT.
      //
      // Measured 2026-08-30 by rubricScore.ts: only 39% of server-graded-correct
      // answers in physics (57% in chemistry) were met with any acknowledgement
      // that they were right. The gate is >= 90%. In phys.wave.spring-mass three
      // consecutive correct answers drew "That's right.", then a bare "Here is a
      // question to check your understanding:", then an offer of remediation.
      //
      // This states a fact the SERVER already established: it fires only on
      // `mcqGradeHoisted.correct === true`, which is gradeMcqAnswer's comparison
      // against an authored, human-reviewed key — not the model's self-report.
      // On a wrong answer, on an ungraded turn, or on a reply that already
      // confirms, it does nothing. See answerConfirmation.ts. `correctForConfirmation`
      // (immediately above) is what actually enforces "authored key" now — see
      // that comment for why the two used to disagree.
      //
      // Placed after the other repairs so it decorates the text that actually
      // ships, and before the verifier so the verifier sees the final reply.
      try {
        const { confirmCorrectAnswer, statesCorrect } = await import('@/lib/teaching/answerConfirmation')
        const confirmed = confirmCorrectAnswer({
          text: cleanText,
          correct: correctForConfirmation,
          priorConfirmations: resolvedPriorConfirmations,
          learnerAnswer: message,
        })
        cleanText = confirmed.text
        // PCD-029 — telemetry only, no behavior change. The 65% figure this
        // criterion was last measured at (2026-08-30) became stale the moment
        // `mcqForClient` stopped sending `correctIndex` to the client (the
        // transcript scorer's OWN denominator broke), and a clean live
        // re-measurement was never completed. This is the enforcer's own
        // denominator, read directly rather than reconstructed from a
        // replayed transcript: fires only on the precondition
        // `confirmCorrectAnswer` itself gates on (`correct === true`).
        // `confirmed` is true when either the model already said so or the
        // enforcer had to add it — the completion-turn override (route.ts's
        // `buildLessonCloseText` replacement, later in the pipeline) is a
        // separate, already-understood confound and is deliberately not
        // represented here.
        //
        // Reads `correctForConfirmation`, not `mcqGradeHoisted?.correct`, since
        // 2026-09-14: an unauthored-key turn is now DELIBERATELY withheld (see
        // the comment above this block), not missed, and counting it against
        // this metric would make a correct decision look like the defect the
        // metric exists to catch.
        if (correctForConfirmation === true) {
          console.log('[c5] ' + JSON.stringify({
            event: 'servedGradedCorrect',
            confirmed: confirmed.added || statesCorrect(confirmed.text),
          }))
        }
      } catch { /* non-fatal — the teaching is still better than no answer */ }

      // ENG-D11 — THE OTHER VERDICT. `confirmCorrectAnswer` immediately above
      // guarantees a confirmation on a server-graded-CORRECT answer; nothing
      // guaranteed anything on a server-graded-WRONG one, and it returns the
      // reply untouched for `correct !== true`. Five confirmed production
      // instances of a learner answering wrong and being handed the next
      // question, a restatement of their own choice as a query, or (twice, on
      // the degraded-provider path) generic filler — never the verdict, never
      // the answer.
      //
      // Same authority as its sibling and no more: it fires only on
      // `correctForConfirmation === false` — gradeMcqAnswer's verdict, EXCEPT
      // when the key was unauthored, in which case it is `null` (see the
      // comment above `confirmCorrectAnswer`, ~6788) — and states
      // `options[correctIndex]` off that same probe. `pendingMcqHoisted` is the
      // probe that was actually graded (assigned once, never reassigned), so
      // the key it reads is the key the grade used.
      //
      // Reads `correctForConfirmation`, not `mcqGradeHoisted?.correct`, as of
      // 2026-09-14: this function's own header claims it fires only against "an
      // authored, human-reviewed key" — that was never actually enforced here,
      // so a model-invented (and possibly wrong) key could have this function
      // confidently STATE its own wrong answer as fact ("Not quite — the answer
      // is: <the model's own error>") to a learner who was right. See the
      // comment above `confirmCorrectAnswer` for the full reasoning.
      //
      // Placed here so it decorates the text that ships, including the degraded
      // template (set far earlier, ~5551) — which is precisely where two of the
      // five instances were observed. See wrongAnswerCorrection.ts.
      try {
        const { stateCorrectionForWrongAnswer } = await import('@/lib/teaching/wrongAnswerCorrection')
        const corrected = stateCorrectionForWrongAnswer({
          text: cleanText,
          correct: correctForConfirmation,
          probe: pendingMcqHoisted,
        })
        if (corrected.added) {
          console.log('[eng-d11] ' + JSON.stringify({ event: 'wrongAnswerCorrected', reason: corrected.reason }))
        }
        cleanText = corrected.text
      } catch { /* non-fatal — the teaching is still better than no answer */ }

      // A CEILING ON "I DON'T KNOW". Owner-reported from a live second-law
      // lesson: four don't-knows in a row, and the tutor asked a question after
      // three of them. Every piece of the intended behaviour already existed and
      // fired — the detector matched all four utterances, sessionFailureCount
      // incremented, and the RECOVERY block said in capitals "Stop ALL questions
      // this turn". The model asked anyway. Same class as the figure reference,
      // the ungradeable gate question and the repeated explanation: it holds only
      // once it is an invariant. See dontKnowCeiling.ts.
      //
      // Runs AFTER the confirmation repair so a graded-correct turn is unaffected
      // (a correct answer is not a don't-know), and before the verifier so the
      // verifier sees the final text.
      try {
        const { applyDontKnowCeiling } = await import('@/lib/teaching/dontKnowCeiling')
        const ceiling = applyDontKnowCeiling({
          text: cleanText,
          recoveryKey: resolvedRecoveryKey,
          consecutiveDontKnows: resolvedConsecutiveDontKnows,
          pendingMcq: pendingMcqHoisted,
        })
        if (ceiling.withheld) {
          // `before`/`after` let a cut that leaves only a lead-in ("I hear you…
          // let's take a tiny step together.", synthetic readiness run 3,
          // 2026-09-25) be diagnosed from the log. Model text only, never the
          // learner's; `[verifier-log]` already logs model drafts the same way.
          console.log('[dont-know-ceiling] ' + JSON.stringify({
            reason: ceiling.reason, run: resolvedConsecutiveDontKnows,
            beforeChars: cleanText.length, afterChars: ceiling.text.length,
            before: cleanText.slice(0, 600),
          }))
        }
        cleanText = ceiling.text
      } catch { /* non-fatal — a repair must never break a turn */ }

      // K6 — EOS Runtime integration: run the K5 Output Verifier on the
      // cleaned text. Off by default; behind ENABLE_OUTPUT_VERIFIER (or the
      // master ENABLE_EOS_RUNTIME). Failures follow the RS §9.3 protocol:
      // one constrained rerender using routeAI with the SAME plan +
      // violations appendix, then a deterministic template if still failing.
      // Fires only for Library turns (K6 scope: School Mode untouched); a
      // memory-served (assembled) turn is skipped since it's already
      // human-curated.
      // K7 — Frustration machine (RS §4.14): step the persisted state with
      // THIS turn's evidence (the SIGNAL correctness parsed above, the
      // recovery-guard verdict). UNCONDITIONAL — the fast affect variable
      // must accumulate whether or not any consumer is enabled, or the state
      // would be stale on the day a consumer turns on. Consumer today: the
      // verifier's affect band (the pre-K7 floor in buildVerifierContext
      // remains only as the no-machine-state fallback).
      try {
        const { readFrustration, stepFrustration, affectBandOf } = await import('@/lib/kernel/frustration')
        const frustrationEvidence = {
          failed: teachingSignal ? teachingSignal.correctness === false : null,
          recoveryFired: resolvedRecoveryKey !== null,
          succeeded: teachingSignal?.correctness === true,
        }
        frustrationAfterTurnHoisted = stepFrustration(
          readFrustration(snapshot?.frustration), frustrationEvidence,
        )
        frustrationBandHoisted = affectBandOf(frustrationAfterTurnHoisted.state)
        snapshotRederivers.push((fresh) => ({
          frustration: stepFrustration(readFrustration(fresh.frustration), frustrationEvidence),
        }))
      } catch { /* affect estimation never takes a turn down */ }

      let eosVerifierEvents: import('@/lib/kernel/verifier').OutputEvent[] = []
      let eosVerifierMetricsHoisted:
        import('@/lib/kernel/verifier').VerifierMetrics | null = null
      let eosVerifierTagsHoisted: string[] = []
      let eosVerifierUsedTemplate = false
      let eosVerifierAttempts: 1 | 2 = 1
      // FACTUAL CONTENT INTEGRITY — set by the V-CHALLENGE block below when
      // an active claim challenge got no acknowledging reply in the FINAL
      // served text. Read by the mastery fold near the end of this turn
      // (advanceConversationState's `teachingClaimUnresolved` evidence).
      let teachingIntegrityFellThroughHoisted = false
      // ONE provider call for every check pass (factCheckPass.ts): the dispute check below and the pass on the finished reply.
      const askChecker = async (system: string, user: string): Promise<string | null> => {
        llmCallCount++ // instrumentation only (check pass)
        const routedFc = await routeAI([{ role: 'user', content: user }], system, country, 2048, teachingLang,
          { userId, subject: learnSession.subject.slug }, groqModelOverride, undefined, forceProvider)
        return routedFc.text ?? null
      }
      /** The reply text the dispute check already went over, so the same words are not checked twice. */
      let disputeCheckedText: string | null = null
      // Un-swallowable probe. The guard produced NO log at all on an audit turn
      // while logging normally on another learner's turns in the same
      // deployment, which leaves two candidates that the existing logging
      // cannot separate: `assembled` was truthy so the whole block was skipped,
      // or something threw before the first log and the surrounding catch ate
      // it. This line sits OUTSIDE both the condition and the try, so it prints
      // either way.
      // ── WHY THIS IS `servedFromMemory` AND NOT `assembled` ────────────────
      //
      // This block gated on `!assembled`, on the reasonable-sounding premise
      // that an assembled turn is human-curated content and needs no output
      // verification. The premise is false: `assembled` only means a lesson was
      // ASSEMBLED, not that it was SERVED. The serve site (see `text =
      // assembled.text` above) additionally requires `serveFromMemory`, which
      // the Brain can and does refuse — it escalates to the LLM while
      // `assembled` stays non-null.
      //
      // Measured on a real audit turn:
      //   [affirm-guard-entry] { assembled: true }
      //   provider=gemini  explanationMemoryServes=0  memoryServingMode=null
      //   fallback_reason="Brain decision"
      // The LLM wrote the answer and the ENTIRE output verifier — the K5 gate
      // and the affirmation safety floor — was skipped, because a lesson had
      // merely been assembled. That is how "Claude, exactly right!" reached a
      // learner on a proposal turn with no distinguishing move.
      //
      // The trap is worse than one turn: assembly succeeds more often as the
      // moat grows, so **the better the asset library gets, the more turns lose
      // output verification.** A safety layer that decays as the product
      // improves is the wrong shape.
      //
      // Now it skips verification only when the served text genuinely IS the
      // curated asset — the same condition the serve site uses.
      const servedFromMemory = !serveLessonComplete && assembled !== null && serveFromMemory
      // Phase 2: a server-rendered gate lead-in is in the SAME class as a
      // curated asset — it is not model output, so there is nothing for an
      // output verifier to catch. Running it anyway would be worse than
      // pointless: the verifier's remedy is `rerender`, which calls a provider,
      // so verifying server-authored text would spend the very call this path
      // exists to save AND could replace the authored framing with generated
      // text. Same condition as the serve site, exactly as `servedFromMemory`
      // above mirrors its own.
      const servedByGateRenderer = provider === 'gate'
      // MEASURED DEFECT (production, 2026-08-17): four turns recorded
      // `provider='memory'` with `llmCallCount=1`, ALL of them
      // `dispatchExecutor='LESSON_COMPLETE'`. `servedFromMemory` above begins
      // `!serveLessonComplete && …`, so a completed-lesson turn is FALSE for it
      // and therefore ran the output verifier — whose remedy is `rerender`,
      // which calls a provider. The server-authored close text from
      // `buildLessonCloseText` was replaced by model prose, and because the
      // serve branch had already set `provider='memory'` the learner was shown
      // the Brain badge on an LLM-written turn.
      //
      // A completed-lesson answer is built from persisted attempt evidence by
      // a pure function. It is server-authored in exactly the sense the memory
      // and gate paths are, so it belongs in the same exclusion: there is
      // nothing for an output verifier to catch, and verifying it can only
      // spend a call and overwrite the deterministic close.
      const servedByLessonComplete = serveLessonComplete
      const servedDeterministically =
        servedFromMemory || servedByGateRenderer || servedByLessonComplete
      console.log('[affirm-guard-entry]', {
        assembled: assembled !== null,
        servedFromMemory,
        servedByGateRenderer,
        servedByLessonComplete,
        willVerify: !servedDeterministically,
      })
      if (!servedDeterministically) {
        try {
          const { readEosFlags, buildVerifierContext, verifierGate } = await import('@/lib/eos-runtime')
          const eosFlags = readEosFlags()
          // ── SAFETY FLOOR: V-AFFIRM RUNS WHETHER OR NOT EOS IS ENABLED ─────
          //
          // The full verifier is flag-gated (VERIFIER_MODE / ENABLE_EOS_RUNTIME)
          // and those flags are unset in production, which meant the ONE rule
          // that stops the tutor confirming a learner's misconception could
          // never fire for a real learner. Measured on `phys.meas.units`:
          //
          //   learner "is a unit just the name of the thing youre counting"
          //   tutor   "That is correct—…"                    <- served
          //
          // Confirming a false claim is a teaching-safety failure, not a style
          // preference, so it does not belong behind an optional flag.
          //
          // HOW, without forking the architecture: the SAME gate, the SAME
          // rerender closure and the SAME template fallback run — only the
          // CONTEXT differs. A deliberately permissive context is built so
          // that every other REJECT rule is structurally unable to fire
          // (budgets far above any real draft, all vocabulary and formula
          // locks open, no capability bans, calm affect, no assessment or
          // completion authorization in play). What remains is V-AFFIRM,
          // whose trigger is the learner's own words and the draft's opening,
          // neither of which this context can suppress.
          //
          // So a learner gets the safety floor always, and enabling the flag
          // still upgrades them to the full rule set with no duplicated work.
            // THE SAFETY FLOOR — UNCONDITIONAL, ahead of the flagged gate.
            //
            // This began life inside the `else`, so it ran only when the full
            // verifier was disabled. Measured in production: a turn that
            // vAffirm rejects deterministically ("Spot on" answering a
            // proposal, no distinguishing move) was served to the learner
            // unchanged. The full gate was running instead — in a mode that
            // logs without replacing — and the floor never executed.
            //
            // A safety rule whose execution depends on which mode another
            // subsystem happens to be in is not a floor. It runs first, always,
            // and the full gate then runs on whatever survives.
            //
            // Reusing `verifierGate` with a deliberately permissive context was
            // tried first and abandoned on inspection: `maxQuestions` is typed
            // `0 | 1`, and V-Q2 rejects any TEACH/SHOW/RECOVER/CLOSE draft that
            // ends in a question — which is most good teaching turns. A
            // "permissive" context is not actually reachable, so that route
            // would have regenerated ordinary turns for reasons unrelated to
            // safety and charged a model call for each.
            //
            // Running the single rule directly has no such side effects: a turn
            // is touched ONLY when the learner floated a definition and the
            // draft opened by agreeing with it.
            const { vAffirm } = await import('@/lib/kernel/verifier/rules')
            // The concept this turn taught — the excursion's target when one is
            // open, else the lesson's. Used only to retrieve the authored
            // correction below.
            // `resolvedConceptId` is included and ordered LAST-but-real:
            // measured in production, a fresh session's opening turns have no
            // snapshot concept and no library node yet, so the lookup returned
            // null and the learner got the GENERIC template instead of the
            // curriculum's definition — the exact outcome this fallback was
            // written to replace. The route logs `resolvedConceptId=
            // phys.meas.units` on those very turns, so it is the value that
            // was available all along.
            const teachingConceptIdForRepair =
              resolvedExcursionDecision?.targetConceptId
              ?? resolvedLibraryConceptNodeId
              ?? snapshotCurrentConceptId
              ?? resolvedConceptId
              ?? null
            // The concept's authored misconceptions, so the rule can tell a
            // learner who is WRONG from one who is RIGHT. Titles + symptom
            // phrases from BOTH registers; failure here degrades to the
            // conservative behaviour rather than taking the turn down.
            // One entry per line: V-AFFIRM's belief check matches a learner's
            // "I think…" against ONE authored misconception at a time.
            let knownMisconceptionText = ''
            try {
              const { loadBlueprintContent, loadEBConceptContext } =
                await import('@/lib/curriculum/blueprintLoader')
              const cid = teachingConceptIdForRepair
              if (cid) {
                const bp = loadBlueprintContent(cid)
                if (bp.found) {
                  for (const mc of bp.content.misconceptions) {
                    knownMisconceptionText += `\n${mc.title} ${mc.characteristicPhrase ?? ''}`
                  }
                }
                const eb = loadEBConceptContext(cid)
                if (eb.found) {
                  for (const mc of eb.context.ebMisconceptions) {
                    knownMisconceptionText += `\n${mc.title} ${mc.symptom ?? ''}`
                  }
                  // PHASE 7K TRACK E. An anti-analogy IS a misconception the
                  // concept's author anticipated — it names the wrong idea a
                  // taught analogy invites ("do NOT describe VSEPR as
                  // 'electrons choose their positions'"). It was already
                  // authored, and already loaded by this very call, and the
                  // guard simply never read it. Feeding it here widens the
                  // guard using existing content, with no new architecture and
                  // no curriculum change.
                  //
                  // HONEST LIMIT, measured: this does NOT close the reported
                  // Bohr failure. chem.atomic.bohr-model has 544 chars of
                  // misconception register — the LARGEST of the four concepts
                  // audited — and ZERO anti-analogies, so the planetary
                  // over-extension the tutor affirmed is absent from both
                  // sources. That is a CONTENT gap in protected curriculum,
                  // reported rather than silently authored here.
                  for (const anti of eb.context.antiAnalogies) {
                    knownMisconceptionText += `\n${anti}`
                  }
                }
              }
            } catch { /* conservative default */ }

            const affirmCtx = { learnerText: message, knownMisconceptionText } as unknown as
              import('@/lib/kernel/verifier').VerifierContext
            // REAL-LEARNER BASELINE 2026-10-01 (C2, chem.equil.le-chatelier, log
            // 18:47:03): the learner TAPPED the correct authored option ("Four on
            // the left and two on the right, so it shifts to the right"), the
            // server graded it correct against the authored key, and this rule
            // still rejected the model's "That's correct" — the option text reads
            // as a proposal and shares words with the authored misconceptions.
            // The learner got "Let's check that one carefully rather than me just
            // agreeing", and the next reply told them the right answer was wrong.
            // The rule guesses whether a learner is wrong; when the authored key
            // has already said they are right, there is nothing to guess.
            const gradedCorrectByAuthoredKey = gradeForVerdict?.correct === true
            const firstViolation = gradedCorrectByAuthoredKey ? null : vAffirm(cleanText, affirmCtx)
            // The gate PASSES offline for this exact learner/concept pair, so a
            // production REJECT means the rule saw no misconception knowledge
            // and fell back to its conservative branch. Log the one value that
            // separates "knowledge missing" from "knowledge matched".
            console.log('[affirm-guard-known]', {
              conceptId: teachingConceptIdForRepair,
              knownChars: knownMisconceptionText.trim().length,
            })
            // Which branch ran, and did the rule even consider this turn?
            // Added after a production turn that SHOULD have tripped the guard
            // produced no log line at all, leaving three untestable
            // explanations. One line, no behaviour change — a safety rule whose
            // silence is ambiguous is not a safety rule you can trust.
            console.log('[affirm-guard-scope]', {
              branch: 'unconditional',
              considered: !gradedCorrectByAuthoredKey,
              violated: firstViolation !== null,
              ...(gradedCorrectByAuthoredKey ? { skipped: 'graded-correct-by-authored-key' } : {}),
            })
            if (firstViolation) {
              // One regeneration, carrying the violation as instruction — the
              // same appendix shape the full loop uses.
              // THE REPAIR CARRIES THE AUTHORED CORRECTION, NOT JUST A BAN.
              //
              // First measured attempt used a prohibition alone and the retry
              // ALSO affirmed, so the guard fell closed to a template — safe,
              // but the learner got no teaching. The reason is visible once
              // stated: "a unit is the name of the thing you're counting" is
              // not obviously false in everyday language, so telling the model
              // "don't agree" leaves it with nothing to say instead.
              //
              // So the repair hands it the curriculum's OWN correction — the
              // concept spine definition and any authored misconception repair
              // for this concept. Retrieval, not invention: the same Blueprint
              // and Educational Brain material the prompt already uses.
              let authored = ''
              try {
                const { loadBlueprintContent, loadEBConceptContext } =
                  await import('@/lib/curriculum/blueprintLoader')
                const cid = teachingConceptIdForRepair
                if (cid) {
                  const bp = loadBlueprintContent(cid)
                  if (bp.found && bp.content.conceptSpine?.definition) {
                    authored += `\nThe curriculum defines this concept as: ${bp.content.conceptSpine.definition}`
                  }
                  const eb = loadEBConceptContext(cid)
                  if (eb.found && eb.context.ebMisconceptions.length > 0) {
                    // THE MATCHING misconception, not simply the first. A
                    // concept carries several; handing over an unrelated one
                    // gives the model authored text about the wrong error.
                    // Scored on vocabulary shared with what the learner just
                    // said — their words against the authored symptom phrases,
                    // which is exactly what those phrases are recorded for.
                    const { contentWords } = await import('@/lib/teaching/visual/visualEngine')
                    const learnerWords = contentWords(message)
                    const score = (text: string) => {
                      let n = 0
                      for (const w of contentWords(text)) if (learnerWords.has(w)) n++
                      return n
                    }
                    const ranked = [...eb.context.ebMisconceptions]
                      .map((m) => ({ m, s: score(`${m.title} ${m.symptom ?? ''}`) }))
                      .sort((a, b) => b.s - a.s)
                    // Fall back to the first only when nothing overlaps at all,
                    // which is still better than no authored material.
                    const m = ranked[0].s > 0 ? ranked[0].m : eb.context.ebMisconceptions[0]
                    authored += `\nA known misconception here is "${m.title}".`
                    if (m.symptom) authored += ` Learners holding it say things like: ${m.symptom}`
                    if (m.correction) authored += ` The authored repair: ${m.correction}`
                  }
                }
              } catch { /* the repair still runs without authored material */ }

              const appendix =
                '\n\nOUTPUT REJECTED (server-side check). The learner PROPOSED a ' +
                'definition and your reply opened by agreeing with it ' +
                `("${firstViolation.matched ?? ''}"). Do NOT open with agreement. ` +
                'State the correct idea yourself in plain words, name explicitly ' +
                'how it differs from what they said, and only then build on it. ' +
                'If part of what they said was right, say which part and which ' +
                'part was not.' + authored +
                '\nAnswer in easy beginner language: short sentences, everyday ' +
                'words, one idea at a time, and explain any technical word you ' +
                'use. End with one short question that makes them USE the idea. ' +
                'Re-answer their question now.'
              let repaired = cleanText
              try {
                llmCallCount++ // instrumentation only (definition-agreement repair)
                const routed = await routeAI(
                  [...historyMessages, { role: 'user', content: message }],
                  systemPrompt + appendix + resolvedOutputLanguageBlock,
                  country, 2048, teachingLang,
                  { userId, subject: learnSession.subject.slug },
                  groqModelOverride,
                  undefined,
                  forceProvider,
                )
                repaired = routed.text
                if (contentRegister === 'beginner') repaired = stripIpaNotation(repaired)
              } catch (regenErr) {
                console.warn('[affirm-guard] regeneration failed:', regenErr)
              }
              // FAIL CLOSED. If the retry still opens by agreeing, the draft is
              // not served: a deterministic template replaces it. Serving the
              // second draft "because it is probably better" is exactly the
              // trade this guard exists to refuse — a confirmed misconception
              // is worse than a plain, safe turn.
              const stillViolating = vAffirm(repaired, affirmCtx) !== null
              if (stillViolating) {
                // FAIL CLOSED, BUT STILL TEACH.
                //
                // The generic template ("Let's take one small step together…")
                // is safe and says nothing, and it was what a real learner got
                // when both attempts affirmed. Safety without teaching is half
                // a fix: the learner asked a real question and received filler.
                //
                // So the last resort is built from the curriculum's OWN words —
                // the concept-spine definition already retrieved above — wrapped
                // in an explicit refusal to agree. Deterministic, correct by
                // construction (it asserts only what the curriculum asserts),
                // and it carries the distinction the drafts kept missing.
                // WHAT IS SPOKEN HERE IS NOT WHAT IS PROMPTED.
                //
                // The blueprint spine is written for an AUTHOR. Its best case
                // is a real definition; its ordinary case is a mastery rubric
                // ("[Boundary statement] A student who achieves mastery
                // demonstrates: 1. Assigns the dimensional formula…"), and its
                // worst case — measured on a real learner — was an unfenced
                // `concept_id: … bloom: … mastery_threshold: …` profile block
                // read out verbatim. The loader now refuses the metadata case
                // outright; the rubric case is still wrong to SAY.
                //
                // The Knowledge Graph description is the one place the
                // curriculum states a concept in a single learner-facing
                // sentence, for all 1,775 concepts. It leads; the spine backs
                // it up; anything that does not read as prose is refused and
                // the generic template takes over.
                const readsAsProse = (t: string): boolean => {
                  const s = t.trim()
                  if (s.length < 25 || s.length > 400) return false
                  if (/^[[(]/.test(s)) return false          // "[Boundary statement] …"
                  if (/^\s*\d+[.)]\s/.test(s)) return false  // a numbered rubric item
                  // A syllabus outline is not a sentence — see
                  // remediationOutputContract.ts's buildRemediationFallbackText
                  // for the measured incident and corpus-wide count (485 of
                  // 1,775 KG descriptions share this semicolon-joined shape).
                  if ((s.match(/;/g)?.length ?? 0) >= 2) return false
                  return true
                }
                let spine: string | null = null
                const cid = teachingConceptIdForRepair
                try {
                  if (cid) {
                    const { getKGNode } = await import('@/lib/curriculum/knowledgeGraph')
                    const desc = getKGNode(cid)?.description?.trim()
                    if (desc && readsAsProse(desc)) spine = desc
                  }
                } catch { /* fall through to the blueprint */ }
                try {
                  const { loadBlueprintContent, looksLikeMetadata } =
                    await import('@/lib/curriculum/blueprintLoader')
                  if (!spine && cid) {
                    const bp = loadBlueprintContent(cid)
                    const d = bp.found ? bp.content.conceptSpine?.definition ?? null : null
                    if (d && !looksLikeMetadata(d) && readsAsProse(d)) spine = d
                  }
                } catch { /* fall through to the generic template */ }

                if (spine) {
                  // One sentence of the authored definition — enough to answer,
                  // short enough for a beginner.
                  const firstSentence = spine.split(/(?<=[.!?])\s/)[0] ?? spine
                  cleanText =
                    "Let's check that one carefully rather than me just agreeing — " +
                    'this is a place where it is easy to mix two things up.\n\n' +
                    firstSentence.trim() + '\n\n' +
                    'Tell me in your own words what part of that is different ' +
                    'from what you were picturing.'
                } else {
                  const { chooseFallback, renderFallback } = await import('@/lib/kernel/verifier')
                  cleanText = renderFallback(
                    chooseFallback(['SHOW_EASIEST_LEGAL', 'ECHO_MICROWIN', 'WARM_CLOSE']),
                    { learnerText: message } as never,
                  )
                }
                eosVerifierUsedTemplate = true
              } else {
                cleanText = repaired
              }
              eosVerifierAttempts = 2
              console.log('[affirm-guard]', {
                matched: firstViolation.matched,
                repaired: !stillViolating,
                usedTemplate: stillViolating,
              })
            }

          // ── V-CHALLENGE SAFETY FLOOR — UNCONDITIONAL, same reasoning as
          // V-AFFIRM immediately above (the flag gating the full verifier is
          // unset in production, so a check that only runs inside it never
          // fires for a real learner). See kernel/verifier/rules.ts's
          // vChallenge for the full incident this closes: a false
          // formal-charge rule, challenged twice by the learner in the most
          // natural way a real student does, answered both times with
          // content-free filler or an escalating, unacknowledged defence —
          // and the lesson still reached verified mastery, because grading
          // integrity and teaching-content integrity were, and otherwise
          // still are, two disconnected axes (see masteryGate.ts).
          try {
            const { vChallenge } = await import('@/lib/kernel/verifier/rules')
            const challengeCtx = { challengeActive: resolvedClaimChallengeActive } as unknown as
              import('@/lib/kernel/verifier').VerifierContext
            const challengeViolation = vChallenge(cleanText, challengeCtx)
            console.log('[challenge-guard-scope]', {
              challengeActive: resolvedClaimChallengeActive,
              violated: challengeViolation !== null,
            })
            if (challengeViolation) {
              // ONE regeneration, reinforcing the SAME directive the prompt
              // already carried (buildClaimChallengeBlock) — the draft
              // simply did not follow it. Unlike V-AFFIRM, this rule cannot
              // hand the model an authored correction (none exists for most
              // challenged claims — see claimChallengeGuard.ts's own scope
              // note), so the appendix can only re-demand the two honest
              // options the original directive already offered.
              const appendix =
                '\n\nOUTPUT REJECTED (server-side check). The learner CHALLENGED ' +
                'a claim you made and your reply neither acknowledged the ' +
                'possibility of a mistake nor engaged with what they said ' +
                `("${challengeViolation.matched ?? ''}"). Either (a) say plainly ` +
                'that you may have gotten it wrong and correct it, or (b) if ' +
                'you are genuinely certain your original claim was right, ' +
                'explain WHY in concrete, specific detail. Do not repeat a ' +
                'short, generic reply. Re-answer their message now.'
              let repaired = cleanText
              try {
                llmCallCount++ // instrumentation only (claim-challenge repair)
                const routed = await routeAI(
                  [...historyMessages, { role: 'user', content: message }],
                  systemPrompt + appendix + resolvedOutputLanguageBlock,
                  country, 2048, teachingLang,
                  { userId, subject: learnSession.subject.slug },
                  groqModelOverride,
                  undefined,
                  forceProvider,
                )
                repaired = routed.text
                if (contentRegister === 'beginner') repaired = stripIpaNotation(repaired)
              } catch (regenErr) {
                console.warn('[challenge-guard] regeneration failed:', regenErr)
              }
              const stillViolating = vChallenge(repaired, challengeCtx) !== null
              if (stillViolating) {
                // FAIL SAFE, NOT SILENT, AND DELIBERATELY ONE-SIDED IN
                // NEITHER DIRECTION. This is the one fallback template in
                // this codebase that asserts NEITHER side of a dispute —
                // contrast V-AFFIRM's fallback, which confidently states the
                // curriculum's own answer. There is no authored answer to
                // fall back to here (if there were, this rule would already
                // have handed it to the model as grounding via
                // buildClaimChallengeBlock), so the only safe thing left to
                // say is the truth: this specific point is now unverified.
                cleanText =
                  "I'm not fully certain I explained that part correctly, and " +
                  "I don't want to teach you something wrong. Let's set that " +
                  'exact detail aside for now — the rest of what we covered ' +
                  'still stands. If it matters for your class, it is worth ' +
                  'double-checking with your teacher or textbook.'
              } else {
                cleanText = repaired
              }
              console.log('[challenge-guard]', {
                matched: challengeViolation.matched,
                repaired: !stillViolating,
              })
            }
            // MASTERY-INTEGRITY SIGNAL — computed independently of whether
            // the REJECT check above fired, and from the FINAL served text
            // (after any repair/fallback). vChallenge's REJECT case only
            // catches a SHORT, contentless reply — a long, elaborate,
            // unacknowledging reply (this incident's actual T3/T4 shape,
            // full of confident wrong reasoning) is NOT rejected above,
            // because this module cannot tell a correct confident defense
            // from an incorrect one. This signal is what closes THAT gap:
            // regardless of length or how the text was produced, if a
            // challenge was raised and the final text never acknowledges
            // it, mastery for this concept is withheld (masteryGate.ts's
            // `conceptMasteryVerdict`) until the learner reaches a fresh
            // attempt at it.
            if (resolvedClaimChallengeActive) {
              const { CHALLENGE_ACKNOWLEDGED_RE } = await import('@/lib/teaching/claimChallengeGuard')
              teachingIntegrityFellThroughHoisted = !CHALLENGE_ACKNOWLEDGED_RE.test(cleanText)
              // Not apologising is not the same as being wrong: the check pass settles it against the reviewed notes (checkSettlesDispute).
              let settledByCheck: string | null = null
              if (teachingIntegrityFellThroughHoisted && lessonNotesPromise) {
                const { runFactCheckPass, checkSettlesDispute } = await import('@/lib/teaching/factCheckPass')
                const { notesWithin } = await import('@/lib/teaching/lessonNotes')
                const { getKGNode: kgDispute } = await import('@/lib/curriculum/knowledgeGraph')
                const notes = await notesWithin(lessonNotesPromise)
                if (notes.length > 0) {
                  const verdict = await runFactCheckPass({
                    text: cleanText,
                    conceptTitle: resolvedConceptId ? (kgDispute(resolvedConceptId)?.title ?? null) : null,
                    force: true,
                    timeoutMs: 5000,
                    context: { notes, learnerMessage: message },
                    ask: askChecker,
                  })
                  settledByCheck = verdict.reason
                  if (checkSettlesDispute(verdict, notes)) {
                    teachingIntegrityFellThroughHoisted = false
                    if (verdict.corrected) cleanText = verdict.text
                    disputeCheckedText = cleanText
                  }
                }
              }
              console.log('[challenge-guard-integrity]', {
                unresolved: teachingIntegrityFellThroughHoisted, check: settledByCheck,
              })
            }
          } catch (err) {
            // Never takes a turn down — the ordinary text stands unchanged,
            // and the integrity flag simply stays false (fail-open, matching
            // every other guard in this file: a guard's OWN failure must
            // never be what breaks the turn for the learner).
            console.warn('[challenge-guard] skipped:', err)
          }

          const runFullVerifier = eosFlags.outputVerifier
          console.log('[affirm-guard-scope]', {
            outputVerifierFlag: runFullVerifier,
            verifierMode: eosFlags.verifierMode,
          })
          if (runFullVerifier) {
            // Move mapping. RECOVER and CLOSE are checked FIRST and are not
            // derivable from resolvedEvidenceMove: decideNextMove() returns
            // 'teach' on a recovery turn, and the session layer owns CLOSING
            // entirely. Before this, every recovery turn reached the verifier
            // labelled TEACH and every closing turn as whatever the concept
            // ladder happened to say — so V-REC and V-Q2's RECOVER/CLOSE arms
            // were unreachable in production, and V-CLOSE could never fire.
            const { toPolicyMove, maxQuestionsFor } = await import('@/lib/kernel/policyMove')
            const verifierMove = toPolicyMove({
              recoveryKey: resolvedRecoveryKey,
              episodePhase: resolvedSessionEpisode?.phase,
              ladderMove: resolvedEvidenceMove,
            })
            const ctx = buildVerifierContext({
              contentRegister,
              move: verifierMove,
              phase: resolvedConversationState?.phase ?? null,
              stageCeiling: resolvedEvidenceStageCeiling,
              vocabularyUnlocked: !resolvedFirstLessonActive,
              formulaUnlocked: !resolvedFirstLessonActive && contentRegister !== 'beginner',
              recoveryActive: resolvedRecoveryKey !== null,
              affectBand: frustrationBandHoisted ?? undefined,
              maxQuestions: maxQuestionsFor(verifierMove),
              maxParagraphs: null,
              maxNewTerms: contentRegister === 'beginner' ? 1 : 2,
              vocabularyBans: [],
              assessmentActive: false,
              lessonCompletionAuthorized: false,
              sessionFailureCount: snapshotSessionFailureCount,
              learnerText: message,
              reactMandated: true,
              legalTags: ['VISUAL', 'HINT', 'INLINE_PRACTICE', 'WE', 'LESSON'],
              bannedConceptTerms: [],
              noCapabilities: resolvedCapabilityStateBefore
                ? (await import('@/lib/teaching/capabilityModel')).noCapabilities(resolvedCapabilityStateBefore)
                : [],
              // S1 — history-aware LOG rules (additive; no behavior change
              // until these are promoted to REJECT per the design report).
              turnHistory: snapshotTurnHistory,
              recoveryKey: resolvedRecoveryKey,
              phaseAfter: resolvedConversationState?.phase ?? null,
              // S2 — objective-model LOG rules (additive).
              objectiveCompleted: resolvedObjectiveState
                ? (await import('@/lib/teaching/objectiveModel')).isObjectiveLockedFromAssessment(resolvedObjectiveState)
                : undefined,
              objectiveStalled: resolvedObjectiveState
                ? (await import('@/lib/teaching/objectiveModel')).hasStalled(resolvedObjectiveState)
                : undefined,
            })
            const gate = await verifierGate({
              draftText: cleanText,
              ctx,
              mode: eosFlags.verifierMode,
              learnerText: message,
              fallbackChain: ['SHOW_EASIEST_LEGAL', 'ECHO_MICROWIN', 'WARM_CLOSE'],
              rerender: async (violationAppendix) => {
                llmCallCount++ // instrumentation only (verifier-gate re-render)
                const routed = await routeAI(
                  [...historyMessages, { role: 'user', content: message }],
                  // The violation appendix is English machine instruction and
                  // correctly stays English — but it lands AFTER the language
                  // contract, which is precisely the burial this whole fix
                  // exists to prevent. Re-appending the same block restores
                  // the contract to last position on repair turns, which are
                  // higher-risk than ordinary ones: the model has already
                  // produced output the runtime rejected. '' for English, so
                  // English re-renders are unchanged.
                  systemPrompt + violationAppendix + resolvedOutputLanguageBlock,
                  country,
                  2048, // see the primary routeAI() call above for why this was raised from 1024
                  teachingLang,
                  { userId, subject: learnSession.subject.slug },
                  groqModelOverride,
                  undefined,
                  forceProvider,
                )
                let t = routed.text
                if (contentRegister === 'beginner') t = stripIpaNotation(t)
                return t
              },
            })
            cleanText = gate.finalText
            eosVerifierEvents = gate.events
            eosVerifierUsedTemplate = gate.usedTemplate
            eosVerifierAttempts = gate.attempts
            // Capability evidence (design §4): the answered turn's outcome
          // updates operational skills. Attribution honesty lives in
          // observationsFromTurn — a compound-item FAILURE updates nothing,
          // because failure proves the conjunction failed, not which conjunct.
          if (resolvedCapabilityStateBefore && resolvedRequiredCapabilities.length > 0) {
            const capMod2 = await import('@/lib/teaching/capabilityModel')
            const obs = capMod2.observationsFromTurn({
              requiredCapabilities: resolvedRequiredCapabilities,
              correct: teachingSignal?.correctness ?? null,
            })
            if (obs.length > 0) {
              // Append: a single turn can carry BOTH a stated inability and an
              // answered outcome. Replacing would silently drop the former.
              capabilityObservationsHoisted = [...capabilityObservationsHoisted, ...obs]
              capabilityStateHoisted = capMod2.foldCapabilityState(resolvedCapabilityStateBefore, obs)
            }
          }
          // K5 metrics: the rules and the loop already existed; nothing
            // aggregated them, so RS P-3's violation SLO was unmeasurable.
            const { foldVerifierMetrics, verifierTags } = await import('@/lib/kernel/verifier')
            const turnOutcome = {
              mode: gate.mode,
              decision: gate.loopResult.decision,
              attempts: gate.attempts,
              usedTemplate: gate.usedTemplate,
            }
            eosVerifierMetricsHoisted = foldVerifierMetrics(
              (snapshot?.verifierMetrics as Record<string, unknown> | undefined) as never,
              turnOutcome,
            )
            eosVerifierTagsHoisted = verifierTags(turnOutcome)
            snapshotRederivers.push((fresh) => ({
              verifierMetrics: foldVerifierMetrics(fresh.verifierMetrics as never, turnOutcome),
            }))
          }
        } catch (err) {
          // Was silent before. A guard that fails invisibly is indistinguishable
          // from a guard that passed, which is exactly the ambiguity this
          // investigation has been fighting.
          console.error('[affirm-guard-error] the verifier block threw:', err)
          // Fail-open: never break the turn on verifier failure.
          console.warn('[learn/chat] EOS verifier gate skipped:', err)
        }
      }

      // ── H3: THE REMEDIATION OUTPUT FLOOR ────────────────────────────────
      //
      // UNCONDITIONAL, and for the same reason the V-AFFIRM floor above is:
      // the full K5 verifier is env-gated (`readVerifierMode` -> 'off' unless
      // ENABLE_OUTPUT_VERIFIER / ENABLE_EOS_RUNTIME is set, and neither is set
      // in production), so a rule that only runs behind that flag never runs
      // for a real learner. A learner who has said they do not understand
      // being answered with a question and nothing else is a teaching failure,
      // not a style preference.
      //
      // WHAT IT DECIDES: one structural question — did this turn explain
      // anything at all. It makes NO claim about whether the explanation is
      // true; that boundary is stated in remediationOutputContract.ts.
      //
      // WHY HERE: after the affirmation floor, so it judges the text that
      // floor may have repaired, and before the S1 history ring, so the ring
      // records what the learner actually received. Excluded on
      // deterministically-served turns by the same condition the affirmation
      // floor uses — memory / gate / lesson-complete text is server-authored
      // and there is nothing for an output check to catch.
      //
      // MEASURED (production, chem.kinet.rate-law and chem.equil.le-chatelier,
      // 2026-08-27): both answered "sir i not understand this" by re-asking the
      // previous turn's question, groq returning 58 and 64 chars. Both carried
      // `legalityBlocked: QL1_NO_ANSWERABLE_SOURCE` — the kernel had already
      // ruled a question illegal this turn and the model asked one anyway.
      if (!servedDeterministically && resolvedConversationDecision) {
        try {
          const {
            isRemediationTurn, checkRemediationOutput,
            buildRemediationRepairAppendix,
            mostRecentAssistantText, selectRemediationFallback,
          } = await import('@/lib/teaching/remediationOutputContract')
          const remediationTurn = isRemediationTurn(resolvedConversationDecision.type)
          // The learner voiced a failure-state utterance (recoveryGuard.ts)
          // rather than plain confusion — a DIFFERENT prompt path
          // (D0-RECOVERY-PREEMPT / the authored SCRIPTS in recoveryGuard.ts),
          // but one whose own scripts require exactly the same thing
          // CONFUSION's does: acknowledgment is never the whole turn.
          // MEASURED (production, phys.qm.spin, 2026-08-28): "Okay—let's come
          // at it differently." was the ENTIRE reply to "I don't understand
          // this at all" — the script's own mandatory "then CHANGE
          // REPRESENTATION entirely" half never arrived, and this floor had
          // never run on a RECOVERY turn to catch it.
          const recoveryTurn = resolvedConversationDecision.type === 'RECOVERY'
          // THE PREVIOUS TURN — and the input both repeat rules below depend on.
          //
          // This read was `.filter(ASSISTANT).slice(-1)[0]`. The window above is
          // loaded `orderBy: { createdAt: 'desc' }` — NEWEST FIRST — so the last
          // element is the OLDEST assistant message in a 30-message window, not
          // the previous turn. Every other reader of `learnSession.messages` in
          // this file takes `.find(...)` or `[0]`, which is the recent end; this
          // was the single outlier, and it fed BOTH `checkRemediationOutput`'s
          // `repeats-previous-turn` floor and the fallback's repeat-avoidance
          // swap. Neither could fire, because neither was ever shown the turn it
          // was comparing against. See mostRecentAssistantText's own header for
          // the production measurement.
          const previousAssistantText = mostRecentAssistantText(
            learnSession.messages, MessageRole.ASSISTANT,
          )
          const verdict = checkRemediationOutput({
            remediationTurn,
            recoveryTurn,
            text: cleanText,
            previousAssistantText,
            hasStructuredMcq: mcqHoisted !== null && mcqHoisted !== undefined,
            heldCardText: remediationHoldCardText,
          })
          console.log('[remediation-floor]', {
            remediationTurn,
            recoveryTurn,
            heldOnCard: remediationHoldCardText !== null,
            decision: resolvedConversationDecision.type,
            // Recorded, not acted on: QL-1 was ALREADY right on both measured
            // failures ("nothing has been taught yet this session … the
            // learner has no source to answer from"). This line makes the
            // correlation visible in production without giving it authority.
            legalityBlocked: resolvedLegalityBlockedReason,
            violation: verdict.violation,
          })
          if (verdict.violation) {
            // The concept whose authored material the repair may quote — the
            // same resolution order the affirmation floor uses.
            const conceptForFloor =
              resolvedExcursionDecision?.targetConceptId
              ?? resolvedLibraryConceptNodeId
              ?? snapshotCurrentConceptId
              ?? resolvedConceptId
              ?? null
            // Retrieval, never invention: the curriculum's own definition, if
            // it has one. The repair still runs without it.
            let authored = ''
            let conceptSentence: string | null = null
            // Declared here so the log line below reports what actually landed;
            // stays null unless the repair was rejected and a fallback ran.
            let choice: ReturnType<typeof selectRemediationFallback> | null = null
            try {
              if (conceptForFloor) {
                const { getKGNode } = await import('@/lib/curriculum/knowledgeGraph')
                const desc = getKGNode(conceptForFloor)?.description?.trim() ?? null
                if (desc) {
                  conceptSentence = desc
                  authored += `\nThe curriculum defines this concept as: ${desc}`
                }
              }
            } catch { /* the repair still runs without authored material */ }

            // ONE regeneration. Not a ladder: the branch after it is
            // deterministic, so this can never loop.
            let repaired = cleanText
            try {
              llmCallCount++ // instrumentation only (remediation-floor repair)
              const routed = await routeAI(
                [...historyMessages, { role: 'user', content: message }],
                systemPrompt
                  + buildRemediationRepairAppendix(verdict.violation, authored)
                  + resolvedOutputLanguageBlock,
                country, 2048, teachingLang,
                { userId, subject: learnSession.subject.slug },
                groqModelOverride,
                undefined,
                forceProvider,
              )
              repaired = routed.text
              if (contentRegister === 'beginner') repaired = stripIpaNotation(repaired)
            } catch (regenErr) {
              console.warn('[remediation-floor] regeneration failed:', regenErr)
            }

            const stillViolating = checkRemediationOutput({
              remediationTurn, recoveryTurn, text: repaired, previousAssistantText,
              hasStructuredMcq: mcqHoisted !== null && mcqHoisted !== undefined,
              heldCardText: remediationHoldCardText,
            }).violation !== null
            if (!stillViolating) {
              cleanText = repaired
            } else {
              // FAIL CLOSED, BUT STILL TEACH.
              //
              // THE CARD COMES FIRST WHEN ONE IS HOLDING. The fallback used to
              // reach straight for the KG description, and that sentence is
              // written for a curriculum author, not for the learner who has
              // just said twice that they do not understand.
              //
              // MEASURED (production, phys.opt.refraction, 2026-08-27, the same
              // session that exposed the MCQ escape hatch): the learner said
              // "ok sir", the model's draft was rejected, the regeneration was
              // rejected, and the fallback served
              //
              //     Snell's law n₁sinθ₁ = n₂sinθ₂ describes how light bends at
              //     an interface between media of different refractive indices.
              //
              // So the floor rejected the model's draft for going past the card
              // and then emitted notation the card itself does not contain. The
              // fallback was contradicting the check that invoked it.
              //
              // The held card is strictly the better answer here: it is the
              // approved account for this exact concept, it is plain, it is
              // notation-free by construction, and it is already the authority
              // governing this turn. The KG sentence remains the fallback for
              // concepts that have no card, which is most of the product.
              // BUT NOT IF IT IS THE IDENTICAL THING JUST SAID. This fallback
              // has no memory of what it already served, and when the repair
              // fails on two consecutive turns the same deterministic source
              // fires twice — measured verbatim in production, see
              // wouldRepeatPreviousTurn's own header for the two log entries
              // this reproduces. Reach for the OTHER source before accepting
              // a repeat: the held card and the curriculum sentence are
              // different text, so trying the one not just used is enough to
              // break the loop the overwhelming majority of the time.
              //
              // The selection itself now lives in the contract module so it can
              // be driven by tests directly rather than through a mirror, and so
              // the case it CANNOT solve reports which of the four reasons it
              // hit instead of passing silently. Same two candidates, same
              // order, same outcome — nothing new is generated or paraphrased.
              choice = selectRemediationFallback({
                heldCardText: remediationHoldCardText,
                conceptSentence,
                previousAssistantText,
                conceptResolved: conceptForFloor !== null,
              })
              if (choice.text) cleanText = choice.text
            }
            console.log('[remediation-floor] repaired', {
              violation: verdict.violation,
              accepted: !stillViolating,
              // Which source actually landed in cleanText when the repair was
              // rejected, not merely which one was available — the two
              // diverge exactly when the repeat-avoidance swap above fired.
              usedHeldCard: stillViolating && choice?.source === 'held-card',
              usedCurriculumSentence: stillViolating && choice?.source === 'curriculum-sentence',
              // THE PREVIOUSLY UNPROVEN PATH. Null on every healthy turn; set
              // only when the learner is about to receive the same words twice
              // and this run could not avoid it. Names which of the four causes
              // it was, so the next incident is diagnosable from logs alone
              // rather than by reconstructing a transcript.
              repeatUnavoidable: choice?.repeatUnavoidableReason ?? null,
            })
          }
        } catch (err) {
          // A floor must never take a turn down.
          console.warn('[remediation-floor] skipped:', err)
        }
      }

      // THE CORRECTION MUST SURVIVE THE REMEDIATION FLOOR.
      //
      // `stateCorrectionForWrongAnswer` (ENG-D11, above) runs BEFORE the floor,
      // and the floor REPLACES `cleanText` wholesale when it rejects a draft —
      // with a regeneration or with the held-card / curriculum-sentence
      // fallback — so the verdict it had just added was thrown away. MEASURED
      // (production QA, 2026-09-24, phys.mech.projectile-motion): the learner
      // picked "Both axes decelerate together since gravity acts on the whole
      // object", the server graded it wrong against the authored key, and the
      // reply that shipped was the bare fallback template ("Let me put it in the
      // simplest words I have. … Tell me which part of that is the fuzzy one")
      // — no verdict, no right answer. Re-applying is safe by construction: the
      // function is idempotent (it skips when the reply already says both
      // halves), takes the same authored-key-only input, and fabricates nothing.
      try {
        const { stateCorrectionForWrongAnswer } = await import('@/lib/teaching/wrongAnswerCorrection')
        const corrected = stateCorrectionForWrongAnswer({
          text: cleanText,
          correct: correctForConfirmation,
          probe: pendingMcqHoisted,
        })
        if (corrected.added) {
          console.log('[eng-d11] ' + JSON.stringify({ event: 'wrongAnswerCorrected', reason: corrected.reason, afterRemediationFloor: true }))
        }
        cleanText = corrected.text
      } catch { /* non-fatal — the teaching is still better than no answer */ }

      // S1 — append this turn to the history ring, unconditionally (not
      // gated on eosFlags.outputVerifier): the ring must accumulate whether
      // or not any consumer is currently enabled, matching this route's own
      // K7 frustration convention above, or the ring would be stale on the
      // day the V-DUP-*/V-OSCILLATE rules are promoted to REJECT.
      try {
        const { buildTurnRecord, appendTurn, serializeTurnHistory } = await import('@/lib/kernel/verifier/history')
        const { repliesWithQuestion: repliesWithQuestionForHistory } = await import('@/lib/teaching/conversationState')
        const record = buildTurnRecord(cleanText, {
          askedQuestion: repliesWithQuestionForHistory(cleanText),
          recoveryKey: resolvedRecoveryKey,
          phaseAfter: resolvedConversationState?.phase ?? null,
        })
        turnHistoryUpdateHoisted = { turnHistory: serializeTurnHistory(appendTurn(snapshotTurnHistory, record)) }
        snapshotRederivers.push((fresh) => {
          const readFresh = readTurnHistoryShared(fresh.turnHistory)
          return { turnHistory: serializeTurnHistory(appendTurn(readFresh, record)) }
        })
      } catch { /* additive; never break the turn */ }

      // ── STANCE ENFORCEMENT / MASTERY GATE (server-authoritative
      // completion, Bugs 1/2/3/12; Claude Recommendation #6) ──
      // The single chokepoint every completion path funnels through.
      // Whatever made the model emit [LESSON_COMPLETE] — "got it", an
      // autonomy request, sheer confidence — the tag reaches the client
      // (whose parseLessonCompletionTag drives the curriculum-progress
      // PATCH, XP, confetti, and roadmap advance) ONLY when the state
      // machine's own evidence counters verify mastery: ≥1 correct CHECK
      // answer and ≥2 correct PRACTICE answers for this concept.
      // enforceStance() also flags (never rewrites) two additional laws:
      // an 'ask' move that rendered no question (explanation substituted
      // for a due check), and a misconception-resolution claim without
      // verified mastery evidence. The state is folded exactly once here
      // with this turn's evidence; the persist block below reuses the
      // folded value (never folds twice). School Mode is untouched.
      // Fail-closed: a null state never authorizes.
      if (resolvedConversationState) {
        try {
          const { advanceConversationState, readConversationState: readConversationStateForLadder, repliesWithQuestion, isPriorKnowledgeProbe } = await import('@/lib/teaching/conversationState')
          const { isDontKnowSignal } = await import('@/lib/teaching/recoveryGuard')
          const { enforceStance, claimsCompletionInProse } = await import('@/lib/teaching/stanceEnforcement')
          const { isDegradedProvider } = await import('@/lib/eos-runtime/degradedMode')
          // AN MCQ IS A QUESTION. `repliesWithQuestion` reads the PROSE, and the
          // MCQ tag was parsed and stripped hundreds of lines earlier, so a turn
          // that asked its question through the tag reported `askedQuestion:
          // false`. Confirmed in production: `[ladder] { mcqAsked: true,
          // askedQuestion: false }`, and CUE's
          // `conversationSummary.lastAssistantAskedQuestion: false` on the same
          // turn.
          //
          // That is the FOURTH place found judging a turn from `cleanText`
          // alone, after the filler detector, the empty-body guard and the
          // affirmation floor. Here the consequences are not cosmetic:
          //   · enforceStance raises UNSUPPORTED_EXPLANATION ("the server
          //     decided ASK and the response contained no question") against a
          //     turn that did ask one;
          //   · `parityViolation` records the same false disagreement;
          //   · `classifyConversation` is told the tutor asked nothing, so the
          //     learner's NEXT message is less likely to be read as an answer.
          //
          // Safe to correct only because `deliveredTeaching` now carries
          // give-detection: before that field existed, flipping this to true
          // would have stopped the turn counting as a give and re-frozen the
          // ladder. Verified offline — the fold reaches GUIDE either way.
          // ── NO GRADEABLE PROBE ⇒ NO MASTERY QUESTION ──────────────────────
          //
          // Placed ABOVE `askedQuestionThisTurn` deliberately. Everything below
          // this line — the parity observer, the ladder fold, the completion
          // claim repair, `classifyConversation` — reads the turn through that
          // flag, so repairing the text afterwards would leave the server
          // believing it asked a question the learner never saw. Repairing
          // first means one turn, one truth.
          //
          // Fires only at CHECK/PRACTICE, only when the turn carries no
          // structured MCQ, and only when it poses something answerable. See
          // `withholdUngradedGateQuestion` for the production failure this
          // replays and for what it refuses to do (no prose grading, no
          // invented answer key, no second provider call).
          try {
            const { withholdUngradedGateQuestion } = await import('@/lib/teaching/gateAssessment')
            // math.func.function-concept (2026-08-21, confirmed live twice):
            // a GUIDE turn reacting to a just-graded CORRECT answer folds
            // straight to CHECK (conversationState.ts's `case 'GUIDE': if
            // (next.demonstrated) next.phase = 'CHECK'`) regardless of this
            // turn's decided move — reacting to a graded answer is routinely
            // 'teach', not 'ask', so `phaseAllowsProbeHoisted` (which only
            // covers the move==='ask' case) is correctly false and the gate
            // never even looks for a probe, leaving an ungradeable question
            // with zero withhold protection. This is a PEEK at that specific
            // transition, not a second fold: it reads the exact inputs
            // conversationState.ts's own GUIDE-phase branches read (prior
            // phase, demonstrated, recovery preemption, and EITHER of the two
            // documented ways that phase folds GUIDE->CHECK), all already
            // hoisted well above this point, and is inert whenever
            // phaseBeforeTurn isn't GUIDE.
            //
            // math.arith.counting-sequence (2026-08-22, confirmed live via
            // production [ladder] log: `{ signalTag: false, correctness:
            // null, ack: true, phaseBefore: 'GUIDE', phaseAfter: 'CHECK' }`,
            // with no [gate-assessment] log at all for that request):
            // the ORIGINAL peek above only covered the `succeeded` branch
            // (`teachingSignal?.correctness === true`) — conversationState.ts
            // has a SECOND, independent path to the exact same fold, the
            // `else if (evidence.acknowledgement)` branch's OWN `case 'GUIDE':
            // if (next.demonstrated) next.phase = 'CHECK'` (a bare "ready"/
            // "got it" reply with no signal at all still advances GUIDE to
            // CHECK once `demonstrated` is true). The peek missed this second
            // path entirely, reproducing the exact same unstripped-question
            // defect the first fix closed, for a different trigger. Both
            // branches are mutually exclusive in practice (the acknowledgement
            // branch only runs when `succeeded` is false), so this is a
            // straightforward union, not a new calculation.
            const guideFoldsToGateThisTurn =
              resolvedConversationState?.phase === 'GUIDE' &&
              resolvedConversationState?.demonstrated === true &&
              resolvedRecoveryKey === null &&
              (teachingSignal?.correctness === true || resolvedLowSignalAck === true)
            const { detectLearnerQuestion: detectLearnerQuestionForWithhold } =
              await import('@/lib/teaching/conversationState')
            const { isBareAcknowledgement: isBareAcknowledgementForWithhold } =
              await import('@/lib/teaching/masteryGate')
            const { conceptFallbackText } = await import('@/lib/teaching/conceptFallback')
            const { getKGNode: getKGNodeForWithhold } = await import('@/lib/curriculum/knowledgeGraph')
            const withholdNode = resolvedConceptId ? getKGNodeForWithhold(resolvedConceptId) : null
            // The concept's own words replace the content-free hold (learner
            // pilot 2026-09-24) — see conceptFallback.ts.
            const withholdConceptFallback = withholdNode?.title && withholdNode.description
              ? conceptFallbackText(withholdNode.title, withholdNode.description)
              : undefined
            const ungraded = withholdUngradedGateQuestion({
              conceptFallback: withholdConceptFallback,
              text: cleanText,
              // The phase the turn was BUILT at — the same pre-fold value the
              // gate itself read when it went looking for a probe.
              phase: resolvedConversationState?.phase ?? null,
              // Only meaningful when phase === 'GUIDE' (see phaseAfter's own
              // docblock) — CHECK/PRACTICE never consult it.
              phaseAfter: guideFoldsToGateThisTurn ? 'CHECK' : (resolvedConversationState?.phase ?? null),
              hasStructuredMcq: mcqHoisted !== null,
              // What the LEARNER will see, which is not the same question.
              // `mcqToServe` also serves a pending probe carried forward when
              // nothing was attached and nothing was graded — measured live
              // shipping "Let's stay with this idea for a moment." in front of
              // a tappable question (phys.opt.mirrors, T6). Typed Turn
              // Contract Batch 4: reuses `resolvedQuestionServed`, not a
              // fresh call — same value, this site is still in the early
              // epoch (before the lesson-close override).
              questionOnScreen: resolvedQuestionServed !== null,
              // The server-selected probe's own question, when the gate
              // actually attached one this turn — lets the guard tell a
              // model that quoted it back in prose (harmless) apart from a
              // model that asked a SEPARATE, unauthorized question anyway
              // (the chemistry CHECK-phase defect this closes). Undefined
              // when no probe was attached (`gateMcqHoisted` null), which
              // reproduces the prior no-op behaviour for that case exactly.
              attachedMcqQuestion: resolvedGateMcq?.question,
              // GUIDE→CHECK's own success gate, not just CHECK/PRACTICE's —
              // see `phaseAllowsProbeHoisted`'s declaration.
              gateSoughtThisTurn: resolvedPhaseAllowsProbe,
              // R4: `gateSoughtThisTurn` above says the PHASE allowed a probe;
              // it cannot say whether the gate actually ran. When an excursion
              // is open the gate is blocked before the selector is reached
              // (`gateTerms.notExcursion`), so a stripped question would be
              // stripped on a false premise. This is the ONLY gate term read
              // here — never `gateRefusedOnPolicy`, which would also swallow
              // the closing-turn and arbitration refusals. See the field's
              // doc comment.
              gateBlockedByExcursion: resolvedExcursionActive,
              // A completed lesson has no mastery gate left to guard — see
              // `UngradedGateQuestionInput.lessonCompleted`'s doc comment for
              // the production defect this closes ("got it" after
              // completion). Same authority as the D-0a completion gate.
              lessonCompleted: resolvedLessonCompleted,
              // THE TURN ALREADY KNOWS HOW THE LEARNER DID; SAY SO.
              //
              // Measured (phys.mech.rotational-dynamics, 2026-08-26): the
              // learner answered the pending MCQ correctly, the server banked
              // `PROBE_OUTCOME pass|conf=high`, and the whole message they
              // received was "Let's stay with this idea for a moment." Across
              // production, 52 of the 119 placeholder-only turns landed on a
              // just-graded answer and 51 of those were CORRECT.
              //
              // Both values are read, never computed here: `mcqGradeHoisted`
              // is this turn's deterministic grade (line ~663) and the option
              // text comes from the same `pendingMcqHoisted` it was graded
              // against, so the sentence cannot disagree with the evidence
              // row. Consulted only when the repair would otherwise leave the
              // placeholder alone on screen.
              //
              // `&& !unauthoredKeyGradeHoisted` added 2026-09-14 — same reasoning
              // as `correctForConfirmation` a few thousand lines up: a
              // model-invented key can be wrong (documented,
              // inventedProbeGuard.ts), so stating `correctOptionText` off it
              // with full confidence carries the same risk `confirmCorrectAnswer`/
              // `stateCorrectionForWrongAnswer` were fixed for. Leaves the
              // placeholder repair's fallback path untouched (see that repair's
              // own module for what runs when `justGraded` is null).
              //
              // Typed Turn Contract Batch 3: `mcqGradeHoisted && typeof
              // mcqGradeHoisted.correct === 'boolean' && !unauthoredKeyGradeHoisted`
              // is exactly `gradeForVerdict !== null` — see that const's own
              // comment for the named rule (`mayStateVerdict`) this re-guard
              // used to reimplement.
              justGraded: gradeForVerdict
                ? {
                    correct: gradeForVerdict.correct,
                    correctOptionText:
                      pendingMcqHoisted?.options?.[pendingMcqHoisted.correctIndex] ?? null,
                  }
                : null,
              // Real-student session (2026-09): a genuine direct question met
              // with the bare content-free placeholder — see
              // `learnerAskedDirectQuestion`'s doc comment in gateAssessment.ts.
              // Same detector the route already uses a few hundred lines up to
              // drop a stray self-reported correctness claim.
              // + a relieved probe that yielded to the model's clarifying
              // question: that clarification is what the learner gets.
              // + an explicit request to the tutor (2026-09-26, live QA):
              // "explain to me why this is negative" drew a genuine clarifying
              // question that was replaced by the concept fallback. Same
              // reading the arbitration rung and the grader use.
              learnerAskedDirectQuestion: detectLearnerQuestionForWithhold(message)
                || (await import('@/lib/teaching/mcq')).readsAsRequestToTutor(message)
                || relievedProbeYieldedHoisted
                // I8 (2026-09-27): "you skipped my point: …" got the one-line
                // concept fallback. See learnerEngagement.ts.
                || (await import('@/lib/teaching/learnerEngagement')).learnerMessageNeedsModelReply(
                  message, { answeredPendingQuestion: mcqGradeHoisted !== null }),
              // Real-student session (2026-09): a bare "yes"/"ok"/"got it"
              // met with the same content-free placeholder — see
              // `learnerAcknowledged`'s doc comment in gateAssessment.ts.
              // Same established whole-message detector `route.ts` already
              // uses a few hundred lines up to null a self-reported SIGNAL.
              learnerAcknowledged: isBareAcknowledgementForWithhold(message),
              // "quiz me" below GUIDE while the surplus rule holds the pool in
              // reserve: the model's question is the learner's only question.
              learnerRequestedPractice: turnIntent.wantsPractice,
            })
            if (ungraded.withheld) {
              console.warn('[gate-contract] ' + JSON.stringify({
                // The REASON separates two very different failures that used
                // to share one event name. 'no-gradeable-probe' is a corpus
                // signal. 'announced-question-never-delivered' is a DELIVERY
                // failure — the turn promised the learner a question and
                // produced no artifact — and is the P0 that stranded a
                // cooperative learner at CHECK indefinitely
                // (phys.mech.torque T13-T14). They must be countable apart.
                event: ungraded.reason === 'announced-question-never-delivered'
                  ? 'question-announced-but-never-delivered'
                  : 'ungraded-mastery-question-withheld',
                reason: ungraded.reason,
                phase: resolvedConversationState?.phase ?? null,
                conceptId: resolvedConceptId ?? null,
                // Which delivery path failed, so a rising rate is attributable
                // rather than merely visible.
                hadStructuredMcq: mcqHoisted !== null,
                gateSought: resolvedPhaseAllowsProbe,
                // A rising rate on 'no-gradeable-probe' means the CORPUS is
                // below the asset contract, not that the runtime is misbehaving.
                charsBefore: cleanText.length,
                charsAfter: ungraded.text.length,
                // The model text that was cut, so a kept setup sentence whose
                // question was withheld ("Imagine two people pushing a box … 10 N
                // and 15 N." above an unrelated authored question — synthetic
                // run 2026-09-25) can be diagnosed. Model text only, never the
                // learner's; `[verifier-log]` already logs drafts the same way.
                before: cleanText.slice(0, 600),
              }))
              cleanText = ungraded.text
              // REAL-LEARNER BASELINE 2026-10-01 (P2, P4, P5, C1, C4): the model's
              // whole reply to an answer was a question about the learner's
              // reasoning ("How did you work out the 2.5 m/s value?"), this cut
              // removed it, and the learner got only "Let me check your thinking
              // with this." or a bare "Not quite — the answer is: X". The stub
              // repair (repairStubReply, below) regenerates once for this stage.
              // LIVE 2026-10-02 (chem.found.measurement): a no-gradeable-probe
              // cut left a bare "That's right." — the repair was wired for the
              // stray-question reason only. Every withhold is repaired the same way.
              if (ungraded.withheld) {
                const { needsRepair } = await import('@/lib/teaching/confirmBackRepair')
                // Not on a practice request: "Let me check your thinking with
                // this." + the quiz IS the answer to "quiz me". Repairing it
                // produced an invented "thermite problem I gave earlier" plus a
                // second question beside the card (live, 2026-10-02).
                gateContractStubHoisted = needsRepair(ungraded.text) && !turnIntent.wantsPractice ? ungraded.text : null
              }
            }
          } catch (err) {
            // A repair must never break a turn.
            console.warn('[gate-contract] ungraded-question check skipped:', err)
          }

          // PHASE 3 — THE THIRD QUESTION SOURCE ON A CLOSING TURN: PROSE.
          //
          // Phase 2 measured C2 precisely: "CLOSING -> new question: MCQ
          // BLOCKED, prose question REACHABLE". The two STRUCTURED sources are
          // withheld (the authored gate at gateEligible, the model's own MCQ
          // tag above), so a tappable widget was stripped while the identical
          // question written as a sentence went straight through.
          //
          // The prompt-side cause is closed upstream: the TURN DIRECTIVE no
          // longer issues a phase frame, a move, or a question stage when it
          // does not own the turn. This is the VALIDATION that the contract was
          // honoured — it withholds only, and it declines to act at all when
          // withholding would leave nothing (see withholdClosingProseQuestion).
          try {
            const { withholdClosingProseQuestion } = await import('@/lib/teaching/gateAssessment')
            const closingProse = withholdClosingProseQuestion({
              text: cleanText,
              episodePhase: resolvedSessionEpisode?.phase,
              hasStructuredMcq: mcqHoisted !== null,
            })
            if (closingProse.withheld) {
              console.warn('[arbitration] ' + JSON.stringify({
                event: 'closing-prose-question-withheld',
                charsBefore: cleanText.length,
                charsAfter: closingProse.text.length,
              }))
              cleanText = closingProse.text
            } else if (closingProse.reason === 'nothing-would-survive') {
              // Reported rather than forced. The whole closing turn was a
              // question, so the close block was not followed at all — a
              // prompt-compliance signal worth seeing, and NOT something to
              // paper over by inventing a closing sentence here.
              console.warn('[arbitration] ' + JSON.stringify({
                event: 'closing-turn-was-entirely-a-question',
                conceptId: resolvedConceptId ?? null,
              }))
            }
          } catch (err) {
            console.warn('[arbitration] closing-prose check skipped:', err)
          }
          const askedQuestionThisTurn = repliesWithQuestion(cleanText) || mcqHoisted !== null
          // Turn Parity Observer: compare what the server decided against
          // what the LLM actually rendered. Measurement only — no blocking.
          const parityViolationThisTurn = !!(
            resolvedEvidenceMove === 'ask' && !askedQuestionThisTurn
          )
          // THE LESSON'S LADDER IS FROZEN WHILE THE LESSON IS PAUSED.
          //
          // This fold is where a turn's evidence becomes the lesson's mastery.
          // On an excursion turn the learner was answering questions about the
          // SIDE concept, so folding that SIGNAL here credited correctAtCheck /
          // correctAtPractice for a lesson they had stepped away from — and
          // those are exactly the counters the completion gate reads. A detour
          // could therefore manufacture the mastery that "finished" the lesson.
          //
          // Assigning the unchanged state (rather than skipping the fold) is
          // deliberate: the persist block further down folds a FALLBACK when
          // conversationStateAfterTurnHoisted is null, so skipping would have
          // been silently undone there. Paused means paused — no phase
          // advance, no mastery credit, no counters moved.
          //
          // ISS-13 — THE LADDER ITSELF HAD NO REDERIVER.
          //
          // Every other accumulative snapshot field folded in this route
          // (teachingHistory, capabilities, progressionMetrics, ...) has a
          // `snapshotRederivers.push` entry that re-applies THIS turn's
          // contribution onto the fresh row when `writeSnapshotDelta` hits an
          // optimistic-concurrency conflict and retries once (see the ISS-13
          // comment at the write site below). `conversationState` — the
          // field holding `phase`, `correctAtCheck`/`correctAtPractice`, and
          // the STRICT `verifiedCorrectAtCheck`/`verifiedCorrectAtPractice`
          // counters `masteryVerifiedStrict` certifies mastery from — had
          // none. On a conflict the retry discarded this turn's fold
          // entirely and kept whatever the fresh row already held, while the
          // CLIENT still received this turn's in-memory (un-persisted)
          // counters in its response payload, showing progress that the
          // database never recorded. A learner could answer every graded
          // check/practice item correctly for an entire lesson and still
          // have the final close read the DB's stale, lower counters and
          // report "wasn't able to confirm it with one of our reviewed
          // check questions" — the exact shape measured in a real-account
          // adversarial study (2 of 5 physics lessons, both with a
          // 100%-correct answer record). Same root cause and same fix
          // pattern as the already-fixed C7 teachingHistory rederiver
          // (2026-09-02) — this field was simply missed in every ISS-13 pass
          // since, because a version conflict on the PIVOTAL turn (the one
          // that pushes a verified counter past its threshold) is required
          // to observe it, and that is intermittent by nature.
          //
          // The evidence object is named so the rederiver below can replay
          // the identical fold — `advanceConversationState` is pure, so
          // re-running it against the fresh row with the same evidence
          // reproduces exactly what this turn was always supposed to record,
          // never inventing or duplicating a credit.
          const turnEvidenceForLadder: import('@/lib/teaching/conversationState').TurnEvidence = {
            askedQuestion: askedQuestionThisTurn,
            // PHASE 7N-1(ii): only the engine's OWN asks spend the
            // anti-interrogation budget. `resolvedEvidenceMove` is the move
            // the rest of the turn was built from — this reads it, never
            // sets it. When the model volunteers a question on a 'teach'
            // turn, the budget holds instead of being spent on output the
            // engine did not choose. See advanceConversationState's fold.
            questionSanctioned: resolvedEvidenceMove === 'ask',
            diagnosticStalled: diagnosticStalledThisTurn(resolvedPriorStagnantTurns),
            signalCorrect: teachingSignal?.correctness ?? null,
            recoveryFired: resolvedRecoveryKey !== null,
            learnerRequest: resolvedLearnerRequest,
            misconceptionDetected: teachingSignal?.phrase !== undefined,
            isPriorKnowledgeProbe: isPriorKnowledgeProbe(cleanText),
            strategyUsed: resolvedSelectedStrategy ?? undefined,
            signalConfidence: teachingSignal?.confidence as 'high' | 'medium' | 'low' | undefined,
            dontKnowSignal: isDontKnowSignal(resolvedRecoveryKey),
            learnerIssuedDirective: resolvedRecoveryKey === 'too_many_questions',
            signalVerificationStatus: resolvedSignalVerificationStatus,
            // Thread 1: positive server-grade provenance — the ONLY thing that
            // lets this turn bank a VERIFIED mastery credit. False on every
            // ungraded prose turn, so a self-report cannot certify mastery.
            // Typed Turn Contract Batch 3: `certifies(resolvedGrade)`,
            // provably equivalent to `gradedAgainstServerKeyHoisted` — see the
            // `resolvedGrade` declaration's comment and the commit message for
            // the proof. `masteryCounterInvariant.test.ts` and A4 (design doc
            // §5.1) both depend on this field; re-verified unchanged by this
            // substitution, not just asserted.
            // + CHEM-004/BIO-019 (owner, 2026-10-07): a 2-option card is practice only.
            serverGraded: certifiedForMastery,
            // Counted, never credited — see the downgrade above.
            unauthoredKey: resolvedGrade !== null && !certifies(resolvedGrade),
            parityViolation: parityViolationThisTurn,
            // RS P-3: an outage template taught nothing, so it must not be
            // folded as a give. See TurnEvidence.degradedTurn.
            degradedTurn: isDegradedProvider(provider),
            // The learner's own question/request does not spend the concept's
            // teaching budget. See TurnEvidence.learnerInitiated.
            learnerInitiated: (await import('@/lib/teaching/learnerEngagement'))
              .isLearnerInitiatedTurn(message, { answeredPendingQuestion: mcqGradeHoisted !== null }),
            // The server's own decided move, not a guess from prose. A turn
            // that taught AND ended on a question is still a give; treating
            // it as "taught nothing" is what froze the ladder at DEMONSTRATE.
            deliveredTeaching: resolvedEvidenceMove === 'teach' || resolvedEvidenceMove === 'show',
            // Advances the delivery phases only (OBSERVE→DEMONSTRATE→GUIDE→
            // CHECK); the mastery gates still require a real answer.
            acknowledgement: resolvedLowSignalAck,
            // PHASE 5 (Case D): folds into fillerRepairStreak.
            fillerTurnDetected: fillerDetectedHoisted,
            // FACTUAL CONTENT INTEGRITY: see V-CHALLENGE above and
            // masteryGate.ts's teachingIntegrityUncertain.
            teachingClaimUnresolved: teachingIntegrityFellThroughHoisted,
          }
          const excursionFrozeLadderThisTurn = resolvedExcursionActive
          const ladderConceptIdForRederive = resolvedConversationState.conceptId
          conversationStateAfterTurnHoisted = excursionFrozeLadderThisTurn
            ? resolvedConversationState
            : advanceConversationState(resolvedConversationState, turnEvidenceForLadder)
          snapshotRederivers.push((fresh) => {
            const freshLadderBase = readConversationStateForLadder(fresh.conversationState, ladderConceptIdForRederive)
            const rederivedLadder = excursionFrozeLadderThisTurn
              ? freshLadderBase
              : advanceConversationState(freshLadderBase, turnEvidenceForLadder)
            return { conversationState: rederivedLadder }
          })
          if (turnAssemblyShadowHoisted && !excursionFrozeLadderThisTurn && conversationStateAfterTurnHoisted) {
            ladderFoldForShadowHoisted = {
              before: resolvedConversationState, evidence: turnEvidenceForLadder, after: conversationStateAfterTurnHoisted,
            }
          }

          // Loop 2: advance narrative state with this turn's evidence
          if (narrativeStateHoisted) {
            const { advanceNarrativeState, deriveNarrativeEvidence } = await import('@/lib/teaching/narrativeTracker')
            const evidence = deriveNarrativeEvidence(
              conversationStateAfterTurnHoisted.phase,
              conversationStateAfterTurnHoisted.demonstrated,
              resolvedEvidenceMove ?? 'teach',
            )
            narrativeStateHoisted = advanceNarrativeState(narrativeStateHoisted, evidence)
          }

          const stanceVerdict = enforceStance({
            text: cleanText,
            state: conversationStateAfterTurnHoisted,
            // The answer to "why did completion fire while an excursion was
            // open?": the gate was never told. It is now an explicit input,
            // checked ahead of the evidence test.
            excursionActive: resolvedExcursionActive,
            move: resolvedEvidenceMove === 'teach' ? 'teach' : resolvedEvidenceMove === 'show' ? 'show' : resolvedEvidenceMove === 'ask' ? 'ask' : null,
            misconceptionActive: conversationStateAfterTurnHoisted.misconceptionDetectedThisLesson,
          })
          // "A prose completion claim was made and enforceStance removed it."
          // Deliberately NOT gated on `completionAuthorized`: that is false for
          // every turn without the tag, including an earned one, and the same
          // mistake produced a false positive inside the pure module. The
          // before/after comparison asks only what actually happened.
          const claimedCompletionInProse =
            claimsCompletionInProse(cleanText) && !claimsCompletionInProse(stanceVerdict.cleanText)
          cleanText = stanceVerdict.cleanText
          masteryCompletionSuppressedHoisted = !stanceVerdict.completionAuthorized && stanceVerdict.violations.some((v) => v.code === 'FALSE_MASTERY_COMPLETION')
          if (masteryCompletionSuppressedHoisted) masteryGatePendingHoisted = true

          // STRIPPING THE LIE IS HALF THE JOB. The turn still READS like an
          // ending — the model wrote a wrap-up — while the lesson is genuinely
          // open. Say so, in the learner's own terms, from the counters the
          // server already holds. No invention: if the gate is waiting on
          // practice, that is exactly what this asks for.
          // PHASE 3 (Step 4 E — a collision found while auditing the post-model
          // layer, not in the Step 0 matrix). This is the LAST site that adds a
          // question to a turn after the model has answered, and it was
          // unguarded: on a turn where the learner said "I'm done for today" or
          // voiced distress, a model that also claimed the lesson was finished
          // would have its claim stripped and then be handed
          // "…let's do 2 practice questions together — ready?" — the exact harm
          // the close and recovery contracts exist to prevent, arriving after
          // every prompt-side protection had already done its job.
          //
          // Suppressing the nudge is safe, and that is the whole reason it is
          // the right call: completion is SERVER-gated (`gateLessonCompletion`),
          // so the stripped claim cannot become a real completion, and the
          // mastery gate is still pending on the next turn. Nothing is lost but
          // a sentence that should not have been said yet.
          // Typed Turn Contract Batch 6: reuses `resolvedTurnArbitration`.
          if (claimedCompletionInProse
              && (resolvedTurnArbitration ?? arbitrationUnavailable()).allows('NEW_QUESTION')) {
            const { MASTERY_PRACTICE_REQUIRED } = await import('@/lib/teaching/masteryGate')
            const need = Math.max(
              0,
              MASTERY_PRACTICE_REQUIRED - (conversationStateAfterTurnHoisted.correctAtPractice ?? 0),
            )
            cleanText = `${cleanText}\n\n` + (need > 0
              ? `Before we call this lesson finished, let's do ${need === 1 ? 'one more practice question' : `${need} practice questions`} together — ready?`
              : `We are not quite finished yet — let's check one more thing before we move on.`)
            console.log('[completion-claim]', { stripped: true, practiceStillNeeded: need })
          } else if (claimedCompletionInProse) {
            // The lie is still stripped; only the follow-up is withheld.
            console.log('[completion-claim]', {
              stripped: true,
              nudgeWithheld: (resolvedTurnArbitration ?? arbitrationUnavailable()).owner,
            })
          }
          stanceViolationsHoisted = stanceVerdict.violations.map((v) => v.code)

          // THE LADDER DID NOT MOVE, AND NOTHING SAYS WHY.
          //
          // Measured in production: a learner gave three correct answers and an
          // explicit "yes, I am ready" across a clean session, and every turn
          // came back phase=OBSERVE, checkCorrect=0, practiceCorrect=0. If that
          // is real then no learner can ever reach a mastery gate, which would
          // make every lesson uncompletable.
          //
          // Three candidates the existing logs cannot separate: the model never
          // emits the SIGNAL tag; it emits it but with correctness absent; or
          // the fold runs and the transition is gated elsewhere. This prints
          // the tag's presence, its parsed values, and the phase either side of
          // the fold — one line, no behaviour change. Guessing has been wrong
          // five times in this investigation; instrumenting has been right.
          console.log('[ladder]', {
            signalTag: teachingSignal !== null,
            correctness: teachingSignal?.correctness ?? null,
            // THE RESIDUAL GAP, MEASURED RATHER THAN GUESSED AT.
            //
            // Deterministic grading covers MCQ turns. A gate turn (CHECK /
            // PRACTICE) that asks WITHOUT an MCQ can still produce no evidence
            // at all, because the SIGNAL tag is the only other source and the
            // model does not emit it. `buildMcqInstruction` makes MCQ the
            // default for anything gradeable, so how often that contract is
            // broken is an empirical question — and the answer decides whether
            // this needs its own fix or is already rare enough to leave.
            move: resolvedEvidenceMove,
            mcqAsked: mcqHoisted !== null,
            ack: resolvedLowSignalAck,
            excursion: resolvedExcursionActive,
            askedQuestion: askedQuestionThisTurn,
            phaseBefore: resolvedConversationState?.phase ?? null,
            phaseAfter: conversationStateAfterTurnHoisted?.phase ?? null,
            check: conversationStateAfterTurnHoisted?.correctAtCheck ?? null,
            practice: conversationStateAfterTurnHoisted?.correctAtPractice ?? null,
            // ── THE EVIDENCE THE MASTERY VERDICT ACTUALLY READS ─────────────
            //
            // `check`/`practice` above are the PLAIN counters, which advance on
            // any accepted correct answer including a model self-report on an
            // ungraded prose turn. The verdict is computed from the VERIFIED
            // counters, and those advance only on `serverGraded === true`.
            // Logging only the plain pair reproduced the payload's own blind
            // spot: the real-account P0 (counters at the bar, verified false)
            // was unattributable from logs, because the governing numbers and
            // the fact that decides them were both absent. Read from the same
            // already-hoisted values the fold used — no second calculation.
            verifiedCheck: conversationStateAfterTurnHoisted?.verifiedCorrectAtCheck ?? null,
            verifiedPractice: conversationStateAfterTurnHoisted?.verifiedCorrectAtPractice ?? null,
            serverGraded: certifiedForMastery,
            // ── PHASE 7N-2: WHY `move` WAS WHAT IT WAS ──────────────────────
            //
            // Phase 7M-B proved, in production, that a learner can ask to be
            // quizzed five times at GUIDE and receive five UNREVIEWED model
            // questions while three authored gradeable probes sit unused:
            //
            //   [gate-assessment]  no lines at all — the gate never ran
            //   [turn-decision]    probeId: null,
            //                      divergences: [QUESTION_SHIPPED_WITHOUT_PROBE]
            //   [ladder]           move: 'teach' on every turn
            //
            // The cause is a precedence the existing logs cannot show. The
            // anti-interrogation budget (conversationState.ts:1089) returns
            // BEFORE the phase switch at :1097, so Phase 7H's explicit-request
            // override in the GUIDE branch (:1116) is unreachable once the
            // counter reaches 2 — and the counter is incremented by
            // `askedQuestion`, which counts the model's OWN volunteered
            // questions. Each unreviewed question therefore holds the reviewed
            // one shut a little harder.
            //
            // These five fields are read-only reads of values the turn ALREADY
            // computed. Nothing branches on them. They exist so the decision
            // between the two candidate 7N-1 fixes is made on production
            // frequency rather than on my inference — this investigation has
            // guessed wrong repeatedly and measured right repeatedly.
            //
            // `questionsAskedSinceTeach` is read from the PRE-turn state
            // because that is the value the budget actually saw.
            questionsAskedSinceTeach: resolvedConversationState?.questionsAskedSinceTeach ?? null,
            teachSegmentsSinceQuestion: resolvedConversationState?.teachSegmentsSinceQuestion ?? null,
            wantsPractice: turnIntent.wantsPractice,
            phaseAllowsProbe: resolvedPhaseAllowsProbe,
            // The one line that names the loop when it happens: the learner
            // asked, GUIDE would have allowed it, and the budget said no.
            budgetDeniedRequestedAsk:
              turnIntent.wantsPractice
              && resolvedConversationState?.phase === 'GUIDE'
              && (resolvedConversationState?.questionsAskedSinceTeach ?? 0) >= 2
              && resolvedEvidenceMove !== 'ask',
            // ── PHASE E · WHY THIS MOVE, AND NOTHING ELSE ───────────────────
            //
            // PRODUCTION AND THE OFFLINE REPLAY DISAGREE. The same learner
            // sequence chose `ask` offline and `show` on all 8 OBSERVE turns
            // live. Five behavioural fixes have been proposed against that gap
            // and every one of them was inert, because none of them was aimed
            // at the gate production actually took — which no log names.
            //
            // `decideNextMoveDetailed` returns in SEVEN places, in this order:
            //
            //   1  ctx.recoveryTurn                      -> teach
            //   2  questionLegality says ASK is illegal  -> teach | show   *
            //   3  remedialPending && dontKnows    >= 2  -> show
            //   4  remedialPending && knowledgeProbes>=2 -> show
            //   5  remedialPending && priorKProbes >= 2  -> show
            //   6  remedialPending && OBSERVE
            //        && observeFailures            >= 2  -> show
            //   7  the question budget / phase switch
            //
            // (*) gate 2 ALREADY computes a `blockedReason` naming which
            // legality rule fired, the route ALREADY hoists it, and no log has
            // ever printed it. If production is taking gate 2, that field is
            // the entire answer and it has been sitting one line away the
            // whole time.
            //
            // Gates 3-6 share the conjunct `remedialPending`
            // (= teachSegmentsSinceQuestion === 0), so a nonzero value above
            // means NONE of them can fire and the answer must be 2 or 7.
            //
            // STRICTLY OBSERVATIONAL. Every value below is read from
            // `resolvedConversationState` — the exact object passed to
            // `decideNextMoveDetailed` — or from a variable that decision
            // already produced. Nothing is recomputed, nothing is derived by a
            // formula that could drift from the real one, and nothing here is
            // read by any branch. This block cannot change the move.
            gates: {
              // gate 1
              recoveryTurn: resolvedRecoveryKey !== null,
              // gate 2 — the reason, if this is where production returned
              legalityBlocked: resolvedLegalityBlockedReason,
              taughtThisSession: resolvedConversationState?.taughtThisSession ?? null,
              // the shared conjunct of gates 3-6
              remedialPending: (resolvedConversationState?.teachSegmentsSinceQuestion ?? 0) === 0,
              // gates 3, 4, 5, 6 — their counters, as the decision saw them
              consecutiveDontKnows: resolvedConversationState?.consecutiveDontKnows ?? null,
              totalKnowledgeProbes: resolvedConversationState?.totalKnowledgeProbes ?? null,
              consecutivePriorKnowledgeProbes:
                resolvedConversationState?.consecutivePriorKnowledgeProbes ?? null,
              observeFailures: resolvedConversationState?.observeFailures ?? null,
              // gate 7 and the phase ladder beneath it
              consecutiveFailures: resolvedConversationState?.consecutiveFailures ?? null,
              demonstrated: resolvedConversationState?.demonstrated ?? null,
              workedExampleFirst: resolvedEvidenceWorkedExampleFirst,
              // context the decision was handed, and the turn's own shape
              practiceRequested: turnIntent.wantsPractice,
              questionSanctioned: resolvedEvidenceMove === 'ask',
              diagnosticStalled: diagnosticStalledThisTurn(resolvedPriorStagnantTurns),
              learnerRequest: resolvedLearnerRequest,
              degradedTurn: isDegradedProvider(provider),
            },
          })
        } catch (err) {
          // Fail-closed for completion: on any gate failure, strip the tag
          // rather than let an unverified completion through.
          console.warn('[learn/chat] stance enforcement error — suppressing completion:', err)
          cleanText = cleanText.replace(/\s*\[LESSON_COMPLETE\]\s*/gi, ' ').trim()
          masteryCompletionSuppressedHoisted = true
        }
      } else if (/\[LESSON_COMPLETE\]/i.test(cleanText)) {
        // Fail-closed: a Library turn with no state machine (upstream block
        // threw) has no completion authority — strip rather than trust.
        cleanText = cleanText.replace(/\s*\[LESSON_COMPLETE\]\s*/gi, ' ').trim()
        masteryCompletionSuppressedHoisted = true
        masteryGatePendingHoisted = true
      }

      // ── Visual channels ──────────────────────────────────────────────────
      // Declared empty and written in exactly ONE place: the authority clamp
      // below. Nothing between the model's reply and that clamp may put a
      // figure on the learner's screen.
      //
      // Four legacy pipelines used to run here, each deriving a figure from
      // `cleanText` — the tutor's own prose — with no concept input at all:
      //   planVisualTeaching()            2D spec from prose keywords
      //   routeSceneGenerator()/generateRoutedScene()  parametric scene from prose
      //   buildSceneSpec()                3D scene from prose regex
      //   generateVisualizationCode()     LLM-authored component from prose
      // They were gated on `v2OwnsVisual`, so they activated precisely when the
      // authority had failed — the moment guessing is least defensible. That
      // gate, and the pipelines behind it, are gone. The modules remain on disk
      // as authoring backends; they are simply not runtime authorities.
      let detectedVisualSpec: VisualSpec | null = null
      let detectedSceneSpec: SceneSpec | null = null
      let dynamicVisualizationCode: string | null = null

      // ── THE authority clamp — the single writer of every visual channel ──
      //
      // Runs UNCONDITIONALLY. It used to be `if (visualDecisionHoisted)`, which
      // meant a turn where the resolver never ran kept whatever the legacy
      // pipelines and the model's own tag had produced. Now every channel is
      // cleared first and refilled only from the decision, so the three states
      // that matter collapse to two outcomes:
      //
      //   resolver produced a figure  -> exactly that figure, and only it
      //   resolver declined          -> NO VISUAL
      //   resolver threw / never ran -> NO VISUAL   (identical to declining)
      //
      // There is no path from here to a figure the authority did not choose.
      //
      // The model's own VISUAL:<type> tag survives only as a REFINEMENT: it may
      // pick a different type WITHIN the concept's legal set (decision.allowed)
      // and is otherwise discarded, preserving the 2026-08-02 canonical-
      // ownership fix — the model can never introduce another concept's visual.
      //
      // The teaching-strategy SUPPRESS_OPTIONAL bias blocks that used to sit
      // here were removed with the pipelines they filtered. They inspected
      // detectedVisualSpec/detectedSceneSpec, which no longer hold anything at
      // this point, and post-hoc suppression of a single-authority decision
      // would be a second authority by another name. Suppression belongs on the
      // resolver's INPUT, not on its output; that is a later milestone.
      // OWNERSHIP: a figure is drawn into THIS message only when this turn
      // actually put it there — a first appearance or an explicit re-target
      // (`session.turns === 0`, set in resolveVisual.ts's buildDecision) —
      // never when continuity is merely HOLDING an earlier turn's figure on
      // screen (`turns > 0`, session.ts's decideContinuity + tickSession).
      // Before this gate, a held figure was re-attached to every subsequent
      // assistant message: the same diagram rendered again under Tutor
      // message #3, #5, #7… for as long as the topic stayed unchanged — a
      // learner scrolling the transcript saw one picture duplicated under
      // every reply, not one picture that belonged to the reply that drew
      // it. Continuity itself is untouched: the visual-contract prompt block
      // built above still tells the model a figure is on screen (so its
      // prose can refer to it), and visualSessionUpdate below still persists
      // the held session for the next turn's resolution — only the
      // CLIENT-VISIBLE payload for this specific message is withheld when
      // this message did not introduce it.
      // Typed Turn Contract Batch 5: reuses `resolvedVisualDecision` — same
      // value, same single-epoch CONTRACT-classified local.
      const figureIntroducedThisTurn =
        resolvedVisualDecision?.session ? resolvedVisualDecision.session.turns === 0 : true

      {
        const decision = resolvedVisualDecision
        const llmTag = responseVisual as import('@/lib/school/visuals/visualTypes').VisualType | null
        responseVisual = null
        detectedVisualSpec = null
        detectedSceneSpec = null
        dynamicVisualizationCode = null

        // A null payload is the NO-FIGURE decision: the concept has no faithful
        // visual, so every channel stays null and the learner sees text only.
        // This is a successful outcome, not a failure to render. A HELD figure
        // (figureIntroducedThisTurn === false) takes the same empty branch —
        // this message simply did not introduce a figure of its own.
        //
        // ── UNLESS THE LEARNER ASKED TO SEE IT ────────────────────────────────
        //
        // "Held" means "already on the learner's screen", and in this UI that is
        // only true for a while: a figure is attached to a MESSAGE, not pinned to
        // the viewport, so it scrolls away as the lesson goes on — fastest on a
        // phone, where a few turns of prose is already several screens.
        //
        // Measured as a learner on phys.em.kirchhoffs-laws: "can you show me a
        // diagram of the loop so i can see where the voltage drops happen" got no
        // figure at all, and the tutor answered "let's look at the circuit on your
        // screen" — pointing at turn 1, four turns and several screens above. The
        // request simply vanished, which is the same harm the NO-FIGURE branch's
        // rule (5) already exists to prevent.
        //
        // Re-attaching costs nothing and risks nothing: the payload is re-derived
        // deterministically (see resolveVisual's header — a held turn reproduces
        // byte-identical output), so this sends the SAME figure the session
        // already holds. No generation, no provider call, no session mutation, and
        // the held-session bookkeeping above is untouched.
        const reattachOnExplicitRequest =
          !figureIntroducedThisTurn && resolvedLearnerRequest === 'diagram'
        if (figureIntroducedThisTurn || reattachOnExplicitRequest) {
          switch (decision?.payload?.renderer) {
            case 'card': {
              const legal = decision.allowed ?? [decision.payload.visualType]
              responseVisual = llmTag && legal.includes(llmTag) ? llmTag : decision.payload.visualType
              break
            }
            case 'spec':
              detectedVisualSpec = decision.payload.visualSpec
              break
            case 'scene':
              detectedSceneSpec = decision.payload.sceneSpec
              break
            default:
              break   // no decision, no payload, or the retired ascii member
          }
        }
      }

      const visualFired = Boolean(detectedVisualSpec || detectedSceneSpec || responseVisual)

      // Typed Turn Contract, I8 — Batch 3, OBSERVATION ONLY.
      //
      // V2's own text: "an explicit learner REQUEST is satisfied or
      // explicitly declined with a reason, never silently ignored." No
      // deterministic check exists for this today — `helpRequestKind` only
      // reaches the CUE/prompt layer (advisory), and
      // `learnerRequestHonoured` a few hundred lines below this file is a
      // DIFFERENTLY-SCOPED field: it feeds `turnProgress.ts`'s liveness
      // evidence (I9, already closed) and means "a request occurred this
      // turn," never "the request was satisfied" — do not confuse the two
      // or reuse that field for this purpose.
      //
      // `visualFired` is the one case with a genuinely deterministic
      // satisfaction signal already computed at this exact point: for a
      // 'diagram' request, `reattachOnExplicitRequest` just above already
      // makes a HELD figure re-deliver on an explicit ask, so `visualFired`
      // is a real answer to "did this turn actually carry a figure." The
      // other two request kinds (`explain_differently`, `real_life_example`)
      // have no equivalent deterministic signal without content analysis —
      // logged for denominator only, never claimed as verified.
      if (resolvedLearnerRequest !== null) {
        console.log('[learn/chat] LEARNER_REQUEST_EVENT=' + JSON.stringify({
          kind: resolvedLearnerRequest,
          ...(resolvedLearnerRequest === 'diagram' ? { figureDelivered: visualFired } : {}),
        }))
      }

      // ── A TUTOR MAY NOT POINT AT A FIGURE THAT IS NOT THERE ──────────────
      //
      // Placed here because `visualFired` is the first point at which the
      // question "does this turn actually carry a figure?" has an answer. The
      // text was generated earlier, while that was still undecided, so the
      // model can and does write about a figure it never gets.
      //
      // Captured live by the certification harness on math.nt.prime-number: a
      // turn with no visual, no visualSpec and no sceneSpec told the learner
      // twice to read a highlighted number line, then asked a question about
      // it. They cannot answer that, and cannot tell whether the fault is
      // theirs or the app's.
      //
      // Removes the REFERENCE and keeps the TEACHING — and never removes a
      // question, so what the turn asked is unchanged. See figureReference.ts
      // for the two shapes it recognises and why it refuses to empty a turn.
      try {
        const { stripUnbackedFigureReferences } = await import('@/lib/teaching/figureReference')
        // A HELD FIGURE IS STILL A FIGURE.
        //
        // `visualFired` is false on a continuity turn: the figure was
        // introduced by an earlier message and is deliberately not re-attached
        // to this one (see `figureIntroducedThisTurn` above), yet it IS on the
        // learner's screen and the visual-contract block explicitly tells the
        // model its prose may refer to it. Keying the repair on `visualFired`
        // alone would strip a TRUE reference on every held turn — caught by
        // reading the ownership gate rather than by a test, because nothing
        // here would have failed.
        //
        // So the question is "does the learner have a figure", not "did this
        // message send one", and the answer errs toward leaving prose alone:
        // deleting a true reference is a worse failure than leaving one that
        // points slightly too far up the transcript.
        // Typed Turn Contract Batch 5: `delivery.figure.onScreen`, named —
        // reuses `resolvedVisualDecision`, same value.
        const figureOnScreen =
          visualFired || (resolvedVisualDecision?.session?.turns ?? 0) > 0
        const figures = stripUnbackedFigureReferences(cleanText, figureOnScreen)
        if (figures.stripped) {
          console.warn('[figure-reference] ' + JSON.stringify({
            event: 'unbacked-figure-reference-stripped',
            conceptId: resolvedConceptId ?? null,
            heldTurns: resolvedVisualDecision?.session?.turns ?? null,
            // The exact fragments, so the log says what was removed rather than
            // that something was.
            removed: figures.removed,
          }))
          cleanText = figures.text
        }

        // ── NOR MAY IT DRAW ONE ITSELF ─────────────────────────────────────
        //
        // Sibling defect to the reference above, same root cause (the
        // NO-FIGURE prompt rule is advisory and this repo has now measured
        // that class of rule being ignored repeatedly): reproduced live,
        // chem.found.matter and chem.equil.weak-acid, asking for a diagram
        // with none attached — the tutor hand-drew one in a code fence
        // instead of following the prompt's own "teach in prose" instruction.
        // See asciiDiagramGuard.ts for the full reproduction and for why a
        // whole-block strip is wrong (one of the two real cases has a real
        // equation inside the fence that the prose explanation after it
        // depends on). Same `figureOnScreen` this guard already computed —
        // a genuine code-fenced worked example beside a real figure is
        // ordinary teaching and must not be touched.
        const { stripUnbackedAsciiDiagram } = await import('@/lib/teaching/asciiDiagramGuard')
        const asciiDiagram = stripUnbackedAsciiDiagram(cleanText, figureOnScreen)
        if (asciiDiagram.stripped) {
          console.warn('[ascii-diagram] ' + JSON.stringify({
            event: 'unbacked-ascii-diagram-stripped',
            conceptId: resolvedConceptId ?? null,
            removedBlocks: asciiDiagram.removedBlocks,
          }))
          cleanText = asciiDiagram.text
        }

        // ── AND WHAT THE DRAWING LEAVES BEHIND ─────────────────────────────
        // Removing a text diagram leaves its pointers and labels ("Light",
        // "Follow the arrows from…", "*P = phosphate, …") in text the pass
        // above already cleared — production, 2026-09-24, every one after
        // "I don't have a picture". So the reference check runs once more on
        // what the diagram guard left.
        const leftovers = stripUnbackedFigureReferences(cleanText, figureOnScreen)
        if (leftovers.stripped) {
          console.warn('[figure-reference] ' + JSON.stringify({
            event: 'diagram-remnant-stripped',
            conceptId: resolvedConceptId ?? null,
            removed: leftovers.removed,
          }))
          cleanText = leftovers.text
        }
        // CHEM-036/117/086: the learner asked about "this picture" and there
        // is none — the reply says so and does not talk about one.
        // MATH-019 (2026-10-06, math #460 t24, #735, #774): "There is no picture
        // in this lesson yet" in a lesson whose opening carried a figure — the
        // held-figure session does not record a figure sent with the lesson
        // opening. The rendered-reality log does (the same signal the unmet
        // picture-request acknowledgement reads below), so a figure already
        // shown for this concept is never denied.
        // Issue A (2026-10-10): availability is read from evidence of what the
        // learner has (figureReference.figureAvailableToLearner), not from the
        // held-figure session — the final gate before the reply ships repeats
        // this and replaces the whole reply.
        const { figureAvailableToLearner } = await import('@/lib/teaching/figureReference')
        const figureShownForConcept = figureAvailableToLearner({
          figureInThisResponse: visualFired,
          renderedLog: snapshotRRMLog,
          conceptId: resolvedConceptId,
          recentLearnerMessages: [],
        })
        if (figureQuestionHoisted && !figureShownForConcept) {
          const { answerFigureQuestionWithoutFigure } = await import('@/lib/teaching/figureReference')
          let fallbackForFigure: string | null = null
          if (resolvedConceptId) {
            const { getKGNode } = await import('@/lib/curriculum/knowledgeGraph')
            const node = getKGNode(resolvedConceptId)
            if (node?.title && node.description) fallbackForFigure = (await import('@/lib/teaching/conceptFallback')).conceptFallbackText(node.title, node.description)
          }
          const honest = answerFigureQuestionWithoutFigure(cleanText, fallbackForFigure)
          if (honest.changed) {
            console.warn('[figure-reference] ' + JSON.stringify({ event: 'figure-question-without-figure', conceptId: resolvedConceptId ?? null }))
            cleanText = honest.text
          }
        }
        // A turn that was ONLY a pointer at nothing is replaced by the
        // concept's own KG description rather than shipped as-is.
        // Also when the diagram guard left NOTHING (the reply was only a
        // drawing — pilot 2026-09-24, eng.grammar.verbs).
        if (!figureOnScreen && (figures.onlyPointer || leftovers.onlyPointer || cleanText.trim().length === 0) && resolvedConceptId) {
          const { getKGNode } = await import('@/lib/curriculum/knowledgeGraph')
          const { pointerOnlyFallback } = await import('@/lib/teaching/figureReference')
          const node = getKGNode(resolvedConceptId)
          if (node?.title && node.description) {
            console.warn('[figure-reference] ' + JSON.stringify({
              event: 'pointer-only-turn-replaced', conceptId: resolvedConceptId,
            }))
            cleanText = pointerOnlyFallback(node.title, node.description)
          }
        }
      } catch (err) {
        // A repair must never break a turn.
        console.warn('[figure-reference] check skipped:', err)
      }

      // ── A COLOUR IT NAMES MUST BE A COLOUR THE FIGURE HAS ──────────────
      // The contract tells the model not to name colours that are not on
      // screen; production showed it naming them anyway ("helicase (the orange
      // block)" over a figure whose enzymes are violet — figureFidelity.ts).
      // Only a SCENE states its colours, so only a scene is checked.
      try {
        const onScreen = visualFired || (resolvedVisualDecision?.session?.turns ?? 0) > 0
        const payload = resolvedVisualDecision?.graphical ? resolvedVisualDecision.payload : null
        if (onScreen && payload?.renderer === 'scene') {
          const { enforceFigureColours, enforcePartColours, sceneColourFamilies } = await import('@/lib/teaching/visual/figureFidelity')
          const fidelity = enforceFigureColours(cleanText, sceneColourFamilies(payload.sceneSpec))
          if (fidelity.changed) {
            console.warn('[figure-fidelity] ' + JSON.stringify({
              event: 'absent-colour-removed', conceptId: resolvedConceptId ?? null, removed: fidelity.removed,
            }))
            cleanText = fidelity.text
          }
          // A colour on screen is not yet a colour on THAT part ("the green arc" over a grey arc and a green label).
          const partFidelity = enforcePartColours(cleanText, payload.sceneSpec)
          if (partFidelity.changed) {
            console.warn('[figure-fidelity] ' + JSON.stringify({
              event: 'part-colour-removed', conceptId: resolvedConceptId ?? null, removed: partFidelity.removed,
            }))
            cleanText = partFidelity.text
          }
        }
      } catch (err) {
        console.warn('[figure-fidelity] check skipped:', err)
      }

      // A LEARNER'S OWN INCIDENTAL PHRASING MUST NEVER BECOME A NEW LESSON
      // TOPIC. Real-student session (2026-09): mid-Idioms-lesson, the
      // learner wrote "...you teach me this one at start" (no question),
      // and two turns later the model built an entire unrelated mini-lesson
      // — "**Teaching 'one at start'**" — around a peanut-butter-sandwich
      // recipe, complete with its own practice question. See
      // topicDrift.ts's module docblock for why this is deliberately NOT a
      // general topic-relevance check (that would strip this tutor's own
      // best behaviour, cross-domain analogies) and NOT a bare heading
      // check (that would strip legitimate new-vocabulary introductions,
      // e.g. a real Idioms lesson explaining a NEW idiom) — only a phrase
      // lifted verbatim from the learner's own non-question wording fires.
      try {
        const { stripLearnerPhraseDrift } = await import('@/lib/teaching/topicDrift')
        const { detectLearnerQuestion: detectLearnerQuestionForDrift } =
          await import('@/lib/teaching/conversationState')
        const drift = stripLearnerPhraseDrift({
          text: cleanText,
          recentMessages: historyMessages,
          currentMessage: message,
          excursionActive: resolvedExcursionActive === true,
          learnerAskedDirectQuestion: detectLearnerQuestionForDrift(message),
        })
        if (drift.stripped) {
          console.warn('[topic-drift] ' + JSON.stringify({
            event: 'learner-phrase-drift-stripped',
            conceptId: resolvedConceptId ?? null,
            removedPhrase: drift.removedPhrase,
          }))
          cleanText = drift.text
        }
      } catch (err) {
        // A repair must never break a turn.
        console.warn('[topic-drift] check skipped:', err)
      }

      // A SIMULATION'S ANSWERS ARE THE LEARNER'S TO FIND. The prompt asks the
      // tutor not to state them; this removes the sentences that still do
      // (simulationPrompt.ts — measured ignored in production, 2026-09-29).
      try {
        const { stripSimulationGiveaways } = await import('@/lib/teaching/visual/simulationPrompt')
        const spoil = stripSimulationGiveaways(cleanText, resolvedVisualDecision, learnerAuthoredMessage, {
          answeredQuiz: mcqGradeHoisted && pendingMcqHoisted ? { question: pendingMcqHoisted.question } : null,
        })
        if (spoil.removed.length) {
          console.warn('[simulation-giveaway] ' + JSON.stringify({
            event: 'prediction-answer-stripped',
            conceptId: resolvedConceptId ?? null,
            removed: spoil.removed.map((r) => r.slice(0, 120)),
          }))
          cleanText = spoil.text
        }
      } catch (err) {
        // A repair must never break a turn.
        console.warn('[simulation-giveaway] check skipped:', err)
      }

      // A DELIVERED FIGURE MUST BE INTRODUCED, NOT JUST ATTACHED.
      // Real-student session (2026-09): a requested diagram sometimes
      // appeared with the reply carrying no reference to it at all — nothing
      // telling the learner what the new picture was for. See
      // visualAcknowledgement.ts for why this is safe to add deterministically
      // (it only ever appends a sentence built from the already-admitted
      // asset's own fields, never a new claim) and why it is scoped to the
      // turn that actually introduces the figure.
      try {
        const { ensureVisualAcknowledged } = await import('@/lib/teaching/visual/visualAcknowledgement')
        // Typed Turn Contract Batch 5: reuses `resolvedVisualDecision`.
        // PHYS-022 re-drive (2026-10-05): a degraded turn ("my answer didn't
        // come through") must not go on to say "Study it while I explain" —
        // there is no explanation coming.
        const { isDegradedProvider: degradedForAck } = await import('@/lib/eos-runtime/degradedMode')
        // BIO-020 (2026-10-05, biology run, 111 occurrences): a figure re-attached
        // later in the same lesson was announced again with the stock line
        // ("Take a look at the process beside this message — it shows …") after
        // replies about something else. Announced once per lesson, unless the
        // learner asked to see a picture.
        const ack = degradedForAck(provider)
          ? { appended: false, text: cleanText }
          : ensureVisualAcknowledged(cleanText, resolvedVisualDecision,
            figureIntroducedThisTurn && visualFired
              && (learnerRequestHoisted === 'diagram'
                || !snapshotRRMLog.some((e) => e.matchedConcept != null && e.matchedConcept === (resolvedVisualDecision?.asset?.conceptId ?? resolvedConceptId))),
            serveLessonComplete || /\[LESSON_COMPLETE\]/i.test(cleanText))
        if (ack.appended) {
          console.warn('[visual-acknowledgement] ' + JSON.stringify({
            event: 'unacknowledged-figure-introduced',
            conceptId: resolvedConceptId ?? null,
          }))
          cleanText = ack.text
        }
      } catch (err) {
        // A repair must never break a turn.
        console.warn('[visual-acknowledgement] check skipped:', err)
      }

      // THE LESSON PLAN IS NOT THE LESSON. The EXPLANATION SEQUENCING LAW in
      // client.ts states the ORDER to introduce an idea in; the model reads it
      // as a FORMAT and prints the stage names as section headings, handing the
      // learner the scaffolding. Measured in two of four live sessions run back
      // to back on the real account, 2026-08-27 — the ordinary case, not a
      // corner. Only marked-up labels are removed and the teaching under them
      // is kept; see scaffoldHeadings.ts for why this cannot eat prose.
      try {
        const { stripScaffoldHeadings } = await import('@/lib/teaching/scaffoldHeadings')
        const scaffold = stripScaffoldHeadings(cleanText)
        if (scaffold.removed.length > 0) {
          console.warn('[scaffold-headings] ' + JSON.stringify({
            event: 'stage-labels-stripped',
            conceptId: resolvedConceptId ?? null,
            removed: scaffold.removed,
          }))
          cleanText = scaffold.text
        }
      } catch (err) {
        console.warn('[scaffold-headings] check skipped:', err)
      }

      // THE TUTOR TOLD THE LEARNER WHAT THEY HAD SAID, AND IT WAS NOT TRUE.
      //
      // MEASURED live 2026-09-01, real account, phys.mech.friction, turn one.
      // The learner's entire message was "harder". The reply was "So you're
      // saying the book is harder to slide when you press it down BECAUSE THE
      // NORMAL FORCE INCREASES. Is that right?" — the learner had not said
      // that and had never heard the term; one turn later they wrote "i dont
      // really know what normal force means".
      //
      // A learner who says yes has then "demonstrated" an understanding the
      // TUTOR supplied, and every downstream reader records it as theirs. That
      // is hollow advancement manufactured rather than claimed, at OBSERVE, the
      // rung whose whole job is finding out what the learner actually thinks.
      //
      // Removes the unsupported clause and writes no replacement — see
      // attributionGuard.ts, including its note on what this deliberately does
      // NOT fix (the mirroring itself, which is semantic).
      try {
        const { stripFabricatedAttribution } = await import('@/lib/teaching/attributionGuard')
        const attributed = stripFabricatedAttribution(cleanText, message)
        if (attributed.removed) {
          console.warn('[attribution] ' + JSON.stringify({
            event: 'fabricated-learner-reasoning-stripped',
            conceptId: resolvedConceptId ?? null,
            removed: attributed.removed,
          }))
          cleanText = attributed.text
        }
      } catch (err) {
        console.warn('[attribution] check skipped:', err)
      }

      // ── AND THE MIRROR ITSELF, WHEN THE SERVER GRADED THE ANSWER ──────────
      //
      // The note above says this deliberately does NOT fix the mirroring,
      // "which is semantic". True for a free-response answer. NOT true when
      // the turn being mirrored was an MCQ the server graded against an
      // authored key — there the verdict is not a judgement to invent, it is
      // a value already computed a few hundred lines up.
      //
      // MEASURED live (phys.mech.friction, 2026-09-01, deployed app):
      //   learner: "40 N — friction always equals μ_s × N"
      //   tutor:   "So you're saying the friction force is 40 N. Is that right?"
      //   isMirrorTurn -> true (overlap 0.33), [mcq-grade] -> correct: false
      // The learner gave a wrong answer and was asked to confirm it, by a
      // server that knew it was wrong and knew the right one.
      //
      // With no grade this is a no-op and the detector's directive (injected
      // on the NEXT turn) remains the only handling, exactly as before.
      try {
        const { repairMirrorWithVerdict } = await import('@/lib/teaching/attributionGuard')
        const mirrored = repairMirrorWithVerdict({
          text: cleanText,
          learnerMessage: message,
          // The SAME derivation the gate's own reveal uses (see `justGraded`
          // above): the option text comes from the `pendingMcqHoisted` the
          // answer was graded against, so the two sentences cannot disagree
          // about the same item.
          //
          // `&& !unauthoredKeyGradeHoisted` added 2026-09-14 — same reasoning as
          // `justGraded` above and as `correctForConfirmation` a few thousand
          // lines up: this mirror confirms/corrects the learner's OWN restated
          // answer with the verdict stated as fact, which carries the identical
          // risk when the key behind it was model-invented and possibly wrong.
          //
          // Typed Turn Contract Batch 3: `gradeForVerdict !== null` — see that
          // const's own comment.
          graded: gradeForVerdict
            ? {
                correct: gradeForVerdict.correct,
                correctOptionText:
                  pendingMcqHoisted?.options?.[pendingMcqHoisted.correctIndex] ?? null,
              }
            : null,
        })
        if (mirrored.repaired) {
          console.warn('[mirror] ' + JSON.stringify({
            event: 'mirror-replaced-with-server-verdict',
            conceptId: resolvedConceptId ?? null,
            reason: mirrored.reason,
          }))
          cleanText = mirrored.text
          // QA 2026-10-03 (math.arith.fraction-addition): the whole reply was
          // the verdict, a bare "That's right." — no reason given. It takes the
          // same one regeneration as the gate-contract stub (repairStubReply).
          mirrorStubHoisted = mirrored.text
        }
      } catch (err) {
        console.warn('[mirror] verdict repair skipped:', err)
      }

      // ── A STUB IS NOT A REPLY (2026-09-30) ────────────────────────────────
      // When a clean-up step (confirm-back strip, repeat guard) leaves no real
      // reply, regenerate ONCE with the missing piece stated — why the answer
      // was right/wrong, or a direct reply — instead of serving a stub or the
      // concept-fallback line. Returns null when no repair was made; the
      // callers' existing fallbacks then apply unchanged. See confirmBackRepair.ts.
      const repairStubReply = async (
        stub: string,
        source: string,
        // `override`: a caller that has already judged the reply a non-answer supplies its own instruction and its own acceptance test
        // (the no-picture repair); the call site, the routing arguments and the failure handling stay this function's.
        override?: { appendix: string; accept: (retry: string) => string | null; /** a small clean prompt: replaces the whole history and system prompt (cleanRegenerate) */ messages?: Array<{ role: 'user' | 'assistant'; content: string }>; system?: string },
      ): Promise<string | null> => {
        const { needsRepair, buildConfirmBackRepairAppendix, mergeRepair, dropQuestionSentences } = await import('@/lib/teaching/confirmBackRepair')
        // An appended figure pointer is not a reply: judge the stub without it
        // and put it back after the repair (see splitVisualPointer).
        const { splitVisualPointer } = await import('@/lib/teaching/visual/visualAcknowledgement')
        const { body: stubBody, pointer: stubPointer } = splitVisualPointer(stub)
        if (serveLessonComplete || (!override && !needsRepair(stubBody))) return null
        try {
          const { stripConfirmBack } = await import('@/lib/teaching/attributionGuard')
          const opts = pendingMcqHoisted?.options
          const chosenIdx = mcqGradeHoisted?.chosenIndex
          const appendix = buildConfirmBackRepairAppendix({
            questionFollows: mcqHoisted !== null,
            cause: source === 'gate-contract' ? 'question-cut' : 'confirm-back',
            graded: gradeForVerdict,
            chosenOption: Array.isArray(opts) && typeof chosenIdx === 'number' ? opts[chosenIdx] ?? null : null,
            correctOption: Array.isArray(opts) && typeof pendingMcqHoisted?.correctIndex === 'number' ? opts[pendingMcqHoisted.correctIndex] ?? null : null,
          })
          llmCallCount++ // instrumentation only (stub repair)
          const routed = await routeAI(
            override?.messages ?? [...historyMessages, { role: 'user', content: message }],
            override?.system ?? (systemPrompt + (override ? override.appendix : appendix) + resolvedOutputLanguageBlock),
            country, 2048, teachingLang,
            { userId, subject: learnSession.subject.slug },
            groqModelOverride,
            undefined,
            forceProvider,
          )
          if (override) {
            const accepted = override.accept(routed.text ?? '')
            console.log('[stub-repair] ' + JSON.stringify({ source, repaired: accepted !== null, chars: (accepted ?? '').length }))
            return accepted
          }
          // The retry passes the same strip; a second confirm-back is not served.
          // Internal annotation tags are parsed out of the MAIN reply earlier in the pipeline; a regenerated reply skips that step, so they
          // are removed here (an `<!--ATTEMPT …-->` reached a learner through the no-picture repair on 2026-10-20).
          const { stripAttemptTag: stripAttemptTagRetry } = await import('@/lib/teaching/attemptVectorSignal')
          const retry = stripConfirmBack(stripAttemptTagRetry(routed.text ?? ''))
          let retryText = retry.text
          try {
            const { stripSimulationGiveaways } = await import('@/lib/teaching/visual/simulationPrompt')
            retryText = stripSimulationGiveaways(retryText, resolvedVisualDecision, learnerAuthoredMessage, {
              answeredQuiz: mcqGradeHoisted && pendingMcqHoisted ? { question: pendingMcqHoisted.question } : null,
            }).text
          } catch { /* optional backstop */ }
          // A question card follows: a repair that asks its own question is
          // the two-questions-at-once shape the cut existed to prevent. Its
          // question sentences go and its teaching stays; only a retry that
          // was nothing but questions is discarded.
          // The gate-contract cut exists to stop an ungraded question, card or
          // no card, so its repair may not bring one back either.
          const noQuestionAllowed = mcqHoisted !== null || source === 'gate-contract'
          if (noQuestionAllowed && /\?/.test(retryText)) retryText = dropQuestionSentences(retryText)
          if (noQuestionAllowed && (/\?/.test(retryText) || needsRepair(retryText))) {
            console.log('[stub-repair] ' + JSON.stringify({ source, repaired: false, reason: 'repair-asked-a-question-beside-the-card' }))
            return null
          }
          const merged = mergeRepair(stubBody, retryText)
          const repaired = !needsRepair(merged)
          console.log('[stub-repair] ' + JSON.stringify({ source, repaired, retryStripped: retry.stripped, chars: merged.length }))
          return repaired ? (stubPointer ? `${merged}\n\n${stubPointer}` : merged) : null
        } catch (regenErr) {
          console.warn('[stub-repair] regeneration failed:', regenErr)
          return null
        }
      }

      // ── NOTHING LEFT TO SHOW: TEACH, DON'T SERVE THE KG INTRO LINE (2026-12-10, live batch 13) ─────
      // Two late fallbacks replace an emptied reply with the concept's intro sentence ("In this lesson on X we will look at …"), which teaches nothing
      // on a "what is next" turn. Before using it, one regeneration that is told to teach the next idea and not to ask. Null when none is usable;
      // the callers' fallbacks then apply unchanged.
      // A regeneration on a SMALL clean prompt (live loop batch 19): under the full tutor prompt the turn's own directive outranked the repair appendix and the retry came
      // back as a confirm-back the strip emptied. `task` is the whole user message; `finish` may veto a usable text (null) — it sees the text after the question sentences are dropped.
      const cleanRegenerate = async (why: string, attemptNo: number, task: string, finish: (t: string) => string | null): Promise<string | null> => {
        if (serveLessonComplete) return null
        const { stripAttemptTag: stripAttemptTagCr } = await import('@/lib/teaching/attemptVectorSignal')
        const { stripConfirmBack: stripCbCr } = await import('@/lib/teaching/attributionGuard')
        const { dropQuestionSentences: dropQsCr } = await import('@/lib/teaching/confirmBackRepair')
        const { stripProseMultipleChoice: stripPmCr } = await import('@/lib/teaching/proseMcqGuard')
        // Goes through repairStubReply (the one provider call site the stub repairs share), with its history and system prompt replaced.
        return repairStubReply('', why, {
          appendix: '',
          messages: [{ role: 'user', content: task }],
          system: 'You are a warm, precise tutor writing one short teaching reply. Use only what the lesson concept covers.' + resolvedOutputLanguageBlock,
          accept: (retry) => {
            let t = stripCbCr(stripAttemptTagCr(retry).replace(/<!--[\s\S]*?-->/g, '')).text.trim()
            // Only authored cards are asked: a lettered A)/B) question written by a regeneration is dropped, not shown (live weak-English batch 3, math T9).
            t = stripPmCr(t).text.trim()
            if (/\?/.test(t)) t = dropQsCr(t).trim()
            const words = t.split(/\s+/).filter(Boolean).length
            const reason = words < 12 ? 'short' : /\?/.test(t) ? 'question' : /:\s*$/.test(t) ? 'colon' : 'ok'
            const finished = reason === 'ok' ? finish(t) : null
            console.log('[teaching-regen] ' + JSON.stringify({ why, attempt: attemptNo, reason: finished === null && reason === 'ok' ? 'vetoed' : reason, rawChars: retry.length, words, head: t.slice(0, 90) }))
            return finished
          },
        })
      }

      const regenerateTeaching = async (why: string, opts?: { simplify?: boolean }): Promise<string | null> => {
        const simplifyLine = opts?.simplify ? ' The learner asked for easier words: say the idea of your previous message AGAIN in very simple English (sentences of at most 12 words, everyday words, one small example) instead of teaching a new idea.' : ''
        const { stripAttemptTag: stripAttemptTagRt } = await import('@/lib/teaching/attemptVectorSignal')
        const { stripConfirmBack: stripCbRt } = await import('@/lib/teaching/attributionGuard')
        const { dropQuestionSentences: dropQsRt } = await import('@/lib/teaching/confirmBackRepair')
        const { stripProseMultipleChoice: stripPmRt } = await import('@/lib/teaching/proseMcqGuard')
        // Live loop batch 14: after an open question ("Why must the fuse be in the live wire?") the learner said "please continue"; every regeneration
        // asked another question or restated them and the KG intro line was served. The unanswered question is named so the retry ANSWERS it.
        let ownQuestion = ''
        let lastTutorText = ''
        try {
          const lastTutor = historyScope.messages.find((m) => m.role !== MessageRole.USER)
          lastTutorText = String(lastTutor?.content ?? '').slice(0, 900)
          const qs = String(lastTutor?.content ?? '').replace(/\*\*/g, '').split(/(?<=[.!?])\s+/).filter((x) => /\?\s*$/.test(x.trim()))
          ownQuestion = (qs[qs.length - 1] ?? '').trim().slice(0, 240)
        } catch { /* no hint */ }
        // The concept's own KG description grounds the stricter second attempt (retrieval, not invention).
        let conceptLine = ''
        try {
          const { getKGNode: kgRt } = await import('@/lib/curriculum/knowledgeGraph')
          const nodeRt = resolvedConceptId ? kgRt(resolvedConceptId) : null
          if (nodeRt?.title && nodeRt.description) conceptLine = `${nodeRt.title}: ${nodeRt.description}`.slice(0, 500)
        } catch { /* no grounding line */ }
        const attempt = (n: 1 | 2) => repairStubReply('', why, {
          appendix: '\n\nOUTPUT REJECTED (server-side check). Your reply held nothing to show the learner (it announced a question that never came, or only restated their words). ' +
            (ownQuestion ? `Your previous message asked "${ownQuestion}" and the learner asked to continue without answering. Answer that question yourself in one or two sentences, then ` : '') +
            'Teach the NEXT single idea of this lesson in 2 to 4 sentences, using only what this lesson covers. Do NOT ask a question and do NOT announce one.' + simplifyLine +
            (n === 2 && conceptLine ? ` Your last attempt was still unusable. Write exactly three plain sentences that explain one part of this, in your own words: ${conceptLine}. Start directly with the content (no greeting, no "so you", no question).` : ''),
          accept: (retry) => {
            let t = stripCbRt(stripAttemptTagRt(retry).replace(/<!--[\s\S]*?-->/g, '').replace(/^\s*VISUAL:\s*\S+\s*$/gim, '')).text.trim()
            t = stripPmRt(t).text.trim()
            // A retry that teaches and then asks a question keeps its teaching (live loop batch 16: every retry was discarded for one trailing question).
            if (/\?/.test(t)) t = dropQsRt(t).trim()
            const words = t.split(/\s+/).filter(Boolean).length
            const reason = words < 12 ? 'short' : /\?/.test(t) ? 'question' : /:\s*$/.test(t) ? 'colon' : 'ok'
            console.log('[teaching-regen] ' + JSON.stringify({ why, attempt: n, reason, rawChars: retry.length, words, head: t.slice(0, 90) }))
            return reason === 'ok' ? t : null
          },
        })
        // Live loop batch 19 ([teaching-regen] logs): attempts under the full tutor prompt kept coming back as a confirm-back that the strip emptied
        // ("Let me know if I've captured your meaning correctly.", "I'm glad it's clicking."), because the turn's own directive outranks the appendix.
        // The last attempt therefore runs on a SMALL clean prompt: the concept, the tutor's previous message and the learner's one-line reply.
        const attemptClean = async (): Promise<string | null> => {
          if (!conceptLine) return null
          return cleanRegenerate(why, 3,
            `Lesson concept — ${conceptLine}\n\nYour previous message to the learner:\n"""${lastTutorText}"""\n\nThe learner replied only: "${String(message).slice(0, 200)}" (they want to continue).\n\n` +
            (ownQuestion ? `You had asked: "${ownQuestion}". Answer that yourself first. ` : '') +
            'Now write your next reply: 2 to 4 plain sentences that teach the NEXT idea of this concept. Teaching only: do not greet, do not say they are right or that it clicked, do not restate what they said, do not ask a question, do not ask them to confirm anything.' + simplifyLine,
            (t) => t)
        }
        return (await attempt(1)) ?? (await attempt(2)) ?? (await attemptClean())
      }

      // ── THE CONFIRM-BACK, WHEREVER IT SITS (2026-09-28) ───────────────────
      // After the verdict repair above (which needs the whole-turn mirror to
      // replace it with the grade): any remaining "So you're saying … Is that
      // right?" / "have I got that right?" / "Let me know if that's correct."
      // is removed and the teaching around it kept. See stripConfirmBack.
      try {
        const { stripConfirmBack } = await import('@/lib/teaching/attributionGuard')
        const cb = stripConfirmBack(cleanText)
        if (cb.stripped) {
          let next = cb.text
          // ONE REGENERATION when the strip left no real reply (a bare
          // "Not quite — the answer is: X", or nothing). See confirmBackRepair.ts.
          // A second try when the first retry was itself a confirm-back or failed: the alternative is the KG intro sentence again, which
          // taught nothing on a "please continue" turn (live 2026-10-19, chemistry and CS: "In this lesson on X we will look at ...").
          next = (await repairStubReply(next, 'confirm-back')) ?? (await repairStubReply(next, 'confirm-back')) ?? next
          const { splitVisualPointer: splitCb } = await import('@/lib/teaching/visual/visualAcknowledgement')
          const cbPointer = splitCb(next)
          if (!cbPointer.body.trim()) {
            if (mcqHoisted) {
              next = 'Let me check your thinking with this.'
            } else {
              // One teaching regeneration (it answers the learner's unanswered question) before the KG intro line.
              let regenCb: string | null = null
              try { regenCb = await regenerateTeaching('confirm-back-fallback') } catch { /* the KG fallback stands */ }
              if (regenCb) next = regenCb
              else {
                const { getKGNode } = await import('@/lib/curriculum/knowledgeGraph')
                const node = resolvedConceptId ? getKGNode(resolvedConceptId) : null
                const { conceptFallbackText } = await import('@/lib/teaching/conceptFallback')
                next = node?.title && node.description ? conceptFallbackText(node.title, node.description) : "Good — let's keep going."
              }
            }
            if (cbPointer.pointer) next = `${next}\n\n${cbPointer.pointer}`
          }
          console.log('[confirm-back] ' + JSON.stringify({ stripped: true, emptied: !splitCb(cb.text).body.trim(), charsBefore: cleanText.length, charsAfter: next.length }))
          cleanText = next
        }
      } catch { /* non-fatal — a repair must never break a turn */ }

      // The gate-contract cut (above) can leave the same kind of stub the
      // confirm-back strip does. Same one regeneration, attributed to its stage.
      // Later steps may have appended a figure pointer after the stub, so the
      // stub is matched as the reply's opening and only that part is replaced.
      if (gateContractStubHoisted && cleanText.startsWith(gateContractStubHoisted)) {
        try {
          const repaired = await repairStubReply(gateContractStubHoisted, 'gate-contract')
          if (repaired) cleanText = repaired + cleanText.slice(gateContractStubHoisted.length)
        } catch { /* non-fatal — a repair must never break a turn */ }
      }
      // The mirror repair's verdict-only reply ("That's right.", or "Not quite —
      // the answer is: X") is a stub too; the same one regeneration says why.
      if (mirrorStubHoisted && cleanText.startsWith(mirrorStubHoisted)) {
        try {
          const repaired = await repairStubReply(mirrorStubHoisted, 'mirror')
          if (repaired) cleanText = repaired + cleanText.slice(mirrorStubHoisted.length)
        } catch { /* non-fatal — a repair must never break a turn */ }
      }

      // CHEM-044 / CHEM-024: the kernel blocked every question this turn
      // (QL1 — nothing taught yet), no card is on screen, and the learner asked
      // nothing; a reply that sets a problem or asks about an attempt never
      // made keeps only its teaching. A reply left with no teaching gets the
      // same one regeneration as the gate-contract cut, which forbids a question.
      if (resolvedLegalityBlockedReason === 'QL1_NO_ANSWERABLE_SOURCE' && mcqHoisted === null && resolvedQuestionServed === null
        && !(await import('@/lib/teaching/conversationState')).detectLearnerQuestion(learnerAuthoredMessage)
        && !(await import('@/lib/teaching/mcq')).readsAsRequestToTutor(learnerAuthoredMessage)) {
        try {
          const { dropUntaughtWorkDemands, needsRepair } = await import('@/lib/teaching/confirmBackRepair')
          const cut = dropUntaughtWorkDemands(cleanText)
          if (cut.removed.length > 0) {
            const repaired = needsRepair(cut.text) ? await repairStubReply(cut.text, 'gate-contract') : null
            console.warn('[ql1-work-demand] ' + JSON.stringify({
              conceptId: resolvedConceptId ?? null, removed: cut.removed.map((r) => r.slice(0, 160)).slice(0, 4),
              charsBefore: cleanText.length, charsAfter: (repaired ?? cut.text).length, regenerated: repaired !== null,
            }))
            if (repaired) cleanText = repaired
            else if (!needsRepair(cut.text)) cleanText = cut.text
          }
        } catch { /* non-fatal — a repair must never break a turn */ }
      }

      // CHEM-079: after "ok" or a request, a question about an attempt or a
      // belief the learner never stated ("How did you decide…?", "walk me
      // through how you thought…") is removed; a reply left with no teaching
      // gets the same one regeneration, which allows no question.
      if (mcqGradeHoisted === null && !serveLessonComplete) {
        try {
          const { isBareAcknowledgement } = await import('@/lib/teaching/masteryGate')
          const { readsAsRequestToTutor } = await import('@/lib/teaching/mcq')
          if (isBareAcknowledgement(learnerAuthoredMessage) || readsAsRequestToTutor(learnerAuthoredMessage)) {
            const { dropPresupposedAttemptQuestions, needsRepair } = await import('@/lib/teaching/confirmBackRepair')
            const cut = dropPresupposedAttemptQuestions(cleanText)
            if (cut.removed.length > 0) {
              const repaired = needsRepair(cut.text) ? await repairStubReply(cut.text, 'gate-contract') : null
              console.warn('[presupposed-attempt] ' + JSON.stringify({
                conceptId: resolvedConceptId ?? null, removed: cut.removed.map((r) => r.slice(0, 160)).slice(0, 3), regenerated: repaired !== null,
              }))
              if (repaired) cleanText = repaired
              else if (!needsRepair(cut.text)) cleanText = cut.text
            }
          }
        } catch { /* non-fatal — a repair must never break a turn */ }
      }

      // ── A PARAGRAPH THE LEARNER HAS ALREADY READ IS NOT SENT AGAIN ────────
      // (2026-09-28, the C7 repeat channel.) The model recites a long authored
      // paragraph served earlier in the session even with the already-served
      // guard firing and nothing retrieved into the prompt. Checked against the
      // UNCOMPACTED stored tutor messages. See dropRepeatedParagraphs.
      if (!serveLessonComplete) {
        try {
          const { dropRepeatedParagraphs } = await import('@/lib/teaching/historyCompaction')
          const priorTutor = historyScope.messages
            .filter((m) => m.role !== MessageRole.USER)
            .map((m) => m.content)
          const rep = dropRepeatedParagraphs(cleanText, priorTutor)
          if (rep.dropped > 0) {
            let next = rep.text
            next = (await repairStubReply(next, 'repeat-guard')) ?? next
            // A few words left after the repeated paragraphs went are an orphaned tail, not a reply (live batch 25, physics: "Each step let the unwanted units cancel, leaving only
            // metres per second—the correct SI unit for speed." as the whole answer to "please continue"): one teaching regeneration replaces it.
            try {
              const { splitVisualPointer: splitOrphan } = await import('@/lib/teaching/visual/visualAcknowledgement')
              const orphan = splitOrphan(next)
              // Also a reply whose head the guard removed and that now OPENS on a dependent word ("Its molecule has a positively-charged head …", "Because it is a bacterium, …", "A vector, on the
              // other hand, …": three of five lessons on the test1 account, loop batch 7) has lost the sentence that named what it refers to.
              const dependentOpener = rep.dropped > 0 && /^(?:its|it|this|these|those|that|they|their|because\s+(?:it|they|this)|on\s+the\s+other\s+hand|however|also|then|so|therefore|thus|instead|similarly|meanwhile|in\s+addition|furthermore|moreover|but|and)\b/i.test(orphan.body.trim().replace(/^[*_\s"“]+/, '')) || /^[A-Za-z]+,?\s+on\s+the\s+other\s+hand\b/i.test(orphan.body.trim().replace(/^[*_\s"“]+/, '')) || /^an?\s+\w+,\s+on\s+the\s+other\s+hand\b/i.test(orphan.body.trim())
              if (!mcqHoisted && orphan.body.trim() && (orphan.body.split(/\s+/).filter(Boolean).length < 30 || dependentOpener)) {
                const regenOrphan = await regenerateTeaching('repeat-guard-remainder')
                if (regenOrphan) next = orphan.pointer ? `${regenOrphan}\n\n${orphan.pointer}` : regenOrphan
              }
            } catch { /* the remainder stands */ }
            const { splitVisualPointer: splitRg } = await import('@/lib/teaching/visual/visualAcknowledgement')
            const rgPointer = splitRg(next)
            if (!rgPointer.body.trim()) {
              if (mcqHoisted) {
                next = 'Let me check your thinking with this.'
              } else {
                const { getKGNode } = await import('@/lib/curriculum/knowledgeGraph')
                const node = resolvedConceptId ? getKGNode(resolvedConceptId) : null
                const { conceptFallbackText } = await import('@/lib/teaching/conceptFallback')
                next = node?.title && node.description ? conceptFallbackText(node.title, node.description) : "Good — let's keep going."
              }
              if (rgPointer.pointer) next = `${next}\n\n${rgPointer.pointer}`
            }
            console.log('[repeat-guard] ' + JSON.stringify({ dropped: rep.dropped, emptied: !splitRg(rep.text).body.trim(), charsBefore: cleanText.length, charsAfter: next.length }))
            cleanText = next
          }
        } catch { /* non-fatal — a repair must never break a turn */ }
      }

      // ── A REWORDED REPEAT IS STILL A REPEAT (2026-12-10, live batch 10) ───
      // The same example served again in new words ("another example" gave the
      // cyclohexanone case four times). One regeneration that names what was
      // already taught; kept only when it is no longer a repeat, else the
      // original stands. Not on a graded turn or when a card follows (those
      // replies legitimately restate the question). See exampleRepeatGuard.ts.
      if (!serveLessonComplete && !mcqHoisted && !mcqGradeHoisted && learnerRequestHoisted !== 'diagram') {
        try {
          const erg = await import('@/lib/teaching/exampleRepeatGuard')
          const { splitVisualPointer: splitErg } = await import('@/lib/teaching/visual/visualAcknowledgement')
          const { getKGNode: kgErg } = await import('@/lib/curriculum/knowledgeGraph')
          const ergTitle = resolvedConceptId ? (kgErg(resolvedConceptId)?.title ?? null) : null
          const priorErg = historyScope.messages.filter((m) => m.role !== MessageRole.USER).map((m) => String(m.content ?? ''))
          const ergBody = splitErg(cleanText).body
          const hit = erg.findRepeatedTutorMessage(ergBody, priorErg, ergTitle)
          if (hit) {
            const { stripAttemptTag: stripAttemptTagErg } = await import('@/lib/teaching/attemptVectorSignal')
            const { stripConfirmBack: stripCbErg } = await import('@/lib/teaching/attributionGuard')
            const namedErg = erg.findAllRepeatedTutorMessages(ergBody, priorErg, ergTitle).map((m) => priorErg[m.index])
            const attemptErg = (n: 1 | 2) => repairStubReply(cleanText, 'repeat-example', {
              appendix: erg.buildFreshContentAppendix(namedErg, n),
              accept: (retry) => {
                const untagged = stripCbErg(stripAttemptTagErg(retry).replace(/<!--[\s\S]*?-->/g, '').replace(/^\s*VISUAL:\s*\S+\s*$/gim, '')).text.trim()
                if (untagged.length < 150 || /\?\s*$/.test(untagged)) return null
                return erg.findRepeatedTutorMessage(untagged, priorErg, ergTitle) ? null : untagged
              },
            })
            // Two attempts, the second stricter, through the same call site.
            const attemptErgClean = async (): Promise<string | null> => {
              if (!ergTitle) return null
              const { getKGNode: kgErgC } = await import('@/lib/curriculum/knowledgeGraph')
              const nodeC = resolvedConceptId ? kgErgC(resolvedConceptId) : null
              return cleanRegenerate('repeat-example', 3,
                `Lesson concept — ${ergTitle}${nodeC?.description ? `: ${nodeC.description}` : ''}\n\nThe learner has ALREADY been shown these examples, so do not use them, their objects or their numbers: ` +
                namedErg.map((t, i) => `(${i + 1}) "${t.replace(/\s+/g, ' ').trim().slice(0, 200)}…"`).join(' ') +
                `\n\nThe learner said: "${String(message).slice(0, 200)}".\n\nWrite ONE new, clearly different worked example (a different object, substance or situation, with different numbers) of this concept in 3 to 5 plain sentences. Teaching only: no greeting, no question, no request to confirm.`,
                (t) => (erg.findRepeatedTutorMessage(t, priorErg, ergTitle) ? null : t))
            }
            const repairedErg = (await attemptErg(1)) ?? (await attemptErg(2)) ?? (await attemptErgClean())
            console.log('[repeat-example] ' + JSON.stringify({ conceptId: resolvedConceptId ?? null, shared: hit.shared, overlap: +hit.overlap.toFixed(2), repaired: repairedErg !== null }))
            if (repairedErg) {
              const ptr = splitErg(cleanText).pointer
              cleanText = ptr ? `${repairedErg}\n\n${ptr}` : repairedErg
            }
          }
        } catch { /* non-fatal — a repair must never break a turn */ }
      }

      // ── A RIGHT ANSWER IS NOT CREDITED TO THE PREVIOUS QUESTION ──────────
      // (2026-10-03, math.trig.unit-circle.) After a correct "(0, 1)" to the
      // 90° question the reply asked how the learner "decided that the point at
      // 180° should be (0, 1)" — the question before — and the next turn taught
      // that as fact. See staleQuestionAttribution.ts.
      if (!serveLessonComplete && mcqGradeHoisted?.correct === true && pendingMcqHoisted && typeof mcqGradeHoisted.chosenIndex === 'number') {
        try {
          const { dropStaleQuestionAttribution, previousCardQuestion, confirmGradedAnswer } = await import('@/lib/teaching/staleQuestionAttribution')
          const chosenOption = pendingMcqHoisted.options[mcqGradeHoisted.chosenIndex]
          const staleInput = {
            graded: { question: pendingMcqHoisted.question, options: pendingMcqHoisted.options },
            chosen: typeof chosenOption === 'string' ? chosenOption : '',
            // historyScope.messages is newest-first (loaded `createdAt desc`).
            previous: previousCardQuestion(
              [...historyScope.messages].reverse().filter((m) => m.role !== MessageRole.USER).map((m) => m.content),
              pendingMcqHoisted.question,
            ),
          }
          const stale = dropStaleQuestionAttribution({ text: cleanText, ...staleInput })
          if (stale.dropped.length > 0) {
            let next = stale.text
            next = (await repairStubReply(next, 'stale-question')) ?? next
            // The regeneration sees the same history and can write the same
            // attribution again (measured, 2026-10-03 09:36 UTC) — re-checked,
            // and a confirmation built from the graded card replaces it.
            const again = dropStaleQuestionAttribution({ text: next, ...staleInput })
            if (again.dropped.length > 0) next = confirmGradedAnswer(staleInput.graded.question, staleInput.chosen)
            if (!next.trim()) next = confirmGradedAnswer(staleInput.graded.question, staleInput.chosen)
            console.log('[stale-question] ' + JSON.stringify({ dropped: stale.dropped.map((d) => d.slice(0, 120)), repeatedByRepair: again.dropped.length > 0, charsBefore: cleanText.length, charsAfter: next.length }))
            cleanText = next
          }
        } catch { /* non-fatal — a repair must never break a turn */ }
      }

      // THE SAME QUESTION, ON SCREEN, TWICE.
      //
      // When the model writes its question inline as prose AND emits the
      // <!--MCQ--> tag, `stripMcqTags` removes only the machine tag: the prose
      // copy survives into the body, and LessonScreen then draws the tappable
      // widget from `activeMcq` underneath it. The learner reads the question,
      // then reads it again with buttons under it.
      //
      // Not a hypothetical — `appendMcqToHistoryText` was written in
      // 2026-08-16 for exactly this model behaviour, and its comment calls the
      // live turn "invisible" on the strength of the client drawing its wizard
      // from the `mcq` field. It does, and it also renders the body.
      //
      // Placed here so ONE deduplicated string reaches both the response and
      // `contentForHistory` below; the history append then contributes the
      // single canonical copy it was always meant to. Keyed on `mcqHoisted`
      // (this turn's newly tagged probe) rather than the served value, because
      // an ECHOED pending probe came from an earlier turn and cannot be
      // duplicated in this turn's prose.
      // A WITHHELD QUESTION MUST NOT SURVIVE IN THE PROSE. When the model both
      // tagged its item and wrote it out, dropping only the widget leaves the
      // learner reading a question with nothing to answer it with — and one
      // whose key the server has just decided it will not stand behind. Same
      // function, same reasoning as the duplication case below; the only
      // difference is which copy is the survivor (here, neither).
      const mcqForProseStrip = mcqHoisted ?? resolvedWithheldModelProbe
      if (mcqForProseStrip) {
        try {
          const { dropDuplicatedMcqProse } = await import('@/lib/teaching/mcq')
          const deduped = dropDuplicatedMcqProse(cleanText, mcqForProseStrip)
          if (deduped !== cleanText) {
            console.warn('[mcq] ' + JSON.stringify({
              event: 'duplicated-prose-question-dropped',
              conceptId: resolvedConceptId ?? null,
              charsBefore: cleanText.length,
              charsAfter: deduped.length,
            }))
            cleanText = deduped
          }
        } catch (err) {
          console.warn('[mcq] duplicate-prose check skipped:', err)
        }
      }

      // A card is on screen: no "let me know when you'd like another problem".
      if (mcqHoisted) {
        try {
          const { dropDeferredPracticeOffer } = await import('@/lib/teaching/gateAssessment')
          const trimmed = dropDeferredPracticeOffer(cleanText, true)
          if (trimmed !== cleanText) {
            console.log('[mcq] ' + JSON.stringify({ event: 'deferred-practice-offer-dropped', conceptId: resolvedConceptId ?? null }))
            cleanText = trimmed
          }
        } catch { /* a wording repair never breaks a turn */ }
      }

      // The model never saw a gate-selected question (owner G2, 2026-09-24), so
      // a closing "now a question on X" is a guess about X. See neutraliseBlindLeadIn.
      if (mcqHoisted && gateMcqHoisted && mcqHoisted.question === gateMcqHoisted.question) {
        try {
          const { neutraliseBlindLeadIn } = await import('@/lib/teaching/gateAssessmentRenderer')
          const bridged = neutraliseBlindLeadIn(cleanText, mcqHoisted.question)
          if (bridged !== cleanText) {
            console.log('[mcq] ' + JSON.stringify({ event: 'blind-lead-in-neutralised', conceptId: resolvedConceptId ?? null }))
            cleanText = bridged
          }
        } catch { /* a wording repair never breaks a turn */ }
      }

      // AN OPTION'S OWN TEXT REPEATING ITS LETTER LABEL. Measured live
      // (2026-09-20, chem.* Pericyclic Reactions, real account): every option
      // in a model-authored MCQ read "A) A [2+2] cycloaddition...", "B) B
      // Diels-Alder...", etc. — the lettering applied once by the model's own
      // prose, but each option's VALUE already carried a redundant leading
      // letter token. See duplicatedOptionLetterGuard.ts for the full
      // reproduction and why it only fires when EVERY option agrees.
      try {
        const { stripDuplicatedOptionLetter } = await import('@/lib/teaching/duplicatedOptionLetterGuard')
        const delettered = stripDuplicatedOptionLetter(cleanText)
        if (delettered.stripped) {
          console.warn('[mcq] ' + JSON.stringify({
            event: 'duplicated-option-letter-stripped',
            conceptId: resolvedConceptId ?? null,
          }))
          cleanText = delettered.text
        }
      } catch (err) {
        console.warn('[mcq] duplicated-option-letter check skipped:', err)
      }

      // ADR 15: create RRM entry after visual pipeline resolution.
      // Single-writer: this is the ONLY path that writes RRM entries.
      let rrmEntryThisTurn: import('@/lib/teaching/renderedRealityModel').RRMEntry | null = null
      if (visualFired) {
        try {
          const { createRRMEntry } = await import('@/lib/teaching/renderedRealityModel')
          const { describeVisualPayload } = await import('@/lib/teaching/visual/visualSemantics')
          const { evidenceFromPayload, evidenceForLog } = await import('@/lib/teaching/figureReference')
          rrmEntryThisTurn = createRRMEntry({
            visualType: responseVisual,
            visualSpec: detectedVisualSpec,
            sceneSpec: detectedSceneSpec,
            dynamicVisualizationCode,
            responseVisual,
            matchedConcept: resolvedConceptId ?? snapshotCurrentConceptId ?? resolvedLibraryConceptNodeId ?? null,
            turnNumber: snapshotRRMLog.length + 1,
            // Issue A (2026-10-10): what the renderer draws — its caption and
            // every label — kept so a later question about this figure is
            // answered from evidence (figureReference.figureEvidenceAnswer).
            drawn: (() => {
              try {
                const payload = detectedSceneSpec ? { renderer: 'scene', sceneSpec: detectedSceneSpec }
                  : detectedVisualSpec ? { renderer: 'spec', visualSpec: detectedVisualSpec }
                  : responseVisual ? { renderer: 'card', visualType: responseVisual } : null
                return evidenceForLog(evidenceFromPayload(payload as never, describeVisualPayload as never))
              } catch { return undefined }
            })(),
          })
        } catch { /* non-fatal — RRM is additive, absence = today's behavior */ }
      }

      // Teaching Strategy Engine outcome log (docs/STUDENT_MEMORY_AUDIT.md):
      // additive, fire-and-forget, non-fatal — records which strategy fired
      // and whether a visual ultimately rendered this turn, for future
      // strategy-effectiveness analysis. Never awaited, never throws, so it
      // cannot add latency or fail the turn.
      if (resolvedStrategy && resolvedOutputBias && userId) {
        void trackWrite(prisma.teachingStrategyEvent.create({
          data: {
            userId,
            topicSlug: resolvedStrategyTopicSlug ?? subjectCode,
            strategy: resolvedStrategy,
            outputBias: resolvedOutputBias.kind,
            visualFired,
            sessionId: sessionId ?? null,
          },
        }).catch(() => { /* non-fatal — outcome logging is purely additive */ }))
      }

      // P0 (Brain compliance validation) + P1 (production-validation
      // telemetry): after the response is finalized, verify it actually
      // followed the TeachingDecision the Brain computed this turn
      // (resolvedCueDecision/resolvedDispatchPlan — always computed, shadow
      // or active, see the CUE/dispatcher block above), and emit one
      // BrainEvent covering every field the milestone asks to measure.
      // Runs whether or not the flag is on, so shadow-mode data
      // accumulates evidence for whether flipping the default is safe.
      // Never blocks or alters the response — log-only, and never
      // silently ignored (recordCompliance always logs; violations log
      // at 'warn'; recordBrainEvent always emits the structured line).
      // ── ONE ASSESSMENT TURN = ONE CANONICAL QUESTION ────────────────────
      //
      // The gate block already tells the model, in the strongest terms a prompt
      // can: "do NOT list the options, do NOT ask any other question." In the
      // end-user smoke test it wrote its own four-option question anyway, on a
      // turn whose buttons carried a different authored probe — so whatever the
      // learner tapped would have been graded against a question they never
      // read.
      //
      // A prompt instruction is advisory. This is the same enforcement shape
      // `buildLessonCloseText` already uses: the runtime replaces the outgoing
      // text when the model has demonstrably broken a hard contract. It fires
      // ONLY on a detected enumerated option list, and ONLY when a canonical
      // probe is attached, so ordinary lead-in prose is never touched.
      //
      // The probe, its options, its correct index and the grade are untouched —
      // this decides which SENTENCE sits above a question the server chose.
      //
      // AND ON A HELD QUESTION TOO (live QA, 2026-09-30): the contract ran only
      // when a gate probe was attached THIS turn. With an authored question
      // already on screen (phys.particle.standard-model: "Yes/No" buttons) the
      // model printed its own A)–D) list; on phys.mod.diode-rectification it
      // asked "Which factor is the primary reason the peak output is lower…?"
      // above the held "What does a single diode do to an alternating supply?".
      // Whatever authored question this turn puts in front of the learner is the
      // one the prose must not compete with.
      const contractQuestion = resolvedGateMcq && mcqHoisted
        ? mcqHoisted
        : (resolvedQuestionServed?.assetId ? resolvedQuestionServed : null)
      if (contractQuestion) {
        try {
          const { enforceGateProbeContract } = await import('@/lib/teaching/gateProbeContract')
          const contract = enforceGateProbeContract({
            text: cleanText,
            leadIn: resolvedGateLeadIn,
            canonicalQuestion: contractQuestion.question,
            held: contractQuestion !== mcqHoisted || !resolvedGateMcq,
          })
          if (contract.replaced) {
            console.warn(
              '[learn/chat] GATE CONTRACT: model wrote its own options beside a canonical probe' +
              ` — prose replaced (reason=${contract.reason}, chars ${cleanText.length}->${contract.text.length})`,
            )
            cleanText = contract.text
            // A reply replaced wholesale still owes the learner the verdict on
            // the answer just graded. Synthetic-student smoke run, 2026-09-24:
            // a right answer came back as the bare "Here is your next
            // question." because the replacement dropped the confirmation
            // added earlier in the turn. Both helpers no-op when the text
            // already carries the verdict.
            if (correctForConfirmation !== null) {
              const { confirmCorrectAnswer: reconfirm } = await import('@/lib/teaching/answerConfirmation')
              const { stateCorrectionForWrongAnswer: recorrect } = await import('@/lib/teaching/wrongAnswerCorrection')
              cleanText = reconfirm({ text: cleanText, correct: correctForConfirmation, priorConfirmations: resolvedPriorConfirmations, learnerAnswer: message }).text
              cleanText = recorrect({ text: cleanText, correct: correctForConfirmation, probe: pendingMcqHoisted }).text
            }
          }
        } catch (err) {
          // A repair must never break a turn.
          console.warn('[learn/chat] gate contract enforcement skipped:', err)
        }
      }

      try {
        const { checkBrainCompliance } = await import('@/lib/understanding/execution')
        const { recordCompliance, recordBrainEvent } = await import('@/lib/understanding/brainMetrics')
        // Phase 10: the mandatory-protocol context. `mcqAttached` is the
        // turn's real assessment (an attached MCQ IS "another attempt", which
        // the close block forbids); `isFirstTurnOfEpisode` is the episode's
        // own freshness flag, reused rather than recomputed.
        const complianceResult = checkBrainCompliance(
          cleanText, resolvedDispatchPlan, resolvedCueDecision, visualFired,
          { mcqAttached: mcqHoisted !== null, isFirstTurnOfEpisode: resolvedSessionEpisodeFresh },
        )
        protocolComplianceStatus = complianceResult.status ?? null
        protocolComplianceViolation = complianceResult.violation ?? null
        recordCompliance(complianceResult)

        const explanationMemoryAvailable = assembled !== null
        // Phase 2: 'gate' is server-rendered, so it is no more "LLM used" than
        // 'memory' is. Reporting it as an LLM turn would make the dependency
        // metric this whole programme is measured by count its own saving as a
        // cost.
        const llmUsed = provider !== 'memory' && provider !== 'gate'
        recordBrainEvent({
          version: 1,
          timestamp: new Date().toISOString(),
          sessionId,
          userId,
          subjectSlug: learnSession.subject.slug,
          brainRuntimeActive,
          brainDecision: resolvedCueDecision?.decision ?? null,
          brainRuleId: resolvedCueDecision?.ruleId ?? null,
          compliant: resolvedDispatchPlan && resolvedCueDecision ? complianceResult.compliant : null,
          complianceReason: resolvedDispatchPlan && resolvedCueDecision ? complianceResult.reason : null,
          explanationMemoryAvailable,
          explanationMemoryHit: !llmUsed,
          fallbackReason: memoryFallbackReasonCode,
          llmUsed,
          provider,
          latencyMs: Date.now() - turnReceivedAt,
          recoveryTriggered: resolvedRecoveryKey !== null,
          recoveryKey: resolvedRecoveryKey,
          frustrationDetected: resolvedRecoveryKey === 'frustrated',
          questionLoopDetected: (resolvedConversationState?.consecutivePriorKnowledgeProbes ?? 0) >= 2,
          directInstructionTriggered: resolvedCueDecision?.decision === 'TEACH_DIRECTLY',
          brainLegacyDisagreement: explanationMemoryAvailable
            && resolvedDispatchPlan !== null && resolvedDispatchPlan.executor !== 'EXPLANATION_MEMORY',
          visualFired,
          responseLength: cleanText.length,
        })
      } catch (err) {
        console.warn('[learn/chat] Brain compliance/telemetry check skipped (never affects the turn):', err)
      }

      // The chat turn itself must never fail because of the AI-badge column
      // (P2022 "column does not exist" happens if a deploy's Prisma Client
      // ever runs ahead of an unapplied migration). Persisting `provider`
      // is a nice-to-have for the badge, not core to the turn — degrade to
      // writing the message without it rather than 500ing the whole chat.
      // THE FIGURE THIS MESSAGE SHOWED, recorded ON the message.
      //
      // Identity only — the same VisualSession the session slot already holds.
      // The payload is never copied: restoreVisualSession() re-derives it
      // through the resolver and the same admission gate this turn cleared, so
      // a history reload costs 0 LLM calls and 0 generation calls.
      //
      // Written ONLY when this turn actually put a figure on screen. A turn
      // that showed nothing stores null, which is what stops a later reload
      // from lending this message somebody else's picture.
      // D6 — A HELD LESSON FIGURE IS NOT THIS MESSAGE'S FIGURE.
      //
      // Found by reading the learner's own restored history after the
      // persistence fix shipped: two CATALYST answers had a FREE-BODY DIAGRAM
      // recorded beside them. Faithful to the screen — continuity keeps a
      // figure the learner is mid-read rather than yanking it away — but wrong
      // as a record. On screen it was a passing oddity; stored, it is a
      // permanent claim that this explanation had that picture.
      //
      // So: record the figure only when it depicts what this turn TAUGHT. An
      // excursion turn whose figure still belongs to the paused lesson records
      // nothing, and `restoreMessageVisuals` already treats absent as "this
      // message showed no figure" rather than "look elsewhere".
      //
      // Deliberately narrow — it changes what is WRITTEN, never what is shown.
      // Continuity on screen is untouched.
      //
      // EXTENDED for message-level visual ownership: `session.turns !== 0`
      // means this turn HELD an earlier turn's figure rather than introducing
      // one of its own (see figureIntroducedThisTurn above, same signal). A
      // held figure must not be recorded as this message's either — writing
      // it would silently reintroduce the duplicate-diagram defect on the
      // very next page reload, since `applyRestoredVisuals` re-attaches
      // whatever `/api/sessions/history` returns as this message's visual.
      const figureBelongsToThisTurn = (() => {
        // Typed Turn Contract Batch 5: reuses `resolvedVisualDecision`.
        const session = resolvedVisualDecision?.session
        if (!session) return false
        if (session.turns !== 0) return false
        const excursionOpen = resolvedExcursionDecision?.state.active === true
        if (!excursionOpen) return true
        const taught = resolvedExcursionDecision?.targetConceptId ?? null
        // An unresolved-topic excursion has no concept at all, so no figure can
        // depict it — nothing is recorded, which is the honest answer.
        if (!taught) return false
        return session.conceptId === taught
      })()

      // Typed Turn Contract Batch 5: reuses `resolvedVisualDecision`.
      const displayedVisualSession =
        resolvedVisualDecision?.graphical && resolvedVisualDecision.session && figureBelongsToThisTurn
          ? (resolvedVisualDecision.session as unknown as Prisma.InputJsonValue)
          : undefined

      // THE QUESTION AND ITS CHOICES, MADE PART OF DURABLE HISTORY.
      //
      // `mcqHoisted` (parsed by parseMcqTag) is a machine-readable tag that
      // stripMcqTags() already removed from `cleanText` before this point —
      // deliberately, so the LIVE bubble shows clean prose while the client
      // renders a tappable wizard from the separate `mcq` JSON field. But
      // that JSON field is never persisted anywhere: not on the Message row,
      // not in a second table. A history reload after the learner answers
      // (or logs back in) restored `content` alone and the question the
      // tutor actually asked was simply gone — the exact "second channel
      // that never reaches durable storage" defect class as the diagram
      // bug above, on a different field.
      //
      // Fix: bake a plain-text rendering of the question and its options
      // into what gets WRITTEN to `content`, reusing the one existing
      // conversation-history mechanism rather than adding a second one, per
      // the standing rule (no parallel MCQ persistence path). The LIVE
      // response the client renders this turn is untouched — `text:
      // cleanText` below still sends the clean version, so the tappable
      // wizard is drawn from `mcq`, never duplicated inline. Only a LATER
      // history reload ever sees this text, and by then the wizard has
      // already done its job or the turn is stale either way. The correct
      // answer is deliberately not marked in this text, matching what the
      // live wizard shows before a tap. Shared, unit-tested helper —
      // src/tests/mcqHistoryPersistence.test.ts — rather than inline logic.
      // ONE regeneration with an appendix, shared by the adaptation-shape check
      // (CHEM-015) and the analogy cap (CHEM-039) below: a single provider call
      // site; each caller keeps the result only if it complies.
      const regenerateWithAppendix = async (appendix: string): Promise<string> => {
        llmCallCount++ // instrumentation only (shape / analogy repair)
        const routedRe = await routeAI(
          [...historyMessages, { role: 'user', content: message }],
          systemPrompt + appendix + resolvedOutputLanguageBlock,
          country, 2048, teachingLang,
          { userId, subject: learnSession.subject.slug },
          groqModelOverride, undefined, forceProvider,
        )
        const { stripResidualMachineTags: sweepRe } = await import('@/lib/teaching/residualTagSweep')
        const { stripMcqTags: stripRe } = await import('@/lib/teaching/mcq')
        return sweepRe(stripRe(routedRe.text ?? '')).trim()
      }

      // CHEM-041 / CHEM-039: an empathy opener only for a struggle the learner
      // (runs BEFORE the shape check: a regeneration here must never undo the
      // "too many words" trim — measured live 2026-10-05, 1,361 -> 117 -> 798 chars)
      // voiced and never twice in four replies; an analogy at most twice in
      // four replies (past that, one regeneration without one). See reuseCaps.ts.
      if (!serveLessonComplete && provider !== 'degraded' && provider !== 'memory') {
        try {
          const caps = await import('@/lib/teaching/reuseCaps')
          const priorTutor = learnSession.messages
            .filter((m) => m.role === MessageRole.ASSISTANT && typeof m.content === 'string')
            .map((m) => m.content as string)
          const meta = caps.stripMetaTalk(cleanText)
          if (meta.removed.length > 0) {
            console.log('[meta-talk-stripped] ' + JSON.stringify({ removed: meta.removed.map((r) => r.slice(0, 120)).slice(0, 3) }))
            cleanText = meta.text
          }
          const emp = caps.stripEmpathyOpener(cleanText, learnerAuthoredMessage, priorTutor)
          if (emp.stripped) {
            console.log('[empathy-opener-cap] stripped a repeated or unprompted empathy opener')
            cleanText = emp.text
          }
          // CHEM-040 / CHEM-055: "i dont understand / why? / explain simpler"
          // answered with a fourth relay-baton analogy — one analogy in four
          // replies for every subject (was two outside mathematics).
          // "too many words" asks for FEWER words about the same idea; a new
          // story is not that (English real-learner run, 2026-10-17: a
          // remote-control comparison for "too many words" in a lesson with
          // no earlier analogy) — so no analogy at all on that request.
          const shorterAsked = (await import('@/lib/teaching/adaptationRequest')).adaptationKind(learnerAuthoredMessage) === 'shorter'
          if (caps.usesAnalogy(cleanText) && (shorterAsked || caps.analogyCapReached(priorTutor, 1))) {
            const retry = await regenerateWithAppendix(caps.NO_ANALOGY_APPENDIX)
            const kept = retry && !caps.usesAnalogy(retry) && (retry.match(/\S+/g) ?? []).length >= 12
            console.log('[analogy-cap] ' + JSON.stringify({ regenerated: true, kept }))
            if (kept) {
              const { splitVisualPointer: splitNa } = await import('@/lib/teaching/visual/visualAcknowledgement')
              const naPointer = splitNa(cleanText).pointer
              cleanText = naPointer ? `${retry}\n\n${naPointer}` : retry
            }
          }
        } catch { /* non-fatal — a repair must never break a turn */ }
      }

      // CHEM-001 / CHEM-015: "too many words", "example with numbers", "step by
      // step" — the reply must have the asked-for shape. Shorter is a trim to
      // whole sentences; numbers/steps get one regeneration with the shape
      // stated, kept only if it complies. See adaptationRequest.ts.
      if (!serveLessonComplete && provider !== 'degraded') {
        try {
          const ad = await import('@/lib/teaching/adaptationRequest')
          const kind = ad.adaptationKind(learnerAuthoredMessage)
          const { splitVisualPointer: splitAd } = await import('@/lib/teaching/visual/visualAcknowledgement')
          const { body: adBody, pointer: adPointer } = splitAd(cleanText)
          const { mostRecentAssistantText: prevAd } = await import('@/lib/teaching/remediationOutputContract')
          const previousReply = prevAd(learnSession.messages, MessageRole.ASSISTANT)
          if (kind && adBody.trim() && !ad.honoursAdaptation(kind, adBody, previousReply)) {
            let next: string | null = null
            if (kind === 'shorter') {
              next = ad.trimToWordBudget(adBody, ad.shorterBudget(previousReply))
            } else {
              const retry = await regenerateWithAppendix(ad.adaptationAppendix(kind))
              if (retry && ad.honoursAdaptation(kind, retry, previousReply)) next = retry
            }
            console.log('[adaptation-check] ' + JSON.stringify({ kind, honoured: false, repaired: next !== null, charsBefore: adBody.length, charsAfter: next?.length ?? null }))
            if (next) cleanText = adPointer ? `${next}\n\n${adPointer}` : next
          }
        } catch { /* non-fatal — a repair must never break a turn */ }
      }

      // RESIDUAL MACHINE-TAG SWEEP — the last line of defence before this text
      // becomes both the learner's bubble and durable history.
      //
      // Every tag parser above is keyed to a tag NAME. That is necessary (they
      // extract structured meaning) but demonstrably not sufficient: a real
      // production turn ended with `<!--ATMPT …-->` and `<!--OBSERVATION …-->`
      // because the model abbreviated ATTEMPT and renamed SIGNAL, and no
      // name-keyed parser can recover from a name it was never given. Measured
      // across all 1,986 assistant messages in production, 9 carry raw markup —
      // five different families, including correctly-named ones.
      //
      // Assigned back to `cleanText` deliberately, rather than applied only to
      // `contentForHistory`: this single variable feeds BOTH the persisted row
      // below and the `text:` field of the response, so sweeping it once closes
      // both channels and cannot leave them disagreeing — which is the defect
      // class that produced the MCQ duplication directly beneath this.
      const { stripResidualMachineTags } = await import('@/lib/teaching/residualTagSweep')
      cleanText = stripResidualMachineTags(cleanText)
      // CHEM-065/CHEM-129: no pipe table, no caret/brace notation outside math —
      // the lesson renderer shows both literally. Same single variable, same reason.
      cleanText = (await import('@/lib/text/plainNotation')).plainNotation(cleanText)
      // BIO-015: feedback is said to the learner, never about "the learner".
      cleanText = (await import('@/lib/text/secondPerson')).toSecondPerson(cleanText)
      // CHEM-093: "how electroplating workstest5!" — the name glued to a word.
      cleanText = (await import('@/lib/text/secondPerson')).separateGluedName(cleanText, profile?.displayName ?? session.user.name ?? null)

      const { appendMcqToHistoryText } = await import('@/lib/teaching/mcq')
      const contentForHistory = appendMcqToHistoryText(cleanText, mcqHoisted)
      // What the assistant row holds now. Every later rewrite of the reply is
      // compared against it at the end of the turn (save once, below).
      let storedAssistantContent = contentForHistory

      // LESSON ISOLATION (write side, assistant turn) — same identity, same
      // source (studentProgress.currentLesson), same helper as the user
      // turn's stamp above. Computed inline here (rather than reusing a
      // variable from up there) only because `studentProgress` could in
      // principle have been re-read between the two writes in a future edit;
      // resolving it fresh from the same field keeps this write self-
      // contained without assuming anything about code between the two.
      const { lessonKeyFor } = await import('@/lib/teaching/lessonAttempt')
      const assistantLessonKey = lessonKeyFor({ topicSlug: resolvedActiveLessonSlug, lessonOrder: studentProgress?.currentLesson ?? null })

      // Phase 1 instrumentation payload. Every value is already computed by
      // this turn — nothing here calls a model, reads the learner's content,
      // or influences what was taught. Written on the SAME row as `provider`
      // so the distribution query is a plain GROUP BY with no join.
      const dependencyInstrumentation = {
        teachingDecision: resolvedDispatchPlan?.decision ?? null,
        // Phase 8. Sourced from the DECISION, not from the dispatch plan,
        // even though `planDispatch` copies it through and the two agree on
        // every healthy turn. They diverge in exactly one case: an internal
        // dispatcher failure returns a plan carrying `ruleId:'DISPATCH-ERROR'`
        // — a dispatcher artefact, not a rule the engine ever produced.
        // Reading the plan there would overwrite the real rule with a code
        // that answers a different question, which is the value-collapsing
        // this column exists to stop. The engine's own error path already has
        // an honest rule of its own (`D9-ENGINE-ERROR`).
        //
        // Stored verbatim. No normalising, no remapping, no defaulting to a
        // sibling code — the whole point is that D4b and D8 stay separable.
        teachingRuleId: resolvedCueDecision?.ruleId ?? null,
        // Phase 10. Stored verbatim from the checker — multiple violation
        // codes arrive '+'-joined and are NEVER collapsed into one label.
        teachingComplianceStatus: protocolComplianceStatus,
        teachingComplianceViolation: protocolComplianceViolation,
        dispatchExecutor: resolvedDispatchPlan?.executor ?? null,
        // 'none' is the initialised value and means the memory path never
        // reported a reason; stored as NULL rather than the string 'none' so
        // "no reason recorded" and "a reason was recorded" stay distinguishable.
        memoryFallbackReason: memoryFallbackReasonCode === 'none' ? null : memoryFallbackReasonCode,
        llmCallCount,
      }

      let assistantMessage
      try {
        // WRITE, not retried — same reason as the learner message above.
        assistantMessage = await boundedDbCall(deadline, 'chat-assistant-message', () => prisma.message.create({
          data: {
            sessionId, role: MessageRole.ASSISTANT, content: contentForHistory, provider,
            ...dependencyInstrumentation,
            ...(displayedVisualSession ? { visualSession: displayedVisualSession } : {}),
            ...(assistantLessonKey ? { lessonKey: assistantLessonKey } : {}),
          },
        }))
      } catch (err) {
        // Same degradation rule as `provider`: the turn must never fail because
        // of a column a deploy has not applied yet. The teaching is the point;
        // the figure's identity is a nice-to-have on this write.
        console.error('[learn/chat] message.create with provider/visual failed, retrying without them:', err)
        // WRITE, not retried — same reason as the learner message above.
        assistantMessage = await boundedDbCall(deadline, 'chat-assistant-message', () => prisma.message.create({
          data: { sessionId, role: MessageRole.ASSISTANT, content: contentForHistory },
        }))
      }

      // W1-3 (ADR 13 Phase 1): fire-and-forget evidence event — never blocks the response.
      // Wave 2 (this build): real KG concept id + gradeBand when Explanation
      // Memory resolved them for this turn; otherwise the original Phase 1
      // proxy (subject slug, ADULT) so non-memory turns (school mode, subjects
      // without a canonical KG) are completely unaffected.
      appendEvidenceEvent({
        userId,
        sessionId,
        turnId:    assistantMessage.id,
        conceptId: memoryState?.conceptId ?? learnSession.subject.slug,
        language:  teachingLang,
        gradeBand: memoryState?.gradeBand ?? GradeBand.ADULT,
        category:  EvidenceCategory.ASSET_SHOWN,
        assetId:   assembled?.usedAssetIds[0],
        outcome:   'shown',
        strength:  0.0,
      })

      // Wave 0 Step 2 — Evidence Architecture §2 contracts (validation/08):
      // ASSESSMENT contract: every answer attempt writes correctness ×
      // latency-vs-baseline (server-measured, foundations/03 §7) × stated
      // behavioral confidence. The per-turn signal row is also the
      // decision-consequence JOIN enabler (loop L5): turn N's
      // TeachingStrategyEvent joins turn N+1's outcome by session ordering.
      if (teachingSignal && teachingSignal.correctness !== undefined) {
        const lastAssistantMsg = learnSession.messages.find((m) => m.role === MessageRole.ASSISTANT)
        const latencySec = lastAssistantMsg
          ? Math.max(0, Math.round((turnReceivedAt - new Date(lastAssistantMsg.createdAt).getTime()) / 1000))
          : null
        appendEvidenceEvent({
          userId,
          sessionId,
          turnId:    assistantMessage.id,
          conceptId: resolvedConceptId ?? memoryState?.conceptId ?? learnSession.subject.slug,
          language:  teachingLang,
          gradeBand: memoryState?.gradeBand ?? GradeBand.ADULT,
          category:  EvidenceCategory.PROBE_OUTCOME,
          // PHASE F: name the authored probe this outcome scored.
          //
          // `pendingMcqHoisted` is the question THIS turn graded — the one
          // asked last turn and read back through readPendingQuestion's
          // identity guard, so it is already the right question or null. When
          // it came from the authored corpus it now carries its assetId; when
          // the model wrote the question there is none, and the row stays
          // anonymous exactly as before. Nothing else reads this field, so
          // grading, the ladder and mastery are untouched.
          //
          // WHY IT WAS MISSING. probeToMcq dropped the identity at conversion,
          // so by this line — a different request from the one that served the
          // probe — there was nothing left to record. Measured before this
          // change: 2,199 PROBE_OUTCOME rows, none carrying an assetId, and
          // 2,419 ACTIVE probe assets all at sampleSize 0. No authored probe
          // could accumulate evidence, so ADR 13/14's quality and deprecation
          // machinery had nothing to run on.
          assetId:   pendingMcqHoisted?.assetId,
          outcome:   `${teachingSignal.correctness ? 'pass' : 'fail'}` +
                     `|conf=${teachingSignal.confidence ?? 'na'}` +
                     `|confusion=${teachingSignal.confusion === true}` +
                     (teachingSignal.probe ? `|placement=${teachingSignal.probe}` : ''),
          strength:  teachingSignal.correctness ? 1.0 : 0.0,
          rawScore:  latencySec ?? undefined,
        })
      }
      // MISCONCEPTION contract (student-state/03 §1: verbatim phrase evidence —
      // "the learner's own phrasing is the elicit-step script for the repair").
      // ISS-18: the PERSISTED copy is hashed for minors. The repair contract
      // above reads the live signal in memory and is unaffected; what the
      // hash removes is a later reader's ability to reconstruct a child's
      // sentence, while identical phrases still group identically.
      if (teachingSignal?.phrase) {
        const { persistableVerbatim } = await import('@/lib/teaching/verbatimRedaction')
        appendEvidenceEvent({
          userId,
          sessionId,
          turnId:    assistantMessage.id,
          conceptId: resolvedConceptId ?? memoryState?.conceptId ?? learnSession.subject.slug,
          language:  teachingLang,
          gradeBand: memoryState?.gradeBand ?? GradeBand.ADULT,
          category:  EvidenceCategory.MISCONCEPTION_DETECTED,
          outcome:   persistableVerbatim(teachingSignal.phrase.slice(0, 200), { grade: profile?.grade }),
          strength:  0.5,
        })
      }

      // VOICE SIGNAL RECOVERY (Claude Recommendation #7): if this turn's
      // message originated from voice dictation, the client forwards the
      // timing signal recovered from Whisper's verbose_json output at STT
      // time (src/lib/voice/voiceSignal.ts) — segment durations, pauses,
      // and a log-probability-derived confidence proxy. No new evidence
      // schema: reuses the existing LEARNER_FEEDBACK category (already the
      // generic bucket for system-observed, non-correctness signals — see
      // the RECOVERY write below for the same pattern) with the same
      // pipe-delimited outcome-string convention PROBE_OUTCOME uses above.
      // Telemetry only — never read by any teaching-decision path; strength
      // is always 0.0 (not a correctness signal), and rawScore carries the
      // one scalar most useful for analytics queries (avgConfidence).
      if (voiceSignal) {
        appendEvidenceEvent({
          userId,
          sessionId,
          turnId:    assistantMessage.id,
          conceptId: resolvedConceptId ?? memoryState?.conceptId ?? learnSession.subject.slug,
          language:  teachingLang,
          gradeBand: memoryState?.gradeBand ?? GradeBand.ADULT,
          category:  EvidenceCategory.LEARNER_FEEDBACK,
          outcome:   `voice:duration=${voiceSignal.durationMs ?? 'na'}` +
                     `|speech=${voiceSignal.speechDurationMs ?? 'na'}` +
                     `|pauses=${voiceSignal.pauseCount}` +
                     `|totalPause=${voiceSignal.totalPauseMs}` +
                     `|longestPause=${voiceSignal.longestPauseMs}` +
                     `|conf=${voiceSignal.avgConfidence !== null ? voiceSignal.avgConfidence.toFixed(2) : 'na'}`,
          strength:  0.0,
          rawScore:  voiceSignal.avgConfidence ?? undefined,
        })
      }

      // RECOVERY evidence (validation/08 §2 RECOVERY contract, the L1
      // writer side: entering state × what was tried; what-followed arrives
      // as the next turn's signal, joinable by session ordering).
      if (resolvedRecoveryKey) {
        appendEvidenceEvent({
          userId,
          sessionId,
          turnId:    assistantMessage.id,
          conceptId: resolvedConceptId ?? memoryState?.conceptId ?? learnSession.subject.slug,
          language:  teachingLang,
          gradeBand: memoryState?.gradeBand ?? GradeBand.ADULT,
          category:  EvidenceCategory.LEARNER_FEEDBACK,
          outcome:   `recovery:${resolvedRecoveryKey}`,
          strength:  0.0,
        })

        // P4 — Affect budget: recovery turns emit no SIGNAL tag so
        // applySignalToEpisode() never sees them, leaving the episode
        // frozen. Synthesize a distress event here so the session lifecycle
        // still advances OPENING→CORE. `confusion: true` marks it as distress,
        // NOT a graded wrong answer: applySignalToEpisode no longer spends the
        // affect budget on it, because two "I don't understand" turns driving
        // the episode to CLOSING is what shut off the entire assessment path
        // (no keyed probe attaches under CLOSING) and produced the content-free
        // hold. See applySignalToEpisode's "distress is not a graded failure"
        // note for the measured [gate-eligibility] evidence.
        // `!resolvedExcursionActive`: the same attribution boundary the ladder
        // and the completion gate use. A learner working through a concept
        // THEY asked for is not in a failure spiral on the lesson, and
        // spending the lesson session's affect budget on their side-question
        // doubts is what drove the episode to CLOSING and produced "let's
        // pause on that for today". The budget is not disabled — excursion
        // doubts simply do not pay into the paused lesson's arc.
        if (resolvedSessionEpisode && !resolvedExcursionActive) {
          try {
            const { applySignalToEpisode } = await import('@/lib/teaching/sessionLifecycle')
            const syntheticSignal = { correctness: false as const, confidence: undefined, confusion: true }
            sessionEpisodeHoisted = applySignalToEpisode(resolvedSessionEpisode, syntheticSignal, {
              isFirstLesson: resolvedFirstLessonActive,
            })
          } catch { /* non-fatal */ }
        }

        // P5 — Recovery memory: write a MistakeRecord so decide() enters
        // remediate mode on the next turn for this concept. Fire-and-forget.
        //
        // PHASE 4 — NOT FOR A REPORTED GAP. This row is keyed to
        // `resolvedConceptId`, the concept being TAUGHT, so a learner saying
        // "I don't know enough about the mole concept" recorded a weakness
        // against the LESSON — an error they never made, on a concept they
        // never mentioned. MistakeRecords are never deleted or updated anywhere
        // in this codebase (`grep mistakeRecord.(delete|update)` = 0), so that
        // row is permanent and feeds `weak_concepts` forever.
        //
        // Writing it against the GAP concept instead would be no better: it
        // would fabricate evidence of a mistake on a concept the learner has
        // not attempted. Reporting a missing foundation is not an error, so the
        // correct number of rows to write is zero.
        if (resolvedConceptId && !resolvedKnowledgeGap) {
          void trackWrite(prisma.mistakeRecord.create({
            data: {
              userId,
              subjectSlug: subjectCode,
              topicSlug: resolvedConceptId,
              sessionId: learnSession.id,
              category: 'recovery_signal',
              questionId: resolvedConceptId,
            },
          }).catch(() => {}))
        }
      }

      // HINT evidence (Phase 2 Learning Analytics gap — hints were never
      // captured as evidence at all; "hint effectiveness" had no data
      // source to compute from). Reuses the exact same LEARNER_FEEDBACK
      // pattern the RECOVERY/voice-signal writers above use. hintHoisted is
      // null both when no [HINT] tag was emitted AND when one was emitted
      // but suppressed by resolvedHintBias — this only fires when a hint was
      // genuinely surfaced to the learner this turn. The next turn's
      // PROBE_OUTCOME is the what-followed half of the L1 join (same
      // pattern as recoverySuccessRates in learningAnalytics.ts).
      if (hintHoisted) {
        appendEvidenceEvent({
          userId,
          sessionId,
          turnId:    assistantMessage.id,
          conceptId: resolvedConceptId ?? memoryState?.conceptId ?? learnSession.subject.slug,
          language:  teachingLang,
          gradeBand: memoryState?.gradeBand ?? GradeBand.ADULT,
          category:  EvidenceCategory.LEARNER_FEEDBACK,
          outcome:   'hint:shown',
          strength:  0.0,
        })
      }

      // CTO iteration — Library mastery evidence loop. Before this block,
      // Library signals were captured as evidence but nothing updated
      // mastery state from them: a learner could traverse the entire
      // curriculum without any verified progression (Universal Principle 3:
      // correctness evidence must drive advancement; student-state/02:
      // evidence moves rungs). The SIGNAL is Library mode's conversational
      // checkpoint — this mirrors the school checkpoint's exact
      // TopicProgress semantics (same table, same scores, same
      // MASTERED/COMPLETED guard) so both modes accumulate comparable
      // evidence. Deliberately NEVER writes COMPLETED/MASTERED and never
      // exceeds the school checkpoint's 65 — conversational evidence alone
      // must not certify mastery (assessment/05 §3: gates need delayed +
      // transfer components; those stay owned by the existing completion/
      // assessment flows).
      // `!resolvedExcursionActive`: this checkpoint writes TopicProgress for the
      // LESSON concept from this turn's SIGNAL. During an excursion the signal
      // is about the side concept, so writing it here recorded progress on a
      // lesson the learner was not working on — the same mis-attribution as the
      // ladder fold above, in the database rather than the snapshot.
      if (!resolvedExcursionActive && resolvedConceptId && teachingSignal && teachingSignal.correctness !== undefined) {
        const signalCorrect = teachingSignal.correctness
        const signalConfidence = teachingSignal.confidence
        topicProgressEvidenceWrite = (async () => {
          const score = signalCorrect ? 65 : 25
          // IDEMPOTENT, THEN RETRIED — in that order, because the reverse is
          // unsafe. This write was previously an unguarded
          // `attempts: { increment: 1 }` with no retry and a silent
          // `.catch(() => {})`; a Prisma P1008 socket timeout ate one in
          // production on 2026-08-16 and the learner's graded answer left no
          // trace. Wrapping a blind increment in withRetry would have traded
          // that for double-counting, since a timeout never says whether the
          // statement committed. applyTopicProgressEvidence stamps the
          // learner's own Message id in the same row write as the increment,
          // so a retry — or a concurrent duplicate — matches zero rows.
          // The MASTERED/COMPLETED guard moved INTO that statement's WHERE,
          // which also closes the read-then-write race the old code had.
          const { applyTopicProgressEvidence } = await import('@/lib/teaching/topicProgressEvidence')
          // Falls back to the session's turn timestamp only when there is no
          // learner Message row (an ephemeral, non-persisted turn). That value
          // is fixed at ingress, so it is still stable across retries of THIS
          // request, which is the window withRetry operates in.
          const evidenceEventId = userMessageRow?.id ?? `${learnSession.id}:${turnReceivedAt}`
          // WRITE, and the ONE write on this path that IS safely retryable:
          // `applyTopicProgressEvidence` carries a real idempotency key
          // (`eventId` -> `lastEvidenceMessageId`) and guards its increment on
          // it, so a repeated apply returns 'duplicate' instead of
          // double-counting. topicProgressEvidenceAwaited.test.ts depends on
          // exactly that ("the double-count protection this fix relies on"),
          // and a first draft of THIS change dropped the retry on a mistaken
          // claim that it was unsafe — caught by that guard, and the reason it
          // is stated here rather than assumed. The budget still decides
          // whether the retry is affordable.
          await boundedDbCall(deadline, 'chat-topic-progress', () => applyTopicProgressEvidence(prisma, {
            userId, subjectSlug: subjectCode, topicSlug: resolvedConceptId,
            score, eventId: evidenceEventId,
          }), { retries: 2 }).then((outcome) => {
            console.log('[topic-progress-evidence]', {
              concept: resolvedConceptId, event: evidenceEventId, score, outcome,
            })
          }).catch((err) => {
            // Still non-fatal to the learner's turn, but no longer silent: an
            // evidence write that fails every retry is exactly the event this
            // investigation could not see the first time.
            console.error('[topic-progress-evidence] FAILED after retries:', {
              concept: resolvedConceptId, event: evidenceEventId, err,
            })
          })
          // The D1 grid's dangerous quadrant (foundations/02 §1): a
          // confident WRONG answer is a misconception signature, not a
          // slip. Writing the MistakeRecord routes it through machinery
          // that already runs for Library mode — detectMisconceptions()
          // reads this table, so next turn's prompt carries the
          // misconception block and the strategy selector can pick
          // MISCONCEPTION_REPAIR. Hesitant wrong answers (CONFUSED/
          // GUESSING quadrant) deliberately do NOT write one — that
          // would be a false misconception signal (decision-engine/02:
          // latency/confidence decides, "fast = misconception, hedged =
          // guess").
          if (!signalCorrect && signalConfidence === 'high') {
            await prisma.mistakeRecord.create({
              data: {
                userId, subjectSlug: subjectCode, topicSlug: resolvedConceptId,
                sessionId: learnSession.id, category: 'signal_confident_wrong', questionId: resolvedConceptId,
              },
            }).catch(() => {})
          }
        // `.catch` is KEPT, not replaced by the await below: between this line
        // and the settle point the promise is unhandled, and a rejection there
        // (a failed dynamic import, say) would be an unhandled rejection.
        })().catch(() => {})
      }

      // W2-1 (ADR 08 §4a) + Wave 0 Steps 4/5: Library-mode snapshot persist.
      // Step 5 (Blueprint Phase 5): concept tracking now DEFAULTS ON so the
      // Teaching Engine decide() gate fires for Library mode — set
      // ENABLE_LIBRARY_CONCEPT_TRACKING=0 to revert to the observe-only cycle.
      // Step 4 (Blueprint Phase 3): the parsed SIGNAL and placement
      // verification state persist here, so the NEXT turn's decisions read
      // deterministic snapshot state instead of re-inferring from history
      // (decision-engine/08 §3's update contract — "the ledger is the truth").
      // libraryLessonPlanHoisted.currentConcept.nodeId is a subjectCatalog slug (not a canonical
      // KG ID) — use only resolvedLibraryConceptNodeId which Writer B seeds with the correct ID.
      if (process.env.ENABLE_LIBRARY_CONCEPT_TRACKING !== '0') {
        try {
          const newLibConceptId = resolvedLibraryConceptNodeId
          const conceptChanged = !!newLibConceptId && newLibConceptId !== snapshotCurrentConceptId

          // Placement verification fold (pure state machine — placementVerification.ts)
          let placementUpdate: Record<string, unknown> = {}
          // Robustness: if a probe answer arrived with correctness but the
          // LLM omitted the probe attribute, attribute it to the in-flight
          // pending probe rather than losing the evidence.
          const answeredProbe = teachingSignal?.probe ?? (placementProbeActive ? snapshotPendingProbe : null)
          if (placementProbeActive && answeredProbe && teachingSignal?.correctness !== undefined) {
            const { emptyPlacementState, recordProbeResult, levelBelow } = await import('@/lib/teaching/placementVerification')
            // Red-team fix D3: fold onto the inherited/current state, not
            // only this session's snapshot.
            const prev = resolvedPlacementPrev ?? emptyPlacementState()
            const nextState = recordProbeResult(prev, {
              probe: answeredProbe,
              correctness: teachingSignal.correctness,
              confidence: teachingSignal.confidence,
            })
            placementUpdate = { placementVerification: nextState, pendingPlacementProbe: null }
            // placement/01 §2: downward adjustment is automatic and SILENT
            // (placement/02 §4 — the learner never hears about it). Upward
            // never happens here. No fake completions are written — only the
            // default starting position moves (placement.ts constraint).
            if (nextState.verified && nextState.outcome === 'adjusted_down' && resolvedPlacementLevel) {
              const { getKnowledgeGraph } = await import('@/lib/curriculum/knowledgeGraph')
              const { computeCurriculumEntryOrder } = await import('@/lib/curriculum/placement')
              const { shouldApplyDownwardAdjustment } = await import('@/lib/teaching/placementVerification')
              const graph = getKnowledgeGraph(subjectCode)
              // DEFENSE IN DEPTH (lesson-identity-corruption fix): the
              // eligibility gate above (Step 4, `placementEligible`) already
              // decided this turn should not have entered a placement probe
              // at all once the learner has moved past their entry point —
              // this is a second, independent check at the actual WRITE
              // site, re-reading the SAME authoritative `studentProgress`
              // captured at the start of this request. A stale/mis-attributed
              // probe result (the SIGNAL tag is an unverified LLM self-report)
              // must never silently overwrite an already-advanced
              // currentLesson. No subject is hardcoded — the same
              // computeCurriculumEntryOrder helper used everywhere else in
              // this file supplies the ORIGINAL (pre-adjustment) entry order.
              const originalEntryOrder = graph
                ? (() => { try { return computeCurriculumEntryOrder(graph, resolvedPlacementLevel) } catch { return null } })()
                : null
              const learnerStillAtEntry = shouldApplyDownwardAdjustment({
                currentLesson: studentProgress?.currentLesson, originalEntryOrder,
                taughtLesson: lessonCtx?.currentLesson ?? null,
              })
              if (graph && learnerStillAtEntry) {
                const lowered = computeCurriculumEntryOrder(graph, levelBelow(resolvedPlacementLevel))
                studentProgressWrites.push(prisma.studentProgress.update({
                  where: { userId_subjectCode: { userId, subjectCode: progressCode } },
                  // activeLessonSlug is cleared with it: this adjustment is
                  // meaningless if a stale explicit selection still outranks
                  // the lowered position in selectCurrentLesson. Found while
                  // auditing writers for the Persisted Active Lesson — this is
                  // the third and last writer of currentLesson.
                  data: { currentLesson: lowered, activeLessonSlug: null },
                }).then(() => {}, () => {}))
                // PCD-004: the SESSION pointer outranks the per-user one, so
                // clearing only the latter would leave the lowered position
                // still overridden — the exact staleness the line above exists
                // to prevent. This session is the one being adjusted, so its id
                // is known directly; the clear goes through the same versioned
                // writer as every other contextSnapshot write.
                //
                // AWAITED. This route sets no `maxDuration` and uses no
                // `waitUntil`, so a serverless instance can be frozen the
                // moment the response is returned — the documented cause of
                // the dropped `activeLessonSlug` write in lesson-init. A
                // dropped clear here leaves the session pinned to a lesson the
                // learner has just been moved off. `clearSessionLessonPointer`
                // is total (never throws), so awaiting it cannot fail the turn.
                const cleared = await clearSessionLessonPointerFn(prisma, sessionId)
                if (!cleared.applied) {
                  console.warn('[lesson-pointer] placement clear not applied', { sessionId, reason: cleared.reason })
                }
              }
            }
          }

          // A probe question asked this turn goes in flight for the next turn.
          // Red-team fix D2: only when the LLM actually spoke this turn — a
          // memory-served (assembled) turn never delivered the probe question,
          // so persisting it would make the next turn's await-block assert a
          // question that was never asked.
          if (resolvedPlacementAskedProbe && !assembled && Object.keys(placementUpdate).length === 0) {
            placementUpdate = { pendingPlacementProbe: resolvedPlacementAskedProbe }
          }
          // Red-team fix D3: a verification concluded in an earlier session is
          // copied into THIS session's snapshot once, so subsequent turns skip
          // the cross-session lookup (assessment/02 §1: placement runs once).
          if (resolvedPlacementInherited && resolvedPlacementPrev && Object.keys(placementUpdate).length === 0) {
            placementUpdate = { placementVerification: resolvedPlacementPrev }
          }

          const signalUpdate = teachingSignal ? { lastSignal: { ...teachingSignal, at: new Date().toISOString() } } : {}

          // P1: accumulate session failure count — increments on recovery
          // utterances AND false SIGNAL outcomes so escalation has a real
          // count (decision-engine/05: per-failure ladders).
          const failureThisTurn = resolvedRecoveryKey !== null || teachingSignal?.correctness === false
          const newSessionFailureCount = failureThisTurn ? snapshotSessionFailureCount + 1 : snapshotSessionFailureCount
          // Persist on a boundary turn even when nothing failed: snapshotSessionFailureCount
          // was reset to 0 for this episode at the read site, and a reset that is
          // only held in memory is undone by the next turn re-reading the stale
          // persisted value.
          const failureCountUpdate = (failureThisTurn || episodeBoundary)
            ? { sessionFailureCount: newSessionFailureCount }
            : {}
          // ISS-13: the counter is an increment over the base, so a concurrent
          // turn's increment must not be overwritten by ours. That re-derivation
          // is correct only WITHIN an episode — across a boundary the stored
          // value belongs to the previous episode, so re-deriving from it would
          // resurrect exactly the count this reset exists to drop. On a boundary
          // turn our own value is authoritative.
          if (failureThisTurn && !episodeBoundary) {
            snapshotRederivers.push((fresh) => ({
              sessionFailureCount: (typeof fresh.sessionFailureCount === 'number' ? fresh.sessionFailureCount : 0) + 1,
            }))
          }

          // Session lifecycle fold (07 §1/§6): this turn's signal advances
          // the episode machine — OPENING→CORE on the first answered item,
          // CORE→CLOSING when the affect budget is spent (1 in lesson one).
          // P4: sessionEpisodeHoisted may have been updated by the recovery
          // block above (synthetic signal), so we use the (possibly updated)
          // hoisted value directly and skip re-applying applySignalToEpisode
          // for recovery turns to avoid double-counting.
          //
          // Typed Turn Contract, Batch 7a: every read from here down is the
          // POST-model value (past the one reassignment at ~L9834) — the
          // half `delivery.after.episode` exists to name, but which the
          // built `TurnDeliveryInput` cannot yet expose live (see the block
          // comment above `resolvedSessionEpisode`, ~L6845). Left reading the
          // raw `sessionEpisodeHoisted` local, deliberately unmigrated.
          let episodeUpdate: Record<string, unknown> = {}
          if (sessionEpisodeHoisted) {
            if (resolvedRecoveryKey) {
              // P4: episode already advanced via synthetic signal above
              episodeUpdate = { sessionEpisode: sessionEpisodeHoisted }
            } else {
              const { applySignalToEpisode, episodeNeedsPersist } = await import('@/lib/teaching/sessionLifecycle')
              // Same boundary as the synthetic recovery failure above: a wrong
              // answer about the side concept is not a failure on the paused
              // lesson, so it does not spend that session's affect budget.
              // Owner-approved 2026-09-25: a verdict against a MODEL-INVENTED
              // key is not evidence of a failure spiral. Measured (tension /
              // friction run): two wrong taps on questions the model wrote
              // itself spent the affect budget and shut every authored question
              // out. When this turn's grade came from an unauthored key, its
              // correctness does not reach the budget; authored grades (and the
              // pre-existing no-question signal path) do.
              const unauthoredGradeThisTurn = mcqGradeHoisted !== null && !gradedAgainstServerKeyHoisted
              const signalForBudget = unauthoredGradeThisTurn && teachingSignal
                ? { ...teachingSignal, correctness: undefined }
                : teachingSignal
              const nextEpisode = resolvedExcursionActive
                ? sessionEpisodeHoisted
                : applySignalToEpisode(sessionEpisodeHoisted, signalForBudget, {
                    isFirstLesson: resolvedFirstLessonActive,
                    authoredGrade: gradedAgainstServerKeyHoisted,
                  })
              // Compare against what is STORED, not against the in-request
              // value this turn has already mutated. The old baseline
              // (`sessionEpisodeHoisted`) had been force-closed ~3,940 lines
              // earlier, so this test only ever saw changes made by the fold
              // immediately above it — and an explicit stop produces no graded
              // signal, so CLOSING was computed, used, and dropped.
              if (episodeNeedsPersist({
                persisted: resolvedPersistedEpisode,
                next: nextEpisode,
                freshBoundary: resolvedSessionEpisodeFresh,
              })) {
                episodeUpdate = { sessionEpisode: nextEpisode }
              }
            }
          }

          // Phases C–G (2026-07-14): persist the conversation state folded
          // with this turn's evidence. Mastery-gate rework: the fold now
          // happens ONCE, upstream at the completion gate (so the gate and
          // the persisted state can never disagree) — this block only
          // persists that value. The re-fold fallback covers the gate's
          // catch path, where conversationStateAfterTurnHoisted stays null.
          let conversationStateUpdate: Record<string, unknown> = {}
          // P3: fold this turn's questions into the asked-question ledger and
          // ride the same snapshot persist as every other counter. This is
          // what makes "never ask the same thing twice" enforceable — the
          // previous runtime counted questions but never remembered them.
          {
            const { recordQuestions, recordMcqOptions } = await import('@/lib/teaching/repetitionGuard')
            let ledgerNow = recordQuestions(resolvedQuestionLedger, cleanText)
            // P2 FIX: also fold this turn's SERVED MCQ options (authored or
            // model-generated) into the ledger, so a later turn's templated
            // duplicate (same options, different stem example) can be named
            // to the model even though its question TEXT never repeats. See
            // QuestionLedger.optionSetFingerprints's doc comment.
            ledgerNow = recordMcqOptions(ledgerNow, mcqHoisted?.options ?? null)
            conversationStateUpdate.questionLedger = ledgerNow
          }
          // A healthy turn clears the outage streak; an outage turn carries it.
          conversationStateUpdate.consecutiveOutages = resolvedConsecutiveOutages
          // Persist THIS turn's question so the next turn can grade the reply
          // against its stored correctIndex; write null when the turn asked
          // nothing, so a stale MCQ can never grade an unrelated later message.
          // UNCONDITIONAL on purpose: the first draft of this sat inside
          // `if (resolvedTeachingHistory)`, which is exactly the mistake that
          // left the teaching ledger stale for months (see the note above it).
          // PHASE B: stamped with the lesson it was asked in, read back through
          // readPendingQuestion's identity guard next turn. Same value the
          // grading site above used, so the write and the read can never
          // disagree about which lesson this question belongs to.
          // ── S5: DID ANYTHING HAPPEN THIS TURN? ────────────────────────
          //
          // The one axis this runtime never had. Every other guard answers
          // "MAY this happen?"; correct refusals compose into states the
          // machine cannot leave (livenessEndToEnd.test.ts drives the real
          // route into one; reachabilityProof.test.ts shows that with the
          // server grade unproducible NOT ONE reachable state can reach
          // mastery). This asks only whether the SYSTEM moved, never what the
          // learner knows — see turnProgress.ts's four constraints.
          {
            const { classifyTurn, foldStagnation, escalationRung } =
              await import('@/lib/teaching/turnProgress')
            const { wouldRepeatPreviousTurn, mostRecentAssistantText } =
              await import('@/lib/teaching/remediationOutputContract')
            const { isDegradedProvider: isDegradedForProgress } =
              await import('@/lib/eos-runtime/degradedMode')
            const before = resolvedConversationState
            const after = conversationStateAfterTurnHoisted
            const outcome = classifyTurn({
              phaseChanged: (before?.phase ?? null) !== (after?.phase ?? null),
              masteryCounterMoved:
                (after?.correctAtCheck ?? 0) !== (before?.correctAtCheck ?? 0)
                || (after?.correctAtPractice ?? 0) !== (before?.correctAtPractice ?? 0),
              // Right OR wrong: a graded wrong answer is evidence, and the
              // lesson moves on it.
              serverGradeRecorded: mcqGradeHoisted !== null,
              // A CARRIED-FORWARD probe is not a fresh one — that distinction
              // is the whole point here, because re-serving the same question
              // is the symptom, not progress.
              freshProbeAttached: mcqHoisted !== null,
              // DISTINCT, not merely non-empty. Measured 2026-09-07 with the
              // real route: a model that repeats the SAME sentence every turn
              // ("Let us look at weak acids.") kept this true forever, so a
              // lesson frozen at GUIDE with correctAtCheck 0 reported
              // stagnantTurns 0 and no rung could ever fire. Repetition is the
              // symptom — it must never count as progress.
              //
              // Reuses `wouldRepeatPreviousTurn` and `mostRecentAssistantText`,
              // the pair the remediation floor already uses, so "repeat" means
              // exactly one thing in this runtime rather than two.
              distinctTeachingDelivered:
                cleanText.trim().length > 0
                && !wouldRepeatPreviousTurn(
                  cleanText,
                  mostRecentAssistantText(learnSession.messages, MessageRole.ASSISTANT),
                ),
              learnerRequestHonoured: resolvedLearnerRequest !== null,
              knowledgeGapOpened: resolvedKnowledgeGap !== null,
              degradedTurn: isDegradedForProgress(provider),
              recoveryFired: resolvedRecoveryKey !== null,
              excursionActive: resolvedExcursionActive,
              firstLessonActive: resolvedFirstLessonActive,
            })
            const prior = (snapshot as { turnProgress?: { stagnantTurns?: unknown } } | null)
              ?.turnProgress?.stagnantTurns
            const stagnantTurns = foldStagnation(prior, outcome)

            // The narrow signal rung 1 actually runs on. `stagnantTurns` cannot
            // see an assessment deadlock underneath a tutor that keeps teaching
            // new material — measured, see foldProbeHeldTurns's note.
            const { foldProbeHeldTurns } = await import('@/lib/teaching/turnProgress')
            const priorHeld = (snapshot as { turnProgress?: { probeHeldTurns?: unknown } } | null)
              ?.turnProgress?.probeHeldTurns
            const priorPendingId = (snapshot as { turnProgress?: { heldProbeId?: unknown } } | null)
              ?.turnProgress?.heldProbeId
            const carriedForwardUngradedForCount =
              mcqHoisted === null && pendingMcqHoisted !== null && mcqGradeHoisted === null
            const probeHeldTurns = foldProbeHeldTurns(priorHeld, {
              carriedForwardUngraded: carriedForwardUngradedForCount,
              // A DIFFERENT probe restarts the clock: the learner has not been
              // staring at this one.
              sameProbeAsLastTurn:
                priorPendingId === undefined || priorPendingId === null
                  ? true
                  : priorPendingId === (pendingMcqHoisted?.assetId ?? null),
            })
            // PCD-007/008/011: how long a question-owned run has withheld an
            // authored probe the phase was willing to serve. Folded from the
            // facts the GATE computed this turn (hoisted above), never
            // re-derived here — a second derivation is how two guards drift.
            // Attaching a probe resets it, which is why `mcqHoisted === null`
            // is part of the condition rather than the counter being cleared
            // separately: relief that worked must not immediately re-arm.
            const { foldProbeStarvedTurns } = await import('@/lib/teaching/turnProgress')
            const probeStarvedTurns = foldProbeStarvedTurns(resolvedPriorProbeStarvedTurns, {
              phaseAllowedProbe: resolvedPhaseAllowsProbe,
              arbitrationWasSoleBlocker: resolvedArbitrationWasSoleBlocker && mcqHoisted === null,
            })
            turnProgressHoisted = {
              outcome, stagnantTurns, rung: escalationRung(stagnantTurns), probeHeldTurns,
            }
            conversationStateUpdate.turnProgress = {
              stagnantTurns,
              probeHeldTurns,
              probeStarvedTurns,
              heldProbeId: carriedForwardUngradedForCount ? (pendingMcqHoisted?.assetId ?? null) : null,
            }
            if (resolvedProbeStarvationRelieved) {
              console.log('[turn-progress] ' + JSON.stringify({
                action: 'probe-starvation-relief',
                starvedTurnsBefore: resolvedPriorProbeStarvedTurns,
                probeAttached: mcqHoisted !== null,
              }))
            }
          }
          {
            const { writePendingQuestion } = await import('@/lib/teaching/pendingQuestion')
            // Same value the response serves — see mcqToServe. Persisting
            // anything else would either strand a question the learner can see
            // (ungradeable next turn) or keep one the learner cannot.
            //
            // Typed Turn Contract, Batch 4 — this is now `resolvedQuestionServed`
            // itself (declared once, ~L6259), not a fresh `mcqToServe(...)`
            // call. A6 (design doc §5.1, "the value persisted as pendingMcq is
            // reference-equal to d.question.served") is therefore guaranteed BY
            // CONSTRUCTION at this site from Batch 4 onward: `served` and
            // `turnDeliveryShadow.question.served` are the SAME expression,
            // evaluated once, not two independent re-derivations that happen
            // to agree. The check below is kept as a structural regression
            // guard (it would catch a future edit that reintroduces a second
            // derivation), not because agreement is still in doubt — Batch 1-3
            // already measured it clean across 1,000+ real production turns.
            const served = resolvedQuestionServed
            // SHADOW ONLY: this comparison decides nothing; it only logs.
            if (turnDeliveryShadow !== null) {
              const releasedOk = turnDeliveryShadow.question.released && served === null
              const referenceMatch = served === turnDeliveryShadow.question.served
              if (!referenceMatch && !releasedOk) {
                console.warn('[learn/chat] CONTRACT_ASSERT=' + JSON.stringify({
                  violations: ['A6'],
                  detail: [`A6:persisted served (question=${served?.question?.slice(0, 60) ?? 'null'}) !== ` +
                    `delivery.question.served (question=${turnDeliveryShadow.question.served?.question?.slice(0, 60) ?? 'null'})`],
                  sessionId, conceptId: resolvedConceptId ?? null,
                }))
              }
            }
            // ── RUNG 1: RELEASE A PROBE NOBODY IS ANSWERING ────────────────
            //
            // THE DEFECT THIS EXISTS FOR, measured end to end: a learner who
            // types "the anode" instead of tapping it produces no server grade
            // (resolveMcqChoice correctly refuses to guess), so `pendingMcq`
            // survives, `noUnansweredProbeOnScreen` shuts the gate, and the
            // SAME question is re-served for as long as they keep trying —
            // with four other reviewed probes sitting unused. Eight turns of
            // correct answers, zero credit.
            //
            // WHAT THIS DOES: stops HOLDING the question, so next turn's gate
            // may select a DIFFERENT authored probe.
            //
            // WHAT IT DOES NOT DO, and these are the four constraints:
            //   · no grade is invented — the answer stays ungraded, forever;
            //   · no counter moves and no evidence row is written;
            //   · the phase is untouched;
            //   · the probe stays SPENT in the ledger (it was genuinely asked),
            //     so "never re-ask the same question" is unaffected.
            // It releases a question the learner declined to answer in
            // gradeable form. That is not a claim about what they know.
            //
            // Scoped to a CARRIED-FORWARD, UNGRADED probe only: a probe
            // attached THIS turn has never been seen, and a graded one is
            // already cleared by mcqToServe.
            const carriedForwardUngraded =
              mcqHoisted === null && pendingMcqHoisted !== null && mcqGradeHoisted === null
            const { shouldReleaseHeldProbe } = await import('@/lib/teaching/turnProgress')
            // NOT on a practice request (2026-09-28, Physics Unit-1 certification
            // pass 1: 52 of 59 unanswered "quiz me" turns). The release runs
            // after this turn's probe selection, so a release leaves NOTHING on
            // screen this turn — and the learner who just asked for a question
            // got none. The held quiz is exactly what they asked for; keep it.
            const releasePending =
              carriedForwardUngraded
              && shouldReleaseHeldProbe(turnProgressHoisted?.probeHeldTurns ?? 0)
              && !turnIntent.wantsPractice
            // ── RUNG 3: NAME IT ─────────────────────────────────────────
            //
            // Four turns in which the runtime did nothing a learner could use,
            // after the probe release (rung 1) and the diagnostic conclusion
            // (rung 2) have both had their chance. There is no deterministic
            // content this site can substitute without inventing pedagogy —
            // assembleLesson has already run and either served an authored
            // explanation or found none — so the honest action is to SAY SO in
            // a line an operator can aggregate, rather than loop in silence.
            //
            // A named failure beats a silent one. This is deliberately NOT a
            // canned learner-facing sentence: writing one here would be exactly
            // the "invent pedagogy" move turnProgress.ts's C4 forbids, and the
            // repair layers that DO own learner-facing text (filler repair, the
            // remediation floor) already run upstream.
            if ((turnProgressHoisted?.rung ?? 0) >= 3) {
              console.log('[turn-progress] ' + JSON.stringify({
                action: 'unservable',
                stagnantTurns: turnProgressHoisted?.stagnantTurns ?? 0,
                conceptId: resolvedConceptId ?? null,
                phase: resolvedPhaseBeforeTurn,
                servedFromMemory,
              }))
            }
            if (releasePending) {
              // SPEND IT. `recordMcqAsked` fires on the GRADE, not on the ask —
              // deliberately, so a dry pool cannot burn probes that produced no
              // evidence. Its comment names the invariant that made deferral
              // safe: "unansweredProbeOnScreen already stops the gate selecting
              // a new probe while one is pending, so deferring the record
              // cannot let the same probe be handed out twice in a row."
              //
              // Rung 1 is precisely what removes that premise. Measured: with
              // the release alone, the gate re-opened and re-selected the SAME
              // probe, so the learner saw Q1 for a seventh time and nothing
              // changed. Recording it here restores the invariant instead of
              // weakening the deferral rule everywhere else — and it is
              // truthful: this probe WAS asked, repeatedly, and has been given
              // every chance to produce evidence.
              //
              // Pool safety is unchanged: mayAttachProbeBelowGuide re-reads the
              // remaining pool before any below-gate spend, so a concept at the
              // bare contract cannot be drained by this.
              releasedProbeQuestionHoisted = pendingMcqHoisted?.question ?? null
              probeReleasedThisTurnHoisted = true
              console.log('[turn-progress] ' + JSON.stringify({
                action: 'released-pending-probe',
                probeHeldTurns: turnProgressHoisted?.probeHeldTurns ?? 0,
                stagnantTurns: turnProgressHoisted?.stagnantTurns ?? 0,
                assetId: pendingMcqHoisted?.assetId ?? null,
              }))
            }
            const pendingMcqValueThisTurn = writePendingQuestion(
              releasePending ? null : served,
              resolvedLessonKeyThisTurn,
            )
            conversationStateUpdate.pendingMcq = pendingMcqValueThisTurn
            // ISS-13 — `pendingMcq` had no rederiver either, and unlike
            // `conversationState` this field does not even need a re-fold
            // against the fresh row: `served` was already fully decided from
            // THIS turn's own facts (what the gate/model attached, whether
            // THIS turn's answer graded the prior pending question) — none
            // of which changes if a concurrent write is discovered. Without
            // this, a version conflict on the exact turn that GRADES a
            // pending probe correctly (clearing it, served=null) reverted
            // the persisted pendingMcq to its pre-turn value — the same,
            // already-answered question — so the NEXT turn read it back as
            // still pending and re-attached it. MEASURED (real-account
            // adversarial study, phys.mech.conservation-of-momentum): the
            // identical "Two cars of equal mass 1200 kg..." probe was
            // correctly graded once, then re-served twice more with no new
            // grading occurring, before an unrelated learner utterance
            // finally moved the gate to a fresh probe.
            snapshotRederivers.push(() => ({ pendingMcq: pendingMcqValueThisTurn }))
          }
          // P6.5: fold a CLOSED concept into the lesson attempt — the single
          // owner of lesson-scoped outcomes. A concept closes exactly two ways
          // (mastered, or budget spent), and isConceptClosed owns that test so
          // no third closing condition can be invented here. Concept-level
          // review status goes to TopicProgress, the pre-existing review owner.
          // Never blocks the turn: an outcome-persistence failure must not cost
          // the learner their reply.
          try {
            const stateForOutcome = conversationStateAfterTurnHoisted
            if (stateForOutcome?.conceptId) {
              const { isConceptClosed, lessonKeyFor, recordConceptOutcome } =
                await import('@/lib/teaching/lessonAttempt')
              // A FINISHED LESSON DOES NOT ACCRUE NEW ATTEMPTS.
              //
              // openLessonAttempt reuses only an IN_PROGRESS row, so once this
              // lesson's attempt is COMPLETED every later turn created a BRAND
              // NEW attempt, folded the (still-closed) concept into it and
              // finalised it immediately. Measured in production 2026-08-16 on
              // a real learner account: lesson:6 held 14 attempt rows (11 of
              // them <=3s), lesson:1 held 7, lesson:4 held 4 — one per idle
              // utterance after the close. Three things broke: durationSeconds
              // stopped describing the real attempt (2621s, buried under 1s
              // rows), completedAt drifted forward to the last thing the
              // learner typed, and teachingAttempts/budgetExhaustions reset to
              // a fresh attempt's values — destroying the struggle history the
              // adaptive layer reads back. The learner saw it too: the fresh
              // finalise overwrote the "you've already finished" close with the
              // FIRST-TIME close, so someone saying "i dont understand any of
              // this" was congratulated with "nice work" again and again.
              //
              // Re-opening a completed lesson is lesson-init's job and is
              // scoped there to mode restart/review ("teach this to me again").
              // A chat turn is not that act. resolvedLessonCompleted is computed
              // above from latestLessonAttempt().status for THIS SAME lessonKey
              // (identical lessonKeyFor call, same user + subject), so this is
              // the same authority the D-0a completion gate reads — not a
              // second source of truth. After a real restart, lesson-init has
              // opened an IN_PROGRESS attempt, this flag is false, and
              // recording resumes exactly as before.
              // BIO-002: the budget never closes a lesson on the turn the
              // learner asked for help — that request is answered first.
              const { deferCloseForRequest } = await import('@/lib/teaching/conceptBudget')
              const { detectLearnerRequest: dlrForClose, asksForPractice: askedForClose, asksAboutTheFigure: figForClose } = await import('@/lib/teaching/masteryGate')
              const requestThisTurn = dlrForClose(learnerAuthoredMessage) !== null
                || (await import('@/lib/teaching/adaptationRequest')).adaptationKind(learnerAuthoredMessage) !== null
                || (await import('@/lib/teaching/mcq')).readsAsRequestToTutor(learnerAuthoredMessage)
                || askedForClose(learnerAuthoredMessage) || figForClose(learnerAuthoredMessage)
                // MATH-001: a bare "why?" asks for the reason (21 closes on it).
                || (await import('@/lib/teaching/replyHygiene')).isBareWhyQuestion(learnerAuthoredMessage)
              const closeDeferred = deferCloseForRequest(stateForOutcome, requestThisTurn)
              if (closeDeferred) console.log('[budget-close-deferred] ' + JSON.stringify({ conceptId: stateForOutcome.conceptId, reason: 'learner-request' }))
              if (isConceptClosed(stateForOutcome) && !resolvedLessonCompleted && !closeDeferred) {
                // LessonContext addresses lessons by order within the
                // subject's curriculum; lessonKeyFor renders that into the
                // single key format so one lesson cannot be recorded twice
                // under two identities.
                const lessonKey = lessonKeyFor({ lessonOrder: lessonCtx?.currentLesson ?? null })
                if (lessonKey) {
                  const store = await import('@/lib/teaching/lessonAttemptStore')
                  const { id, outcome, updatedAt } = await store.openLessonAttempt(prisma, {
                    userId,
                    subjectSlug: learnSession.subject.slug,
                    lessonKey,
                    lessonTitle: lessonCtx?.lessonTitle ?? null,
                  })
                  const folded = recordConceptOutcome(
                    outcome, stateForOutcome, lessonCtx?.lessonTitle ?? null,
                  )
                  // PCD-004B: conditional on the row not having moved since it
                  // was read, with THIS turn's single concept re-folded onto
                  // whatever a concurrent turn committed. See saveLessonAttempt
                  // for why re-folding rather than merging is the only answer
                  // that does not have to invent counter semantics.
                  await store.saveLessonAttempt(prisma, id, folded, {
                    expectedUpdatedAt: updatedAt,
                    refold: (fresh) => recordConceptOutcome(
                      fresh, stateForOutcome, lessonCtx?.lessonTitle ?? null,
                    ),
                  })
                  if (folded.conceptsNeedingReview.includes(stateForOutcome.conceptId)) {
                    await store.markConceptForReview(prisma, {
                      userId,
                      subjectSlug: learnSession.subject.slug,
                      topicSlug: stateForOutcome.conceptId,
                      // masteryPct = the verified share of the bar, not the
                      // last chat answer's score (verifiedBarPct).
                      evidence: stateForOutcome,
                    })
                  } else if (folded.conceptsMastered.includes(stateForOutcome.conceptId)) {
                    // A3 — the branch that had no writer.
                    //
                    // Needs-review has routed into TopicProgress since it was
                    // built ("the EXISTING owner, not a second queue"); mastered
                    // never did. So the first completed mathematics lesson ended
                    // with verified: true and lesson_attempts COMPLETED while
                    // TopicProgress still read IN_PROGRESS / 65% — the
                    // conversational writer's deliberate never-certify output,
                    // left standing because nothing on this path superseded it.
                    //
                    // markConceptMastered applies the platform's OWN
                    // deriveTopicStatus to the score already on the row. It
                    // writes no score, creates no row, and cannot downgrade.
                    await store.markConceptMastered(prisma, {
                      userId,
                      subjectSlug: learnSession.subject.slug,
                      topicSlug: stateForOutcome.conceptId,
                      evidence: stateForOutcome,
                    })
                  }
                  // P6.6: has every required concept in this lesson closed?
                  // The lesson -> concept mapping is the canonical KG one the
                  // route already resolved (resolvedConceptId IS this lesson's
                  // KG node slug); nothing is inferred or guessed. An empty
                  // requirement can never complete a lesson.
                  const { requiredConceptsForLesson, shouldFinalizeLesson, buildCompletionPayload } =
                    await import('@/lib/teaching/lessonCompletion')
                  const required = requiredConceptsForLesson(
                    resolvedConceptId ?? stateForOutcome.conceptId,
                  )
                  if (shouldFinalizeLesson(required, folded)) {
                    const { outcome: finalOutcome, summary } =
                      await store.finalizeLessonAttempt(prisma, id, folded)
                    // P1 FIX: `summary` is RECONSTRUCTED from the persisted
                    // attempt's plain id lists (summaryFromAttempt), which
                    // cannot carry the live `answeredButUnverified` fact —
                    // that requires the actual ConversationState, not an id.
                    // Patch it in for THIS turn's concept from the state we
                    // already have in hand (`stateForOutcome`, defined above).
                    // No schema change: nothing here is persisted, and a later
                    // resumed/already-finished render (which has no live state)
                    // falls back to the generic wording exactly as before.
                    //
                    // COMPUTED ONCE, BEFORE BOTH CONSUMERS. It used to be
                    // derived after the completion payload was already built,
                    // so the close text carried the honest fact and the PAYLOAD
                    // did not — the client was handed `mastered: []` /
                    // `needsReview: [x]` with no way to tell "answered
                    // everything correctly, never server-graded" from "never
                    // answered". One value, one owner, both readers.
                    const summaryForClose = stateForOutcome
                      ? {
                          ...summary,
                          needsReview: await Promise.all(summary.needsReview.map(async (o) => {
                            if (o.conceptId !== stateForOutcome.conceptId) return o
                            const { conceptOutcome: liveConceptOutcome } = await import('@/lib/teaching/lessonSummary')
                            return {
                              ...o,
                              answeredButUnverified: liveConceptOutcome(stateForOutcome, lessonCtx?.lessonTitle ?? null).answeredButUnverified,
                            }
                          })),
                        }
                      : summary
                    lessonCompletionHoisted = buildCompletionPayload(
                      finalOutcome, summaryForClose, lessonCtx?.currentLesson ?? null,
                      { lang: teachingLang, conceptId: resolvedConceptId },
                    )
                    // ── THE COMPLETING TURN MUST NOT ALSO TEACH ────────────
                    // The completion GATE (resolvedLessonCompleted -> D-0a ->
                    // SERVE_LESSON_COMPLETE) is read at the START of a turn
                    // from the previously-persisted attempt. The completion
                    // EVENT is decided HERE, at the end of the turn, from this
                    // turn's folded evidence. On the finalising turn the gate
                    // was therefore still false: the turn ran as an ordinary
                    // teaching turn and the model had already produced a new
                    // question by the time completion was known. The route
                    // then emitted BOTH — which is exactly the production
                    // report, "✓ Lesson finished" shown next to another
                    // teaching question, and the same reflection question
                    // asked again on the following turn.
                    //
                    // buildLessonCompleteBlock() could never fix this: it is
                    // prompt text (advisory), and it is only injected on LATER
                    // turns, after the gate has flipped.
                    //
                    // The runtime already holds the correct answer, so the
                    // outgoing turn is replaced with the deterministic close
                    // rendered from the SAME finalised attempt + summary the
                    // completion payload carries. No new state, no new copy
                    // source — buildLessonCloseText is the one builder the
                    // already-complete serve path uses too.
                    const { buildLessonCloseText } = await import('@/lib/teaching/lessonCompletion')
                    // MATH-001 (2026-10-06, math #639 t18 and 6 other lessons):
                    // the turn that closes the lesson can also be the turn that
                    // GRADED a card answer, and the close replaced the verdict —
                    // the learner never learned whether that last answer was
                    // right. The server's own verdict paragraph stays, first.
                    const { verdictParagraphToKeep } = await import('@/lib/teaching/lessonCompletion')
                    const keptVerdict = mcqGradeHoisted !== null ? verdictParagraphToKeep(cleanText) : null
                    cleanText = buildLessonCloseText(finalOutcome.lessonTitle, summaryForClose, {
                      lang: teachingLang, conceptId: resolvedConceptId,
                    })
                    lessonCloseTextOnlyHoisted = cleanText
                    if (keptVerdict) cleanText = `${keptVerdict}\n\n${cleanText}`
                    // Nothing that solicits a further answer may ride along:
                    // a tappable question or a hint would re-open the lesson
                    // the learner has just been told is finished.
                    mcqHoisted = null
                    hintHoisted = null
                    // NO PENDING QUESTION SURVIVES. The reflection question
                    // this turn had drafted is no longer being delivered, but
                    // the ladder must still treat this CHECK entry as spent —
                    // otherwise the next turn re-enters CHECK believing no
                    // reflection question has been asked yet and asks the same
                    // one again, which is the reported "Brain asks EXACTLY THE
                    // SAME question" behaviour. reflectionAskedThisEntry=true
                    // is questionLegality's existing "max 1 reflection
                    // question per entry" latch; this sets it rather than
                    // adding a second pending-question representation.
                    if (conversationStateAfterTurnHoisted) {
                      conversationStateAfterTurnHoisted = {
                        ...conversationStateAfterTurnHoisted,
                        reflectionAskedThisEntry: true,
                      }
                    }
                    // THE STORED ROW MUST MATCH WHAT WAS DELIVERED. The
                    // assistant row was written above from the model's draft
                    // (plus its attached question), before completion was
                    // known. A reload rendered that undelivered question after
                    // the learner had been told the lesson was finished, and
                    // the next turn's history carried it too.
                    try {
                      await prisma.message.update({
                        where: { id: assistantMessage.id },
                        data: { content: cleanText },
                      })
                      storedAssistantContent = cleanText
                    } catch (err) {
                      console.warn('[learn/chat] completing-turn row rewrite skipped:', err)
                    }
                  }
                }
              }
            }
          } catch (outcomeErr) {
            console.warn('[learn/chat] lesson outcome persist failed:',
              outcomeErr instanceof Error ? outcomeErr.message : String(outcomeErr))
          }
          // K5: session-scoped verifier metrics ride the same snapshot persist
          // as every other counter — no new store, no new writer.
          if (eosVerifierMetricsHoisted) {
            conversationStateUpdate.verifierMetrics = eosVerifierMetricsHoisted
          }
          if (resolvedKernelParityMetrics) {
            conversationStateUpdate.kernelParity = resolvedKernelParityMetrics
          }
          // K4: engine-vs-route parity rides the same snapshot persist.
          if (resolvedEnginePolicyParity) {
            conversationStateUpdate.enginePolicyParity = resolvedEnginePolicyParity
          }
          // K7: the Frustration machine's state rides the same persist.
          if (frustrationAfterTurnHoisted) {
            conversationStateUpdate.frustration = frustrationAfterTurnHoisted
          }
          // EGRESS-1: the marker rides the same persist, and is written even
          // when the hydrated state is EMPTY — that is the whole point. It
          // records that the spine was read, so the next turn does not read it
          // again. Once true it stays true: the block below only ever sets it,
          // and a failed replay never sets it at all.
          if (capabilitiesHydratedThisTurn || snapshot?.capabilitiesHydrated === true) {
            conversationStateUpdate.capabilitiesHydrated = true
          }
          // Capability session tier — same snapshot persist, no new store.
          if (capabilityStateHoisted && Object.keys(capabilityStateHoisted).length > 0) {
            conversationStateUpdate.capabilities = capabilityStateHoisted
            // ISS-13: capability state is a fold too — readCapabilityState off
            // the turn-start snapshot, then this turn's observations folded in
            // (a stated inability early, an answered outcome later, both
            // accumulated in capabilityObservationsHoisted). Re-fold ONLY this
            // turn's observations onto the fresh base, so a concurrent turn's
            // capability evidence is not overwritten. Also missed in the
            // original ISS-13 pass.
            if (capabilityObservationsHoisted.length > 0) {
              const capturedObs = capabilityObservationsHoisted
              // The re-deriver is a SYNC callback, so the module is resolved
              // HERE (where await is legal) and captured — not required from
              // inside it. This file is ESM; `require` would not resolve.
              const { foldCapabilityState, readCapabilityState } =
                await import('@/lib/teaching/capabilityModel')
              snapshotRederivers.push((fresh) => ({
                capabilities: foldCapabilityState(
                  readCapabilityState(fresh.capabilities), capturedObs,
                ),
              }))
            }
          }
          if (conversationStateAfterTurnHoisted) {
            conversationStateUpdate.conversationState = conversationStateAfterTurnHoisted
          } else if (resolvedConversationState) {
            const { advanceConversationState, readConversationState: readConversationStateForLadderFallback, repliesWithQuestion, isPriorKnowledgeProbe } = await import('@/lib/teaching/conversationState')
            const { isDontKnowSignal } = await import('@/lib/teaching/recoveryGuard')
            const { isDegradedProvider } = await import('@/lib/eos-runtime/degradedMode')
            const fallbackAskedQ = repliesWithQuestion(cleanText)
            // Same ISS-13 gap as the primary fold above, same fix: this branch
            // only runs when the primary fold's own try/catch swallowed an
            // error, but it writes the identical accumulative field
            // (conversationState) and was equally unprotected against a
            // concurrent-write retry silently dropping it.
            const fallbackTurnEvidence: import('@/lib/teaching/conversationState').TurnEvidence = {
              askedQuestion: fallbackAskedQ,
              signalCorrect: teachingSignal?.correctness ?? null,
              recoveryFired: resolvedRecoveryKey !== null,
              learnerRequest: resolvedLearnerRequest,
              isPriorKnowledgeProbe: isPriorKnowledgeProbe(cleanText),
              strategyUsed: resolvedSelectedStrategy ?? undefined,
              signalConfidence: teachingSignal?.confidence as 'high' | 'medium' | 'low' | undefined,
              dontKnowSignal: isDontKnowSignal(resolvedRecoveryKey),
              learnerIssuedDirective: resolvedRecoveryKey === 'too_many_questions',
              signalVerificationStatus: resolvedSignalVerificationStatus,
              // Thread 1: positive server-grade provenance (see the primary
              // fold above). Same source, so both folds agree on whether this
              // turn may bank a verified mastery credit. `certifies(resolvedGrade)`
              // — see the primary fold's Batch 3 comment for the proof.
              // + CHEM-004/BIO-019: same 2-option rule as the primary fold.
              serverGraded: certifiedForMastery,
              parityViolation: !!(resolvedEvidenceMove === 'ask' && !fallbackAskedQ),
              // Same guard as the upstream fold — the two must not disagree
              // about whether an outage template taught anything.
              degradedTurn: isDegradedProvider(provider),
              learnerInitiated: (await import('@/lib/teaching/learnerEngagement'))
                .isLearnerInitiatedTurn(message, { answeredPendingQuestion: mcqGradeHoisted !== null }),
              deliveredTeaching: resolvedEvidenceMove === 'teach' || resolvedEvidenceMove === 'show',
              acknowledgement: resolvedLowSignalAck,
              fillerTurnDetected: fillerDetectedHoisted,
              // Same source as the upstream fold — see V-CHALLENGE above.
              teachingClaimUnresolved: teachingIntegrityFellThroughHoisted,
            }
            const fallbackLadderConceptId = resolvedConversationState.conceptId
            Object.assign(conversationStateUpdate, {
              conversationState: advanceConversationState(resolvedConversationState, fallbackTurnEvidence),
            })
            snapshotRederivers.push((fresh) => ({
              conversationState: advanceConversationState(
                readConversationStateForLadderFallback(fresh.conversationState, fallbackLadderConceptId),
                fallbackTurnEvidence,
              ),
            }))
          }

          // S2 — fold this turn's evidence into the objective ledger, using
          // whichever post-fold ConversationState the block above actually
          // produced (mastery-gate rework's own upstream fold takes
          // priority; the else-branch fold is the fallback, exactly the
          // same precedence conversationStateUpdate.conversationState uses).
          if (resolvedObjectiveState) {
            const { advanceObjectiveState } = await import('@/lib/teaching/objectiveModel')
            const stateAfterTurn = (conversationStateUpdate.conversationState as
              import('@/lib/teaching/conversationState').ConversationState | undefined)
              ?? conversationStateAfterTurnHoisted
              ?? resolvedConversationState
            const wasAttempt = teachingSignal?.correctness !== undefined && teachingSignal?.correctness !== null
            const preFoldPhase = resolvedConversationState?.phase ?? null
            const wasAssessmentAttempt = wasAttempt && (preFoldPhase === 'CHECK' || preFoldPhase === 'PRACTICE' || preFoldPhase === 'TRANSFER')
            const phaseAdvanced = preFoldPhase !== null && stateAfterTurn?.phase !== undefined && stateAfterTurn.phase !== preFoldPhase
            const objectiveNowIso = new Date(turnReceivedAt).toISOString()
            const updatedObjectiveState = advanceObjectiveState(resolvedObjectiveState, {
              wasAttempt,
              wasAssessmentAttempt,
              stateAfterTurn: stateAfterTurn ?? null,
              phaseAdvanced,
              nowIso: objectiveNowIso,
            })
            conversationStateUpdate.objectiveState = updatedObjectiveState
            const capturedObjectiveId = resolvedObjectiveState.objectiveId
            const capturedEv = { wasAttempt, wasAssessmentAttempt, stateAfterTurn: stateAfterTurn ?? null, phaseAdvanced, nowIso: objectiveNowIso }
            snapshotRederivers.push((fresh) => {
              const { readObjectiveState: readFreshObj } = require('@/lib/teaching/objectiveModel') as typeof import('@/lib/teaching/objectiveModel')
              return { objectiveState: advanceObjectiveState(readFreshObj(fresh.objectiveState, capturedObjectiveId), capturedEv) }
            })
          }

          // TEACHING MEMORY IS WRITTEN ON EVERY TAUGHT TURN.
          //
          // This persist used to require `resolvedSelectedStrategy !== null`.
          // That variable is assigned in exactly ONE place — inside
          // `if (resolvedLearnerRequest === 'explain_differently')` — so the
          // whole ledger (explanationCount, strategiesUsed, mcqAsked,
          // explanationsServed, confidence, frustration, mastery) was persisted
          // only on the rare turns where the learner explicitly asked for a
          // different explanation. Every ordinary teaching turn taught
          // something and recorded nothing.
          //
          // The read at ~1694 is unconditional, so the next turn re-read a
          // ledger that had never been updated: buildTeachingMemoryBlock told
          // the model nothing had been taught yet, and it explained the same
          // concept again. That is the "teaching memory appears partially
          // forgotten" symptom — partially, because the rare
          // explain_differently turns DID write, so the ledger was stale rather
          // than empty. It is also why an identical MCQ could be re-asked:
          // recordMcqAsked sits inside this same block.
          //
          // The strategy index is the only field that is genuinely
          // strategy-scoped, so it is the only one still conditional; every
          // other field is turn-general and now always folds. No new state, no
          // duplicated counter — the same single owner, written when it should
          // always have been.
          if (resolvedTeachingHistory) {
            const { updateTeachingHistory, computeFrustration, computeMastery, readTeachingHistory } = await import('@/lib/teaching/teachingHistory')
            const updatedHistory = updateTeachingHistory(resolvedTeachingHistory, {
              strategiesUsed: resolvedSelectedStrategy !== null
                ? [...new Set([...resolvedTeachingHistory.strategiesUsed, resolvedSelectedStrategy])]
                : resolvedTeachingHistory.strategiesUsed,
              explanationCount: resolvedTeachingHistory.explanationCount + 1,
              frustration: computeFrustration(
                resolvedConversationState?.consecutiveFailures ?? 0,
                resolvedConversationState?.remediationCount ?? 0,
              ),
              mastery: computeMastery(
                resolvedConversationState?.correctAtCheck ?? 0,
                resolvedConversationState?.correctAtPractice ?? 0,
              ),
            })
            // P7: fold this turn's memory evidence into the SAME owner --
            // which assessment question was asked (so an identical MCQ is
            // never repeated) and the confidence reading (so the adaptation
            // engine has a trend, not just a current value).
            const { recordMcqAsked, recordMcqOutcome, recordConfidence, recordExplanationServed } = await import('@/lib/teaching/teachingHistory')
            let memoryHistory = updatedHistory
            // A PROBE IS SPENT WHEN IT IS ANSWERED, NOT WHEN IT IS SHOWN.
            //
            // This recorded the OUTGOING question, so a probe was burned the
            // moment it appeared — even if the learner never answered it. The
            // exclusion at the gate (`excludeProbeStem: hasAskedMcq`) then
            // refused to offer it again, and the pool shrank by one for
            // nothing.
            //
            // MEASURED, and the margin does not survive it. Production physics
            // carries >= 3 ACTIVE closed-choice probes for 238 of 238 concepts
            // — mean 3.13 — while closing a concept needs THREE graded answers
            // (correctAtCheck >= 1, correctAtPractice >= 2) and the gate never
            // re-asks. So the supply equals the bar exactly, with no slack. One
            // wasted probe makes the concept unclosable, and from then on every
            // gate turn runs dry and hands the learner an ungradeable prose
            // question, which cannot move the ladder.
            //
            // Watched happen on phys.mech.torque: a probe was attached on turn
            // 3, the learner asked for something else, a NEW probe replaced it
            // on turn 4 — and the first was gone. The lesson later closed with
            // checkCorrect 0 / practiceCorrect 0.
            //
            // Recording on the GRADE instead spends a probe exactly once, when
            // it has actually produced evidence. This does not touch the
            // mastery bar: each probe still yields at most one graded answer,
            // and a probe the learner answers is still never re-asked. The
            // alternative fix — re-asking spent probes when the pool is dry —
            // was rejected outright: it would let one question be answered
            // three times and called mastery, which is the hollow advancement
            // this product is defined against.
            //
            // `unansweredProbeOnScreen` already stops the gate selecting a new
            // probe while one is pending, so deferring the record cannot let
            // the same probe be handed out twice in a row.
            // ONE WRITER, TWO WAYS A PROBE IS SPENT. The grade is the primary
            // one and is unchanged. S5 rung 1 adds the other: a probe released
            // after sitting unanswered has had every chance to produce evidence
            // and must not come back — measured, releasing WITHOUT spending
            // re-served the identical probe and nothing changed for the learner.
            // Expressed as one call site on purpose: spentProbeKeyAgreement's
            // "the ledger still has exactly one writer" is a real invariant, and
            // a second call site would have satisfied the letter of `recordMcqAsked`
            // while breaking the thing that guard protects.
            const questionToSpend = (pendingMcqHoisted?.question && mcqGradeHoisted)
              ? pendingMcqHoisted.question
              : releasedProbeQuestionHoisted
            // Same moment, same question: how it ended. A wrong answer makes an
            // authored question eligible for ONE re-ask once the pool is spent;
            // a re-ask, however it ends, is never asked again. A release (no
            // grade) changes nothing unless it was the re-ask.
            const spentQuestionGrade = questionToSpend && questionToSpend === pendingMcqHoisted?.question && mcqGradeHoisted
              ? mcqGradeHoisted.correct : null
            // Graded where a correct answer banks no mastery credit: keep it
            // re-askable once (recordMcqOutcome, option (c)).
            const spentWithoutCredit = spentQuestionGrade === true
              && (phaseBeforeTurnHoisted === 'GUIDE' || phaseBeforeTurnHoisted === 'DEMONSTRATE' || phaseBeforeTurnHoisted === 'OBSERVE')
            if (questionToSpend) {
              memoryHistory = recordMcqAsked(memoryHistory, questionToSpend)
              memoryHistory = recordMcqOutcome(memoryHistory, questionToSpend, spentQuestionGrade, spentWithoutCredit)
            }
            // The write half of the already-read guard above. Recorded only
            // when the asset was actually SERVED to the learner this turn —
            // an assembled-but-not-served asset (the Brain routed elsewhere)
            // was never read, so it must stay servable.
            if (provider === 'memory' && assembled?.explanationAssetId) {
              memoryHistory = recordExplanationServed(memoryHistory, assembled.explanationAssetId)
            }
            // H6 — the write half of the card's already-served guard. Same
            // list, same semantics, a synthetic `card:<conceptId>` id: no new
            // store and no new learner state. Set only on the turn the card's
            // words actually reached the learner, so a card that was looked up
            // but not served stays servable.
            if (remediationCardServedId) {
              memoryHistory = recordExplanationServed(memoryHistory, remediationCardServedId)
            }
            const confReading = teachingSignal?.confidence
            if (confReading === 'high' || confReading === 'medium' || confReading === 'low') {
              memoryHistory = recordConfidence(memoryHistory, confReading)
            }
            conversationStateUpdate = { ...conversationStateUpdate, teachingHistory: memoryHistory }
            // ISS-13: teachingHistory is a fold over the snapshot read at the
            // start of this turn (readTeachingHistory, ~1700 lines up), so a
            // concurrent turn's update would be discarded by re-applying our
            // value. Re-fold this turn's contribution onto whatever is
            // actually there. Missed in the original ISS-13 pass, which
            // registered five of the seven accumulative fields.
            const capturedStrategy = resolvedSelectedStrategy
            // ── C7 ROOT CAUSE (2026-09-02): THE ACCUMULATIVE RECORDS THIS
            //    REDERIVER STILL DROPPED ──────────────────────────────────────
            //
            // The primary fold above adds FOUR accumulative records after the
            // updateTeachingHistory call — recordMcqAsked, recordExplanationServed
            // (asset + card), recordConfidence. This rederiver, which REPLACES
            // that fold whenever writeSnapshotDelta hits a version conflict,
            // re-applied only strategiesUsed/explanationCount/frustration/mastery
            // — its own comment above already admitted "five of the seven
            // accumulative fields". So on a concurrent write the just-served
            // explanation's id never reached `explanationsServed`, the next turn's
            // `hasServedExplanation` guard saw an empty ledger, and the SAME
            // authored explanation was served verbatim again (provider=memory).
            //
            // MEASURED (deployed app, phys.mech.newtons-first-law): asset
            // c9d6427a served byte-identically on three turns in one session; the
            // guard's own diagnostic confirmed its LOGIC is correct (it fires when
            // the ledger holds the id) — the ledger was intermittently empty,
            // which is exactly this dropped re-fold. It was the "third channel"
            // the C5/C7 residue note could not identify: a deterministic memory
            // re-serve, not an LLM echo. The same gap re-asked a spent MCQ
            // (mcqAsked) and lost a confidence reading on the same conflicts.
            //
            // Fix: re-apply the SAME four records onto the concurrently-updated
            // base, under the SAME conditions as the primary fold — captured here
            // so the closure re-runs them rather than re-deriving them.
            const historyConceptId = resolvedTeachingHistory.conceptId
            const rederiveServedExplanation = provider === 'memory' && assembled?.explanationAssetId
              ? assembled.explanationAssetId : null
            const rederiveServedCard = remediationCardServedId ?? null
            const rederiveAskedMcq = pendingMcqHoisted?.question && mcqGradeHoisted
              ? pendingMcqHoisted.question : null
            const rederiveConfReading = confReading === 'high' || confReading === 'medium' || confReading === 'low'
              ? confReading : null
            snapshotRederivers.push((fresh) => {
              const base = readTeachingHistory(fresh.teachingHistory, historyConceptId)
              let rederived = updateTeachingHistory(base, {
                // Same strategy-scoping as the primary fold above: a turn
                // with no selected strategy must not invent one when
                // re-folding onto a concurrently-updated base.
                strategiesUsed: capturedStrategy !== null
                  ? [...new Set([...base.strategiesUsed, capturedStrategy])]
                  : base.strategiesUsed,
                explanationCount: base.explanationCount + 1,
                frustration: computeFrustration(
                  resolvedConversationState?.consecutiveFailures ?? 0,
                  resolvedConversationState?.remediationCount ?? 0,
                ),
                mastery: computeMastery(
                  resolvedConversationState?.correctAtCheck ?? 0,
                  resolvedConversationState?.correctAtPractice ?? 0,
                ),
              })
              // The four accumulative records the primary fold adds, now also
              // surviving a concurrent write. The rederiver REPLACES the primary
              // delta (writeSnapshotDelta applies one or the other, never both), so
              // each runs exactly once. recordExplanationServed and recordMcqAsked
              // no-op when the id/fingerprint is already present, so re-applying
              // onto a base another turn already updated is safe; recordConfidence
              // appends this turn's single reading onto that base's trail.
              if (rederiveServedExplanation) rederived = recordExplanationServed(rederived, rederiveServedExplanation)
              if (rederiveServedCard) rederived = recordExplanationServed(rederived, rederiveServedCard)
              if (rederiveAskedMcq) rederived = recordMcqAsked(rederived, rederiveAskedMcq)
              if (questionToSpend) rederived = recordMcqOutcome(rederived, questionToSpend, spentQuestionGrade, spentWithoutCredit)
              if (rederiveConfReading) rederived = recordConfidence(rederived, rederiveConfReading)
              return { teachingHistory: rederived }
            })
          }

          // EOS M1 — Evidence Spine: append this turn's typed events to the
          // parallel append-only log. Fire-and-forget, idempotent, additive:
          // nothing reads the spine yet and the turn's behavior is identical
          // with the spine on, off (ENABLE_EVIDENCE_SPINE=0), or failing.
          try {
            const { emitTurn } = await import('@/lib/evidence-spine/turnEmitter')
            const lastAssistantForLatency = learnSession.messages.find((m) => m.role === MessageRole.ASSISTANT)
            const phaseAfter = (conversationStateUpdate.conversationState as { phase?: string } | undefined)?.phase ?? null
            emitTurn(prisma, {
              capabilityObservations: capabilityObservationsHoisted,
              learnerId: userId,
              sessionId,
              turnId: assistantMessage.id,
              messageLength: message.length,
              latencyFromPrevTurnMs: lastAssistantForLatency
                ? Math.max(0, turnReceivedAt - new Date(lastAssistantForLatency.createdAt).getTime())
                : null,
              assistantLength: cleanText.length,
              assistantAskedQuestion: (await import('@/lib/teaching/conversationState')).repliesWithQuestion(cleanText),
              provider: assembled ? 'memory' : 'llm',
              signal: teachingSignal ?? null,
              resolvedConceptId: resolvedConceptId ?? null,
              // AnswerObserved v2 — probe provenance, observability only.
              // `pendingMcqHoisted` is the probe being ANSWERED this turn (it
              // is assigned exactly once, at read time, and never reassigned),
              // so its assetId identifies the authored item the credit belongs
              // to; null means the question carried no authored identity.
              // `gradedAgainstServerKeyHoisted` is the SAME value the mastery
              // fold reads as `evidence.serverGraded`, so the recorded
              // provenance and the counter that moved can never disagree.
              answeredProbeAssetId: pendingMcqHoisted?.assetId ?? null,
              answerServerGraded: certifies(resolvedGrade),
              recoveryKey: resolvedRecoveryKey,
              recoveryEscalationRung: snapshotSessionFailureCount >= 4 ? 2 : snapshotSessionFailureCount >= 2 ? 1 : 0,
              sessionFailureCount: snapshotSessionFailureCount,
              autonomyRequested: resolvedEvidenceAutonomy,
              decisionMove: resolvedEvidenceMove,
              decisionPhaseBefore: resolvedConversationState?.phase ?? null,
              decisionPhaseAfter: phaseAfter,
              workedExampleFirst: resolvedEvidenceWorkedExampleFirst,
              stageCeiling: resolvedEvidenceStageCeiling,
              // P1-1 — rides WP-3's existing v2 field on the existing call.
              // No second writer, no new event, no new capture path. Omitted
              // when nothing was declared, so the payload is byte-identical to
              // before on those turns.
              ...(resolvedAttemptVector !== null && { attemptVector: resolvedAttemptVector }),
              // WP-8 — rides WP-3's existing v2 field on the same existing
              // call. No second writer, no second capture path.
              ...(resolvedAdaptationState !== null && { adaptationState: resolvedAdaptationState }),
              provenance: [
                ...(resolvedRecoveryKey ? [`recovery:${resolvedRecoveryKey}`] : []),
                ...(resolvedEvidenceAutonomy ? ['autonomy'] : []),
                ...(resolvedEvidenceMove ? ['turn-directive'] : []),
                ...(resolvedFirstLessonActive ? ['first-lesson'] : []),
                // K6 — record EOS verifier outcomes as provenance atoms.
                // NOT migrated: eosVerifierTagsHoisted is declared after the
                // delivery-compile point, so the shadow snapshot carries no
                // value for it at all (design doc §6 Batch 2 finding).
                ...eosVerifierTagsHoisted,
                ...resolvedKernelParityTags,
                ...resolvedEnginePolicyTags,
                ...(eosVerifierEvents.some((e) => e.kind === 'OutputRejected') ? ['verifier:rejected'] : []),
                ...(eosVerifierUsedTemplate ? ['verifier:template-fallback'] : []),
                ...(eosVerifierAttempts === 2 && !eosVerifierUsedTemplate ? ['verifier:rerendered'] : []),
                // Mastery gate — an unauthorized [LESSON_COMPLETE] was stripped
                ...(masteryCompletionSuppressedHoisted ? ['mastery-gate:suppressed'] : []),
                ...(resolvedLearnerRequest ? [`learner-request:${resolvedLearnerRequest}`] : []),
                // Stance Enforcement (Claude Recommendation #6) — every
                // violation this turn, for observability only (never
                // rewrites prose beyond the completion-tag strip above).
                // NOT migrated: stanceViolationsHoisted's real write happens
                // after the delivery-compile point (design doc §6 Batch 2).
                ...stanceViolationsHoisted.map((code) => `stance:${code}`),
                // STEP 2 — progression anomalies (missing signal, concept flap).
                // NOT migrated: progressionTagsHoisted's real write happens
                // AFTER this read site too (further down, in the progression-
                // telemetry block) — this spread is always empty either way,
                // a pre-existing ordering quirk found while tracing this
                // field for Batch 2, left exactly as-is (not this batch's to
                // fix; see the commit message).
                ...progressionTagsHoisted,
                ...(resolvedSignalRepairFired ? ['progression:signal-repair'] : []),
              ],
              freshSessionBoundary: resolvedSessionEpisodeFresh,
              boundaryGapMs: null,
              lessonCompleted: cleanText.includes('[LESSON_COMPLETE]'),
            })
          } catch { /* spine is strictly parallel — never affects the turn */ }

          const narrativeUpdate = narrativeStateHoisted ? { narrativeState: narrativeStateHoisted } : {}

          // Visual Resolver V2 — persist the active visualization surface so the
          // next turn can HOLD it. Cleared explicitly when nothing graphical is
          // on screen, so a stale figure can never be resurrected.
          // Typed Turn Contract Batch 5: reuses `resolvedVisualDecision`/
          // `resolvedVisualGenerationCountBefore` — same values.
          const visualSessionUpdate: Record<string, unknown> = resolvedVisualDecision
            ? {
                visualSession: resolvedVisualDecision.session,
                // The per-session generation budget's counter. Incremented only
                // on a turn that actually spent a provider call — a cached, an
                // approved and a declined figure all cost nothing and must not
                // consume a bound that exists to limit cost.
                ...(resolvedVisualDecision.generationSpent
                  ? { visualGenerationCount: resolvedVisualGenerationCountBefore + 1 }
                  : {}),
              }
            : {}

          // OFF-LESSON CONCEPT EXCURSION — persist the standing detour so the
          // next turn continues it (a doubt keeps teaching the side concept)
          // or finds it closed. Written unconditionally once decided, so a
          // closed excursion is actively cleared rather than left to expire.
          // Lesson state is NOT written here and never is: this key is the
          // whole of the excursion's footprint.
          const excursionUpdate: Record<string, unknown> = resolvedExcursionDecision
            ? { excursion: resolvedExcursionDecision.state }
            : {}

          // STEP 2 (instrumentation) — progression telemetry. Measurement
          // only: nothing here gates a turn or changes learner-visible
          // output. Rides the same contextSnapshot persist as every other
          // counter (no new store, no migration). Every input is a value the
          // route already computed.
          let progressionUpdate: Record<string, unknown> = {}
          try {
            const stateAfterForMetrics = (conversationStateUpdate.conversationState as
              import('@/lib/teaching/conversationState').ConversationState | undefined)
              ?? conversationStateAfterTurnHoisted ?? resolvedConversationState
            const { isBareAcknowledgement: isBareAckForMetrics } = await import('@/lib/teaching/masteryGate')
            const { masteryVerified: masteryVerifiedForMetrics } = await import('@/lib/teaching/masteryGate')
            const facts = {
              // The server asked a question last turn iff its decided move
              // was 'ask'; absent that we fall back to the ladder's own
              // record that a question was outstanding.
              // NextMove is lowercase ('teach' | 'show' | 'ask'), so the
              // comparison against 'ASK' was unsatisfiable — the first
              // disjunct never contributed and the whole predicate rested on
              // the fallback alone. It feeds RC-D's dropped-observation
              // counter (needsSignalRepair), so the freeze-breaker was reading
              // a partly-blind input.
              // 7N-1(ii): an answer is expected after ANY question, including
              // one the model volunteered — RC-D's dropped-observation counter
              // would go blind otherwise.
              answerWasExpected: resolvedEvidenceMove === 'ask'
                || ((resolvedConversationState?.teachSegmentsSinceQuestion ?? 0) === 0
                    && resolvedConversationState?.taughtThisSession === true),
              learnerReplySubstantive: message.trim().length > 0
                && !isBareAckForMetrics(message)
                && resolvedRecoveryKey === null
                // 2026-09-27 (live study): a question/request is not an answer,
                // and a turn the model never wrote (memory / gate renderer)
                // could not have emitted the tag. Both were counted as dropped
                // observations, and the next turn got RC-D's mandatory
                // "restate … and ask them to confirm" block — the mirror, once
                // as "That's right. You're saying … aren't limited by the speed
                // of light. Is that an accurate summary of your view?"
                && !(await import('@/lib/teaching/conversationState')).detectLearnerQuestion(message)
                && !(await import('@/lib/teaching/mcq')).readsAsRequestToTutor(message)
                && provider !== 'memory' && provider !== 'gate',
              signalPresent: teachingSignal !== null && teachingSignal !== undefined,
              phaseBefore: resolvedConversationState?.phase ?? null,
              phaseAfter: stateAfterForMetrics?.phase ?? null,
              conceptBefore: resolvedConversationState?.conceptId ?? null,
              conceptAfter: stateAfterForMetrics?.conceptId ?? null,
              evidenceBefore: {
                correctAtCheck: resolvedConversationState?.correctAtCheck ?? 0,
                correctAtPractice: resolvedConversationState?.correctAtPractice ?? 0,
              },
              recoveryFired: resolvedRecoveryKey !== null,
              duplicateDetected: eosVerifierTagsHoisted.some((t) => t.includes('V-DUP')),
              masteryVerifiedNow: masteryVerifiedForMetrics(stateAfterForMetrics ?? null),
            }
            progressionUpdate = {
              progressionMetrics: foldProgressionMetrics(
                readProgressionMetrics(snapshot?.progressionMetrics), facts,
              ),
            }
            progressionTagsHoisted = progressionTags(facts)
            snapshotRederivers.push((fresh) => ({
              progressionMetrics: foldProgressionMetrics(
                readProgressionMetrics(fresh.progressionMetrics), facts,
              ),
            }))
            // Durable Learner State, third design (V2 §4.4) — Batch 1,
            // SHADOW-COMPUTE ONLY, per `DURABLE_LEARNER_STATE_AUDIT.md` §6's
            // own Batch 1 spec ("Compute the record at the existing persist
            // site; log it, write nothing"). Reuses `stateAfterForMetrics`
            // above, computed once for this block's own telemetry purpose —
            // no second fold, no new read. NO DB WRITE: the 2026-08-31
            // egress incident is the standing reason a new per-turn table
            // is never the answer to "measure this" first. Nothing here
            // changes what is persisted, graded, or served —
            // `computeConceptMasteryRecord` is pure and its only consumer
            // is this log line.
            if (stateAfterForMetrics?.conceptId) {
              const { computeConceptMasteryRecord } = await import('@/lib/teaching/conceptMasteryRecord')
              const record = computeConceptMasteryRecord(
                stateAfterForMetrics, stateAfterForMetrics.conceptId, new Date(),
              )
              console.log('[learn/chat] LEARNER_STATE=' + JSON.stringify(record))
            }
          } catch { /* telemetry never takes a turn down */ }

          // ADR 15: build the RRM snapshot delta (append new entry to log).
          const rrmUpdate: Record<string, unknown> = {}
          if (rrmEntryThisTurn) {
            const { buildRRMSnapshotDelta } = await import('@/lib/teaching/renderedRealityModel')
            rrmUpdate.renderedRealityLog = buildRRMSnapshotDelta(
              [...snapshotRRMLog, rrmEntryThisTurn],
            ).renderedRealityLog
          }

          if (conceptChanged || teachingSignal || Object.keys(placementUpdate).length > 0 || Object.keys(episodeUpdate).length > 0 || Object.keys(failureCountUpdate).length > 0 || Object.keys(conversationStateUpdate).length > 0 || Object.keys(narrativeUpdate).length > 0 || resolvedTeachingStepUpdate || turnHistoryUpdateHoisted || Object.keys(progressionUpdate).length > 0 || Object.keys(visualSessionUpdate).length > 0 || Object.keys(excursionUpdate).length > 0 || rrmEntryThisTurn) {
            // Atomic JSONB merge (same pattern as the school snapshot above).
            const libSnapshotDelta = {
              ...(conceptChanged ? { currentConceptNodeId: newLibConceptId } : {}),
              ...signalUpdate,
              ...placementUpdate,
              ...episodeUpdate,
              ...failureCountUpdate,
              ...conversationStateUpdate,
              ...narrativeUpdate,
              ...(turnHistoryUpdateHoisted ?? {}),
              ...progressionUpdate,
              ...visualSessionUpdate,
              ...excursionUpdate,
              // Option B — Teaching Sequence Executor: persist the runtime-
              // selected step so the next turn (or a resumed session) reads
              // it back via readTeachingStepIndex() instead of restarting.
              ...(resolvedTeachingStepUpdate ?? {}),
              // ADR 15: RRM visual-state log
              ...rrmUpdate,
            }
            // ISS-13: conditional on the version read at the start of this
            // turn. If a concurrent turn committed in between, the write
            // conflicts and is retried ONCE against the snapshot as it
            // actually is, with every accumulative field re-folded by the
            // rederivers its own fold site registered. Fail-soft throughout:
            // a second conflict loses this turn's accumulative state, exactly
            // as the unconditional write always did, and never the reply.
            const { writeSnapshotDelta, readSnapshotVersion } = await import('@/lib/db/snapshotWrite')
            const rederivers = snapshotRederivers
            // RC-B: AWAITED, deliberately. This was fire-and-forget
            // (`.then()`), and this route sets no `runtime`/`maxDuration` and
            // uses no `waitUntil`/`after()` — so on a serverless platform the
            // instance can be frozen the moment the response is returned,
            // with this write still in flight. A dropped write means the next
            // turn reads a stale snapshot: no phase, no counters, no concept
            // identity — a silent stall indistinguishable from the learner
            // never having answered. writeSnapshotDelta is already total
            // (never throws; every path resolves), so awaiting it cannot fail
            // the turn — it only costs one round-trip before the reply
            // returns, which is the correct trade against losing the turn's
            // entire learning state.
            const { sessionTabOwnerDelta } = await import('@/lib/teaching/sessionLessonPointer')
            const writeResult = await writeSnapshotDelta(prisma, {
              sessionId,
              expectedVersion: readSnapshotVersion(snapshot),
              // PCD-004A: a turn IS activity, so it refreshes this tab's claim.
              // Folded into the persist the turn already performs — no extra
              // write, no heartbeat endpoint. Empty when no tabId was sent.
              delta: { ...libSnapshotDelta, ...sessionTabOwnerDelta(tabId, new Date()) },
              rederive: rederivers.length === 0
                ? undefined
                : (fresh) => Object.assign({}, ...rederivers.map((f) => f(fresh))),
            })
            if (!writeResult.applied) {
              console.warn('[learn/chat] snapshot write not applied', {
                sessionId, conflicted: writeResult.conflicted, error: writeResult.error,
              })
            }
          }
        } catch (err) {
          console.warn('[learn/chat] wave-0 library persist skipped:', err)
        }
      }

      // Auto-save lesson position on every interaction so Dashboard/Library
      // can show exactly where the learner is without them completing a lesson.
      // Settled before the reply (studentProgressWrites) — see its declaration.
      studentProgressWrites.push(prisma.studentProgress.upsert({
        where: { userId_subjectCode: { userId, subjectCode: progressCode } },
        update: {
          lastStudiedAt: new Date(),
          ...(lessonCtx ? {
            lastLessonTitle: lessonCtx.lessonTitle,
            lastUnitTitle: lessonCtx.unitTitle,
          } : {}),
        },
        create: {
          userId,
          subjectCode: progressCode,
          currentLesson: lessonCtx?.currentLesson ?? 1,
          completedLessons: lessonCtx?.completedLessons ?? [],
          lastStudiedAt: new Date(),
          lastLessonTitle: lessonCtx?.lessonTitle ?? null,
          lastUnitTitle: lessonCtx?.unitTitle ?? null,
        },
      }).then(() => {}, () => {}))

      // Lesson-sync bug fix: surface the exact lesson context this response
      // was generated from, so the client can reconcile Roadmap/Learn Panel
      // state to it on every turn. studentProgress.currentLesson (read above
      // into lessonCtx) is the single source of truth for "active lesson" —
      // previously only the client's own completion-triggered PATCH updated
      // curriculumProgress, so any failed/dropped PATCH left the Roadmap
      // showing a stale lesson while Tutor Max (which always re-reads this
      // DB value fresh, every turn) had already moved on.

      // Educational Brain side-car: fire-and-forget, never awaited, never blocks response.
      // Activated only when ENABLE_EDUCATIONAL_BRAIN_PIPELINE=true; zero-overhead when off.
      void trackWrite(import('@/lib/educationalBrain/pipeline').then(({ runEducationalBrainPipeline }) =>
        runEducationalBrainPipeline({ userId, sessionId, subjectSlug: subjectCode, userMessage: message })
      ).catch(() => {}))

      // Mastery gate — the client's single source of truth for whether the
      // Complete/Next actions are evidence-backed (Bug 9: roadmap, chat,
      // and mastery always read the same server-computed state).
      let masterySummary: import('@/lib/teaching/masteryGate').MasterySummary | undefined
      if (conversationStateAfterTurnHoisted) {
        try {
          const { buildMasterySummary } = await import('@/lib/teaching/masteryGate')
          masterySummary = buildMasterySummary(conversationStateAfterTurnHoisted, {
            completionSuppressed: masteryCompletionSuppressedHoisted,
            gatePending: masteryGatePendingHoisted,
          })
        } catch { /* summary is informational — never blocks the turn */ }
      }

      // OPTION A (I1) — A RE-OFFERED PROBE MUST NOT SILENTLY IGNORE AN
      // UNGRADEABLE ANSWER ATTEMPT.
      //
      // Reproduced live on the real account 2026-09-02 (phys.particle.gauge-bosons
      // and phys.qm.angular-momentum-addition): with a keyed MCQ pending, a learner
      // who TYPES an answer instead of tapping — the move a weak-English learner
      // actually makes, and the chat box is left enabled beside the options — can
      // produce text that `resolveMcqChoice` cannot confidently map to an option.
      // `gradeMcqAnswer` then returns correct:null, DELIBERATELY: a false grade
      // writes permanent false evidence (the Phase 7P class). So nothing is graded,
      // the mastery gate does not move, and the identical MCQ re-offers next turn
      // with no sign the attempt was seen — the learner reads it as being ignored
      // and repeated at (I1's "sluggish / identical re-offer" symptom).
      //
      // This does NOT loosen grading — the answer stays ungraded, by design. It
      // makes the re-offer NON-SILENT: one deterministic line telling the learner
      // their typed answer could not be matched to a choice and to tap one. It
      // claims nothing about correctness and never fabricates a probe.
      //
      // Fires ONLY on a genuine, un-mappable ANSWER ATTEMPT: a probe is being
      // re-offered (served, with none freshly attached this turn — so `mcqToServe`
      // is returning the carried-forward `pendingMcq`), and the message was not a
      // bare acknowledgement, not a practice request, and not a question. The
      // question exclusion matters: a learner asking something mid-probe is
      // answered by the model and must NOT be told to "tap a choice". Placed
      // before the empty-with-probe backstop below so that when the model text is
      // empty this lead-in stands alone rather than stacking two lead-ins.
      //
      // Typed Turn Contract, Batch 4 — EPOCH B. `resolvedQuestionServed`
      // (~L6259) cannot be reused here: `mcqHoisted` may have changed exactly
      // once since then — the lesson-close override (~L10424), which fires
      // AFTER the snapshot persist but BEFORE this block and the two
      // remaining consumers below (the late empty-guard, the response). This
      // is the LAST point in the turn `mcqHoisted`/`pendingMcqHoisted`/
      // `mcqGradeHoisted` can change (verified: no write to any of the three
      // appears anywhere in this file after the lesson-close override),
      // computed once here and reused by all three, whether or not the close
      // actually fired this turn — `mcqToServe` is total and pure over its
      // three inputs regardless of which branch set them.
      const { mcqToServe: mcqToServeFinal } = await import('@/lib/teaching/mcq')
      const resolvedQuestionServedFinal = mcqToServeFinal(mcqHoisted, pendingMcqHoisted, mcqGradeHoisted)
      {
        const { MCQ_REOFFER_DISAMBIGUATION, isRestatementOfPending, engagesPendingOptions } =
          await import('@/lib/teaching/mcq')
        const { detectLearnerQuestion } = await import('@/lib/teaching/conversationState')
        const servedReoffer = resolvedQuestionServedFinal
        // `mcqToServe` returns the freshly-attached probe when one exists, so
        // `served !== null && mcqHoisted === null` is exactly "the pending probe
        // is being carried forward" — a re-offer, not a new question. And it only
        // carries a pending probe forward when nothing graded this turn, so an
        // answer that DID grade (even wrong) consumes the probe and never reaches
        // here.
        //
        // WIDENED (2026-09-08, measured live on phys.mod.photons): `mcqHoisted`
        // is set from EITHER the gate's own selection OR the model's own
        // `<!--MCQ-->` tag. When the gate correctly declines (a probe is
        // already pending) but the MODEL independently re-emits a tag
        // restating that SAME question, `mcqHoisted` is non-null even though
        // nothing new was actually asked — and the disambiguation lead-in
        // stayed silent on exactly the turn a hedging learner needed it, while
        // an identical hedge one turn later (when the model stayed quiet)
        // correctly triggered it. `isRestatementOfPending` treats "still the
        // one pending question, however it got rendered this turn" as a
        // re-offer too — see its own header for the full trace.
        const isReoffer =
          (servedReoffer !== null && mcqHoisted === null)
          || isRestatementOfPending(mcqHoisted, pendingMcqHoisted)
        const genuineUnmappedAttempt =
          isReoffer
          && mcqGradeHoisted === null
          && message.trim() !== ''
          && !resolvedIsBareAck
          && !turnIntent.wantsPractice
          && !detectLearnerQuestion(message)
          // I4 (2026-09-02, found by the GUIDE-stall stress test): a CONFUSION /
          // DISTRESS signal or a HELP request is NOT an answer attempt, so it must
          // not draw "I couldn't tell which option your answer matched — tap the
          // choice". "sorry i dont understand this at all" / "i am lost" carry no
          // '?', so `detectLearnerQuestion` misses them, and they are not bare
          // acknowledgements — without these two terms the lead-in fired AT a
          // confused learner while the tutor was re-teaching. `turnIntent` is the
          // same per-turn intent the route already computed (L260); a genuine
          // answer attempt has BOTH null (measured), a distress/help turn does not.
          && turnIntent.failureState === null
          && turnIntent.learnerRequest === null
          // A STOP REQUEST IS NOT AN ANSWER ATTEMPT (2026-09-12). Recorded as
          // open and pre-existing when ENG-D02 shipped: "I am done for today"
          // reads wantsToStop=true while every other exclusion reads false, so
          // a learner ending their session was told to tap a choice. Measured
          // after ENG-D02, this is ALREADY closed incidentally — that message
          // engages no option, so the positive term below refuses it — but the
          // exclusion is stated anyway, because it is the arbitration ladder's
          // own rule rather than a coincidence: CLOSE outranks TEACH, so a turn
          // that asks to stop cannot also be a turn that demands an answer.
          // Without it, a mixed message ("B, and I'm done for today") would
          // satisfy the positive term and draw the lead-in over a close.
          && !turnIntent.wantsToStop
          // ENG-D02 (2026-09-12): THE POSITIVE TERM. Every term above this one
          // is a NOT, so before this line the predicate's default answer to
          // "is this an answer attempt?" was YES and each non-answer had to be
          // excluded by name — which is why I1's three exclusions and I4's two
          // were each followed by a fresh false-positive class (28 more
          // measured across Groups 3-12 of the English real-student campaign:
          // implicit questions with no '?', elaborated acknowledgements, and
          // deferrals/meta-commentary about a past answer). The exclusion list
          // is finite; the space of non-answer prose is not. This term inverts
          // the default: the lead-in claims the learner's answer could not be
          // matched to an OPTION, so it may only fire when the message reached
          // for one of the REAL pending options. See engagesPendingOptions —
          // it never grades and is deliberately weaker than resolveMcqChoice,
          // whose strictness is untouched.
          // THE LEAD-IN NAMES A LIST THE LEARNER MUST BE ABLE TO SEE.
          //
          // Measured through the real route (2026-09-13): on the same turn,
          // this guard prepended "tap the choice you mean from the list below"
          // while liveness rung 1 RELEASED the pending probe — so the response
          // carried `mcq: null` and there was no list below. Both mechanisms
          // are individually right; the contradiction is that this one read the
          // probe before the release and the payload reflects it after.
          //
          // Same family as the Torque P0: an instruction that outlives its
          // artifact. `probeReleasedThisTurnHoisted` is the flag the payload
          // itself uses to decide whether an MCQ ships, so reading it here is
          // what keeps the sentence and the screen agreeing.
          && probeReleasedThisTurnHoisted !== true
          && engagesPendingOptions(message, servedReoffer ?? pendingMcqHoisted)
        // ENG-D03 (2026-09-12): THE OPENING CLAIM IS UNBACKED ON ANY RE-OFFER,
        // not only on the turns that draw the lead-in. A re-offer means the
        // same probe is still pending and NOTHING was graded this turn
        // (mcqToServe only carries a probe forward when mcqGradeHoisted is
        // null), so the server has no verdict the model could be reporting —
        // yet Group 9 of the English campaign captured "That's right. A) 'Dogs
        // are popular pets.' ..." on exactly such a turn. stripLeadingFalse
        // Confirmation was already the right tool and was simply gated behind
        // `genuineUnmappedAttempt`, which this turn was not. Scoped to re-offer
        // turns only (never an ordinary teaching turn) and, per its own header,
        // to the opening sentence only.
        if (isReoffer && mcqGradeHoisted === null) {
          const { stripLeadingFalseConfirmation } = await import('@/lib/teaching/answerConfirmation')
          const deClaimed = stripLeadingFalseConfirmation(cleanText)
          if (deClaimed !== cleanText) {
            console.log('[mcq-reoffer-unbacked-confirmation] stripped an opening correctness claim on an ungraded re-offer')
            cleanText = deClaimed
          }
        }
        // ENG-D03, second half: MCQ-SHAPED MODEL PROSE MUST NOT MASQUERADE AS
        // THE PENDING ASSESSMENT. On a re-offer the client renders the REAL
        // pending probe as the tappable widget; a lettered option run in the
        // reply that does not correspond to those options presents the learner
        // with a second, ungradeable question set — and the lead-in's own "tap
        // the choice you mean from the list below" then points at the wrong
        // list (Group 12: four fabricated point-of-view options beside a
        // different real probe). Removed only when it contradicts; a faithful
        // prose restatement of the real options is left exactly as written.
        if (isReoffer && (servedReoffer ?? pendingMcqHoisted)) {
          const { stripContradictingProseOptions } = await import('@/lib/teaching/proseMcqGuard')
          const deFabricated = stripContradictingProseOptions(
            cleanText,
            (servedReoffer ?? pendingMcqHoisted) as { options: string[] },
          )
          if (deFabricated !== cleanText) {
            console.log('[mcq-reoffer-fabricated-options] stripped a lettered option run that is not the pending probe')
            cleanText = deFabricated
          }
        }
        if (genuineUnmappedAttempt && !cleanText.includes(MCQ_REOFFER_DISAMBIGUATION)) {
          console.log('[mcq-reoffer-disambiguation] ungradeable answer against a pending probe — prompting a tap')
          // THE CONTRADICTION FIX (2026-09-08): this branch means the SERVER
          // could not grade the answer — but the MODEL, reading the same raw
          // text, sometimes recognised an embedded correct option and opened
          // its own reply praising it ("Exactly right — magnetization is the
          // order parameter..."). Reproduced live on 3 different concepts.
          // Strip that opening claim before prepending the honest lead-in, so
          // the learner is never told both "I couldn't tell what you picked"
          // and "you picked correctly" in the same message. See
          // stripLeadingFalseConfirmation's own header for why this is
          // scoped to the opening sentence only.
          const { stripLeadingFalseConfirmation } = await import('@/lib/teaching/answerConfirmation')
          cleanText = stripLeadingFalseConfirmation(cleanText)
          cleanText = cleanText.trim()
            ? `${MCQ_REOFFER_DISAMBIGUATION}\n\n${cleanText}`
            : MCQ_REOFFER_DISAMBIGUATION
        }
      }

      // A LEARNER TURN MUST NEVER SHIP EMPTY WHILE A PROBE IS ON SCREEN.
      //
      // The empty-with-mcq lead-in above (~5286) runs on the RAW model text and
      // keys on `mcqHoisted` (attached THIS turn). But a post-model strip can
      // reduce `cleanText` to empty LATER — measured on the real account
      // (phys.mech.friction, 2026-09-02): the learner answered the tutor's own
      // prose question, the model's follow-up question was withheld because a
      // probe was already PENDING, and the turn shipped with empty text and the
      // re-offered MCQ. The early guard could not catch it (pending, not
      // attached; and it ran before the strip). This is the final, post-strip
      // backstop — placed BEFORE the observation-only provenance block below so
      // it does not violate that block's "assigns nothing the turn reads" rule.
      // It introduces the probe the learner can already see — the product's
      // defined compact question presentation, deterministic, claiming nothing,
      // never fabricated. It fires ONLY when a probe is actually served, so it
      // cannot manufacture a question-only closing turn (Finding 2 territory).
      //
      // CRITERION 5, closing the exact gap its own header documents: this is
      // precisely the T15 shape ("Here is a question to check your
      // understanding:" <- none) that `answerConfirmation.ts` names as the
      // residual after the 39%->65% fix. `confirmCorrectAnswer` ran at ~6452,
      // but a strip that empties `cleanText` between there and here deletes
      // whatever it prepended along with everything else — so a turn the
      // SERVER graded correct can still ship this bare intro line with no
      // acknowledgement. Reusing the same enforcer (not a new phrase) keeps
      // the phrasing rotation and the "never speaks twice" guard intact; it is
      // a no-op whenever `correct !== true`, so a wrong or ungraded answer is
      // unaffected.
      {
        // Typed Turn Contract Batch 4: reuses `resolvedQuestionServedFinal`
        // (EPOCH B, ~L11090) — same epoch, nothing has changed since.
        if (!cleanText.trim() && resolvedQuestionServedFinal !== null) {
          console.log('[empty-post-strip-with-probe] text stripped to empty while a probe is on screen — introducing it')
          const introLine = 'Here is a question to check your understanding:'
          // Typed Turn Contract Batch 3: this gate is `mcqGradeHoisted?.correct
          // === true`, NOT `correctForConfirmation === true` — unlike its
          // sibling call ~6452 lines up, it was never given the 2026-09-14
          // unauthored-key check, so it is NOT provably equivalent to
          // `mayStateVerdict(resolvedGrade) && resolvedGrade.correct`
          // (migrating it would ALSO withhold this intro-line confirmation on
          // an unauthored-key correct grade, a real behavior change, not a
          // representation change). Left on the Hoisted local per the batch's
          // own rule; flagged here rather than silently carried forward. Only
          // `priorConfirmations`, independent of this gate, is migrated.
          if (mcqGradeHoisted?.correct === true) {
            const { confirmCorrectAnswer } = await import('@/lib/teaching/answerConfirmation')
            cleanText = confirmCorrectAnswer({
              text: introLine,
              correct: true,
              priorConfirmations: resolvedPriorConfirmations,
            }).text
          } else {
            cleanText = introLine
          }
        }
      }

      const { mcqForClient } = await import('@/lib/teaching/mcq')
      /**
       * THE QUESTION DELIVERY CONTRACT is enforced HERE — the last point at
       * which the turn may still change what the learner receives, and
       * deliberately BEFORE Phase 0 below, which is observation only and must
       * assign nothing (`turnDecisionProvenance` asserts that). Putting the
       * repair first also means provenance records the text actually served.
       */
      /**
       * THE QUESTION DELIVERY CONTRACT, enforced where the artifact decision
       * is FINAL — after every release, repair and prepend.
       *
       * The served MCQ is computed ONCE here and reused below, so the payload
       * and this check can never disagree about what the learner is about to
       * see. Measured through the real route before this existed: a GUIDE turn
       * with `phaseAllowsProbe:false` shipped "…Here's the question:" with
       * `mcq: null`, because the gate-level repair is inactive in that phase
       * and liveness rung 1 had spent the pending probe on the same turn. Two
       * correct mechanisms, one stranded learner.
       *
       * Typed Turn Contract Batch 4: `resolvedQuestionServedFinal` (EPOCH B,
       * ~L11090) replaces the fresh `mcqToServe(...)` call — same value, same
       * epoch. The `probeReleasedThisTurnHoisted` guard in front of it is
       * UNCHANGED and deliberately not folded into the resolved value: rung 1
       * release is a PERSIST-time/response-time decision applied on TOP of
       * `mcqToServe`'s raw result (mirroring the identical
       * `releasePending ? null : served` step at the snapshot persist,
       * ~L10122) — `mcqToServe` itself has no knowledge of the release
       * decision, so baking it into the shared resolved value would make it
       * wrong for the OTHER two EPOCH-B consumers (the re-offer detector, the
       * late empty-guard), neither of which apply this override.
       */
      const servedMcq = probeReleasedThisTurnHoisted
        ? undefined
        : (mcqForClient(resolvedQuestionServedFinal) ?? undefined)
      // Redrive 2026-10-06: a HELD card re-offered under this reply is attached
      // here, after the earlier "card on screen" drop (which only sees a card
      // this turn produced) — "Let me know when you're ready to try a quick
      // check" reached the learner beside it. Same drop, on what is served.
      if (servedMcq) {
        try {
          const { dropDeferredPracticeOffer } = await import('@/lib/teaching/gateAssessment')
          const trimmed = dropDeferredPracticeOffer(cleanText, true)
          if (trimmed !== cleanText) {
            console.log('[mcq] ' + JSON.stringify({ event: 'deferred-practice-offer-dropped', stage: 'served-card', conceptId: resolvedConceptId ?? null }))
            cleanText = trimmed
          }
        } catch { /* a wording repair never breaks a turn */ }
      }
      // ONE RECORD OF THIS VISUAL TURN (visual/turnRecord.ts): decision, tier,
      // reason and — read from the figure fields this response carries, and
      // nothing else — whether the learner actually receives a figure. The
      // turn event's `visualServed` reads the same value, so the two logs can
      // never disagree about whether a figure was served.
      let visualTurnServed = Boolean(responseVisual) || Boolean(detectedVisualSpec) || Boolean(detectedSceneSpec)
      try {
        const { describeVisualTurn } = await import('@/lib/teaching/visual/turnRecord')
        const record = describeVisualTurn(
          resolvedVisualDecision,
          { visual: responseVisual, visualSpec: detectedVisualSpec, sceneSpec: detectedSceneSpec },
          learnerRequestHoisted === 'diagram',
        )
        visualTurnServed = record.served
        console.log('[learn/chat] VISUAL_TURN=' + JSON.stringify(record))
      } catch { /* observability never breaks a turn */ }
      // A PICTURE REQUEST THAT CANNOT BE MET STILL GETS AN EXPLANATION (visual/noPictureRepair.ts, 2026-10-20).
      // The model, told the screen is empty, still drafts a diagram; the ASCII-art and phantom-figure strips remove it, and what is
      // left ("y", one mechanism line, "the left box shows …") is not an explanation. One regeneration IN WORDS through the SAME call
      // site as every other stub repair (repairStubReply — no new provider call), kept only if it is one; otherwise the reply is left
      // exactly as it was. Same conditions as the acknowledgement below, plus: no card is served.
      try {
        const attachedNow = Boolean(responseVisual) || Boolean(detectedVisualSpec) || Boolean(detectedSceneSpec)
        const shownEarlierForConcept = resolvedConceptId !== null && resolvedConceptId !== undefined
          && snapshotRRMLog.some((e) => e.matchedConcept === resolvedConceptId)
        // THE LAST SWEEP. A later regeneration (the analogy cap, a stub repair) writes a new reply AFTER the diagram strips above have
        // run, and nothing re-checks it: production, 2026-10-20, eng.linguistics.language-families — the regenerated reply carried a
        // fenced "World Languages ├─ Indo-European …" tree and "This tree shows …" under "I don't have a picture". The same two strips,
        // once more, on the final text (idempotent on text they have already cleaned); never to an empty reply.
        // A figure the learner already has (held from an earlier turn, or shown earlier for this concept) is still a figure: prose that
        // refers to it is true and stays (the same question the earlier strips ask with `figureOnScreen`).
        const figureHeldNow = (resolvedVisualDecision?.session?.turns ?? 0) > 0
        if (!attachedNow && !figureHeldNow && !shownEarlierForConcept) {
          const { stripUnbackedAsciiDiagram: sweepAscii } = await import('@/lib/teaching/asciiDiagramGuard')
          const { stripPhantomVisualClaims: sweepPhantom } = await import('@/lib/teaching/visualRegistry')
          const { dropOrphanFigureReferences } = await import('@/lib/teaching/visual/noPictureRepair')
          const swept = dropOrphanFigureReferences(sweepPhantom(sweepAscii(cleanText, false).text))
          if (swept !== cleanText && swept.trim().length > 0) {
            console.warn('[ascii-diagram] ' + JSON.stringify({ event: 'late-sweep', conceptId: resolvedConceptId ?? null, charsBefore: cleanText.length, charsAfter: swept.length }))
            cleanText = swept
          }
        }
        if (learnerRequestHoisted === 'diagram' && !attachedNow && !shownEarlierForConcept && !servedMcq && !serveLessonComplete) {
          const npr = await import('@/lib/teaching/visual/noPictureRepair')
          if (npr.pictureReplyIsNotAnExplanation(cleanText)) {
            const { stripUnbackedAsciiDiagram } = await import('@/lib/teaching/asciiDiagramGuard')
            const { stripPhantomVisualClaims: stripPhantomNp } = await import('@/lib/teaching/visualRegistry')
            const { stripAttemptTag: stripAttemptTagNp } = await import('@/lib/teaching/attemptVectorSignal')
            let npReason = 'none'
            const attemptNp = (appendix: string) => repairStubReply(cleanText, 'no-picture', {
              appendix,
              accept: (retry) => {
                // The retry is raw model text that skipped the main pipeline's tag parsing: remove the internal annotation tags (an
                // `<!--ATTEMPT …-->` leaked to a learner in the first production run of this repair) before judging it.
                const untagged = stripAttemptTagNp(retry).replace(/<!--[\s\S]*?-->/g, '').replace(/^\s*VISUAL:\s*\S+\s*$/gim, '')
                const verdict = npr.judgeNoPictureRepair(npr.dropOrphanFigureReferences(stripPhantomNp(stripUnbackedAsciiDiagram(untagged, false).text)))
                npReason = verdict.reason
                return verdict.text
              },
            })
            // Two attempts through the SAME call site: the second, stricter, only when the first retry still drew a diagram or said too little.
            const acceptedNp = (await attemptNp(npr.buildNoPictureRepairAppendix())) ?? (await attemptNp(npr.buildNoPictureSecondAttemptAppendix()))
            console.log('[no-picture-repair] ' + JSON.stringify({ conceptId: resolvedConceptId ?? null, repaired: acceptedNp !== null, lastReason: npReason, charsBefore: cleanText.length, charsAfter: (acceptedNp ?? cleanText).length }))
            if (acceptedNp) cleanText = acceptedNp
          }
        }
      } catch (npErr) {
        console.warn('[no-picture-repair] skipped:', npErr)
      }
      // ── THE CONFIRM-BACK, ONE LAST TIME (2026-12-10, live batch 11) ──────
      // "So you understand that … have I got that right?" reached a learner as the WHOLE reply (physics, "please continue") although the strip
      // above removes exactly that text, so a later stage put one back. Every stage has run by here: strip it once more and, when nothing is
      // left, one regeneration; the KG intro line only as the last resort.
      if (!serveLessonComplete) {
        try {
          const { stripConfirmBack: stripCbFinal } = await import('@/lib/teaching/attributionGuard')
          const { splitVisualPointer: splitCbFinal } = await import('@/lib/teaching/visual/visualAcknowledgement')
          const fin = splitCbFinal(cleanText)
          const cbf = stripCbFinal(fin.body)
          if (cbf.stripped) {
            let next = (await repairStubReply(cbf.text, 'confirm-back-final')) ?? (await repairStubReply(cbf.text, 'confirm-back-final')) ?? cbf.text
            if (!next.trim()) {
              if (mcqHoisted) next = 'Let me check your thinking with this.'
              else {
                const { getKGNode } = await import('@/lib/curriculum/knowledgeGraph')
                const nodeCbf = resolvedConceptId ? getKGNode(resolvedConceptId) : null
                const { conceptFallbackText } = await import('@/lib/teaching/conceptFallback')
                next = nodeCbf?.title && nodeCbf.description ? conceptFallbackText(nodeCbf.title, nodeCbf.description) : "Good — let's keep going."
              }
            }
            console.log('[confirm-back-final] ' + JSON.stringify({ charsBefore: cleanText.length, charsAfter: next.length }))
            cleanText = fin.pointer ? `${next}\n\n${fin.pointer}` : next
          } else if (mcqHoisted === null && resolvedQuestionServed === null && resolvedConceptId) {
            // THE KG INTRO LINE AS THE WHOLE REPLY (live loop batch 15, llmCallCount 1: a deterministic withhold path served it on "what is next"):
            // whichever stage produced it, one teaching regeneration replaces it.
            const { getKGNode: kgIntro } = await import('@/lib/curriculum/knowledgeGraph')
            const { conceptFallbackText: introText } = await import('@/lib/teaching/conceptFallback')
            const nodeIntro = kgIntro(resolvedConceptId)
            if (nodeIntro?.title && nodeIntro.description && fin.body.trim() === introText(nodeIntro.title, nodeIntro.description).trim()) {
              const regenIntro = await regenerateTeaching('kg-intro-final')
              console.log('[kg-intro-final] ' + JSON.stringify({ conceptId: resolvedConceptId, repaired: regenIntro !== null }))
              if (regenIntro) cleanText = fin.pointer ? `${regenIntro}\n\n${fin.pointer}` : regenIntro
            }
          }
        } catch { /* non-fatal — a repair must never break a turn */ }
      }

      // An all-caps rule line from an authored explanation reads as shouting (math.fnal.fourier-transform, live batch 26): sentence case, presentation only. See shoutedText.ts.
      try {
        const { softenShoutedHeadings, stripStrayBold, softenCapitalisedConnectors, humaniseConceptIds, dropStrayChoiceLine } = await import('@/lib/teaching/shoutedText')
        cleanText = dropStrayChoiceLine(humaniseConceptIds(softenCapitalisedConnectors(stripStrayBold(softenShoutedHeadings(cleanText)))))
      } catch { /* presentation only */ }

      // AN UNMET PICTURE REQUEST IS SAID OUT LOUD (acknowledgeUnavailablePicture).
      // Here, at the final response, because EVERY serving path converges here:
      // the two production turns that exposed it were served from Explanation
      // Memory, which skips the model-output repairs further up. "Attached" is
      // read from the three figure fields this response actually carries.
      try {
        const { acknowledgeUnavailablePicture } = await import('@/lib/teaching/visual/visualAcknowledgement')
        const ack = acknowledgeUnavailablePicture({
          text: cleanText,
          learnerAskedForPicture: learnerRequestHoisted === 'diagram',
          figureAttachedThisTurn: Boolean(responseVisual) || Boolean(detectedVisualSpec) || Boolean(detectedSceneSpec),
          figureShownEarlierForConcept: resolvedConceptId !== null && resolvedConceptId !== undefined
            && snapshotRRMLog.some((e) => e.matchedConcept === resolvedConceptId),
        })
        if (ack.appended) {
          console.log('[visual-v2] picture requested but none available — said so')
          cleanText = ack.text
        }
      } catch { /* non-fatal — a repair must never break a turn */ }
      // ── THE LAST LOOK AT A MODEL-WRITTEN REPLY (replyHygiene.ts) ──────────
      // Mathematics real-learner run, 2026-10-06: the earlier caps ran, and a
      // later regeneration (shape, picture contract) brought the same "I hear
      // you…" opener back (MATH-017); "why?" still got the tutor's account of
      // itself (MATH-021); a help request got a verdict on an earlier card
      // (MATH-026); the opening turn began "If not, …" (MATH-009); "\[" with
      // no "\]" swallowed the rest of a reply (MATH-015). Model-written turns
      // only — never memory, gate, a close or a degraded notice.
      if (!serveLessonComplete && !lessonCompletionHoisted && !['memory', 'gate', 'degraded', 'deterministic', 'fallback'].includes(provider)) {
        try {
          const caps = await import('@/lib/teaching/reuseCaps')
          const hy = await import('@/lib/teaching/replyHygiene')
          const priorTutorHy = learnSession.messages
            .filter((m) => m.role === MessageRole.ASSISTANT && typeof m.content === 'string')
            .map((m) => m.content as string)
          const done: string[] = []
          const meta = caps.stripMetaTalk(cleanText)
          if (meta.removed.length > 0) { cleanText = meta.text; done.push('meta-talk') }
          const emp = caps.stripEmpathyOpener(cleanText, learnerAuthoredMessage, priorTutorHy)
          if (emp.stripped) { cleanText = emp.text; done.push('empathy-opener') }
          if (mcqGradeHoisted === null) {
            const { readsAsRequestToTutor } = await import('@/lib/teaching/mcq')
            const { detectLearnerRequest, asksForPractice } = await import('@/lib/teaching/masteryGate')
            const { adaptationKind } = await import('@/lib/teaching/adaptationRequest')
            const asked = readsAsRequestToTutor(learnerAuthoredMessage) || detectLearnerRequest(learnerAuthoredMessage) !== null
              || adaptationKind(learnerAuthoredMessage) !== null || asksForPractice(learnerAuthoredMessage)
              || hy.isBareWhyQuestion(learnerAuthoredMessage)
              // CHEM-031: "ok" -> "test2, that's correct—iron fills the 3d subshell…"
              || hy.isPlainAcknowledgement(learnerAuthoredMessage)
            if (asked) {
              const v = hy.dropVerdictOnUngradedRequest(cleanText)
              if (v.dropped) { cleanText = v.text; done.push('verdict-on-request') }
            }
            // CHEM-103: an answer the server marked wrong in this lesson is not
            // praised later ("`rate = k[A][B]`, which is exactly the correct form…").
            const wrongAnswers: string[] = []
            const msgs = learnSession.messages
            for (let i = 0; i + 1 < msgs.length; i++) {
              const m = msgs[i], prev = msgs[i + 1]
              if ((m as { lessonKey?: string | null }).lessonKey !== resolvedLessonKeyThisTurn) continue
              if (m.role === MessageRole.ASSISTANT && typeof m.content === 'string' && /^\s*not quite\b/i.test(m.content)
                && prev.role === MessageRole.USER && typeof prev.content === 'string') wrongAnswers.push(prev.content)
            }
            const praise = hy.dropPraiseOfCorrectedAnswer(cleanText, wrongAnswers)
            if (praise.dropped.length > 0) { cleanText = praise.text; done.push('praise-of-corrected-answer') }
          }
          // CHEM-047: "the van Waals equation" — a word of the lesson's own
          // name dropped; put back from the KG title.
          try {
            const { getKGNode: kgTw } = await import('@/lib/curriculum/knowledgeGraph')
            const tw = hy.restoreTitleWords(cleanText, resolvedConceptId ? kgTw(resolvedConceptId)?.title : null)
            if (tw.repaired) { cleanText = tw.text; done.push('title-words') }
          } catch { /* keep the reply */ }
          // CHEM-133 / BIO-023 / CHEM-073: a reply to "ok" / "next" / "give me
          // example" that names nothing of the lesson drifted off it (metallic
          // bonding in Crystal Systems; musical rhythm in Human Reproduction).
          // One regeneration with the lesson stated, kept only if on the lesson.
          if (mcqGradeHoisted === null && !mcqHoisted) {
            try {
              const dg = await import('@/lib/teaching/lessonDriftGuard')
              const { getKGNode: kgDg } = await import('@/lib/curriculum/knowledgeGraph')
              const nodeDg = resolvedConceptId ? kgDg(resolvedConceptId) : null
              const { splitVisualPointer: splitDg } = await import('@/lib/teaching/visual/visualAcknowledgement')
              const partsDg = splitDg(cleanText)
              if (nodeDg && dg.isOffLesson({ learnerMessage: learnerAuthoredMessage, reply: partsDg.body, conceptTitle: nodeDg.title, conceptDescription: nodeDg.description })) {
                const retry = await regenerateWithAppendix(dg.stayOnLessonAppendix(nodeDg.title, nodeDg.description))
                // Production 2026-10-10 (phys.meas.units): a retry that named "unit"
                // but taught nothing ("…did I understand that correctly?") was kept.
                const kept = !!retry && dg.mentionsConcept(retry, dg.conceptAnchors(nodeDg.title, nodeDg.description))
                  && !hy.isStubReply(retry) && (retry.match(/\S+/g) ?? []).length >= 25
                console.log('[lesson-drift] ' + JSON.stringify({ conceptId: resolvedConceptId, regenerated: true, kept }))
                if (kept) { cleanText = partsDg.pointer ? `${retry}\n\n${partsDg.pointer}` : retry; done.push('lesson-drift') }
              }
            } catch { /* keep the reply */ }
          }
          // MATH-002 residual (2026-10-06, after the 10:08 deploy: 41 of 1,198
          // server-graded wrong answers): the analogy and shape regenerations
          // replace the reply with a fresh draft, and the server's verdict at
          // its head went with it — "Imagine you have a sheet of paper…" as the
          // whole reaction to a wrong tap. On an authored key the verdict is
          // put back in front.
          if (gradeForVerdict !== null && pendingMcqHoisted && Array.isArray(pendingMcqHoisted.options)
            && typeof pendingMcqHoisted.correctIndex === 'number') {
            const restored = hy.restoreServerVerdict(cleanText, gradeForVerdict.correct, pendingMcqHoisted.options[pendingMcqHoisted.correctIndex] ?? null)
            if (restored !== cleanText) { cleanText = restored; done.push('verdict-restored') }
          }
          // Owner decision 2026-10-07 (CHEM-048 / PHYS-020): only authored
          // cards are asked — a multiple-choice question written into the
          // prose has no reviewed key and goes; the teaching stays.
          const { stripProseMultipleChoice } = await import('@/lib/teaching/proseMcqGuard')
          const prose = stripProseMultipleChoice(cleanText)
          if (prose.stripped) { cleanText = prose.text; done.push('prose-multiple-choice') }
          // A problem set up but never asked (its question went with the strip above, or an earlier one): unfinishedProblem.ts.
          const { dropUnfinishedProblem, dropDanglingSetup, dropWrittenExercise } = await import('@/lib/teaching/unfinishedProblem')
          const cardShown = mcqHoisted ?? (mcqGradeHoisted === null ? pendingMcqHoisted : null)
          const exercise = dropWrittenExercise(cleanText, cardShown !== null)
          if (exercise.dropped && cardShown) {
            done.push('written-exercise')
            cleanText = exercise.text || (await import('@/lib/teaching/gateAssessmentRenderer')).neutralLeadInFor(cardShown.question)
          }
          const dangling = dropDanglingSetup(cleanText)
          if (dangling.dropped) { cleanText = dangling.text; done.push('dangling-setup') }
          const unfinished = dropUnfinishedProblem(cleanText)
          if (unfinished.dropped) {
            done.push('unfinished-problem')
            const { neutralLeadInFor: leadInUp } = await import('@/lib/teaching/gateAssessmentRenderer')
            if (unfinished.text) cleanText = unfinished.text
            else if (mcqHoisted) cleanText = leadInUp(mcqHoisted.question)
            else {
              const retryUp = await regenerateTeaching('unfinished-problem')
              if (retryUp && !dropUnfinishedProblem(retryUp).dropped) cleanText = retryUp
              else {
                const { getKGNode: kgUp } = await import('@/lib/curriculum/knowledgeGraph')
                const { conceptFallbackText: fallbackUp } = await import('@/lib/teaching/conceptFallback')
                const nodeUp = resolvedConceptId ? kgUp(resolvedConceptId) : null
                cleanText = nodeUp?.title && nodeUp.description ? fallbackUp(nodeUp.title, nodeUp.description) : "Good — let's keep going."
              }
            }
          }
          const orphan = hy.dropOrphanConditionalOpener(cleanText)
          if (orphan.dropped) { cleanText = orphan.text; done.push('orphan-conditional') }
          const bal = hy.balanceMathDelimiters(cleanText)
          if (bal.repaired) { cleanText = bal.text; done.push('math-delimiters') }
          // The Educational Brain's assessment item copied into the reply as a three-part exercise for the learner (production, 2026-11-03, chem.bond.polar-molecules).
          if (mcqGradeHoisted === null && !mcqHoisted && !turnIntent.wantsPractice) {
            const { dropStackedTasks } = await import('@/lib/teaching/stackedTask')
            const stacked = dropStackedTasks(cleanText)
            if (stacked.dropped.length > 0) { cleanText = stacked.text; done.push('stacked-task') }
          }
          // A regeneration above (stub repair, drift, analogy) can write the verdict again after the first drop emptied the reply (production, 2026-10-21 re-run).
          if (unearnedVerdictScopeHoisted) {
            const { dropUnearnedVerdict: dropVerdictAgain } = await import('@/lib/teaching/unearnedVerdict')
            const unearnedAgain = dropVerdictAgain(cleanText)
            if (unearnedAgain.dropped.length > 0) { cleanText = unearnedAgain.text; done.push('unearned-verdict') }
          }
          if (mcqGradeHoisted === null && gradeForVerdict === null) {
            const { dropStaleAnswerVerdict } = await import('@/lib/teaching/unearnedVerdict')
            const stale = dropStaleAnswerVerdict(cleanText, learnerAuthoredMessage)
            if (stale.dropped.length > 0) { cleanText = stale.text; done.push('stale-verdict') }
          }
          // ── THE CHECK PASS (owner decision 2026-10-07; factCheckPass.ts) ──
          // A reply carrying numbers, equations or a worked example is
          // recomputed by a second call and replaced only by a corrected copy
          // of itself; any failure keeps the reply (≈50 logged factual
          // defects: MATH-007/008, CHEM-007…145, BIO-009…041).
          try {
            const fc = await import('@/lib/teaching/factCheckPass')
            const { isClaimChallenge: isPushbackFc } = await import('@/lib/teaching/claimChallengeGuard')
            const { getKGNode: kgFc } = await import('@/lib/curriculum/knowledgeGraph')
            const { splitVisualPointer: splitFc } = await import('@/lib/teaching/visual/visualAcknowledgement')
            const parts = splitFc(cleanText)
            // Issue C (2026-10-10): the grounded prose check runs beside the
            // numeric pass on the same text (groundedProseCheck.ts — scope,
            // validation and limits are documented there). Its edits are keyed
            // by sentence text and never touch a sentence with a number, so the
            // two passes cannot rewrite the same sentence.
            const gp = await import('@/lib/teaching/groundedProseCheck')
            // The concept's authored texts, read once and only when a check needs them (shared by both passes, cached per instance).
            const loadSourcesFc = async (): Promise<string[]> => {
              const { notesWithin } = await import('@/lib/teaching/lessonNotes')
              return notesWithin(lessonNotesPromise)
            }
            const groundedPromise = (async () => {
              if (teachingLang !== 'en' || !resolvedConceptId || !gp.needsGroundedCheck(parts.body, learnerAuthoredMessage)) {
                return { edits: [] as import('@/lib/teaching/groundedProseCheck').GroundedEdit[], checked: false, reason: teachingLang !== 'en' ? 'not-english' : 'out-of-scope', rejected: [] as string[] }
              }
              const node = kgFc(resolvedConceptId)
              const authoredSources = await loadSourcesFc()
              const sources = [...(node?.title && node.description ? [`${node.title}: ${node.description}`] : []), ...authoredSources]
              return gp.runGroundedProseCheck({
                text: parts.body,
                learnerMessage: learnerAuthoredMessage,
                conceptTitle: node?.title ?? null,
                sources,
                isStub: hy.isStubReply,
                alreadyShown: (learnSession.messages as Array<{ role: unknown; content?: unknown }>)
                  .filter((m) => m.role === MessageRole.ASSISTANT && typeof m.content === 'string')
                  .map((m) => m.content as string),
                ask: async (system, user) => {
                  llmCallCount++ // instrumentation only (grounded prose check)
                  const routedGp = await routeAI([{ role: 'user', content: user }], system, country, 2048, teachingLang,
                    { userId, subject: learnSession.subject.slug }, groqModelOverride, undefined, forceProvider)
                  return routedGp.text ?? null
                },
              })
            })().catch(() => ({ edits: [] as import('@/lib/teaching/groundedProseCheck').GroundedEdit[], checked: false, reason: 'error', rejected: [] as string[] }))
            const r = await fc.runFactCheckPass({
              alreadyChecked: disputeCheckedText,
              text: parts.body,
              conceptTitle: resolvedConceptId ? (kgFc(resolvedConceptId)?.title ?? null) : null,
              // 2027-01-01: a reply that explains a graded answer, answers a learner who pushes back, or says which of two things is
              // bigger is checked even without a number, against the card just graded and the concept's authored texts.
              force: fc.needsReasoningCheck(parts.body, {
                gradedTurn: gradeForVerdict !== null,
                learnerChallenges: gradeForVerdict === null && isPushbackFc(learnerAuthoredMessage),
                learnerAsked: gradeForVerdict === null && !turnIntent.wantsPractice && ((await import('@/lib/teaching/conversationState')).detectLearnerQuestion(learnerAuthoredMessage)
                  || (await import('@/lib/teaching/mcq')).readsAsRequestToTutor(learnerAuthoredMessage)),
              }),
              context: async () => {
                const card = gradeForVerdict !== null ? pendingMcqHoisted : null
                const right = card && typeof card.correctIndex === 'number' ? card.options[card.correctIndex] : null
                const why = card && typeof card.correctIndex === 'number' ? card.rationales?.[card.correctIndex] : null
                return {
                  notes: [...(card && right ? [`Question just answered: ${card.question} Correct answer: ${right}${why ? ` — ${why}` : ''}`] : []), ...(await loadSourcesFc())],
                  learnerMessage: gradeForVerdict === null ? learnerAuthoredMessage : null,
                }
              },
              ask: askChecker,
            })
            console.log('[fact-check-pass] ' + JSON.stringify({ conceptId: resolvedConceptId ?? null, checked: r.checked, corrected: r.corrected, reason: r.reason }))
            let checkedBody = r.corrected ? r.text : parts.body
            if (r.corrected) done.push('fact-check-corrected')
            const g = await groundedPromise
            let groundedApplied: string = 'none'
            if (g.edits.length > 0) {
              const applied = gp.applyGroundedEdits(checkedBody, g.edits, hy.isStubReply)
              groundedApplied = applied ? applied.reason : 'over-limit-kept'
              if (applied && applied.reason === 'applied') {
                checkedBody = applied.text
                done.push('grounded-prose-check')
              }
            }
            // BIO-024: on an example turn, unsupported facts about a named real
            // organism/substance/place/event/person are removed, or the reply
            // becomes the lesson's own authored example.
            const gx = g as { uncovered?: string[]; named?: string[]; sourceExample?: string | null; sourceExampleRepeat?: boolean }
            let namedAction: string = 'none'
            if ((gx.named?.length ?? 0) > 0 && gp.isExampleTurn(checkedBody, learnerAuthoredMessage)) {
              const nr = gp.resolveNamedClaims(checkedBody, gx.named ?? [], gx.sourceExample ?? null, hy.isStubReply, gx.sourceExampleRepeat === true)
              namedAction = nr.action
              if (nr.action === 'removed' || nr.action === 'replaced') { checkedBody = nr.text; done.push(`grounded-named-${nr.action}`) }
            }
            // C-1: confident claims no source covers are qualified honestly
            // (only those still in the reply).
            const stillUncovered = (gx.uncovered ?? []).filter((u) => checkedBody.includes(u.trim().slice(0, 60)))
            const uncoveredCount = stillUncovered.length
            let qualified = false
            if (uncoveredCount >= gp.UNCOVERED_QUALIFY_AT && gp.isExampleTurn(checkedBody, learnerAuthoredMessage)) {
              const q = gp.qualifyUncovered(checkedBody, stillUncovered[0] ?? null)
              if (q.changed) { checkedBody = q.text; qualified = true; done.push('grounded-prose-qualified') }
            }
            console.log('[grounded-prose-check] ' + JSON.stringify({
              conceptId: resolvedConceptId ?? null, checked: g.checked, reason: g.reason, applied: groundedApplied,
              uncovered: uncoveredCount, qualified, named: gx.named?.length ?? 0, namedAction,
              namedSentences: (gx.named ?? []).map((n) => n.slice(0, 160)), sourceExampleRepeat: gx.sourceExampleRepeat ?? null,
              edits: g.edits.map((e) => ({ action: e.action, sentence: e.sentence.slice(0, 160), replacement: e.replacement?.slice(0, 160) ?? null, sourceQuote: e.sourceQuote?.slice(0, 160) ?? null })),
              rejected: g.rejected,
            }))
            if (checkedBody !== parts.body) {
              cleanText = parts.pointer ? `${checkedBody}\n\n${parts.pointer}` : checkedBody
            }
          } catch { /* the check never breaks a turn */ }
          if (done.length > 0) console.log('[reply-hygiene] ' + JSON.stringify({ conceptId: resolvedConceptId ?? null, done }))
        } catch { /* a wording repair never breaks a turn */ }
      }
      if (!servedMcq) {
        const { enforceQuestionDeliveryContract, WITHHELD_QUESTION_CONTINUATION_TEXT } = await import('@/lib/teaching/gateAssessment')
        // The fallback when NOTHING survives. "Let's stay with this idea for a
        // moment." is content-free (pilot, 2026-09-24: three turns running);
        // the concept's own KG description is retrieval, not invention.
        let finalFallback = WITHHELD_QUESTION_CONTINUATION_TEXT
        try {
          const { getKGNode } = await import('@/lib/curriculum/knowledgeGraph')
          const node = resolvedConceptId ? getKGNode(resolvedConceptId) : null
          if (node?.title && node.description) {
            const { conceptFallbackText } = await import('@/lib/teaching/conceptFallback')
            finalFallback = conceptFallbackText(node.title, node.description)
          }
        } catch { /* keep the plain fallback */ }
        let repaired = enforceQuestionDeliveryContract(cleanText, finalFallback)
        if (repaired !== cleanText && repaired === finalFallback) {
          try { repaired = (await regenerateTeaching('delivery-fallback')) ?? repaired } catch { /* the fallback stands */ }
        }
        if (repaired !== cleanText) {
          console.warn('[gate-contract] ' + JSON.stringify({
            event: 'question-announced-but-never-delivered',
            surface: 'final-response',
            phase: resolvedConversationState?.phase ?? null,
            conceptId: resolvedConceptId ?? null,
            probeReleasedThisTurn: probeReleasedThisTurnHoisted === true,
            charsBefore: cleanText.length,
            charsAfter: repaired.length,
          }))
          cleanText = repaired
        }
      }

      // ── NEVER A BLANK REPLY (2026-09-28) ──────────────────────────────────
      // Physics Unit-1 certification pass 1 measured 2 of ~690 turns shipping
      // text '' with no quiz attached (both llmCallCount 2 — a regeneration,
      // then later repairs that strip sentences). Whichever repair emptied it,
      // the learner must not receive nothing. Same fallbacks the other emptying
      // repairs use; logged so the emptying path can be pinned down.
      // A reply that is ONLY the appended figure pointer ("Take a look at the labelled figure beside this message — it shows X. Follow it step by step.") is blank too:
      // the repairs above emptied what was written and left the pointer (production, 2026-11-03: phys.wave.wave-speed and eng.grammar.compound-sentences, both the whole
      // reply to "Okay, I follow. Please continue."). The fallback goes in front of the pointer.
      const { splitVisualPointer: splitBlank } = await import('@/lib/teaching/visual/visualAcknowledgement')
      const pointerOnly = splitBlank(cleanText)
      const blankButForPointer = pointerOnly.pointer.length > 0 && pointerOnly.body.trim().length === 0
      if ((!cleanText.trim() || blankButForPointer) && !servedMcq) {
        let fallbackBody = "Good — let's keep going."
        try {
          const { getKGNode } = await import('@/lib/curriculum/knowledgeGraph')
          const node = resolvedConceptId ? getKGNode(resolvedConceptId) : null
          const { conceptFallbackText } = await import('@/lib/teaching/conceptFallback')
          if (node?.title && node.description) fallbackBody = conceptFallbackText(node.title, node.description)
        } catch { /* keep the plain line */ }
        try { fallbackBody = (await regenerateTeaching('blank-fallback')) ?? fallbackBody } catch { /* the fallback stands */ }
        cleanText = blankButForPointer ? `${fallbackBody}\n\n${pointerOnly.pointer}` : fallbackBody
        console.warn('[empty-reply-net] ' + JSON.stringify({ provider, llmCallCount, conceptId: resolvedConceptId ?? null, pointerOnly: blankButForPointer }))
      }

      // ── THE FALLBACK SENTENCE IS NOT SAID TWICE (2026-09-28) ──────────────
      // Physics certification unit 2 (hamiltonian, hamilton-jacobi,
      // euler-lagrange): repairs emptied two consecutive turns and both shipped
      // the same "<concept> covers: …" line, so the learner read it twice. When
      // the outgoing text is the concept fallback and repeats the previous tutor
      // message verbatim, ask what to explain instead — honest, and it gives
      // the model something real to answer next turn.
      if (!servedMcq) {
        try {
          const { getKGNode } = await import('@/lib/curriculum/knowledgeGraph')
          const node = resolvedConceptId ? getKGNode(resolvedConceptId) : null
          const { conceptFallbackText, FALLBACK_REPEAT_TEXT } = await import('@/lib/teaching/conceptFallback')
          const { mostRecentAssistantText } = await import('@/lib/teaching/remediationOutputContract')
          const fallback = node?.title && node.description ? conceptFallbackText(node.title, node.description) : null
          const prev = mostRecentAssistantText(learnSession.messages, MessageRole.ASSISTANT)
          // Any earlier tutor turn, not only the last (unit 2 pass 2,
          // hamiltons-equations: the same line at s7 and again at s10).
          const saidBefore = (prev ?? '').trim() === fallback
            || (learnSession.messages as Array<{ role: unknown; content?: unknown }>).some((m) =>
              m.role === MessageRole.ASSISTANT && typeof m.content === 'string' && m.content.trim() === fallback)
          if (fallback && cleanText.trim() === fallback && saidBefore) {
            cleanText = FALLBACK_REPEAT_TEXT
            console.warn('[fallback-repeat] ' + JSON.stringify({ conceptId: resolvedConceptId ?? null }))
          }
        } catch { /* non-fatal — a repair must never break a turn */ }
      }

      // ── A STUB IS NEVER THE LAST WORD (2026-12-11, five-batch loop, batches 1-2) ──────────────────────────────────────────────
      // Whatever stage produced it, a reply that is only a few words ("I'm glad the lever example clicked for you."), the concept's KG intro line, or the KG description
      // echoed back ("Attending fully to a speaker, including …") teaches nothing on a "continue" turn. Last stage before the response: one teaching regeneration. Not on a
      // graded turn, a question, a turn with a card, or when the learner asked a question themselves.
      if (!servedMcq && !serveLessonComplete && !mcqGradeHoisted && (!String(message ?? '').includes('?') || (await import('@/lib/teaching/bareQuestion')).asksForHelpOrWord(String(message ?? '')))) {
        try {
          const { splitVisualPointer: splitStub } = await import('@/lib/teaching/visual/visualAcknowledgement')
          const stubParts = splitStub(cleanText)
          const stubBody = stubParts.body.trim()
          const stubWords = stubBody.split(/\s+/).filter(Boolean).length
          const graded = /^(?:not quite|that(?:'|’)s right|correct|yes[,.! ]|exactly|well done|good (?:try|thinking))/i.test(stubBody)
          // A bare question that is the previous tutor question again ("Which compound has the higher melting point …?" twice in a row, live batch 6, chemistry) teaches nothing new.
          let repeatsOwnQuestion = false
          if (stubBody && stubWords < 60 && /\?/.test(stubBody) && !graded) {
            try {
              const bqr = await import('@/lib/teaching/bareQuestion')
              repeatsOwnQuestion = bqr.repeatsPreviousQuestion(stubBody, String(historyScope.messages.find((m) => m.role !== MessageRole.USER)?.content ?? ''))
            } catch { /* not a repeat */ }
          }
          let bareAfterBare = false
          try {
            const bq = await import('@/lib/teaching/bareQuestion')
            const lastTutorBare = String(historyScope.messages.find((m) => m.role !== MessageRole.USER)?.content ?? '')
            bareAfterBare = bq.isContinueRequest(String(message ?? '')) && bq.isBareQuestionReply(stubBody) && bq.isBareQuestionReply(lastTutorBare)
          } catch { /* not a repeat */ }
          // "can you use more easy words pls" answered with "Which part would you like me to put into simpler words?" (live, weak-English student batch): simplify, do not ask which part.
          let ignoresSimplify = false
          try {
            const lsf = await import('@/lib/teaching/languageSupport')
            const bqs = await import('@/lib/teaching/bareQuestion')
            // An authored explanation served whole on an explicit simplify request keeps its long sentences (live weak-English batch 4, physics T11: "more easy words pls" got a 17-words-per-sentence authored paragraph).
            ignoresSimplify = lsf.isSimplifyRequest(String(message ?? '')) && (bqs.isBareQuestionReply(stubBody) || bqs.asksLearnerToNameIt(stubBody) || (stubWords > 25 && lsf.wordsPerSentence(stubBody) > 16))
          } catch { /* not a simplify request */ }
          // "i dont know the answer, can you help me" / "what is mean this word? i dont know" answered with "Which word would you like me to explain?" (live weak-English batch): the work is handed back.
          let ignoresHelp = false
          let offConcept = false
          try {
            const bqh = await import('@/lib/teaching/bareQuestion')
            ignoresHelp = bqh.asksForHelpOrWord(String(message ?? '')) && (bqh.isBareQuestionReply(stubBody) || bqh.asksLearnerToNameIt(stubBody))
            const { getKGNode: kgOff } = await import('@/lib/curriculum/knowledgeGraph')
            const nodeOff = resolvedConceptId ? kgOff(resolvedConceptId) : null
            const recentTutor = historyScope.messages.filter((m) => m.role !== MessageRole.USER).slice(0, 2).map((m) => String(m.content ?? ''))
            const recentLearner = historyScope.messages.filter((m) => m.role === MessageRole.USER).slice(0, 3).map((m) => String(m.content ?? ''))
            offConcept = !graded && !!nodeOff && bqh.isOffConcept(stubBody, [`${nodeOff.title ?? ''} ${nodeOff.description ?? ''}`, ...recentTutor, ...recentLearner, String(message ?? '')])
          } catch { /* not flagged */ }
          if (stubBody && (repeatsOwnQuestion || bareAfterBare || ignoresSimplify || ignoresHelp || offConcept || (!/\?\s*$/.test(stubBody) && !graded))) {
            const { getKGNode: kgStub } = await import('@/lib/curriculum/knowledgeGraph')
            const { conceptFallbackText: introStub } = await import('@/lib/teaching/conceptFallback')
            const nodeStub = resolvedConceptId ? kgStub(resolvedConceptId) : null
            const norm = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
            const isIntro = Boolean(nodeStub?.title && nodeStub.description && stubBody === introStub(nodeStub.title, nodeStub.description).trim())
            const echoesDescription = Boolean(nodeStub?.description && stubWords < 45 && norm(stubBody).includes(norm(nodeStub.description).slice(0, 60)))
            // "Now let's look at why the temperature behaves differently in the stratosphere." as the WHOLE reply announces a lesson step and teaches nothing (live batch 5, chemistry).
            const announcesOnly = stubWords < 24 && !/[.!?]\s+\S/.test(stubBody) && /^(?:(?:now|next|okay|ok|great|alright)[,!]?\s+)?(?:let(?:'|’)s|we(?:'ll|\s+will)|i(?:'ll|\s+will))\s+(?:look|move|turn|see|explore|go|start|begin|continue|talk|focus)\b/i.test(stubBody)
            // Every sentence an acknowledgement or an announcement ("I'm glad the ideas are clicking for you! Now let's see how you can transfer what you've learned."), nothing taught.
            const ackSentences = stubBody.split(/(?<=[.!?])\s+/).filter(Boolean)
            const ackOnly = stubWords < 32 && ackSentences.length > 0 && ackSentences.every((sn) => /^(?:(?:great|good|nice|excellent|perfect|wonderful|awesome)\b|i(?:'|’)?m\s+glad|glad\s|that(?:'|’)?s\s+(?:great|good|wonderful)|well\s+done|now,?\s+let(?:'|’)?s|next,?\s+let(?:'|’)?s|let(?:'|’)?s\s+(?:look|move|see|turn|explore|go|start|begin|continue|talk|focus))/i.test(sn.trim()))
            if (repeatsOwnQuestion || bareAfterBare || ignoresSimplify || ignoresHelp || offConcept || ackOnly || stubWords < 12 || isIntro || echoesDescription || announcesOnly) {
              const regenStub = await regenerateTeaching('stub-final', { simplify: ignoresSimplify || ignoresHelp })
              console.log('[stub-final] ' + JSON.stringify({ conceptId: resolvedConceptId ?? null, words: stubWords, isIntro, echoesDescription, announcesOnly, ackOnly, repeatsOwnQuestion, bareAfterBare, ignoresSimplify, ignoresHelp, offConcept, repaired: regenStub !== null }))
              if (regenStub) cleanText = stubParts.pointer ? `${regenStub}\n\n${stubParts.pointer}` : regenStub
            }
          }
        } catch { /* non-fatal — a repair must never break a turn */ }
      }

      // ── THE TEACHING FLOOR (MATH-004/005/016/020/022/023/027) ───────────
      // After every repair: the learner asked for help (or said they do not
      // know, or asked "why?"), no card is on screen, and what is left is a
      // stub ("Let's take a tiny step together.", "Sure!"), a formula fragment
      // ("=\mu Q(x)\)?"), nothing but a counter-question, or the concept's
      // syllabus line. Measured after the 10:08 deploy on 2026-10-06: 47
      // syllabus-line replies and 23 stubs in mathematics alone, most on the
      // recovery path. The learner gets an AUTHORED explanation of the concept
      // they have not already read; when every authored one has been shown,
      // the reply is left as it was.
      // Re-drive 2026-10-10 (math.alg.linear-equation-1var): "explain simpler"
      // with a card still on screen got only "I see you arrived at x = 7—that's
      // a common slip. Here's a question — take your time with it." An ungraded
      // turn that asks for a simpler/other explanation is owed one even when the
      // card stays attached; the card itself is not touched.
      const adaptationAskedWithCard = servedMcq && mcqGradeHoisted === null
        && ((await import('@/lib/teaching/masteryGate')).detectLearnerRequest(learnerAuthoredMessage) === 'explain_differently'
          || (await import('@/lib/teaching/adaptationRequest')).adaptationKind(learnerAuthoredMessage) !== null)
      if ((!servedMcq || adaptationAskedWithCard) && !serveLessonComplete && !lessonCompletionHoisted && provider !== 'degraded' && resolvedConceptId) {
        try {
          const hy = await import('@/lib/teaching/replyHygiene')
          const { readsAsRequestToTutor } = await import('@/lib/teaching/mcq')
          const { detectLearnerRequest, asksForPractice } = await import('@/lib/teaching/masteryGate')
          const { adaptationKind } = await import('@/lib/teaching/adaptationRequest')
          const requestKind = detectLearnerRequest(learnerAuthoredMessage)
          const adaptation = adaptationKind(learnerAuthoredMessage)
          // MATH-009: the lesson's first "ok" is owed the lesson too — an
          // opening reply of "If not, please let me know what you'd like to
          // focus on." or a lone figure pointer taught nothing (64 lessons).
          const { isBareAcknowledgement } = await import('@/lib/teaching/masteryGate')
          const openingTurn = isBareAcknowledgement(learnerAuthoredMessage)
            && !learnSession.messages.some((m) => m.role === MessageRole.USER
              && (m as { lessonKey?: string | null }).lessonKey === resolvedLessonKeyThisTurn)
          // A mid-lesson "ok" / "next" is owed the next piece too: a content-free
          // confirm-back on it (production 2026-10-10, phys.meas.units) is a stub.
          const wantsTeaching = openingTurn || hy.isPlainAcknowledgement(learnerAuthoredMessage) || hy.learnerWantsTeaching(learnerAuthoredMessage, {
            request: readsAsRequestToTutor(learnerAuthoredMessage) || requestKind !== null || adaptation !== null,
            practice: asksForPractice(learnerAuthoredMessage),
          })
          if (wantsTeaching) {
            const { splitVisualPointer } = await import('@/lib/teaching/visual/visualAcknowledgement')
            const { body, pointer } = splitVisualPointer(cleanText)
            const { getKGNode } = await import('@/lib/curriculum/knowledgeGraph')
            const node = getKGNode(resolvedConceptId)
            const { conceptFallbackText, FALLBACK_REPEAT_TEXT } = await import('@/lib/teaching/conceptFallback')
            const syllabusLine = node?.title && node.description ? conceptFallbackText(node.title, node.description) : null
            const trimmedBody = body.trim()
            const isFallback = trimmedBody === syllabusLine || trimmedBody === FALLBACK_REPEAT_TEXT
              || trimmedBody === "Good — let's keep going."
            if (isFallback || hy.isStubReply(trimmedBody)) {
              const { findUnseenExplanationContent } = await import('@/lib/teaching/assets/explanationMemory')
              const priorTutorFloor = learnSession.messages
                .filter((m) => m.role === MessageRole.ASSISTANT && typeof m.content === 'string')
                .map((m) => m.content as string)
              const authored = await findUnseenExplanationContent({
                conceptId: resolvedConceptId,
                language: teachingLang,
                userMessage: learnerAuthoredMessage,
                priorTutorTexts: priorTutorFloor,
                preferKinds: hy.preferredExplanationKinds(adaptation, requestKind),
              })
              // Mathematics carries one authored core explanation per concept
              // (913 ACTIVE for 908 concepts, measured 2026-10-07), usually
              // served early in the lesson. With nothing unseen to serve, ONE
              // regeneration with the missing piece stated; kept only if it
              // teaches and does not recite an earlier reply.
              let regenerated: string | null = null
              if (!authored) {
                try {
                  const retry = await regenerateWithAppendix(hy.TEACHING_FLOOR_APPENDIX)
                  const { dropRepeatedParagraphs } = await import('@/lib/teaching/historyCompaction')
                  const unrepeated = retry ? dropRepeatedParagraphs(retry, priorTutorFloor).text : ''
                  if (unrepeated && !hy.isStubReply(unrepeated) && !/\?\s*$/.test(unrepeated.trim())) regenerated = unrepeated
                } catch { /* keep what we had */ }
              }
              console.log('[teaching-floor] ' + JSON.stringify({
                conceptId: resolvedConceptId, replaced: authored !== null || regenerated !== null,
                source: authored ? 'authored' : regenerated ? 'regenerated' : null, wasFallback: isFallback,
                stubChars: trimmedBody.length, assetId: authored?.assetId ?? null,
              }))
              let floorText = authored?.content.trim() ?? regenerated
              // "quiz me" with every authored card for this concept already
              // used (owner decision 2026-10-07: only authored cards are asked)
              // is told so, instead of being promised a question that never comes.
              if (floorText && asksForPractice(learnerAuthoredMessage) && authoredPoolExhaustedHoisted && node?.title) {
                const { quizPoolExhaustedFloorLead } = await import('@/lib/teaching/quizRequest')
                floorText = `${quizPoolExhaustedFloorLead(node.title, reaskWaitingHoisted as boolean)}\n\n${floorText}`
              }
              if (floorText) cleanText = pointer ? `${floorText}\n\n${pointer}` : floorText
            }
          }
        } catch { /* a repair must never break a turn */ }
      }

      // ── "QUIZ ME" GETS A QUESTION OR IS TOLD WHY NOT (Issue B, 2026-10-10) ─
      // Production re-drive: 3 of 62 "quiz me" turns got a worked example and
      // no card. The gate now answers an explicit request in any phase and
      // over the mastery-check reservation; when no authored card ships all
      // the same (every card used, none authored, a close or recovery turn),
      // the reply says so first instead of passing a worked example off as
      // the quiz. A card the learner has not answered yet is re-offered with
      // a line saying it is the same one, so repeated requests are predictable.
      if (turnIntent.wantsPractice && !serveLessonComplete && !lessonCompletionHoisted && provider !== 'degraded') {
        try {
          const { quizRequestNotice } = await import('@/lib/teaching/quizRequest')
          // The card is the whole answer to a bare "give me a question": a one-line lead-in, nothing of the model's above it.
          if (servedMcq && mcqGradeHoisted === null && teachingLang === 'en'
            && (await import('@/lib/teaching/learnerEngagement')).asksOnlyForAQuestion(message)) {
            const again = pendingMcqHoisted !== null && servedMcq.question === pendingMcqHoisted.question
            cleanText = again ? '' : (await import('@/lib/teaching/gateAssessmentRenderer')).neutralLeadInFor(servedMcq.question)
          }
          const { getKGNode } = await import('@/lib/curriculum/knowledgeGraph')
          // "… so here is the idea instead" must be followed by the idea, not by a problem that is never asked: a rewrite later than the
          // hygiene block can bring one back.
          if (!servedMcq) {
            const unasked = (await import('@/lib/teaching/unfinishedProblem')).dropUnfinishedProblem(cleanText)
            if (unasked.dropped) {
              const node = resolvedConceptId ? getKGNode(resolvedConceptId) : null
              cleanText = unasked.text || (node?.title && node.description
                ? (await import('@/lib/teaching/conceptFallback')).conceptFallbackText(node.title, node.description) : '')
            }
          }
          const notice = quizRequestNotice({
            cardAttached: Boolean(servedMcq),
            cardIsTheUnansweredOne: Boolean(servedMcq) && pendingMcqHoisted !== null && mcqGradeHoisted === null
              && typeof servedMcq?.question === 'string' && servedMcq.question === pendingMcqHoisted.question,
            poolExhausted: (authoredPoolExhaustedHoisted as boolean),
            conceptTitle: resolvedConceptId ? (getKGNode(resolvedConceptId)?.title ?? null) : null,
            reply: cleanText,
            reaskLater: (reaskWaitingHoisted as boolean),
          })
          if (notice.changed) {
            console.log('[quiz-request] ' + JSON.stringify({
              event: notice.reason, conceptId: resolvedConceptId ?? null, provider,
              phase: phaseBeforeTurnHoisted, poolExhausted: (authoredPoolExhaustedHoisted as boolean),
            }))
            cleanText = notice.text
          }
        } catch { /* a repair must never break a turn */ }
      }

      // A re-asked card (a question seen before, its one re-ask) is introduced
      // as one — production 2026-10-10 showed it as if new (quizRequest.ts).
      if (servedMcq && reaskServedQuestionHoisted && servedMcq.question === reaskServedQuestionHoisted) {
        const { labelReaskedCard } = await import('@/lib/teaching/quizRequest')
        const labelled = labelReaskedCard(cleanText)
        if (labelled.changed) {
          console.log('[quiz-request] ' + JSON.stringify({ event: 'reasked-card-labelled', conceptId: resolvedConceptId ?? null }))
          cleanText = labelled.text
        }
      }

      try {
        const orphan = (await import('@/lib/teaching/figureReference')).repairOrphanFigurePronoun(cleanText, visualFired)
        if (orphan.changed) cleanText = orphan.text
      } catch { /* keep the reply */ }

      // ── NO PICTURE, NO DESCRIPTION OF ONE (Issue A, 2026-10-10) ──────────
      // Production re-drive, 3 of 18 chemistry lessons: "i dont understand
      // this picture" with nothing in the learner's browser got an imagined
      // figure ("Three different lines are drawn …", "such pictures usually
      // show …"). The earlier repairs trusted the held-figure session and
      // removed only sentences naming "the picture". Here, after every path
      // (model, memory, regeneration, fallback) has converged, the learner's
      // picture question with no figure EVIDENCE — one in this response, one
      // the rendered-reality log records for this concept, or a photo the
      // learner sent — gets a reply that is not model-written at all: no
      // picture is visible, how to send one, and an authored explanation (else
      // the concept's KG line). A card on screen stays; its verdict is not
      // touched (a picture question is not a card answer).
      // Production 2026-10-10 on cf79346 (chem.kinet.rate-law, a recovery turn —
      // "i dont understand this picture" read as distress): the imagined
      // description shipped and this gate logged nothing. The learner's own
      // words are therefore read here again, not only through the flag set
      // early in the turn, and every picture question logs the evidence the
      // decision used.
      const figureQuestionFinal = figureQuestionHoisted
        || (await import('@/lib/teaching/masteryGate')).asksAboutTheFigure(learnerAuthoredMessage)
      // A-2 (production 76c2edd, rate-law): a model-written reply that points at
      // a figure is checked against what that figure draws even when the learner
      // did not ask about the picture ("show me a diagram" answered "The boxes
      // represent the concentrations of reactants A and B" beside a figure that
      // has no such boxes).
      const modelWrittenFig = !['memory', 'gate', 'degraded', 'deterministic', 'fallback'].includes(provider)
      const pointsAtFigureFinal = modelWrittenFig
        && (await import('@/lib/teaching/figureReference')).FIGURE_POINTING_RE.test(cleanText)
      if ((figureQuestionFinal || pointsAtFigureFinal) && !serveLessonComplete && !lessonCompletionHoisted && provider !== 'degraded') {
        try {
          const fr = await import('@/lib/teaching/figureReference')
          const learnerTexts = (learnSession.messages as Array<{ role: unknown; content?: unknown }>)
            .filter((m) => m.role === MessageRole.USER && typeof m.content === 'string')
            .slice(-6)
            .map((m) => m.content as string)
          const available = fr.figureAvailableToLearner({
            figureInThisResponse: visualFired,
            renderedLog: snapshotRRMLog,
            conceptId: resolvedConceptId,
            recentLearnerMessages: learnerTexts,
          })
          const photoSent = learnerTexts.some((m) => /^\s*📸/u.test(m))
          if (figureQuestionFinal) {
            console.log('[figure-evidence] ' + JSON.stringify({
              event: 'figure-question', conceptId: resolvedConceptId ?? null, available,
              flagEarly: figureQuestionHoisted, figureInThisResponse: visualFired,
              renderedConcepts: snapshotRRMLog.map((e) => e.matchedConcept ?? null).slice(-6),
              photoSent, provider,
            }))
          }
          if (available && !photoSent) {
            // The evidence: what this reply's figure draws, else what the
            // rendered-reality log recorded for the figure shown earlier.
            const shown = [...snapshotRRMLog].reverse().find((e) => e.matchedConcept === resolvedConceptId) ?? null
            let evidence: { caption: string | null; text: string[] } | null = null
            if (visualFired) {
              try {
                const { describeVisualPayload } = await import('@/lib/teaching/visual/visualSemantics')
                const payload = detectedSceneSpec ? { renderer: 'scene', sceneSpec: detectedSceneSpec }
                  : detectedVisualSpec ? { renderer: 'spec', visualSpec: detectedVisualSpec }
                  : responseVisual ? { renderer: 'card', visualType: responseVisual } : null
                evidence = fr.evidenceFromPayload(payload as never, describeVisualPayload as never)
              } catch { /* fall back to the log */ }
            }
            evidence = evidence ?? (shown as { drawn?: { caption: string | null; text: string[] } } | null)?.drawn
              ?? { caption: (shown?.visualSemantics ?? '').replace(/^A 3D scene:\s*/i, '') || null, text: [] }
            let teachingShown: string | null = null
            if (resolvedConceptId) {
              const { getKGNode } = await import('@/lib/curriculum/knowledgeGraph')
              const node = getKGNode(resolvedConceptId)
              if (node?.title && node.description) teachingShown = (await import('@/lib/teaching/conceptFallback')).conceptFallbackText(node.title, node.description)
            }
            const where = visualFired ? 'this-message' as const : 'earlier' as const
            if (figureQuestionFinal && fr.DENIES_OR_IMAGINES_FIGURE_RE.test(cleanText)) {
              // A figure the learner HAS, which the reply denies or replaces with
              // a typical / imagined one (rate-law, cf79346).
              const grounded = fr.figureEvidenceAnswer(evidence, null, where, teachingShown)
              console.warn('[figure-evidence] ' + JSON.stringify({
                event: 'figure-reply-grounded-to-shown-figure', conceptId: resolvedConceptId ?? null, provider,
                source: visualFired ? 'this-response' : 'rendered-log', hadDrawnText: evidence.text.length > 0,
                charsBefore: cleanText.length,
              }))
              cleanText = grounded
            } else if (modelWrittenFig) {
              // Every figure-pointing sentence is checked against the evidence;
              // what the figure does not support is removed and the reply opens
              // with what the figure does show.
              const chk = fr.checkFigureClaims(cleanText, evidence)
              if (chk.removed.length > 0) {
                const remaining = chk.text.trim()
                const words = (remaining.match(/\S+/g) ?? []).length
                // A picture question opens with what the figure shows; an
                // unprompted reply just loses the unsupported sentences.
                const enough = figureQuestionFinal ? words >= 20 : words >= 8
                const lead = fr.figureEvidenceAnswer(evidence, null, where, null)
                let replacement: string | null = enough ? (figureQuestionFinal ? `${lead}\n\n${remaining}` : remaining) : null
                // The learner did not ask about the picture (e.g. "explain with an example") and what is left of the reply is too little: teach again rather than answer with a description of the
                // figure plus the KG intro line (physics, five-batch loop batch 6).
                if (replacement === null && !figureQuestionFinal) { try { replacement = await regenerateTeaching('figure-claims-removed') } catch { /* the figure answer stands */ } }
                cleanText = replacement ?? fr.figureEvidenceAnswer(evidence, null, where, teachingShown)
                console.warn('[figure-evidence] ' + JSON.stringify({
                  event: 'unsupported-figure-claims-removed', conceptId: resolvedConceptId ?? null, provider,
                  source: visualFired ? 'this-response' : 'rendered-log', evidenceLabels: evidence.text.length,
                  removed: chk.removed.map((r) => r.slice(0, 160)), keptModelText: enough,
                }))
              }
            }
          }
          if (!available && figureQuestionFinal) {
            let teaching: string | null = null
            if (resolvedConceptId) {
              const priorTutorNf = (learnSession.messages as Array<{ role: unknown; content?: unknown }>)
                .filter((m) => m.role === MessageRole.ASSISTANT && typeof m.content === 'string')
                .map((m) => m.content as string)
              const { findUnseenExplanationContent } = await import('@/lib/teaching/assets/explanationMemory')
              const authored = await findUnseenExplanationContent({
                conceptId: resolvedConceptId,
                language: teachingLang,
                userMessage: learnerAuthoredMessage,
                priorTutorTexts: priorTutorNf,
                preferKinds: [],
              })
              teaching = authored ? fr.withoutFigureSentences(authored.content) : null
              if (!teaching) {
                const { getKGNode } = await import('@/lib/curriculum/knowledgeGraph')
                const node = getKGNode(resolvedConceptId)
                if (node?.title && node.description) teaching = (await import('@/lib/teaching/conceptFallback')).conceptFallbackText(node.title, node.description)
              }
            }
            const answer = fr.noFigureAnswer(teaching)
            console.warn('[figure-evidence] ' + JSON.stringify({
              event: 'no-figure-evidence-reply-replaced', conceptId: resolvedConceptId ?? null, provider,
              teachingSource: teaching ? 'authored-or-kg' : 'none', charsBefore: cleanText.length,
            }))
            cleanText = answer
          }
        } catch (err) {
          // A repair must never break a turn — but a skipped gate is logged.
          console.warn('[figure-evidence] ' + JSON.stringify({ event: 'gate-error', conceptId: resolvedConceptId ?? null, error: String(err).slice(0, 200) }))
        }
      }

      // ── A GRADED CARD ALWAYS GETS ITS VERDICT (ENGL-003 / ENGL-007) ──────
      // English run 2026-10-07 (80 replies in 67 lessons; #2 t15 is the
      // concept's KG description, verbatim, as the whole reaction to a tapped
      // answer): a card graded by its authored key this turn, and the reply
      // that ships says nothing about right or wrong. Several fallbacks after
      // the hygiene pass (the question-delivery contract, the withheld-question
      // and figure fallbacks) replace the whole reply with the concept's
      // description, taking the verdict the hygiene pass restored with them.
      // This is the last point before the reply ships, so every such path is
      // covered once; a reply that already states a verdict is unchanged.
      if (gradeForVerdict !== null && !serveLessonComplete && !lessonCompletionHoisted
        && !['memory', 'gate', 'degraded', 'deterministic', 'fallback'].includes(provider)
        && pendingMcqHoisted && Array.isArray(pendingMcqHoisted.options) && typeof pendingMcqHoisted.correctIndex === 'number') {
        try {
          const { restoreServerVerdict } = await import('@/lib/teaching/replyHygiene')
          const withVerdict = restoreServerVerdict(cleanText, gradeForVerdict.correct, pendingMcqHoisted.options[pendingMcqHoisted.correctIndex] ?? null)
          if (withVerdict !== cleanText) {
            console.log('[verdict-final] ' + JSON.stringify({ conceptId: resolvedConceptId ?? null, correct: gradeForVerdict.correct }))
            cleanText = withVerdict
          }
        } catch { /* a wording repair never breaks a turn */ }
      }

      // ── PHASE 0: TURN DECISION PROVENANCE ────────────────────────────
      //
      // The latest point at which everything is known: after every text
      // rewriter, after the lesson-close replacement, after mastery is
      // summarised — and before the learner receives anything.
      //
      // OBSERVATION ONLY. It reads already-decided values, writes one log line,
      // and returns nothing to the turn. `detectDecisionDivergence` reports
      // where a downstream layer disagreed with the decision; Phase 0
      // deliberately does not act on that, because acting on it is an authority
      // change and this phase is provenance.
      //
      // Wrapped because a provenance line must never be able to cost a learner
      // their turn.
      try {
        const {
          detectDecisionDivergence, formatTurnDecisionLog,
        } = await import('@/lib/teaching/turnDecision')
        // Typed Turn Contract Batch 5: reuses `resolvedVisualDecision`.
        const turnDecision = {
          conceptId: resolvedDecisionConceptId ?? resolvedConceptId,
          teachingAct: resolvedEvidenceMove,
          representation: resolvedVisualDecision?.representation ?? null,
          probeId: resolvedDecisionProbeId,
          figureId: resolvedVisualDecision?.asset?.assetId ?? null,
          lifecycle: sessionEpisodeHoisted?.phase ?? null,
          granularity: resolvedDecisionGranularity,
          reason: resolvedVisualDecision?.provenance ?? null,
        }
        const observed = {
          mcqAttached: mcqHoisted !== null,
          figureAttached: resolvedVisualDecision?.graphical === true,
          figureConceptId: resolvedVisualDecision?.asset?.conceptId ?? null,
          textAsksAQuestion: /\?\s*$/.test(cleanText.trim()),
        }
        console.log(formatTurnDecisionLog(
          turnDecision, observed, detectDecisionDivergence(turnDecision, observed),
        ))
      } catch (err) {
        console.warn('[turn-decision] provenance line skipped:', err)
      }

      // ── S4: TURN_EVENT ───────────────────────────────────────────────
      //
      // One joined line per turn. The same latest-point-of-knowledge site as
      // the provenance block above, and the same rule: OBSERVATION ONLY — it
      // reads already-decided values, writes one log line, and returns nothing
      // to the turn.
      //
      // It also computes `askViolations`, which questionLegality.ts defines and
      // documents as "the single most diagnostic number the teaching runtime
      // produces", and which had ZERO callers anywhere under src/app before
      // this line — the rate at which the model overrides the kernel has never
      // been measured in production.
      //
      // Log volume only. No database write: this project is under a 5 GB
      // Supabase egress quota after a 50.8 GB incident, and observability must
      // never be the thing that breaks it. No learner text and no model text —
      // every field is a boolean, an enum, a count or an opaque id.
      try {
        const { buildTurnEvent, recordTurnEvent } = await import('@/lib/teaching/turnTelemetry')
        const { foldLegalityMetrics } = await import('@/lib/teaching/questionLegality')
        const { hasProseMultipleChoice } = await import('@/lib/teaching/proseMcqGuard')
        const { classifyTurn, foldStagnation, escalationRung } = await import('@/lib/teaching/turnProgress')
        const { isDegradedProvider: isDegraded } = await import('@/lib/eos-runtime/degradedMode')

        const before = resolvedConversationState
        const after = conversationStateAfterTurnHoisted
        const askedQuestionInReply = /\?/.test(cleanText)
        // `resolvedEvidenceMove` is a widened string at its declaration; the
        // legality fold and the event both want the closed set, so narrow once
        // here rather than casting at two call sites.
        const decidedMove: 'teach' | 'show' | 'ask' | null =
          resolvedEvidenceMove === 'teach' || resolvedEvidenceMove === 'show' || resolvedEvidenceMove === 'ask'
            ? resolvedEvidenceMove : null
        // The one number this runtime named as most diagnostic and never computed.
        const legality = decidedMove
          ? foldLegalityMetrics(undefined, {
              decidedMove,
              askedQuestion: askedQuestionInReply,
              blockedReason: null,
            })
          : null

        // S5: the verdict is computed ONCE, before the persist, and read here.
        // Recomputing it would let the logged number and the number that
        // actually released a probe drift apart — the exact class of defect
        // this programme exists to remove.
        const outcome = turnProgressHoisted?.outcome ?? null
        const stagnantTurns = turnProgressHoisted?.stagnantTurns ?? 0

        recordTurnEvent(buildTurnEvent({
          sessionId,
          turnKey: `${sessionId}:${turnReceivedAt}`,
          conceptId: resolvedConceptId ?? null,
          subjectSlug: learnSession.subject?.slug ?? null,
          // Batch 4: the reading's own top-confidence signal, never
          // recomputed — `learnerMoveStageBHoisted` is the SAME reading
          // Batch 1's LEARNER_MOVE= line already logged this turn.
          learnerMovePrimary: learnerMoveStageBHoisted?.signals[0]?.kind ?? null,
          phaseBefore: resolvedPhaseBeforeTurn,
          phaseAfter: after?.phase ?? null,
          decidedMove,
          legalityBlock: resolvedLegalityBlock,
          gateEligible: resolvedGateTerms ? Object.values(resolvedGateTerms).every(Boolean) : false,
          blockedBy: resolvedGateTerms
            ? Object.entries(resolvedGateTerms).filter(([, v]) => !v).map(([k]) => k)
            : [],
          selectedProbeId: resolvedDecisionProbeId,
          pendingProbeId: pendingMcqHoisted?.assetId ?? null,
          probeHeldTurns: turnProgressHoisted?.probeHeldTurns ?? 0,
          modelOfferedTaggedMcq: mcqParse.mcq !== null,
          // The RAW model output, deliberately NOT `cleanText`. Measured while
          // writing this: withholdUngradedGateQuestion already strips a prose
          // question when the gate ran dry (observed 66 chars -> 39 at OBSERVE),
          // so reading the cleaned text would report 'the model behaved' on a
          // turn where the model asked and the server had to remove it. This
          // field is about what the MODEL DID, which is the only thing that
          // makes the blind channel measurable.
          modelOfferedProseMcq: hasProseMultipleChoice(text),
          modelProbeVerdict: resolvedModelProbeVerdict,
          askViolation: (legality?.askViolations ?? 0) > 0,
          gradeSource: mcqGradeHoisted !== null ? 'server-key' : 'none',
          gradedCorrect: mcqGradeHoisted?.correct ?? null,
          signalSuppressedReason: signalSuppressedReasonHoisted,
          masteryCounterMoved: outcome === 'productive'
            && (after?.correctAtCheck ?? 0) !== (before?.correctAtCheck ?? 0),
          verifiedMastery: masterySummary?.verified === true,
          turnOutcome: outcome,
          stagnantTurns,
          escalationRung: escalationRung(stagnantTurns),
          provider,
          degraded: isDegraded(provider),
          excursionActive: resolvedExcursionActive,
          recoveryFired: resolvedRecoveryKey !== null,
          // Typed Turn Contract Batch 5: reuses `resolvedVisualDecision`.
          // What the RESPONSE carries (VISUAL_TURN above), not what was decided:
          // a held figure is decided but deliberately not re-attached.
          visualServed: visualTurnServed,
        }))
      } catch (err) {
        console.warn('[turn-event] line skipped:', err)
      }

      // Same helper the persist site above uses, so the payload and the
      // snapshot can never disagree about what is on the learner's screen.
      // `mcqForClient` then strips the answer key (correctIndex/assetId) from the
      // LEARNER-FACING copy only — the persisted snapshot keeps the full probe so
      // gradeMcqAnswer can grade the next turn. Presence is preserved, so the
      // on-screen-probe invariant is unchanged.
      // R1 — settle the topic-progress evidence write before replying, so the
      // instance cannot freeze with its transaction open. See the declaration.
      if (topicProgressEvidenceWrite) {
        try { await topicProgressEvidenceWrite } catch { /* total by construction */ }
      }
      // Same rule for the learner's student_progress row: every promise is
      // total (.then with both handlers), so this can never fail the turn.
      await Promise.all(studentProgressWrites)

      // TURN ASSEMBLY — SHADOW logs what the server would have sent beside what
      // it did send; SERVE (Phase 3, owner approval 2026-10-03) sends it. Serve
      // falls back to the live reply whenever the assembled one could not be a
      // full turn: no slot result in time, a completion disagreement, or a
      // stub / a question beside the card (the K1/K2 checks).
      let servedText = cleanText
      let gradedAssembledServed = false
      if (turnAssemblyShadowHoisted) {
        try {
          const serving = (await import('@/lib/teaching/turnAssembly')).turnAssemblyMode() === 'serve'
          // waitedMs is the latency this adds to the reply: the time this await
          // holds the response, not the slot call's own duration. The call
          // started early, so it is normally done; shadow waits 1.5 s at most,
          // serve 8 s (measured slot-call max 1.6 s over 307 turns).
          const waitStartedAt = Date.now()
          const r = await Promise.race([
            turnAssemblyShadowHoisted,
            new Promise<null>((resolve) => setTimeout(() => resolve(null), serving ? 8000 : 1500)),
          ])
          const waitedMs = Date.now() - waitStartedAt
          const ta = await import('@/lib/teaching/turnAssembly')
          if (!r) {
            console.log('[assembled-turn] ' + JSON.stringify({ conceptId: resolvedConceptId ?? null, event: 'timeout', waitedMs }))
          } else {
            const parsed = ta.parseSlots(r.raw)
            const codes = r.error && !r.raw ? ['V0-provider-error'] : parsed ? ta.validateSlots(parsed, r.facts) : ['V1-unparseable']
            const used = ta.usableSlots(parsed, codes, r.facts)
            const probe = { question: r.facts.question, options: r.facts.options, correctIndex: r.facts.correctIndex, rationales: r.facts.rationales }
            const verdictLine = r.facts.correct
              ? (await import('@/lib/teaching/answerConfirmation')).confirmationPhrase(resolvedPriorConfirmations, message)
              : (await import('@/lib/teaching/wrongAnswerCorrection')).stateCorrectionForWrongAnswer({ text: '', correct: false, probe: probe as never }).text
            const { neutralLeadInFor } = await import('@/lib/teaching/gateAssessmentRenderer')
            const { QUIZ_REASK_LEAD } = await import('@/lib/teaching/quizRequest')
            // The rebuilt reply keeps the re-ask line: without it a question answered minutes ago came back as if new (2027-01-02, biology).
            const reaskedCard = Boolean(mcqHoisted && reaskServedQuestionHoisted && mcqHoisted.question === reaskServedQuestionHoisted)
            const assembled = ta.assembleGradedTurn({
              verdictLine,
              slots: used.slots,
              leadIn: reaskedCard ? QUIZ_REASK_LEAD : mcqHoisted ? neutralLeadInFor(mcqHoisted.question) : null,
              closeText: lessonCompletionHoisted ? (lessonCloseTextOnlyHoisted ?? cleanText) : null,
            })
            // Would the ASSEMBLED text close the concept exactly when the served
            // one did? Re-fold with the text-derived inputs recomputed on it.
            // Spec §2's "decide completion first" rests on this being true.
            let completionAgreement: boolean | null = null
            if (ladderFoldForShadowHoisted) {
              try {
                const cs = await import('@/lib/teaching/conversationState')
                const { isConceptClosed } = await import('@/lib/teaching/lessonAttempt')
                const f = ladderFoldForShadowHoisted
                const counterfactual = cs.advanceConversationState(f.before, {
                  ...f.evidence,
                  isPriorKnowledgeProbe: cs.isPriorKnowledgeProbe(assembled),
                  fillerTurnDetected: false,
                  teachingClaimUnresolved: false,
                })
                completionAgreement = isConceptClosed(counterfactual) === isConceptClosed(f.after)
              } catch { completionAgreement = null }
            }
            const assembledChecks = ta.turnChecks(assembled, mcqHoisted !== null)
            const serveAssembled = serving && completionAgreement !== false
              && !assembledChecks.k1Stub && !assembledChecks.k2QuestionBesideCard
            if (serveAssembled) { servedText = assembled; gradedAssembledServed = true }
            console.log('[assembled-turn] ' + JSON.stringify({
              conceptId: resolvedConceptId ?? null,
              provider: r.provider, ms: r.ms, waitedMs, error: r.error, attempts: r.attempts,
              completionAgreement,
              served: serveAssembled ? 'assembled' : 'live',
              // Why a parse failed is otherwise invisible. Model text only.
              ...(codes.length > 0 ? { rawOnFailure: r.raw.slice(0, 600) } : {}),
              codes, fallback: used.fallback,
              completion: lessonCompletionHoisted !== null, cardAttached: mcqHoisted !== null,
              live: ta.turnChecks(cleanText, mcqHoisted !== null),
              assembled: assembledChecks,
              // Tutor text only, never the learner's; [verifier-log] logs drafts the same way.
              // 700 each: at 1,200 the log viewer cut 3 of 10 lines (2026-10-02),
              // and a cut line cannot be parsed at all.
              liveText: cleanText.slice(0, 700),
              assembledText: assembled.slice(0, 700),
            }))
          }
        } catch (err) {
          console.warn('[assembled-turn] shadow log skipped:', err)
        }
      }

      // A TAP ON A MODEL-WRITTEN CARD gets a reason, never a verdict
      // (neutralAssembly.ts). Served only when the live reply is a stub (K1):
      // otherwise the model's own text, already stripped of its verdict by the
      // unauthored-key repair, is kept. One line per such tap.
      if (neutralSlotHoisted) {
        try {
          const ta = await import('@/lib/teaching/turnAssembly')
          const na = await import('@/lib/teaching/neutralAssembly')
          const nMode = ta.turnAssemblyMode()
          const waitStartedAt = Date.now()
          const r = await Promise.race([
            neutralSlotHoisted,
            new Promise<null>((resolve) => setTimeout(() => resolve(null), nMode === 'serve' ? 8000 : 1500)),
          ])
          if (!r) {
            const liveStub = ta.turnChecks(servedText, Boolean(servedMcq)).k1Stub
            console.log('[assembled-neutral] ' + JSON.stringify({ conceptId: resolvedConceptId ?? null, event: 'timeout', liveStub, served: 'live', waitedMs: Date.now() - waitStartedAt }))
          } else {
            const parsed = ta.parseSlots(r.raw)
            const codes = r.error && !r.raw ? ['V0-provider-error'] : parsed ? na.validateNeutralSlots(parsed, r.facts) : ['V1-unparseable']
            const { neutralLeadInFor } = await import('@/lib/teaching/gateAssessmentRenderer')
            const liveMisattributes = na.misattributesChoice(servedText, r.facts.options, r.facts.chosenIndex)
            const { assembled, liveStub, serve: serveNeutral } = na.neutralServeDecision({
              mode: nMode, liveText: servedText, cardOnScreen: Boolean(servedMcq), codes,
              feedback: parsed?.feedback ?? null, leadIn: servedMcq ? neutralLeadInFor(servedMcq.question) : null,
              liveMisattributes,
            })
            console.log('[assembled-neutral] ' + JSON.stringify({
              conceptId: resolvedConceptId ?? null, provider: r.provider, ms: r.ms, attempts: r.attempts,
              codes, liveStub, liveMisattributes, served: serveNeutral ? 'assembled' : 'live',
              // Tutor text only.
              liveText: servedText.slice(0, 300),
              ...(assembled ? { assembledText: assembled.slice(0, 500) } : { rawOnFailure: r.raw.slice(0, 400) }),
            }))
            if (serveNeutral && assembled) { servedText = assembled; gradedAssembledServed = true }
          }
        } catch (err) {
          console.warn('[assembled-neutral] skipped:', err)
        }
      }

      // TURN ASSEMBLY, Phase 3 step 2 — a turn that attaches a card (spec §12).
      // The card is the turn's question, so the prose beside it carries none:
      // K2 ran at 6.6–11.3% of card turns and did not move in 14 days. Skipped
      // when the graded assembled turn is served: that one is built without a
      // question. One line per card turn, so the K2 denominator is every card turn.
      // The card the learner sees is `servedMcq` (the resolved question), which
      // can be set when `mcqHoisted` is not.
      if (servedMcq && !gradedAssembledServed) {
        try {
          const ta = await import('@/lib/teaching/turnAssembly')
          const attachMode = ta.turnAssemblyMode()
          if (attachMode !== 'off') {
            const { assembleAttachTurn } = await import('@/lib/teaching/attachAssembly')
            const attached = assembleAttachTurn(servedText, servedMcq.question)
            const before = ta.turnChecks(servedText, true)
            const after = ta.turnChecks(attached.text, true)
            const graded = gradeForVerdict !== null
            // K2 is never traded for K1 on a reply to an answer. A "?" left in
            // the result is a rhetorical question the prose answers itself
            // (attachAssembly.ts), which is teaching, so it does not block serve.
            const serveAttach = attachMode === 'serve' && attached.changed
              && !(graded && after.k1Stub && !before.k1Stub)
            console.log('[assembled-attach] ' + JSON.stringify({
              conceptId: resolvedConceptId ?? null, graded, changed: attached.changed,
              served: serveAttach ? 'assembled' : 'live', before, after,
              // Tutor text only, and only when it changed: exactly what was
              // dropped, and the end of the result (where the dropped question
              // usually stood), so every change can be hand-read from the log.
              // The first 500 characters hid the change in long replies.
              ...(attached.changed ? {
                removed: attached.removed.map((r) => r.slice(0, 200)).slice(0, 4),
                afterTail: attached.text.slice(-400),
              } : {}),
            }))
            if (serveAttach) servedText = attached.text
          }
        } catch (err) {
          console.warn('[assembled-attach] skipped:', err)
        }
      }

      // TURN ASSEMBLY, Phase 3 step 5 — the reply to a learner's question
      // (spec §15, questionAssembly.ts). The answer stays model-written; the
      // server enforces only that nothing graded means no verdict, and at most
      // one question back. Its own switch, shadow by default
      // (TURN_ASSEMBLY_QUESTION_MODE). A question asked while a card is on
      // screen is logged (checks only) but not changed: the attach assembler
      // above owns that text. MEASURED 2026-10-03: 13 of 18 sampled learner
      // questions had a card on screen, so without them the sample is thin.
      if (gradeForVerdict === null && !turnIntent.wantsPractice
        && (await import('@/lib/teaching/conversationState')).detectLearnerQuestion(message)) {
        try {
          const questionMode = (await import('@/lib/teaching/turnAssembly')).turnTypeMode('question')
          if (questionMode !== 'off') {
            const { assembleQuestionTurn, questionTurnChecks } = await import('@/lib/teaching/questionAssembly')
            const cardOnScreen = Boolean(servedMcq)
            const answered = cardOnScreen
              ? { text: servedText, changed: false, removed: [] as string[], before: questionTurnChecks(servedText), after: questionTurnChecks(servedText) }
              : assembleQuestionTurn(servedText)
            const serveQuestion = questionMode === 'serve' && answered.changed
            console.log('[assembled-question] ' + JSON.stringify({
              conceptId: resolvedConceptId ?? null, cardOnScreen, changed: answered.changed,
              served: serveQuestion ? 'assembled' : 'live',
              before: answered.before, after: answered.after,
              ...(answered.changed ? {
                removed: answered.removed.map((r) => r.slice(0, 200)).slice(0, 4),
                afterTail: answered.text.slice(-400),
              } : {}),
            }))
            if (serveQuestion) servedText = answered.text
          }
        } catch (err) {
          console.warn('[assembled-question] skipped:', err)
        }
      }

      // PHASE 5 — FACT-CHECK GATE, SHADOW (factCheck.ts, launch-readiness
      // item 3). Check F1: the served prose states one of this concept's
      // AUTHORED WRONG ANSWERS as fact. Logged only — it changes no reply
      // until its precision is measured (>= 90% to serve). One line per
      // checked turn, so the flag rate has a denominator. The concept's
      // distractors are cached per warm instance: one small query a concept.
      if (resolvedConceptId && servedText.trim()) {
        try {
          const fc = await import('@/lib/teaching/factCheck')
          if (fc.factCheckMode() !== 'off') {
            const statements = await fc.loadFalseStatements(resolvedConceptId, teachingLang)
            const flags = fc.checkProseAgainstFalseStatements(servedText, statements)
            console.log('[fact-check] ' + JSON.stringify({
              conceptId: resolvedConceptId, statements: statements.length, flagged: flags.length,
              source: gradedAssembledServed ? 'assembled' : 'live',
              // Tutor text and authored option text only.
              ...(flags.length > 0 ? { flags: flags.slice(0, 3).map((f) => ({ sentence: f.sentence.slice(0, 240), statement: f.statement.slice(0, 200), share: f.share })) } : {}),
            }))
          }
        } catch (err) {
          console.warn('[fact-check] skipped:', err)
        }
      }

      // NUMERIC FACT-CHECK, STEP 3 — SHADOW, N1 + N2 ONLY
      // (factCheckNumericShadow.ts). Re-checks the served reply's own
      // arithmetic and "N times more" claims and LOGS the result; servedText is
      // only read. N3 is not reachable from this module. One line per served
      // reply so the flag rate has a denominator. EXPERIMENT CLOSED 2026-10-04
      // (precision 6.3 %, not ready for enforcement): OFF unless
      // NUMERIC_FACT_CHECK_MODE=shadow is set explicitly; there is no serve mode.
      if (servedText.trim()) {
        try {
          const ns = await import('@/lib/teaching/factCheckNumericShadow')
          if (ns.numericFactCheckMode() === 'shadow') {
            console.log('[numeric-fact-check] ' + JSON.stringify(ns.numericShadowRecord(servedText, resolvedConceptId ?? null)))
          }
        } catch (err) {
          console.warn('[numeric-fact-check] skipped:', err)
        }
      }

      // SAVE ONCE (plan §4 Phase 1 step 5): the stored row is exactly what was
      // shown. The row is written mid-turn and the reply can still change after
      // it — the late repairs above, and the assembled turn in serve mode — so
      // a reload or the next turn's history could carry text the learner never
      // saw (Phase-0 check "saved message differs from what was delivered").
      {
        const finalStored = appendMcqToHistoryText(servedText, mcqHoisted)
        if (assistantMessage?.id && finalStored !== storedAssistantContent) {
          try {
            await boundedDbCall(deadline, 'chat-assistant-message-sync', () => prisma.message.update({
              where: { id: assistantMessage.id },
              data: { content: finalStored },
            }))
            storedAssistantContent = finalStored
          } catch (err) {
            console.warn('[learn/chat] stored-row sync skipped:', err)
          }
        }
      }

      // BIO-015: the assembled texts too are said to the learner, not about them.
      servedText = (await import('@/lib/text/secondPerson')).toSecondPerson(servedText)
      return NextResponse.json({
        success: true, text: servedText, provider,
        // PROVENANCE SOURCE OF TRUTH. `provider` names the serving branch
        // and has been measured lying: four LESSON_COMPLETE turns carried
        // 'memory' while an LLM had re-rendered them. The client must badge
        // from what the turn actually SPENT, so the count ships with it.
        llmCallCount,
        // P0 (Explanation Memory serving metadata — observability only).
        // `provider` above is unchanged and remains the stable field
        // (memory/groq/yandex/fallback); these describe HOW/WHY, never a
        // new provider value.
        memoryServingMode, memoryConfidence, memoryAssetId, memoryConceptId,
        memoryExactGradeMatch, memoryFallbackUsed,
        memoryFallbackReason: memoryFallbackReasonCode,
        // Diagnostic for the C7 verbatim-repeat investigation. Reported, never
        // read by the client. See the retrieval-cache write for why.
        retrievedExplanationInPrompt,
        visual: responseVisual ?? undefined, visualSpec: detectedVisualSpec ?? undefined,
        sceneSpec: detectedSceneSpec ?? undefined,
        // ADAPTIVE VISUAL COMPLEXITY (visual/visualComplexity.ts). The level
        // travels with the TURN, never with the scene: a SceneSpec is cached
        // and shared between learners, so stamping a per-learner level into it
        // would make one learner's pitch another learner's figure. The client
        // applies the policy at render time; an absent value is the
        // intermediate default, i.e. exactly what every figure did before.
        learnerLevel: normalizeToCanonicalLevel(profile?.currentLevel),
        dynamicVisualizationCode: dynamicVisualizationCode ?? undefined,
        inlinePractice: undefined,
        hint: hintHoisted ?? undefined,
        // P2: when present the client renders tappable options instead of
        // requiring the learner to type an answer.
        //
        // ECHO AN OUTSTANDING PROBE. `unansweredProbeOnScreen` suppresses the
        // mastery gate while a probe is pending and ungraded, and its comment
        // states the assumption that makes that safe: "the widget keeps
        // rendering it from `pendingMcq`". The widget does not. LessonScreen
        // sets `activeMcq` from `data.mcq` and has a bare `else
        // setActiveMcq(null)`, so a response that omits the field ERASES the
        // question from the screen.
        //
        // Those two facts compose into a deadlock: the server withholds every
        // new probe because it believes one is displayed, while the learner is
        // looking at none, cannot answer what they cannot see, and so never
        // produces the grade that would release the gate.
        //
        // Measured on the 60-concept physics run (2026-08-30). Across the five
        // sessions that stalled at GUIDE, keyed-probe attachment after the
        // first wrong answer was 0 of 21 turns — a latch, not a gradient —
        // against 233 of 425 (55%) in every other session. Their own phase mix
        // predicted 23.6 probes; they got 7. In phys.opt.mirrors the tutor
        // asked "What led you to pick option B?" on a turn whose payload
        // carried no mcq, so the learner was asked to reason about an option
        // that was no longer on their screen.
        //
        // This is the same defect the block above already fixed on the server
        // side — "the tutor then referred them to a question that was no longer
        // on screen" — reappearing across the API boundary. Echoing the pending
        // probe makes the payload state what the server already believes, and
        // costs nothing when nothing is outstanding.
        // `probeReleasedThisTurnHoisted` keeps the response and the snapshot
        // saying the SAME thing about what is on screen — the invariant
        // gateAssessmentRouteWiring guards. Rung 1 removes the question from
        // both, or from neither.
        mcq: servedMcq,
        // P6.6: present only on the turn the lesson completes. The client
        // renders the completion screen and must not continue teaching.
        lessonComplete: lessonCompletionHoisted ?? undefined,
        lessonOrder: lessonCtx?.currentLesson ?? undefined,
        completedLessons: lessonCtx?.completedLessons ?? undefined,
        mastery: masterySummary,
      })
    } catch (error: any) {
      // A database timeout or outage is not an AI failure. Measured 2026-10-02:
      // `chat-assistant-message timed out after 8000ms` was served as "AI
      // service temporarily unavailable". The outer catch already reports these
      // as a retryable 503 with a `kind`; hand them to it.
      if (error instanceof TimeoutError || error instanceof RouteDeadlineError || isDbConnectionError(error)) {
        throw error
      }
      // Global AI budget spent — expected under load, not an error to report.
      if (error instanceof AIBudgetExceededError) {
        return NextResponse.json({ success: false, error: 'High demand right now — please try again in a minute.' }, { status: 429 })
      }
      // Log the real provider error server-side only — raw messages can leak
      // API key names and provider configuration to the client.
      console.error('[learn/chat] AI error:', error.message)
      captureError(error, { route: 'api/learn/chat', tags: { stage: 'ai' } })
      return NextResponse.json({ success: false, error: 'AI service temporarily unavailable. Please try again.' }, { status: 500 })
    }
  } catch (err) {
    if (err instanceof z.ZodError) {
      return NextResponse.json({ success: false, error: err.errors[0].message }, { status: 400 })
    }
    // ── PCD-002: AN EXHAUSTED BUDGET IS NOT AN "INTERNAL SERVER ERROR" ─────
    //
    // A bounded DB call that ran out of its slice, or a request that ran out
    // altogether, is a RECOVERABLE condition the learner can retry — and the
    // three of them need three different repairs (a query/index/pool problem,
    // an infrastructure problem, and something unbounded stalling). Collapsing
    // them into one opaque 500 is precisely what made PCD-002's sibling
    // (ENG-D18, `/api/sessions`) undiagnosable from production logs, and the
    // fix there was this same discriminator. The turn is NOT persisted as
    // successful and no learner state is fabricated: this path reports that
    // the turn did not complete, and says why.
    const timedOut = err instanceof TimeoutError
    const outOfBudget = err instanceof RouteDeadlineError
    const unavailable = !timedOut && !outOfBudget && isDbConnectionError(err)
    if (timedOut || outOfBudget || unavailable) {
      const kind = outOfBudget ? 'route_deadline' : timedOut ? 'db_timeout' : 'db_unavailable'
      recordBudgetEvent({
        outcome: outOfBudget ? 'route-deadline' : timedOut ? 'db-timeout' : 'db-unavailable',
        label: 'chat-turn', elapsedMs: deadline.elapsedMs(), budgetMs: deadline.budgetMs,
      })
      console.error('[learn/chat] ' + JSON.stringify({ event: 'turn-not-completed', kind }),
        err instanceof Error ? err.message : String(err))
      captureError(err, { route: 'api/learn/chat', tags: { stage: kind } })
      return NextResponse.json(
        { success: false, error: 'That did not go through. Please send it again.', kind },
        { status: 503 },
      )
    }
    console.error('[learn/chat]', err)
    captureError(err, { route: 'api/learn/chat' })
    return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500 })
  }
}

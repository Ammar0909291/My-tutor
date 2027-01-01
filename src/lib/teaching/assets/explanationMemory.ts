/**
 * Explanation Memory — Phase 2 (capture) + Phase 3 (retrieval) for the
 * EXPLANATION family of the Knowledge Asset schema (W1-4 / ADR 14 Phase 1,
 * already in place — AssetIdentity + ExplanationAsset tables, previously
 * empty with "no readers, no writers, no retrieval").
 *
 * "Prefer a stored explanation before calling the LLM": findBestExplanation
 * only ever returns an ACTIVE asset above the confidence threshold — nothing
 * is ACTIVE until a human reviewer promotes it (reviewExplanationAsset), so
 * this is a safe no-op until curated. captureGeneratedExplanation writes a
 * DRAFT after every successful LLM generation, growing the review queue.
 */
import { prisma } from '@/lib/db/prisma'
import { AssetFamily, AssetStatus, AuthorKind, ExplanationStyle, GradeBand } from '@prisma/client'
import type { ExplanationKind } from './assetIdentity'
import type { StudentState } from './studentState'
import { pickBest, type MatchableAsset, type MatchOptions } from './matcher'
import { decideCaptureAction, type LineageAsset, type CaptureOutcome } from './versioning'
import { hashContent } from './similarity'
import { admitForLearner } from './learnerAdmission'

// P0 (Explanation Memory serving metadata — observability only, ADR 13/14
// aligned): `servingMode`/`exactGradeMatch`/`fallbackUsed`/`fallbackReason`
// describe HOW a memory hit was reached — never a provider value (the
// `provider` field on the chat response stays exactly 'memory' regardless
// of mode). Derived purely from the two pickBest() calls already made below
// (default threshold, then the pre-existing threshold=0 grade-band
// fallback) — no new query, no new scoring, no new threshold, no change to
// which asset is selected.
export type ExplanationServingMode = 'exact_match' | 'grade_fallback' | 'confidence_fallback'
export type ExplanationFallbackReason = 'none' | 'grade_band' | 'confidence'

export interface ExplanationMatch {
  assetId: string
  content: string
  familyKind: string
  confidence: number
  servingMode: ExplanationServingMode
  exactGradeMatch: boolean
  fallbackUsed: boolean
  fallbackReason: ExplanationFallbackReason
}

// Classifies a pickBest() hit into the servingMode/fallbackReason taxonomy.
// usedFallbackPath = true only when the result came from the threshold=0
// grade-band fallback call (i.e. nothing cleared DEFAULT_CONFIDENCE_THRESHOLD
// on the normal pass) — this is real, existing branching already in this
// file; classification never influences which asset was picked.
//
// Any non-exact gradeBand is surfaced as a grade fallback regardless of
// which pickBest() call reached it (the normal 65-point pass via the
// HIGH<->ADULT bonus / adjacent-band +10, or the threshold=0 last-resort
// branch) — from the requester's point of view both mean "you didn't get
// content authored for your exact band." confidence_fallback is reserved
// for the one remaining real case: gradeBand was exact but tags/quality
// still left the score short of 65, so only the threshold=0 branch served it.
function classify(exactGradeMatch: boolean, usedFallbackPath: boolean): { servingMode: ExplanationServingMode; fallbackUsed: boolean; fallbackReason: ExplanationFallbackReason } {
  if (exactGradeMatch && !usedFallbackPath) return { servingMode: 'exact_match', fallbackUsed: false, fallbackReason: 'none' }
  if (!exactGradeMatch) return { servingMode: 'grade_fallback', fallbackUsed: true, fallbackReason: 'grade_band' }
  return { servingMode: 'confidence_fallback', fallbackUsed: true, fallbackReason: 'confidence' }
}

interface ExplanationCandidateRow extends MatchableAsset {
  explanationAsset: { content: string } | null
  familyKind: string
}

// ── FACET RELEVANCE DEFAULT (P1, 2026-08-22) ────────────────────────────────
//
// THE DEFECT: the DB query two lines below has no familyKind filter — every
// ACTIVE explanation for the concept is a candidate, regardless of kind. The
// seed corpus (measured, all 55 files under src/lib/teaching/assets/)
// authors 1,357 'core_explanation' assets alongside 897 'misconception_repair'
// ones (plus a handful of worked_example/faq/real_world_example/
// common_misconception_note) — a misconception_repair explanation reads as
// "actually, X is NOT true because…", authored to repair a specific error, not
// to teach the concept cold. scoreMatch's hard disqualifiers never looked at
// familyKind, and its only facet-aware term (`tagOverlap`) is a softbonus
// capped at 15 of 100 that essentially never fires here (nothing in an
// ordinary learner message contains the literal token "core_explanation" or
// "misconception_repair"). So a core_explanation and a misconception_repair
// candidate for the same concept+gradeBand routinely TIE on score — and this
// query carries no `orderBy`, so which one wins is whatever order Postgres
// happens to return, not a teaching decision.
//
// THE FIX: 'core_explanation' is not an invented facet — it is already the
// corpus's own established default kind (captureGeneratedExplanation defaults
// every live-captured explanation to it; decomposeLesson always emits it for
// whatever text precedes the first labelled section). At this call site —
// "give me a good general explanation of this concept," with no more specific
// signal available — that existing default IS the well-defined requirement.
// Verified against the full seed corpus: every one of the 827 authored
// concept+explanation blocks that carries ANY explanation kind also carries a
// core_explanation, so requiring it here never turns a currently-served
// concept into a miss — it only ever removes a wrong-facet asset from
// contention. A caller with a MORE specific requirement (e.g. a future
// misconception-repair-specific call site) sets its own `requiredTags` and
// this default steps aside entirely — it only fills in when the caller hasn't
// already declared a facet.
function defaultExplanationFacet(options: MatchOptions): MatchOptions {
  if (options.requiredTags && options.requiredTags.length > 0) return options
  return { ...options, requiredTags: ['core_explanation'] }
}

/** Phase 3: retrieval. Returns null (never throws) on any failure — a lookup
 * miss must always degrade to the existing LLM path, never break a turn. */
export async function findBestExplanation(
  state: StudentState,
  options: MatchOptions = {},
): Promise<ExplanationMatch | null> {
  try {
    const facetOptions = defaultExplanationFacet(options)
    const candidates = await prisma.assetIdentity.findMany({
      where: { family: AssetFamily.EXPLANATION, conceptId: state.conceptId, language: state.language, status: AssetStatus.ACTIVE },
      include: { explanationAsset: true },
      take: 50, // small per-concept catalogue expected; caps a pathological hot concept
    })

    let rows: ExplanationCandidateRow[] = candidates
      .filter((c) => c.explanationAsset)
      .map((c) => ({
        assetId: c.assetId,
        conceptId: c.conceptId,
        language: c.language,
        gradeBand: c.gradeBand,
        status: c.status,
        qualityScore: c.qualityScore,
        qualityConfidence: c.qualityConfidence,
        tags: c.tags,
        incompatibilities: c.incompatibilities,
        familyKind: c.familyKind,
        explanationAsset: c.explanationAsset,
      }))

    // ── THE LEARNER ADMISSION BOUNDARY ────────────────────────────────────
    // Applied to the CANDIDATES, not to the winner, for two reasons: both the
    // normal pass and the grade-band fallback below are covered by
    // construction, and a refused asset cannot shadow an admissible sibling
    // that would have served the learner perfectly well.
    //
    // 184 of the 1,335 ACTIVE explanation assets in production carry
    // author-facing markup ("Trap:", "FALSE —"). Capture-time validation
    // cannot reach a single one of them; this is the boundary that can.
    const admissible: ExplanationCandidateRow[] = []
    for (const row of rows) {
      const verdict = admitForLearner({
        content: row.explanationAsset!.content,
        userMessage: state.userMessage,
      })
      if (verdict.admit) { admissible.push(row); continue }
      console.warn(
        `[explanationMemory] refused ${row.assetId} for learner: ${verdict.reason} — ${verdict.evidence}`,
      )
    }
    rows = admissible

    const best = pickBest(state, rows, facetOptions)
    if (best) {
      const meta = classify(best.exactGradeMatch, false)
      return {
        assetId: best.asset.assetId,
        content: best.asset.explanationAsset!.content,
        familyKind: best.asset.familyKind,
        confidence: best.confidence,
        exactGradeMatch: best.exactGradeMatch,
        ...meta,
      }
    }

    // Grade-band fallback: if no candidate cleared the confidence threshold
    // but there ARE authored assets for this concept+language+ACTIVE, serve
    // the best-scoring one anyway. All seeded content was human-curated for
    // this specific concept — a grade-band mismatch is a presentation
    // difference, not a correctness failure. Groq is never preferable over
    // authored content that exists for the right concept.
    if (rows.length > 0) {
      const fallback = pickBest(state, rows, facetOptions, 0)
      if (fallback) {
        const meta = classify(fallback.exactGradeMatch, true)
        console.log(
          `[explanationMemory] grade-band fallback: serving ${fallback.asset.assetId}` +
          ` (score=${fallback.confidence}, state.gradeBand=${state.gradeBand})` +
          ` servingMode=${meta.servingMode} fallbackReason=${meta.fallbackReason}`
        )
        return {
          assetId: fallback.asset.assetId,
          content: fallback.asset.explanationAsset!.content,
          familyKind: fallback.asset.familyKind,
          confidence: fallback.confidence,
          exactGradeMatch: fallback.exactGradeMatch,
          ...meta,
        }
      }
    }

    return null
  } catch (err) {
    console.warn('[explanationMemory] findBestExplanation failed, falling back to LLM:', err)
    return null
  }
}

/**
 * THE TEACHING FLOOR'S SOURCE (MATH-004/005/016/023/027, 2026-10-06).
 *
 * When every repair has run and the reply to a help request is a stub ("Let's
 * take a tiny step together.", "Sure!"), a formula fragment, nothing but a
 * counter-question, or the concept's syllabus line, the learner is owed real
 * teaching. This returns an ACTIVE authored explanation of the concept that is
 * not already in the recent tutor messages (replyHygiene.pickUnseenExplanation)
 * and that passes the same learner-admission boundary as every other serve.
 * Null on a miss or any failure — the caller keeps what it had.
 */
export async function findUnseenExplanationContent(input: {
  conceptId: string
  language: string
  userMessage: string
  priorTutorTexts: readonly string[]
  preferKinds: readonly string[]
}): Promise<{ assetId: string; content: string; familyKind: string } | null> {
  try {
    const rows = await prisma.assetIdentity.findMany({
      where: { family: AssetFamily.EXPLANATION, conceptId: input.conceptId, language: input.language, status: AssetStatus.ACTIVE },
      select: { assetId: true, familyKind: true, qualityScore: true, explanationAsset: { select: { content: true } } },
      take: 50,
    })
    const { pickUnseenExplanation } = await import('@/lib/teaching/replyHygiene')
    const candidates = rows
      .filter((r) => r.explanationAsset?.content && admitForLearner({ content: r.explanationAsset.content, userMessage: input.userMessage }).admit)
      .map((r) => ({ assetId: r.assetId, content: r.explanationAsset!.content, familyKind: r.familyKind, qualityScore: r.qualityScore }))
    const pick = pickUnseenExplanation(candidates, input.priorTutorTexts, input.preferKinds) as (typeof candidates)[number] | null
    return pick ? { assetId: pick.assetId, content: pick.content, familyKind: pick.familyKind } : null
  } catch (err) {
    console.warn('[explanationMemory] findUnseenExplanationContent failed:', err)
    return null
  }
}

export interface CaptureExplanationInput {
  conceptId: string
  subjectSlug: string
  language: string
  gradeBand: GradeBand
  content: string
  familyKind?: ExplanationKind
  authorId: string // userId, or 'SYSTEM_AI' for background capture with no attributable user
}

/**
 * Phase 2: capture. Fire-and-forget — never awaited on the response hot
 * path. Deduplicates and versions against the existing lineage (same
 * conceptId + familyKind + language) before writing:
 *   - exact or near-duplicate of the latest version → skipped, no new row
 *   - meaningfully different → new row, versioned (parentVersionId → latest)
 *   - nothing comparable exists yet → new lineage (version 1)
 * A new version is always an INSERT, never an UPDATE — an existing ACTIVE
 * asset is untouched until a reviewer explicitly promotes the new version
 * (see reviewExplanationAsset, which then deprecates the old one).
 */
export async function captureGeneratedExplanation(input: CaptureExplanationInput): Promise<CaptureOutcome> {
  try {
    const familyKind: ExplanationKind = input.familyKind ?? 'core_explanation'
    const canonicalSlug = `${input.conceptId}:${familyKind}:${input.language}`
    const contentHash = hashContent(input.content)

    // EGRESS-7 (2026-10-12): `decideCaptureAction` reads exactly TWO rows of the lineage — one whose
    // contentHash equals the candidate's (exact duplicate) and the highest version (what a
    // near-duplicate is measured against and what a new version points at). The previous read pulled
    // the WHOLE lineage with every version's full text, and every non-duplicate capture adds a row, so
    // the cost per capture grew with each capture (phys.mech.friction: 368 versions, ~400 KB per
    // capture). Same two rows, same decision, constant bytes. Rows with no explanation child were
    // never part of the lineage (filtered out before), hence the `isNot: null`.
    const lineageSelect = { assetId: true, contentHash: true, version: true, explanationAsset: { select: { content: true } } } as const
    const hasChild = { explanationAsset: { isNot: null } } as const
    const [exactRow, latestRow] = await Promise.all([
      prisma.assetIdentity.findFirst({ where: { canonicalSlug, family: AssetFamily.EXPLANATION, contentHash, ...hasChild }, select: lineageSelect }),
      prisma.assetIdentity.findFirst({ where: { canonicalSlug, family: AssetFamily.EXPLANATION, ...hasChild }, orderBy: { version: 'desc' }, select: lineageSelect }),
    ])
    const lineageRows: LineageAsset[] = uniqueByAssetId([exactRow, latestRow])
      .map((a) => ({ assetId: a.assetId, contentHash: a.contentHash, content: a.explanationAsset!.content, version: a.version }))

    const decision = decideCaptureAction(input.content, contentHash, lineageRows)
    if (decision.action === 'skip-duplicate') {
      return { action: 'skipped-duplicate', matchedAssetId: decision.matchedAssetId }
    }

    const created = await prisma.assetIdentity.create({
      data: {
        family: AssetFamily.EXPLANATION,
        familyKind,
        conceptId: input.conceptId,
        language: input.language,
        gradeBand: input.gradeBand,
        authorId: input.authorId,
        authorKind: AuthorKind.AI_AUTHORED,
        status: AssetStatus.DRAFT,
        version: decision.action === 'new-version' ? decision.nextVersion : 1,
        parentVersionId: decision.action === 'new-version' ? decision.parentVersionId : undefined,
        canonicalSlug,
        contentHash,
        tags: deriveTags(input.subjectSlug, familyKind),
        intellectualProperty: 'proprietary',
        curriculumMappings: [],
        incompatibilities: [],
        prerequisites: [],
        explanationAsset: {
          create: {
            content: input.content,
            style: ExplanationStyle.CONCRETE,
            readingLevel: 0,
            lengthChars: input.content.length,
            targetedMisconceptions: [],
          },
        },
      },
    })

    return decision.action === 'new-version'
      ? { action: 'versioned', assetId: created.assetId, parentVersionId: decision.parentVersionId }
      : { action: 'inserted', assetId: created.assetId }
  } catch (err) {
    // Capture is best-effort background enrichment — never surface to the turn.
    console.warn('[explanationMemory] captureGeneratedExplanation failed:', err)
    return { action: 'error', message: err instanceof Error ? err.message : String(err) }
  }
}

function deriveTags(subjectSlug: string, familyKind: string): string[] {
  return [subjectSlug, familyKind]
}

function uniqueByAssetId<T extends { assetId: string }>(rows: Array<T | null>): T[] {
  const seen = new Set<string>()
  const out: T[] = []
  for (const r of rows) {
    if (r && !seen.has(r.assetId)) { seen.add(r.assetId); out.push(r) }
  }
  return out
}

// ─── Review workflow (admin-only; see /api/admin/knowledge-assets/route.ts) ───

export async function listExplanationsForReview(status: AssetStatus = AssetStatus.DRAFT) {
  return prisma.assetIdentity.findMany({
    where: { family: AssetFamily.EXPLANATION, status },
    include: { explanationAsset: true },
    orderBy: { createdAt: 'desc' },
    take: 100,
  })
}

/**
 * Approving a new version never overwrites the previously-approved one: the
 * old ACTIVE asset in the same lineage is moved to DEPRECATED (fully
 * preserved, just no longer served — findBestExplanation only reads
 * ACTIVE), and the new one becomes ACTIVE. At most one ACTIVE per
 * canonicalSlug at any time (ADR 14 §4.1).
 */
export async function reviewExplanationAsset(assetId: string, action: 'approve' | 'reject') {
  if (action === 'reject') {
    return prisma.assetIdentity.update({ where: { assetId }, data: { status: AssetStatus.RETIRED } })
  }

  const target = await prisma.assetIdentity.findUniqueOrThrow({ where: { assetId } })
  await prisma.assetIdentity.updateMany({
    where: { canonicalSlug: target.canonicalSlug, family: AssetFamily.EXPLANATION, status: AssetStatus.ACTIVE, assetId: { not: assetId } },
    data: { status: AssetStatus.DEPRECATED, deprecationReason: `Superseded by newer approved version ${assetId}` },
  })
  return prisma.assetIdentity.update({ where: { assetId }, data: { status: AssetStatus.ACTIVE } })
}

/**
 * Issue C (2026-10-10): the authoritative text the grounded prose check reads —
 * the concept's ACTIVE authored explanations and its authored probes stated as
 * question + correct answer (both transcribed from the Educational Brain
 * entry). Concept-scoped and capped (≤ 12 rows each); [] on any failure.
 */
export async function loadConceptSourceTexts(input: { conceptId: string; language: string }): Promise<string[]> {
  try {
    const [expl, probes] = await Promise.all([
      prisma.assetIdentity.findMany({
        where: { family: AssetFamily.EXPLANATION, conceptId: input.conceptId, language: input.language, status: AssetStatus.ACTIVE },
        select: { explanationAsset: { select: { content: true } } },
        take: 12,
      }),
      prisma.assetIdentity.findMany({
        where: { family: AssetFamily.PROBE, conceptId: input.conceptId, language: input.language, status: AssetStatus.ACTIVE },
        select: { probeAsset: { select: { stem: true, choices: true, correctValue: true } } },
        take: 12,
      }),
    ])
    const out: string[] = []
    for (const r of expl) if (r.explanationAsset?.content) out.push(r.explanationAsset.content)
    for (const r of probes) {
      const p = r.probeAsset
      if (!p?.stem) continue
      const choices = Array.isArray(p.choices) ? (p.choices as Array<{ text?: unknown; isCorrect?: unknown }>) : []
      const right = choices.find((c) => c?.isCorrect === true && typeof c.text === 'string')?.text as string | undefined
      const answer = right ?? p.correctValue ?? null
      if (answer) out.push(`Question: ${p.stem} Correct answer: ${answer}`)
    }
    return out
  } catch (err) {
    console.warn('[explanationMemory] loadConceptSourceTexts failed:', err)
    return []
  }
}

/**
 * The same texts, kept for ten minutes in this instance. The check pass reads them on most graded turns (2027-01-01), so an uncached read
 * would repeat ~24 rows every turn (egress budget, docs/history/egress-incidents.md). An empty result is not kept: it may be a failed read.
 */
const SOURCE_TEXT_TTL_MS = 10 * 60 * 1000
const SOURCE_TEXT_MAX_CONCEPTS = 50
const sourceTextCache = new Map<string, { at: number; texts: string[] }>()
export async function loadConceptSourceTextsCached(
  input: { conceptId: string; language: string },
  load: typeof loadConceptSourceTexts = loadConceptSourceTexts,
  now: number = Date.now(),
): Promise<string[]> {
  const key = `${input.language}:${input.conceptId}`
  const hit = sourceTextCache.get(key)
  if (hit && now - hit.at < SOURCE_TEXT_TTL_MS) return hit.texts
  const texts = await load(input)
  if (texts.length > 0) {
    if (sourceTextCache.size >= SOURCE_TEXT_MAX_CONCEPTS) sourceTextCache.delete(sourceTextCache.keys().next().value as string)
    sourceTextCache.set(key, { at: now, texts })
  }
  return texts
}

# Learner-experience defect backlog — status and plans (2026-10-16)

Scope: the "close the learner-experience defect backlog (2026-10-14 to 10-16)" prompt. State measured on
`origin/main` b92d3c4 plus this pass's edits. Nothing below that says "PROPOSAL" is implemented.

## 1. Fixed in this pass (code, each with a regression test and a mutation check)

| Id | Defect | Fix | Test |
|---|---|---|---|
| M1 | "what does converge even mean, the terms just get small?" in `math.real.convergence-sequences` resolved to `math.func.even-odd-functions` ("Even" is a TITLE_COMPONENT of "Even and Odd Functions", 0.8) and replaced the lesson's figure. The same sentence with "really" resolved to nothing. | `requestedConcept.ts`: new `isAdverbialFragment` filter in the `viable` chain — a lone ordinary adverb counts as naming a concept only when another word of that concept's title sits within 2 tokens ("even function", "even and odd") or the message is ≤2 tokens. Measured over all six KGs, "even" is the only ordinary adverb that is a single-word title component. | `adverbialFragmentNotATopic.test.ts` (9). Mutation: guard disabled → 3 fail. 204 files / 10,859 tests of every suite touching the resolver pass. |
| M2 | The figure self-description read out the semantics caption (`<title> — <teaching goal>`, goal clipped at 160 chars) and the step narration (clipped at 120 chars in the stored copy) as "the words written on it", cut mid-sentence. | `figureReference.ts` `figureEvidenceAnswer`: the title is the part before " — "; only short labels (≤48 chars, no ellipsis, not a sentence) are quoted. The claim-check evidence (`FigureEvidence.text`) is untouched. | `figureSelfDescriptionLabelsOnly.test.ts` (6). Mutations: tail kept → 2 fail; every entry quoted → 5 fail. |
| B3 | Newton's-second-law figure, 390 px: the speed-axis top number "45" sat level with the track's "0 m" and read as "45 0 m". Not a data error: the axes are fixed by design. | `newtonSecondLaw.pure.ts`: `GRAPH_V_MAX_LABEL_X` −1.2 → −2.4 (label-only; axes unchanged). Measured in Chromium at 390 px: gap 12.3 px → 17.6 px. | `newtonSecondLawSimulation.test.ts` (+1). Mutation: old position → fails. Physics audit re-run for this concept (`render.ts` → `validate.ts` → `merge-audit.ts`): PASS in every dimension; the freshness gate is green again. |

Audit record note: the committed row for `phys.mech.newtons-second-law` recorded 67 states over mobile + desktop-column;
the documented default sweep (`render.ts` defaults: 9 slider states in dark on mobile, desktop and desktop-column, 1 default
state on mobile light) records 28 states over three viewports. Verdict unchanged (PASS, 0 fail).

## 2. Deliberately not changed

- **C1 (numeric accuracy):** closed numeric track (owner, 2026-10-04). Not touched.
- **C2:** not reproduced today; nothing to fix.
- **C4 (platform talk):** not reproduced today. The phrase is not in code — it is a model paraphrase, so a deterministic
  strip would be a guess. Not built.
- **Re-ask rule (G2, 2026-09-24):** not touched.
- **A1–A6:** already fixed; their regression tests were re-run green (88 tests in `tutorTextDefects` plus the visual-continuity,
  `visual2dLayoutSafety`, `generatedGraphMustShowItsCurve`, `orbitalOccupancySuperscript`, `collapsedBulletSplit`,
  `periodicLawFigureDefault` suites).

## 3. Measured: the authored card pool (all subjects, from the authored corpus via `contract-audit` `load()` + `probeToMcq`)

| Subject | Concepts | Cards | Cards/concept min/median/max | Options 2 / 3 / 4 | Concepts with <3 cards | Concepts with <3 three-plus-option cards | Blind-guess accuracy |
|---|---|---|---|---|---|---|---|
| mathematics | 908 | 4,585 | 5/5/15 | 163 / 2,556 / 1,866 | 0 | 22 | 30.5 % |
| physics | 283 | 1,605 | 5/5/20 | 725 / 300 / 580 | 0 | 166 | 37.9 % |
| chemistry | 186 | 931 | 5/5/6 | 618 / 69 / 244 | 0 | 151 | 42.2 % |
| computer science | 119 | 268 | 2/2/3 | 152 / 77 / 39 | 89 | 119 | 41.6 % |
| biology | 199 | 597 | 3/3/3 | 203 / 104 / 290 | 0 | 199 | 35.0 % |
| english | 215 | 1,501 | 3/7/7 | 1,493 / 8 / 0 | 0 | 215 | 49.9 % |

("Blind-guess accuracy" = the expected score of answering every card at random.) Owner decision 3 (2026-10-07) makes a
2-option card practice-only only where the concept holds ≥3 authored 3+-option cards (`turnContract.certifiesMastery`).
Outside mathematics that condition is mostly unmet, so most 2-option cards still count towards mastery — English's counting
cards are, in effect, coin flips (1,493 of 1,501 are 2-option).

Cards needed to reach that floor (`Σ max(0, 3 − three-plus cards)` per concept):

| Subject | Concepts under the floor | Cards missing | Coverable by converting an existing 2-option card | Must be newly written |
|---|---|---|---|---|
| mathematics | 22 | 22 | 22 | 0 |
| physics | 166 | 215 | 215 | 0 |
| chemistry | 151 | 247 | 247 | 0 |
| computer science | 119 | 241 | 152 | 89 |
| biology | 199 | 203 | 203 | 0 |
| english | 215 | 637 | 637 | 0 |
| **all** | 872 | **1,565** | 1,476 | 89 |

Pool depth also explains the repeated-question reports: 5 cards per concept (3 in biology, 2–3 in CS) are spent in phases that
do not count towards mastery (GUIDE / DEMONSTRATE), so a learner who stays until mastery (owner decision 4) can exhaust the pool.

## 4. PROPOSALS (not implemented — each needs an owner decision)

### B1 — re-author the cards (guessability) + content sync

Two ways to reach the "≥3 authored 3+-option cards per concept" floor:

- **Path A — add new 3–4-option cards (recommended).** New cards are new identities, which the create-only bootstrap creates on
  the next cold start, so **no production content sync is needed**; the pool also gets deeper, which helps the repeated-question
  report. Needs 1,565 new cards (table above). To confirm before writing: slug capacity — the probe slug carries an optional
  difficulty segment (`buildProbeSlugResolver`); run `npx tsx scripts/brain/seed-knowledge-assets.ts --draft --dry-run` to prove
  no duplicate `canonicalSlug`.
- **Path B — re-author the existing 2-option cards in place** (1,476 conversions + 89 new CS cards). Same learner effect, but an
  edit of an existing identity **never reaches production by itself** (create-only bootstrap): it needs an owner-approved content
  sync (the 2026-09-22 SQL-equivalent write is the precedent) and a production convergence check afterwards.
- **Order (worst first):** english (637 cards, 49.9 % blind accuracy) → chemistry (247) → computer science (241) → physics (215)
  → biology (203) → mathematics (22).
- **Effort:** one campaign the size of the mathematics probe-depth campaign (1,833 probes in 24 modules) — roughly 10–13 batches of
  ~120–150 cards, each ending in the dry-run, the contract audit (`contract-audit.ts --min 3`) and `tsc`.
- **Risk:** content quality only — distractors must be plausible and carry a `misconceptionId`; no engine change. Path A adds
  production rows on deploy (reversible by status). Path B adds the sync risk above.

### B2 — real figures (measured today with `resolveVisual`)

| Concept | Served today | Proposal |
|---|---|---|
| `math.trig.unit-circle` | `registry:domain-default:math.trig:geometry_shape` — a generic geometry card, not a unit-circle figure | Author a unit-circle scene in the existing math batch workflow (`framed()`, label solver, ≤9 named labels, SM-01 label rule), register it, raise the audit threshold, re-render under `?scope=lesson`. ~½ day; low risk (label placement). |
| `chem.state.phase-diagram` | concept-authored `cell-comparison` scene "Reading a Phase Diagram: Pressure against Temperature" (22 objects) | Render it first (390/1280, both themes) and judge it against a real P–T diagram (three boundary curves, solid/liquid/gas regions, triple and critical points); author a plotted scene only if it falls short. Needs a chemistry audit re-render and an updated semantic-review binding. ~½–1 day; medium risk (audit gate). |
| `eng.grammar.nouns` | none — `no-figure:no-faithful-visual` (by policy, not a wrong figure) | A sorting figure (person / place / thing / idea) only if it passes the faithfulness policy; never a decorative figure. ~½ day; low–medium risk. |
| `bio.immuno.immune-disorders` | concept-authored scene "Immune Disorders: Three Failure Modes" (14 objects) — the 2026-09-25 Tier 0 fix | Verification, not authoring: re-run the biology render harness on this concept and confirm in production. ~1 h; low risk. |

All four are code-served registry figures: they ship with a deploy, not with a content sync. Each new or changed figure must pass its
subject's visual audit gate in the same push.

### B4 — more probes

- **Floor (3 probes, the asset contract):** 89 CS concepts (median 2 cards) are under it today → 89 new cards.
- **Depth (5 probes, the mathematics/chemistry/physics standard):** CS 327 more, biology 398 more.
- New identities only, so no production content sync; same dry-run, contract-audit and convergence checks as B1.
- **Effort:** ~89 cards for the floor (1 batch); ~725 for depth (5–6 batches).

### Owner decisions needed before any of the above starts

1. B1 Path A (add) or Path B (re-author + sync)?
2. Stop spending authored cards in non-counting phases (GUIDE / DEMONSTRATE)? That is an Educational Brain teaching-decision
   change, so it needs the G1/G2 sign-off; the alternative is to deepen the pool (B1 Path A / B4).
3. B2: which of the four to author (the Immune Disorders and Phase Diagram items may need only verification).

## 5. Decisions taken on owner delegation (2026-10-17: "Take the best decision yourself")

| # | Item | Decision | Status |
|---|---|---|---|
| 1 | Parked `POINTS_AT_MISSING_OPTIONS` widening (38609b7f) | **Finish it, narrowly.** Only the form measured live ("Your turn to pick the answer!", bio.gen.mendelian-genetics, 2026-09-27) is added: `your turn to (pick\|choose\|select) …`. The broader "pick an option" / "choose the option" stays out. Mutation check: the broad version deletes ordinary teaching sentences ("In a multiple-choice question, choose the option that fits your reasoning first."), the narrow one does not. | DONE — `yourTurnToPickWithoutOptions.test.ts` (10 tests) |
| 2 | B1 | **Path A — add new 3–4-option cards**, no in-place edits, no content sync. Order: english (637) → chemistry (247) → computer science (241) → physics (215) → biology (203) → mathematics (22). | **IN PROGRESS** — English, chemistry and physics DONE; computer science SKIPPED on owner instruction ("skip cs"); biology and mathematics DONE, see §6 |
| 3 | Stop spending cards in GUIDE / DEMONSTRATE | **Not taken.** It is an Educational Brain teaching-decision change and needs the real G1/G2 owner sign-off; deepening the pool (decision 2 and B4) removes the need for it without an engine change. | Not started |
| 4 | B2 | Verify before authoring: re-render `bio.immuno.immune-disorders` and `chem.state.phase-diagram` (390/1280, both themes) and author only if they fall short. `math.trig.unit-circle` goes in the next trigonometry batch of the already-authorised Mathematics figure campaign. `eng.grammar.nouns` last. | Not started |
| 5 | B4 | Floor first (89 CS cards), depth (5 per concept) afterwards. | Not started |

**Gate on 2–5.** They author teaching content (cards, figures). The standing instruction for the system-layer
agent is never to modify Physics/Mathematics/English teaching assets unless explicitly asked, so none of it was
started on a "decide for me" alone. The gate was lifted by the explicit owner instruction "F it's required then
go ahead" (2026-10-17), which authorises B1 Path A and the items after it, in the order above.

## 6. Execution log (2026-10-17)

### B1 Path A — English: DONE (216 / 216 concepts at the floor)

Method (every batch): one new card per free `(concept, kind, band)` slot — never a second probe in a used slot, which
would promote the slot to a 5-segment slug and abandon the live identity (P-10) — with three options: the correct
answer plus one wrong answer for each of two of the concept's registered misconceptions (ids taken from the concept's
own existing probes or its educational-brain misconception library, never invented). Every stem is a new worked
example; facts come from the concept's blueprint.

| Gate | Result |
|---|---|
| Validator (`scripts/qa/englishCardDepthValidate.ts`) | exactly 3 distinct options, one correct; slot free; ids known; no repeated stem; correct answer strictly longest in 29–38 % of cards per batch (chance 33 %) |
| Seed dry-run (`seed-knowledge-assets.ts --draft --dry-run`) | 13,853 items, 13,853 distinct identities, 0 duplicates |
| Contract audit (English) | 216 concepts, 412 pairs, 410 at contract (was 409); the 2 short pairs are pre-existing gaps, not card-depth (no ADULT probe for `phonemic-awareness`; the EARLY open-recall probe of `letter-sound-correspondence`) |
| Floor (`Σ max(0, 3 − three-plus cards)`) | 637 → **0** |
| Full suite | one real finding: the capitalisation card's options differ only by case on purpose, and `caseOnlyOptionsProbe.test.ts` requires such a pair to be listed; it is listed, with the reason |

Batches: `englishCardDepthBatch1` … `Batch24` (≈ 640 cards). Delivered by the create-only bootstrap on the next cold
start; no content sync is needed.

### B1 Path A — Chemistry: DONE (186 / 186 concepts at the floor)

Same method. Free slots were `short_answer`, `fill_blank`, `numeric` (HIGH) and, for the undergraduate concepts, the
same labels at UNDERGRADUATE; the kind is only a slot label (`probeToMcq` is the serving predicate). Facts come from
each concept's blueprint (Misconception Library, replacement and discrimination pairs); wrong answers that match no
registered misconception carry no id. `scripts/qa/englishCardDepthValidate.ts` now derives the subject prefix from the
batch and accepts misconception ids defined in `educational-brain/concepts/*/<concept>.md`.

| Gate | Result |
|---|---|
| Validator (all 16 batches) | exactly 3 distinct options, one correct; slot free (also across batches); ids known; correct answer strictly longest in 24–40 % of cards per batch |
| Seed dry-run | 14,100 items, 14,100 distinct identities, 0 duplicates |
| Contract audit (chemistry) | 186 concepts, 186 pairs, 186 at contract, 0 short |
| Floor | 247 → **0** |
| `tsc` ratchet | 0 ≤ 0 |
| Full suite | 998 files, 25,509 tests passed |

Batches: `chemistryCardDepthBatch1` … `Batch16` (247 cards).

### Computer science — SKIPPED on owner instruction ("skip cs", 2026-10-17)

The 241 CS cards (11 batches, all validated) were drafted and then removed from the tree on that instruction; nothing
CS was committed. CS therefore stays at its measured state (119 concepts under the 3-card floor, 89 of them also under
the 3-probe contract floor, median 2 cards) and the B4 CS items (89 floor cards, 327 depth cards) stay open. Pick it up
only on a fresh owner instruction.

### B1 Path A — Physics: DONE (283 / 283 concepts at the floor)

Same method. Free slots were `step_check` (165 cards) and `fill_blank` (49) / `numeric` (1) at each concept's own
band — the kind is only a slot label. Facts come from each concept's blueprint (Misconception Library, replacement and
discrimination pairs); a wrong answer that states a registered misconception carries that id (physics ids are `MC-n` for
some concepts and long names for others, e.g. `MC-SPEED-OF-LIGHT-ADDS-LIKE-OTHER-SPEEDS` — read them off the concept's
own probes); any other wrong answer carries no id.

| Gate | Result |
|---|---|
| Validator (all 13 batches) | exactly 3 distinct options, one correct; slot free (also across batches); ids known; no repeated stem; correct answer strictly longest in 24–40 % of cards per batch |
| Seed dry-run | 14,315 items, 14,315 distinct identities, 0 duplicates |
| Contract audit (physics) | 283 concepts, 306 pairs, 306 at contract, 0 short |
| Floor | 215 → **0** |
| `tsc` ratchet | 0 ≤ 0 |
| Full suite | 998 files, 25,509 tests passed |

Batches: `physicsCardDepthBatch1` … `Batch13` (215 cards).

### B1 Path A — Biology: DONE (199 / 199 concepts at the floor)

Same method. Free slots were `step_check` (all 199 concepts; 4 concepts needing two cards also used `fill_blank`) at each
concept's own band (HIGH, or UNDERGRADUATE for the advanced concepts); the kind is only a slot label. Facts come from each
concept's educational-brain entry (Core Understanding and Misconceptions); a wrong answer that states a registered
misconception carries that id (ids read off the concept's own probes or defined in its EB entry), any other wrong answer
carries none. `scripts/qa/englishCardDepthValidate.ts` now also reads EB misconception ids written as a bullet
(`- **M1 — …`) or a heading (`### M1 — …`), the two forms the biology entries use.

| Gate | Result |
|---|---|
| Validator (all 11 batches) | exactly 3 distinct options, one correct; slot free (also across batches); ids known; no repeated stem; correct answer strictly longest in 28–33 % of cards per batch |
| Seed dry-run (with mathematics) | 14,540 items, 14,540 distinct identities, 0 duplicates |
| Contract audit (biology) | 199 concepts, 199 pairs, 199 at contract, 0 short |
| Floor | 203 → **0** |
| `tsc` ratchet | 0 ≤ 0 |
| Full suite | 998 files, 25,509 tests passed |

Batches: `biologyCardDepthBatch1` … `Batch11` (203 cards).

### B1 Path A — Mathematics: DONE (908 / 908 concepts at the floor)

22 cards, one per under-floor concept, in `mathematicsCardDepthBatch1` (free slot `step_check` at the concept's band). Facts
come from the concepts' own probes and blueprints; every misconception id is one the concept already registers
(`MC-n` or a long name). Contract audit (mathematics): 908 concepts, 917 pairs, 917 at contract, 0 short. Floor 22 → **0**.

### B4 — Biology depth: DONE (199 / 199 concepts at 5 probes; computer science skipped)

After Path A every biology concept held 4 probes (3 authored + 1 new card; 4 concepts held 5). This adds the fifth: one
`fill_blank` card per concept (195 cards, 11 batches), each on a facet the other four do not ask — a definition, a
mechanism, an application or a second misconception — so a learner who stays until mastery meets a new question instead
of a repeat. Same method and ids as Path A; the free slot was `fill_blank` at the concept's own band (HIGH, UNDERGRADUATE
for the advanced concepts).

| Gate | Result |
|---|---|
| Validator (all 11 batches) | exactly 3 distinct options, one correct; slot free (also across batches); ids known; no repeated stem; correct answer strictly longest in 29–33 % of cards per batch |
| Seed dry-run | 14,735 items, 14,735 distinct identities, 0 duplicates |
| Contract audit (biology) | 199 concepts, 199 pairs, 199 at contract, 0 short |
| Depth (5 probes per concept) | 195 → **0** concepts below |
| `tsc` ratchet | 0 ≤ 0 |
| Full suite | 998 files, 25,509 tests passed |

Batches: `biologyDepthBatch1` … `Batch11` (195 cards). The B4 computer-science items (89 floor cards, 327 depth cards) stay
open: CS was skipped on owner instruction.

### B2 — figures: `bio.immuno.immune-disorders` verified, `chem.state.phase-diagram` replaced (done); unit circle and nouns open

**`bio.immuno.immune-disorders` — verified, no change needed.** Rendered with `scripts/qa/biologyVisualRenderAudit.mjs --all-stages`
(dark and light, 390 px and 1280 px, five stage states each = 20 states): 0 label overlaps, 0 labels outside the canvas, 0 leaks,
no horizontal scroll, label font 13.4 px desktop / 10 px mobile. The repo audit already held PASS for it.

**`chem.state.phase-diagram` — the text comparison is now a drawn pressure–temperature diagram.** New generator
`src/lib/teaching/sceneGenerators/phaseDiagram.ts` (`buildPhaseDiagramScene`, `checkPhaseDiagramConsistency`): pressure and
temperature axes, the sublimation, vaporisation and melting curves meeting at the triple point, the curve ending at the critical
point, and the solid / liquid / gas / supercritical regions labelled. Four steps (axes → regions → boundaries → named points).
Registered in `conceptSceneParams.ts` for `chem.state.phase-diagram` in place of the cell-comparison entry. Narration keeps the
numbers (water 273.16 K / 612 Pa; CO₂ 304 K / 73 atm; water 647 K / 218 atm), and names the curves because the default view's label
budget (9) holds the regions and points. Tests: `src/tests/phaseDiagram.test.ts` (7, with a mutation test); the two older chemistry
visual tests that pinned the comparison were updated to the new content.

Chemistry visual audit: re-rendered and re-recorded (`audit-summary.json`, `render-states.json`, new `semantic-review.json` entry
`scene:phase-diagram-pt`, fingerprint `f9e058c5a`, decision FIXED→PASS). 22 states: 20 PASS, 2 REVIEW_REQUIRED (expanded-view scroll
only, recorded as R15 in the semantic-review ledger).

Gates: full suite 999 files, 25,516 tests passed (9 skipped); `tsc` ratchet 0 ≤ 0; chemistry visual audit and semantic-review gates green.

**`math.trig.unit-circle` — now its own figure (Mathematics batch 43, 2026-10-17).** It was served the geometry domain's shared
shapes card (owner question Q1). `src/lib/teaching/sceneGenerators/mathCoreScenesB43.ts` (`buildUnitCircleScene`, id
`math-unit-circle`) draws a radius-1 circle about the axes' crossing with 1 / −1 on both axes, P at 30° (cos θ = 0.87 red leg,
sin θ = 0.50 blue leg, x² + y² = 1) and Q at 150° (cos 150° = −0.87 left of the vertical axis, sin 150° = 0.50). The value labels sit
outside the circle: they are wider than one quadrant of it. Test `src/tests/mathCoreScenesBatch43.test.ts` re-derives every stated
number from the drawn coordinates (constant ring radius, both points on it, radii and arcs sweeping 30° and 150°, each leg's signed
length = the coordinate, signs, the four axis numerals) and was mutation-checked. Label solver: 0 moved on the card host. Render audit
(`renderAudit.ts --concepts math.trig.unit-circle --redo` → `validate.ts` → `merge-audit.ts`): PASS at 390 px dark and light, 1280 px
and the 50/50 column; the first render's LY-02 on a tick numeral was repaired. Ledger entry now FIXED_DEFECT with the new
fingerprint, owner question Q1 covers 30 concepts, card floor 43 → 42, campaign floor 510 → 511, and `visualScope.test.ts` uses
`math.geom.circle-area` as its domain-card sample. Gates: full suite 1,000 files, 25,530 tests passed (the one failing file was the
sample fix above, re-run green); `tsc` ratchet 0 ≤ 0; `validate-visualization-coverage` PASS.

**`eng.grammar.nouns` — now its own figure (2026-10-18), the first English static figure.** It was `no-figure:no-faithful-visual`: English had
no registry figure at all, so a learner who asked for a picture was told there was none. Registered in `conceptSceneParams.ts` with the shared
comparison generator: four groups (Person · Place · Thing · Idea), two or three example nouns each, one stage per group. Faithfulness policy: every
kind is the KG description's, every example word is one the concept's own teaching asset (teacher, Ms. Chen, city, Paris, dog, book) or EB entry
(happiness, freedom, honesty) uses, the capital-letter remark is the asset's, and the idea group carries the EB's central point; no number, no extra
rule. `src/tests/englishStaticFigureContent.test.ts` (8 tests, mutation-checked) re-derives this from the drawn groups against those sources. English
had no audit for a static figure (the envelope audit feeds synthetic specs), so one was added: `scripts/qa/englishVisual/staticFigures.ts` +
`staticFingerprint.ts`, the dev page accepts `subject=english`, record `docs/qa/english-visual-audit/static-figures.json` (PASS at 390 px dark and
light, 1280 px, column), gate `src/tests/englishStaticFigureAudit.test.ts`; the old pin in `englishVisualAudit.test.ts` ("English serves no static
figure") now means "no static figure the static audit does not cover". Docs: `docs/qa/ENGLISH_VISUAL_VALIDATION.md` (new section), CLAUDE.md line.
Gates: full suite 1,002 files, 25,542 tests passed; `tsc` ratchet 0 ≤ 0; `validate-visualization-coverage` PASS.
Not drawn on purpose: countable / uncountable and collective nouns (a second classification would be a second figure). Not verified: production.

### Defect: pausing restarts from the beginning (reported 2026-10-18, with a screenshot of the Cytoskeleton figure and a Mathematics lesson)

Three separate causes, found by reading every pause control the lesson page has:
1. **The figure's "Play the stages" / "Play the motion" / "Sweep" control (`ExplainerFigure.tsx`) — reproduced in Chromium, fixed.** While
   an animation ran the control showed a Pause icon, but its click handler was `setPlaying(active ? null : a); setProgress(0)`: it cleared
   the chosen animation and threw the position away, so the next click started the pass over. Now `playing` (chosen) and `running` (clock on)
   are separate (`togglePlayback` / `progressAt` in `sceneAnimation.ts`, pure and unit-tested): a click on the running animation PAUSES it and
   keeps the position, the next click resumes from there, a different animation starts from 0, reduced motion keeps the old open/close
   scrub. Dragging the position bar pauses the clock (before, the next frame overwrote the drag). A "Stop" button leaves the animation.
   Checked in the real renderer: running 21 % → paused 22 % → still 22 % 1.2 s later → resumed 30 % → Stop closes the panel.
2. **The read-aloud (browser speech engine) — fixed against a fake Web Speech API; NOT reproduced on a phone.** The transcript showed
   "Playback failed" on the message. Where `speechSynthesis.pause()` is implemented as a cancel (some mobile browsers), the cancel arrives as an
   error/end event while the engine is paused; it was reported as a failure (state ERROR → the next Play = `startFresh(0)`, the whole message
   again). Now an error/end that arrives while paused is the pause itself: the engine remembers the segment and Play re-reads it (not the
   message from the top, not the next segment). Also fixed: a pause between two segments paused the synth with nothing speaking and the next
   segment was then queued behind a pause nobody lifted (silence while the controls said "playing"); a late event from a superseded
   utterance can no longer fail or advance the current one. Genuine errors still report.
3. **Speed / voice control while paused — fixed.** The 1.5x control (and the voice picker) restarted whatever `voicePlayback` held as the playing
   id, and a PAUSED narration is still the playing id, so changing the speed while paused started the message again from the top. The manager
   now has `setPaused` / `isPaused` (the hook sets it on pause/resume, any other playback clears it), the two handlers skip a paused message,
   and the hook drops its paused engine on a settings change so Play rebuilds it at the preserved segment at the new setting.
Tests: `sceneAnimation.test.ts` (+7), `narrationEngines.test.ts` (+5), `playbackManager.test.ts` (+4), `narrationLessonWiring.test.ts` (+3); each
mutation-checked (old engine, old handler, old guard all fail them). Checked and found sound: the card figures' Play/Pause
(`useTeachingPlayback`, `VisualCard`) and the simulation Pause (`simulationControl`) keep their position.
Gates: full suite 1,002 files, 25,561 tests passed; `tsc` ratchet 0 <= 0.
Not verified: the read-aloud pause on a real phone (the browser's own implementation cannot be driven from here).

### Live QA defects, 2026-10-19 (test6 account, 10 concepts, 6 subjects) — fixed
1. **"Continue" answered with a confirm-back** ("So you understood … have I got that right?", English / CS / biology): `FRAME_START_RE` did not know
   "So you …" / "you understood|followed|are ready"; `stripConfirmBack` now removes them (and `needsRepair` regenerates a stub). `attributionGuard.test.ts`.
2. **Garbled matrix** (`2\\]\[2pt]`): `balanceMathDelimiters` read the second backslash of a row break `\\[2pt]` as `\[`. A doubled backslash is now skipped. `mathRowBreakDelimiters.test.ts`.
3. **ASCII flow line** (`value: 5 | integer | ---> | float |`) shipped in a CS reply: `isStandaloneArtLine` now treats an arrow run between pipes as art.
4. **Number line served for an English concept** (generated figure): the figure critic rejects a number_line / graph for `eng.*` (`numericAxisForLanguageConcept`).
Not changed, by design: "answered-but-not-server-graded" means a typed (non-card) answer is not counted by the verified counters (`unverifiedReasonFor`).
Not changed: biology's few questions per 20 turns and long replies (a pacing/prompt tuning decision, not a defect with a deterministic fix).

**B2 is closed.** Open items under this plan: computer science only (skipped on owner instruction).

### Next

Computer science, when the owner un-skips it: B1 Path A (89 floor cards) and B4 depth (327 cards).

## Live batch 10 and the repetition fix (2026-12-10)
Batch 10 (math surface-area, physics domestic-electricity, chemistry named-carbonyl-reactions, biology comparative-animal-physiology, English verbs) showed no confirm-back
replies (the ba66607d strip is live) but a reworded-repeat defect: "another example" / "what is next" re-taught the same example in new words (chemistry cyclohexanone /
pinacolone ×4, biology open circulation ×5, math box/cone). `dropRepeatedParagraphs` only catches verbatim paragraphs.
Fix: `src/lib/teaching/exampleRepeatGuard.ts` (content-word overlap with earlier tutor messages, lesson-title words removed; >=16 shared words and >=60 % of the smaller
vocabulary) + one regeneration in `chat/route.ts` (`[repeat-example]` log) that names the earlier text and asks for a different example; the retry is kept only when it is no
longer a repeat, else the original stands. Skipped on graded turns, turns with a card, and diagram requests. Replay on the batch-10 transcripts flags chem T11/T14/T20, bio
T8/T12/T14/T20, math T14/T20 and nothing on first-time replies. Re-verify live with a new batch after deploy (watch `[repeat-example]`).

### Live batch 11 (2026-12-10, production at 9df87f49)
chem states-of-matter and English citations reached VERIFIED mastery; no reworded repeats flagged on non-diagram turns (the repeat guard is live). One confirm-back still
reached a learner as the whole reply (physics moment-of-inertia T15, "So you understand … have I got that right?", llmCallCount 2) although `stripConfirmBack` strips that
exact string offline, so a stage after the main strip puts one back. Backstop: a final strip + repair + fallback right before the picture-acknowledgement step
(`[confirm-back-final]` log). Root-cause stage not identified (runtime logs on the Hobby plan keep one hour); check the log tag after deploy to see how often it fires.
Also seen: the KG intro line served as a reply once (bio T18).

### Fixes after batch 12 (2026-12-10)
- Reply length: `src/lib/teaching/replyLength.ts` `REPLY_LENGTH_BLOCK` ("one idea per reply, about 90 words; a worked calculation may run to ~180") is appended to the turn's system
  prompt after the output-language block in `chat/route.ts` (repairs reuse `systemPrompt`, so they carry it too). Prompt-level only: nothing is cut after generation. This is an
  OWNER-UNAPPROVED default for the G2 length target ("Fix them", 2026-12-10); measure the share of replies over 1,000 characters in the next batch (batches 10-12: 15-40 %) and
  loosen it if worked examples read cramped.
- `math.opt.newton-optimization` now serves its own figure (`mathCoreScenesB47.ts`, f(x) = eˣ − 2x, x₀ = 2 → 1.2707 → 0.8320 → 0.7024 toward ln 2; test
  `mathCoreScenesBatch47.test.ts`). Partial re-audit done (render at 390/1280/column, dark + light: PASS; merged into `docs/qa/mathematics-visual-audit/audit-summary.json`,
  547 PASS / 12 REVIEW). Mathematics now serves 557 of 908 concepts a figure.

### Live batch 13 (2026-12-10, production at 2e3fc4aa) and its fixes
Reply length: 6 % of replies over 1,000 characters (was 15-40 %), median 585 — the REPLY_LENGTH_BLOCK works. Newton-optimisation not hit. Remaining defects and fixes:
- Confirm-back shapes the frame-based strip missed ("So I take it that … have I got that right?", "It seems … correct?", "If I understand correctly …"): `FRAME_EXTRA_RE`,
  `FIRST_PERSON_CHECK_RE` (a first-person check is the tutor checking itself, needs no frame), `TAG_CHECK_RE`, "your understanding" in the let-me-know shape; a lone "So I take it …"
  reply is a stub. A lone "So you understood …" still stays (pinned test).
- The KG intro line ("In this lesson on X we will look at …") was still the reply on "what is next" (bio T20, llmCallCount 1): the question-delivery fallback and the blank-reply
  fallback now try one teaching regeneration (`regenerateTeaching`) before using it.
- The repeat guard fired but the model re-picked the same example (math: the cube root of 2 three times): the appendix now names up to three earlier texts and a second, stricter
  attempt asks for a different KIND of example.

### Loop batch 14 (2026-12-10, production at a7457d82)
Verified mastery 0/5 (scripted wrong answers; chem reached 3 correct checks), 7 % of replies over 1,000 characters (median 568), no confirm-backs, one reworded repeat (math T15), no "no picture".
Remaining defect: after an OPEN question the learner said "please continue" (math T13, physics T12): every regeneration asked another question or restated them, so the KG intro line was served
(llmCallCount 3). Fix: `regenerateTeaching` now names the tutor's own unanswered question and tells the retry to answer it, and it also runs before the in-block confirm-back KG fallback
(figure pointer preserved).

### Loop batch 15 (2026-12-10, production at 5a4337b1)
12 % of replies over 1,000 characters (median 515; math 7 of 21, physics 5 of 21 — worked-example lessons), mastery 0/5, one confirm-back (English "Great, you've spotted … does that sound right to you?", llmCallCount 1),
KG intro line as the reply twice (bio T17 after 4 calls; math T12 with llmCallCount 1 — a deterministic withhold path), math example repeated 3 times on Stokes (the regeneration kept returning the same square;
the concept has few distinct examples — left as is).
Fixes: "does that sound right (to you)?" is a confirm request and "you've spotted/noticed/identified/…" are progress frames; the final backstop now replaces a reply that IS the concept intro line
(`fin.body === conceptFallbackText(...)`) with one teaching regeneration (`[kg-intro-final]` log), whichever stage produced it.

### Loop batch 16 (2026-12-10, production at 174337a6)
2 % of replies over 1,000 characters (median 498); mastery 0/5; no "no picture" except English (no figure). Remaining: bio/chem confirm-backs and KG intro lines, bio repeats.
- Biology T9 "So you understand that using the same restriction enzyme … ligated together." (llmCallCount 1) and chemistry T13 "So you understand … and would like me to move on …?" were not stripped:
  a lone "So you understand/understood/followed/got …" reply is now a stub (the old pinned test, written when an emptied reply fell back to the KG intro line, is replaced), and a framed
  paraphrase that is itself a question (`FRAMED_QUESTION_RE`) is a confirm-back. A lone "So you have two options." stays.
- KG intro line served after 5 and 2 calls (bio T12, chem T12): the teaching regeneration was discarding every retry that contained a question mark; it now keeps the teaching and drops the
  question sentences (`dropQuestionSentences`).
- Not fixed: bio example repeats survive both correction attempts (EcoRI / insulin walk-through ×4).

### Loop batch 17 (2026-12-10, production at 7af37287)
5 % of replies over 1,000 characters (median 524); chemistry reached VERIFIED mastery; two confirm-backs left: physics "It sounds like the example clicked for you. Are you ready for the next part?" and
biology "It sounds like you're saying … Did I understand that correctly?" (llmCallCount 2, not stripped). Fixes: "did I understand that correctly?" is a confirm request; "Are you ready /
shall we / would you like me to …?" is a ready-check and is removed when it follows a framed progress report or is the whole reply (after real teaching it stays). Physics repeats persist
(the scripted "continue" never answers, so the model re-introduces the same next idea) — not code-fixable without pacing changes.

### Loop batch 18 (2026-12-10, production at 4e6bc5d7)
5 % of replies over 1,000 characters (median 560); mastery 0/5; no confirm-backs. The KG intro line was the reply twice (bio T18, chem T19) after FIVE llm calls: every teaching regeneration was
rejected and the cause is not visible. `regenerateTeaching` now logs every retry (`[teaching-regen]`: why, attempt, reason short|question|colon|ok, words, first 90 chars — tutor text only) and makes
a second attempt grounded on the concept's KG description ("three plain sentences … no greeting, no 'so you', no question"). READ THOSE LOGS right after the next batch (Vercel Hobby keeps one hour:
`get_runtime_logs`, query `teaching-regen`) to see why retries fail before changing it again.

### Loop batch 19 (2026-12-10, production at fd0733b1) — what the `[teaching-regen]` logs showed
7 % of replies over 1,000 characters (median 538); mastery 0/5; no confirm-backs; `kg-intro-final` fired and produced a usable reply ("ok", 58-62 words) in the logs read, but several regenerations came back
"short" with words 0 — a confirm-back the strip emptied ("Let me know if I've captured your meaning correctly.", "I'm glad it's clicking.") — i.e. under the full tutor prompt the turn's own directive outranks
the repair appendix. Fix: `cleanRegenerate` (route) re-asks on a SMALL clean prompt (concept + the tutor's previous message + the learner's one-liner + one task) as the third and last attempt, for the
teaching regeneration and for the repeat guard (English repeated 4 times). Verify with `[teaching-regen]` attempt 3 lines in the next batch's logs.

### Loop batches 20-21 (2026-12-11, production at ce6a6205)
Batch 20 clean: 1 % of replies over 1,000 characters, no confirm-back, no KG intro reply, one repeat; chemistry reached verified mastery; `[teaching-regen]` logs show the clean-prompt attempt succeeding
(`repeat-example` attempt 3 ok, `blank-fallback` ok, `kg-intro-final` ok on attempt 2). Batch 21: 4 % over 1,000, no KG intro reply, repeats 3 (math, bio, physics — all single), one confirm-back
left: "Please let me know if that matches what you understand." (physics T15, llmCallCount 5) — the let-me-know shape knew "what you meant/mean/were thinking" but not "what you understand/think"; added.

### Loop stop (2026-12-11, production at e217a953)
Batches 22 and 23 (two consecutive, five random concepts each, test6): no confirm-backs, no KG-intro replies, no degraded replies, reworded repeats 0-1 per batch, 4-6 % of replies over 1,000
characters (median ~500-540; was 15-40 % before the length rule), figures served for 9 of 10 concepts (math algebraic simplification has none). Mastery stays 0/5 in these runs because the harness
answers cards with scripted, partly wrong options (chemistry reached verified mastery in batches 13, 17, 20). The stop condition of the CLAUDE.md "Live-QA loop" rule is met.
Still needing an owner decision (not code-fixable here): a G2 target for reply length and question frequency; pacing when a learner says "continue" without answering (the tutor re-introduces the same next
idea); figures for the few concepts without one (math algebraic simplification). Useful diagnostics for a later session: `[teaching-regen]`, `[repeat-example]`, `[kg-intro-final]`, `[confirm-back-final]`
log tags (Vercel Hobby keeps one hour — read them right after a batch).

### Batch 25 (2026-12-11, production at e217a953) — transcripts read in full, not only the detectors
Detectors clean (no confirm-back, KG-intro reply, repeats; 4 % over 1,000 chars; math cross product reached VERIFIED mastery). Reading the transcripts found one real defect: physics T12 answered "please continue"
with the single orphaned sentence "Each step let the unwanted units cancel, leaving only metres per second—the correct SI unit for speed." (llmCallCount 1: the repeat guard had dropped the repeated paragraphs and
left a tail). Fix: a remainder under 30 words after the repeat-guard drop gets one teaching regeneration (`[teaching-regen] why=repeat-guard-remainder`). Not defects: a bare authored question stem with no card
(physics T20, `confidence_failed`, a text-answer probe); biology cycling between assembly analogies (jigsaw ×3) once the scripted learner never advances.

### Five-batch loop, batch 1 (2026-12-11, production at 3d3e5d78; user: "run 5 batches and fix all defects then stop")
bio cytoskeleton, chem electron affinity, eng professional communication, math Fourier transform, phys simple machines; 8 % of replies over 1,000 characters (median 591), mastery 0/5.
Found by reading all five transcripts: (1) biology "So I'm hearing that the previous explanation clicked for you … does that sound right?" (c1) — "I'm hearing/gathering/understanding" added as a frame;
(2) physics "I'm glad the lever example clicked for you." as the whole reply (c1) — a lone "I'm glad …" sentence is a stub and is regenerated; (3) math T3 served an authored explanation verbatim whose rule lines
are in ALL CAPS ("THE L² FOURIER TRANSFORM REQUIRES … NEVER THE SAME DIRECT INTEGRAL FORMULA …", 550 such headings across 149 asset files) — `shoutedText.ts` puts runs of 5+ capital words into sentence case at the
final stage (names capitalised elsewhere in the text, acronyms and symbols kept; presentation only, the assets are untouched). Noted, not fixed: physics T14 says friction makes "the effort travel farther
than the ideal distance" (loosely wrong: the effort force rises, VR is geometric) — authored-content/model accuracy, no generic fix.

### Five-batch loop, batch 2 (2026-12-11, production at 196e8a86)
english active listening, chem amino acids, phys conductors, math cyclic group, bio neurodegenerative disease; 6 % over 1,000 chars (median 527). Three stubs still reached a learner, with `llmCallCount` 5-8, i.e. after several
repairs: bio T10 "I'm glad the picture of amyloid-beta plaques … is clicking for you." (the strip removes this offline, so a later stage put it back or the repairs returned it), bio T13 the KG intro line after 8 calls, english T15
"Attending fully to a speaker, including verbal and nonverbal signals of engagement and understanding." (the KG description echoed). The runtime logs show most regenerations succeed (attempt 1 comes back as a confirm-back the
strip empties, attempts 2-3 are ok) but some paths still end on a stub. Rather than chase each stage: a LAST stage after the blank-reply and fallback-repeat nets (`[stub-final]`) regenerates once any reply of under 12 words,
equal to the KG intro line, or echoing the KG description (not on graded turns, questions, cards, or when the learner asked a question).

### Five-batch loop, batches 3-4 (2026-12-11, production at 46c2f9fd)
Batch 3 (bio transcription, eng thesis statements, chem kinetic theory, phys work, math convex optimization): detectors clean, 8 % over 1,000 chars, no systemic defect found reading all transcripts (minor: a doubled
"cos 30° cos 30°" in a model-written worked example).
Batch 4 (chem coordination isomerism, phys particle classification, bio learning and behaviour, eng question formation, math Fourier sine/cosine): 6 % over 1,000, detectors clean. Reading found two defects:
(1) English T11 opened "You have seen this question before in this lesson — here it is once more. Not quite — the answer is: …": the re-ask introduction was put BEFORE the verdict on the learner's last answer, so it read as
if the verdict were about the re-asked card — `labelReaskedCard` now appends the introduction after a leading verdict; (2) biology T16 began with a dangling "** " — `stripStrayBold` (odd count of `**`, leading/trailing
only) at the final stage. Not fixed: a model-invented example (a sea turtle "imprinting on an artificial light") — model content, no generic check.

### Five-batch loop, batch 5 and stop (2026-12-11, production at b2854ba6)
bio coevolution, eng language families, math derangements, chem atmosphere, phys electric field: detectors clean, 3 % over 1,000 chars (median 559), no confirm-backs, no intro-line replies, repeats 0-1 per subject.
Reading found two more presentation/stub defects: (1) math T10 served an authored explanation with capitalised connectors in ordinary sentences ("D(n) IS derived BY applying inclusion-exclusion TO …") —
`softenCapitalisedConnectors` (closed list of function words, never AND/OR/NOT, never next to a real caps run); (2) chemistry T12 answered "please continue" with the single announcement "Now let's look at why the temperature
behaves differently in the stratosphere." — the last-stage stub net now also catches an announcement-only reply (`announcesOnly`). Five batches done as requested; remaining items for the owner are unchanged (G2 length /
question targets, "continue" pacing, concepts without a figure).

### Batch 6 (2026-12-11, production at 83bcad99; user: "run another batch")
phys inelastic collisions, math polygon, eng IPA basics, chem ionic bonding, bio systems-biology intro; 4 % over 1,000 chars (median 488); bio reached VERIFIED mastery; detectors clean. Reading found:
(1) physics T3: the reply to "explain with an example" was the figure self-description plus the KG intro line, which was ungrammatical ("we will look at in an inelastic collision momentum is conserved …") — `conceptFallbackText`
now says "we will see that" for a description that opens with a preposition/conjunction; (2) math T17 "I'm glad the ideas are clicking for you! Now let's see how you can transfer what you've learned." — a reply made only of acknowledgements
and announcements: the last-stage stub net's `ackOnly`; (3) chem T15/T16 asked the same bare question twice in a row ("Which compound has the higher melting point, CaO or NaCl …?") — `repeatsOwnQuestion` in the same net regenerates
a teaching reply that answers it. Not fixed: the figure-self-description answer to an example request (figureReference path) — a separate, rarer path.

### Batch 7 on the test1 account (2026-12-12, production at e92bab47)
bio pathogenic microbes, chem surfactants, eng text structure, math line segment, phys Newton's second law; 3 % over 1,000 chars (median 492); English reached VERIFIED mastery; detectors: one confirm-back, one repeat.
Reading found: (1) math T19 "Could you let me know if that's correct?" as the whole reply — the let-me-know shape now allows a leading "could/can/would/will you (please)"; (2) in three of five lessons (chem T12 "Its molecule has a
positively-charged quaternary-ammonium head …", bio T3 "Because it is a bacterium, …", math T10 "A vector, on the other hand, …") the reply OPENED on a dependent word with its antecedent gone — the repeat guard removes
the head paragraph; the orphan check in that block now also fires when the remainder opens on a dependent word (`dependentOpener`) and regenerates. Not fixed: two consecutive bare "Why …?" questions on "continue" (chem T16-T17; different
questions, Socratic by design).

### "Fix all unfixed defects, with verification" (2026-12-12)
Fixed and unit-tested: (1) a figure-claims-removed reply on a turn that did not ask about the figure is regenerated instead of becoming the figure self-description + KG intro line (`figure-claims-removed`);
(2) a bare question that follows a bare question on a "continue" request is regenerated (`bareQuestion.ts`, behaviour tests `bareQuestion.test.ts`). Measured, not changed: model calls per turn over 2,149 saved turns — mean 2.41,
median 2, p90 4, p99 6, max 8, 5.2 % of turns use 5 or more. NOT fixable here (owner decision or content): reply-length/question-frequency targets, "continue" pacing, the chemistry crystal-lattice card, figures for concepts that have none
(`resolveVisual` returns `no-faithful-visual` for e.g. eng.reading.text-structure, chem.equil.concept — a runtime-generated figure sometimes appears later, which is why "I don't have a picture" can precede a figure reference),
authored ALL-CAPS in 149 asset files (softened at serve time only), model-invented facts (no generic check; numeric fact-check closed by the owner), the unverified visual-layout items (need a render audit).

### Batch 8 on the test1 account (2026-12-13, production at 3f8d4d1f)
bio innate/adaptive immunity, chem atomic spectra, eng thesis statements, math proof, phys longitudinal waves; 5 % over 1,000 chars (median 547); detectors clean (no confirm-back, no intro-line reply). Reading found: physics T13-T14 asked the same
question twice in a row, the second time with the answer in a trailing parenthesis so it did not END on "?" and slipped past `repeatsOwnQuestion` — now `repeatsPreviousQuestion` (bareQuestion.ts) compares any question sentence of a short reply (<60 words) with
the previous tutor message's questions (behaviour tests). Seen, not fixed: English T2 "I don't have a picture … Imagine a simple sketch …" followed by a garbled quote fragment ('Positive effects," "Paragraph 2: Negative'), i.e. a described imagined picture with a
cut sentence — the no-picture repair path.

### Weak-English student batch (2026-12-13, test1 account, production at cbffa1f1)
A new harness (scratchpad `mkstudent.py`, not committed) drives an average student with bad English: broken short sentences ("i not understand good", "can you use more easy words pls", "too fast for me, slowly pls", "sorry my english
is not good"), random card answers. Measured over the five lessons: replies after such requests were NOT simpler — 21.0 words per sentence vs 21.3 for other replies, and LONGER (104 vs 75 words); "can you use more easy words pls" was answered
with "Which part of the explanation would you like me to put into simpler words?" (math T17) and "what is mean this word?" with "Which word are you wondering about?" (English T20). Fixes: `languageSupport.ts` detects the signal (sticky for the lesson) and
appends `PLAIN_ENGLISH_BLOCK` (sentences ≤ 12 words, everyday words, one idea, ≤ 60 words, never "which part?"); the last-stage stub net regenerates a bare question that answers an explicit simplify request, restating the idea simply. Verify with
the same harness: words per sentence after the signal should fall well below 21.

### Weak-English student batch 2 (2026-12-13, test1 account, production at 42c9f15e)
math linear systems, phys capacitance, chem redox titrations, bio metabolic network modelling, eng syllable types; 85 replies, 8 over 1,000 chars, mean 2.11 model calls per reply; no lesson reached verified mastery (random card answers).
Measured with the same harness: replies after a simplify/slow/"don't understand" signal 14.1 words per sentence (82.6 words per reply, 5.8 % long words) against 17.4 for other replies (92.2 words, 9.7 %); before the plain-English block it was 21.0 against 21.3.
Still wrong (found by reading): (1) math T16-T17 "what is mean this word? i dont know" -> "Which word are you unsure about?", then "i dont know the answer, can you help me" -> "Which word from the explanation would you like me to explain?" — the stub net skipped a message with "?" and
did not treat a help request as a simplify request; (2) bio T19 "i dont know the answer, can you help me" -> "name the organelle that makes energy" in a metabolic-network lesson (off concept); (3) math T4 showed the concept ids `math.linalg.matrix`
and `math.alg.system-linear-equations` (authored explanation text, 2 asset files); (4) eng T5 "So you think the problem is with the first syllable type we discussed? Please tell me if that's right." reached the learner (the confirm-back strip knew "let me know if", not "tell me if").
Fixed with tests (`weakEnglishBatch20261213.test.ts`): `asksForHelpOrWord` + bare-question reply = regenerate simply (`ignoresHelp`, and the net now also runs when the message has a "?" but is such a request); `isOffConcept` (short reply, no content word shared
with the concept, last two tutor messages or the learner's messages) = regenerate (`offConcept`); `humaniseConceptIds` in the final presentation stage; `tell me if` in `LET_ME_KNOW_RE`. Seen, not fixed: chem T14/T19 re-asked an already-seen card on "slowly"/"next" with an almost empty lead
(authored-cards-only pool exhausted, owner decision 2026-10-07); chem T5 bleach-and-stain analogy for a titration (model-invented, no generic check); eng T2 "no picture" followed by an ASCII table (known); math T12 a 12-word "next" reply.

### Weak-English student batch 3 (2026-12-13, test1 account, production at f866fc3e)
bio endomembrane system, chem solubility, eng oral fluency, math pigeonhole principle, phys viscosity; 96 replies, 4 over 1,000 chars, mean 1.88 model calls. Replies after a simplify/slow/"don't understand" signal: 11.4 words per sentence (50.9 words) against 15.5 for other replies
(batch 2: 14.1 vs 17.4; before the fix 21.0 vs 21.3); 0 "which part/word?" replies, 0 concept ids shown (the batch-2 fixes held). Found by reading: (1) three lessons were CLOSED on a weak-English learner's repeated "i dont understand this part" — bio T14/T18/T19 ("Let's pause the
endomembrane system and return to it later", "We'll stop now … next time"), eng T20, phys T8 — the recovery ladder's 2+ ("we'll come back to this") and 4+ ("close this concept for today") rungs; (2) bio T16-T17 asked a bare question twice in a row because "ok i get it, thank you. next pls"
was not recognised as a continue request; (3) math T9 a regeneration wrote its own "A) … B) …" question (regenerations bypassed the prose-multiple-choice strip).
Fixed with tests (`weakEnglishBatch20261213.test.ts`): `RecoveryScopeOptions.plainEnglish` -> `PLAIN_ENGLISH_STAY_LINE` replaces the 2+/4+ rungs for a learner whose English is signalled weak (stay on the concept, same idea, shorter sentences); `isContinueRequest` accepts "i get it / thank you / pls";
both regeneration `accept` functions run `stripProseMultipleChoice`. Seen, not fixed: math T2 "no picture … imagine a simple sketch:" (known), phys T6 / bio T10 a prerequisite-review card as the reply to "slowly"/"sorry my english is not good".

### Weak-English student batch 4 (2026-12-13, test1 account, production at cb523571)
bio enzymes, chem weak acid equilibria, eng interjections, math elimination method, phys heat transfer; 105 replies, 5 over 1,000 chars, mean 1.85 model calls. After a simplify/slow/"don't understand" signal 12.1 words per sentence (57.8 words) against 16.6 for other replies.
Detectors: 0 "which part/word?" questions, 0 concept ids, 0 lesson-closing replies, 0 lettered A)/B) options (batch-3 fixes held). Found by reading: (1) chem T19-T20 "what is mean this word? i dont know" -> "Please tell me the exact term you find confusing …" / "Tell me the exact term you're unsure about." — the
hand-back as an instruction, not a "?" question, so `isBareQuestionReply` missed it; (2) phys T11 "can you use more easy words pls" got an authored explanation whole (c0), 17 words per sentence. Fixed with tests: `asksLearnerToNameIt` joins `ignoresHelp`/`ignoresSimplify`; an explicit simplify request answered with
more than 25 words at over 16 words per sentence is regenerated simply. Seen, not fixed: math T3 sugar-recipe analogy for elimination (loose), bio T18/math T7 off-concept or filler lead-ins before a card, repeated Sun-waves restatement ×4 in phys T14-T20 (each was a legitimate simplify request).

### Weak-English student batch 5 (2026-12-13, test1 account, production at 7638e142)
bio phylogeography, chem addition polymerisation, eng discussion skills, math z-test, phys spacetime interval; 98 replies, 6 over 1,000 chars, mean 2.04 model calls. After a simplify/slow/"don't understand" signal 11.8 words per sentence (55.7 words) against 16.7 for other replies. Detectors: 0 which-part/name-the-word replies,
0 concept ids, 0 lesson-closing replies, 0 lettered options (batch 3-4 fixes held). Found by reading: (1) eng T11 "I hear you—it's okay not to know right now.\n\nYes / No" — a removed question left its options on a line; fixed (`dropStrayChoiceLine`, final presentation stage, so the 9-word remainder is a stub and is regenerated);
(2) phys T7 the degraded-provider copy ("my answer didn't come through just now") served once with a card attached on "slowly pls" — all three providers failed for one call out of 98; infrastructure, not fixed; (3) bio T20 "too fast for me, slowly pls" got a fossils paragraph (evidence for evolution) above an on-concept vicariance card —
the off-concept check skips a turn with a card and the reply shares "animals" with the earlier tutor messages, so it does not fire; seen in four batches now (phys T6 Bernoulli, bio T10 eukaryotic cell, eng T9 word classes, bio T18 protein, bio T20 fossils): a "slowly pls" turn with a card gets a lead-in about a different concept. NOT fixed — needs a decision on
whether the lead-in of a card turn should be regenerated (extra call on every card turn) or the card should be withheld on an explicit "slowly" request.

### One-concept-per-subject study run, rated, then fixed (2027-01-01, test9 account, production at a81227d4)
Driven by reading and answering each turn on its merits (not a script): math stiff ODEs, phys simple machines, chem enthalpy, bio immune disorders, eng nouns. All five reached VERIFIED mastery in 8-11 turns; 7 of 51 messages over 1,000 chars
(4 of 5 openers). Ratings given to the owner: biology 7, chemistry 6, english 6, maths 4, physics 4 — wrong facts cost the most. Owner instruction afterwards: "go ahead" on all fixes.
Fixed, each pinned by `authoredContentCorrections20270101.test.ts` / `reasoningCheckRoute20270101.test.ts`:
(1) **wrong authored key** — `math.num.stiff-ode` said Robertson kinetics is stiff only during the transient; integrated, the fast eigenvalue is −0.04 at t=0, −2,190 at t=0.01, −8,960 at t=10⁴ (the test integrates it). Card, explanation, EB entry and
blueprint corrected; (2) **wrong statements with no number in them were never checked** ("the biceps pushes with a smaller force than the weight", said to a learner who had just stated the opposite correctly; implicit Euler "on the lower side" of the true curve):
`needsReasoningCheck` runs the check pass on graded-answer explanations, learner pushback and bigger/smaller/above/below claims, with the graded card, the concept's authored texts and the learner's message in the request (texts cached 10 minutes per instance,
egress); `isClaimChallenge` knows "wait, you said … but …" and "but …, not …"; the prompt tells the tutor to own its mistake; (3) a problem set up without its question is removed (`unfinishedProblem.ts`); (4) real acronyms (AIDS, CRISPR, COVID, ANOVA …) are
no longer lower-cased; (5) 88 physics/chemistry cards whose distractors were cut to stubs beside a full-sentence key are served whole; (6) the noun card names its words; two chemistry cards no longer print "forgot …" in a wrong option.
Production rows for (1) and (6) are updated by the data-only migration `20270101120000_correct_authored_content` (the bootstrap is create-only; no session has DB credentials).
**Slow replies — cause confirmed, NOT changed (owner decision).** Replies took 13-36 s, one with zero model calls 13.5 s. `/api/auth/csrf` (no DB) 0.35 s warm vs `/api/health` (one `SELECT 1`) 1.2 s: ~0.85 s per database round trip, because functions run in
`sin1` and the database is in `ap-south-1`. Same finding as `BIOLOGY_VISUAL_COVERAGE_HANDOVER.md` item 4; the change is `"regions": ["bom1"]` in `vercel.json`. Cold starts add ~8 s on top.
Not fixed, needs an owner decision: mastery can be reached with promised objectives untaught (transplant rejection; trapezoidal/BDF; common and proper nouns) and on a repeated card; a requested comparison graph that cannot be drawn is described as if drawn; a question
asked for on collective nouns got a card on abstract nouns; two-option cards served first earn no credit and the learner is not told.
**Production deploys were failing AT RANDOM; cause found and fixed (2027-01-01).** `261d6c45` and `a01f36bb` failed on Vercel ~3 min in, `8ee35a12` between them passed. `next/font` 14.2.35 reads a font's type from the end of its address; Google answers IBM Plex Sans with
`/l/font?kit=…&v=v23` (no ending, still a valid woff2) in ~3 % of requests (4 of 120 measured), and the build dies with "Cannot read properties of null (reading '1')". `scripts/patch-next-font.mjs` (postinstall) reads a missing ending as woff2; with that
reply forced, the build fails before and passes after (`patchNextFont.test.ts`). A first diagnosis blaming Node 26 was WRONG (one unlucky build) and its `24.x` pin was reverted. The data migration had already been applied by the failed deploy. The Vercel log
was never readable from the session (Vercel and Supabase connectors need reconnecting).

**Live replay on `8ee35a12` (disposable accounts, deleted): the widened check pass alone was NOT enough.** Fixed there: reversed combustion, the unfinished problem, AIDS, the efficiency example, the noun card. Still wrong: physics "MA < 1 … the effort arm is longer than
the load arm" and maths "the problem is no longer stiff". Causes: (a) the authored explanation, which states both correctly, was never in the tutor's prompt; (b) the notes read ran inside the checker's own 7 s limit; (c) a correction that had to replace a wrong
example kept under 60 % of the words and was discarded. Now `lessonNotes.ts` puts the reviewed explanation (never the cards, which hold answers) in the chat and opening prompts, the read starts when the concept is known (one read per concept per 10 min per
instance), and with notes the checker may replace a wrong example (`lessonNotes20270101.test.ts`).
**Second live replay, on `94fb9755` (one pass, 3 subjects, disposable accounts deleted):** the physics MA < 1 answer and the forearm answer are now right, and maths explains that stiffness persists and uses the Robertson numbers from the notes. Replies still take 14-23 s.
Seen and NOT fixed: (a) the physics opening says a lever trades "a larger force over a short distance for a smaller force over a longer distance" beside an example where the hand moves further (the reverse); (b) "Show me how explicit and implicit Euler differ"
got only a question about the curve; (c) "Can I try a Hess's law question?" got a complete MODEL-written exercise with no answer key above an unrelated authored card (`AUTHORED_CARDS_ONLY` does not catch an exercise phrased as "Find ΔH …").
**Servers moved to Mumbai (owner approved, `6576ad73`, 2027-01-01) — supersedes "NOT changed" above.** `"regions": ["bom1"]`, pinned by `functionRegion.test.ts`. Same script before and after, one fresh account, 6 chat turns of `phys.mech.simple-machines`: median reply
14.7 s → 2.8 s; lesson opening 8.2 → 6.0 s; curriculum 7.7 → 1.5 s (one sample each); `/api/health` (one query) 1.01 → 0.38 s, now equal to a page with no query. The check pass still ran (Vercel runtime logs). Vercel's build log also confirmed the `next/font` crash.
Owner action, seen in the runtime logs: `GEMINI_API_KEY` is rejected (401 "API key not valid") and no OpenRouter key is set, so there is NO working fallback when Groq fails; welcome emails fail for every learner because no domain is verified at Resend.

## Live batch 2027-01-01 (second run that day, production `2ea55b9b`, disposable account)

One concept per subject, driven as a learner who reads every reply and asks back. About 57 replies.

| Subject | Concept | Mastery | Rating |
| --- | --- | --- | --- |
| Mathematics | `math.stats.bayesian-inference` | not reached (5 turns lost to a number line) | 4 |
| Physics | `phys.qm.wkb-approximation` | all credits earned, locked out by the integrity mark | 5.5 |
| Chemistry | `chem.found.stoichiometry` | verified, 10 turns | 7 |
| Biology | `bio.plant.secondary-growth-anatomy` | verified, 10 turns | 8.5 |
| English | `eng.vocab.idioms` | verified, 10 turns | 7 |

Measures: median reply 3.5–5.6 s (max 12.0 s); 6 replies over 1,000 characters; 1 wrong "no picture" reply; 3 authored notes pasted as the reply.

Fixed, each pinned in `src/tests/liveBatch20270101b.test.ts`:
1. "show me with real numbers" opened the concept Real Numbers, and "why are we talking about a number line?" / "not the number line" kept it open and on screen. Idiom and push-away filters in `requestedConcept.ts`; the complaint now ends the side topic (`visual/session.ts`).
2. A correct "I thought …" put a permanent "claim unresolved" mark on the lesson because the tutor agreed without an apology phrase, so mastery was impossible. The check pass now settles it against the reviewed notes (`checkSettlesDispute`); a timeout, an unusable answer or no notes leaves the mark. One `askChecker` call site serves both checks.
3. "… and 1 on the right." was read as the tag "…, right?" and a correct answer was refused (`rules.ts`).
4. "The picture is funny but the meaning is sad" was read as a request for a picture (`masteryGate.ts`).
5. Numbered lists became one run-on line whenever a sentence in the paragraph was dropped: `src/lib/text/rejoinSentences.ts`, used by nine clean-ups.
6. "“on the same page.Here's a question": `neutraliseBlindLeadIn` dropped the closing quote and the space.
7. A reply cut by the provider (`finish_reason=length`) was served with half a sentence: `cutOffReply.ts`, in both routes.
8. Leftovers of removed questions: option bullets, a quoted example sentence, "For the reaction 2 Na + Cl₂ → 2 NaCl", and a model-written exercise above an authored card.
9. The WKB lesson never stated the 1/√p height factor, and the opener left it out: one worked example added from the blueprint (new seed row, so the bootstrap creates it).

Open: long openers (up to 2,643 characters); two-option cards giving no check credit without saying so; near-identical WKB validity cards; the Bayesian figure uses a Beta(5,5) coin while the lesson talks of Beta(6,4) candies.

### Re-run after the fixes (production `1a2f5257`) — 5 of 5 verified mastery

Replay of the two failed lessons plus three new ones, 53 replies.

| Concept | Before | After |
| --- | --- | --- |
| `math.stats.bayesian-inference` | not reached, 5 turns on a number line | verified, 11 turns |
| `phys.qm.wkb-approximation` | locked out | verified, 10 turns; both disputes settled by the check (`unresolved: false, check: 'ok'`) |
| `chem.thermo.entropy` | new | verified, 9 turns |
| `bio.biotech.crispr-genome-editing` | new | verified, 10 turns |
| `eng.literature.novel-study` | new | verified, 12 turns |

Found and fixed in this round (same test file):
10. "can I try a question?", "I want to try a question" and "can you ask me one more question?" were not read as practice requests; the last got a question the model made up.
11. "next question please" got a stored note (1,593 characters) above the card, with the card's answer in it. With a card attached the short lead-in is now the reply.
12. "the main story" in a novel lesson was read as a request for a real-life example.
13. A guess about what the card tests survived when a send-off followed it ("Take a look and give it a try."), and a written task above an unrelated card stayed.

Open: a correct answer before the CHECK phase earns no credit and the learner is not told; two figure pointers in one reply (maths T1); the physics reply to "I want to try a question" repeated the turn before it.

### Next batch (production `43310e60`) — 5 of 5 verified mastery

`math.stats.estimator` (8), `phys.rel.length-contraction` (7), `chem.dblock.lanthanides` (7), `bio.neuro.sensory-transduction` (9),
`eng.composition.academic-writing-conventions` (8). 50 replies. "can I try a question?" and "next question please" got the card with a short lead-in.

Found and fixed:
14. "can you show me with real numbers …" was read as a request for a picture and answered "I don't have a picture for this one".
15. A true line about the figure was removed because the tutor wrote "0.8 c" and the label says "0.8c"; "three parts" was left with two.
16. A stored note above a card the learner had not answered yet (the case fix 11 missed).
17. "Your task: rewrite this sentence …" above an unrelated card.
18. "the train only **looks** shorter" — a wrong idea the lesson notes name — passed the check. The checker is now told that a wrong idea named in the
    notes must not be stated, even softly. This is an instruction to a model, so it lowers the chance and does not rule it out.

Open: the tutor said IUPAC prefers "lanthanides" (it prefers "lanthanoids"); "does it matter for any real thing?" was answered with the definition again;
closing questions that contain their own answer ("Does the figure show 0.8 c giving 0.6 L₀?"); two-option cards whose wrong option is "Nothing much"; correct
answers on two-option cards do not count and the learner is not told.

Replay on `7594b572` (fresh lessons: cohomology, time dilation, style/voice/tone): 14 and 18 confirmed. The model still wrote leftovers above the card on a
bare request ("Here's a short sentence for you to work with: …"), so:
19. When asking for a question is all the learner said and a card is attached, the reply is the card with one line above it (`asksOnlyForAQuestion`).
Open: the `phys.rel.time-dilation` card "A train moves at 100 m/s" has an unfinished calculation as its wrong option.

### Next batch (2027-01-02, production `b59f0331`) — 5 of 5 verified mastery

`math.found.equivalence-relation` (6.5), `phys.mech.bernoulli` (6), `chem.bio.vitamins` (8.5), `bio.repro.reproductive-health` (8),
`eng.phonics.consonants` (6.5). 63 replies, 3 over 1,000 characters (5 %): two openers (1,775 and 1,710) and one worked numerical (1,083).

Found and fixed (`liveBatch20270102.test.ts`):
20. Wrong facts in answers to the learner's own questions went out unchecked because they had no number: "long-i sound in gym", "graph starts with the f
    sound", "both odd" as an equivalence relation. Such answers are now checked against the notes, and the checker tests each example. Model check: it lowers
    the chance, it does not rule it out.
21. "show me one sum with numbers" in Bernoulli was answered with 23 + 57. "Sum" / "numerical" now means a worked problem on the lesson's topic (prompt rule).
22. "ok lets go back. next question please" after a side topic: "I don't have a practice question". Any close of a side topic now counts when a question is asked for.
23. The previous answer's verdict was repeated under the reply to a question ("That's correct—you recognized …").
24. The heading read "Reproductive Health and Contraction". A look-alike for a word of the lesson's own title is put back.
25. A question asked a second time (its first answer came before it could count) was shown as new: the rebuilt graded reply dropped the "seen before" line.
26. "It shows a condom …" with the sentence that named the picture removed.
27. Openers are asked to stay at about 130 words: first idea, one example.

Open: two-option cards give no check credit and the learner is not told; a tutor that corrects its own earlier mistake still does not always say so; a
pointer left above a card when its question is removed ("Now look at these two words: yellow and gym.").

Replay on `4aec7d89` (fresh lessons): 20, 22, 24, 26 and 27 confirmed (openers 585–927 characters). 21 was NOT fixed by the prompt rule: "can you show me one sum with
numbers?" named the side topic "one sum with numbers", so the lesson was left for it (48 + 37). Now:
28. A request for a sum / numerical / solved example never opens a side topic, is not read as a picture request, and the tutor is told, for that message, that it
    means a worked problem on this lesson's topic.
Replay on `2670a954`: 28 confirmed (a pool-depth problem, 150 300 Pa, checked by hand) and 25 confirmed (the second emergency-contraception card said "You have seen
this question before"). 23 was not provoked again live; it is pinned by its test only.

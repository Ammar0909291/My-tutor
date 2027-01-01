/**
 * Visualization Registry — concept-ID-keyed visual lookup.
 *
 * Maps canonical KG concept IDs to the VisualType(s) already available
 * in the renderer layer (src/components/school/visuals/). This lets the
 * Teaching Engine know what visuals exist for a concept BEFORE the LLM
 * generates text, replacing the title-keyword heuristic with a
 * deterministic concept-level match.
 *
 * Three tiers, checked in order (most specific wins):
 *   1. CONCEPT_VISUALS  — exact concept ID → visual(s)
 *   2. DOMAIN_VISUALS   — domain prefix (e.g. 'phys.mech') → visual(s)
 *   3. detectVisual()   — fallback to existing title-keyword matcher
 *
 * Pure module: no DB, no I/O. The registry is a static data structure
 * built from the intersection of the canonical KGs and the existing
 * renderer inventory.
 */

import { keepSentences } from '@/lib/text/rejoinSentences'
import type { VisualType } from '@/lib/school/visuals/visualTypes'
import type { SceneGeneratorKind } from './sceneGenerators/sceneRouter'
import { getKGNode } from '@/lib/curriculum/knowledgeGraph'

export interface VisualEntry {
  /** Primary visual (the one decideVisualFirst should prefer). */
  primary: VisualType
  /** All available visuals for this concept, primary first. */
  all: VisualType[]
  /** Parametric scene generator available (separate pipeline). */
  sceneGenerator?: SceneGeneratorKind
}

// ── Tier 1: exact concept ID → visual(s) ─────────────────────────────────────
// Only concepts with a dedicated renderer (not just a domain-level default).

const CONCEPT_VISUALS: Record<string, VisualEntry> = {
  // Physics — Mechanics
  'phys.mech.projectile-motion':      { primary: 'three_projectile_motion', all: ['three_projectile_motion', 'force_diagram'], sceneGenerator: 'projectile' },
  'phys.mech.circular-motion':        { primary: 'three_circular_motion', all: ['three_circular_motion', 'force_diagram'], sceneGenerator: 'circular' },
  'phys.mech.newtons-first-law':      { primary: 'three_newton_forces', all: ['three_newton_forces', 'force_diagram'] },
  // ADR 16 G3 pilot: the time-stepped F = ma simulation is served first (Tier 0);
  // the three_newton_forces card stays as the Tier 1 fallback. The ONLY concept bound to it.
  'phys.mech.newtons-second-law':     { primary: 'three_newton_forces', all: ['three_newton_forces', 'force_diagram'], sceneGenerator: 'newton_second_law' },
  'phys.mech.newtons-third-law':      { primary: 'three_newton_forces', all: ['three_newton_forces', 'force_diagram'] },
  // REPAIRED by the visual semantic moat sweep (round 4): the primary and the
  // secondary were the wrong way round. `three_newton_forces` (NewtonForces3D)
  // draws exactly two labelled force vectors, `Fg` and `N` — there is no
  // friction vector anywhere in it — while `force_diagram` (ForceDiagram) draws
  // a labelled Friction arrow explicitly. The concept was being served, under
  // the STRONG contract, a figure of "Friction Forces" containing no friction.
  // Both visuals were already listed here; only their ORDER was wrong, so this
  // is a binding fix at the source rather than a new asset or a suppression.
  'phys.mech.friction':               { primary: 'force_diagram', all: ['force_diagram', 'three_newton_forces'] },
  'phys.mech.momentum':               { primary: 'three_momentum_collision', all: ['three_momentum_collision', 'force_diagram'], sceneGenerator: 'collision' },
  // No sceneGenerator: a collision is not impulse. The concept's own force–time
  // area figure is CONCEPT_SCENES['phys.mech.impulse'] (2026-09-30).
  'phys.mech.impulse':                { primary: 'three_momentum_collision', all: ['three_momentum_collision', 'force_diagram'] },
  'phys.mech.torque':                 { primary: 'force_diagram', all: ['force_diagram'], sceneGenerator: 'torque_diagram' },
  // P2 fix: these two keys did not match any real KG concept ID ('phys.mech.
  // gravitation' vs the KG's 'phys.mech.universal-gravitation'; 'phys.mech.
  // satellite-motion' vs the KG's 'phys.mech.satellites') — the entries were
  // correctly authored (right visual, right scene generator) but silently
  // unreachable. Renamed to the real IDs so this already-existing content
  // finally serves the concepts it was written for.
  'phys.mech.universal-gravitation':  { primary: 'force_diagram', all: ['force_diagram'], sceneGenerator: 'gravitation_orbit' },
  'phys.mech.satellites':             { primary: 'force_diagram', all: ['force_diagram'], sceneGenerator: 'gravitation_orbit' },

  // ── DEAD DUPLICATE ROWS REMOVED (orphan census) ──────────────────────────
  // Seven keys named no concept in any KG AND named a generator that is
  // already reachable through a real concept, so each was dead code whose
  // deletion loses nothing:
  //   bio.cell.cell-division      cell_division is served via bio.cell.mitosis
  //                               and bio.cell.meiosis
  //   bio.mol.dna-structure       dna_structure via bio.mol.dna-replication
  //   math.geom.coordinate-geometry, math.geom.section-formula
  //                               coordinate_geometry_line via
  //                               math.geom.distance-formula
  //   math.geom.angle-sum         triangle via math.geom.triangle
  //   math.vec.vectors, math.vec.vector-operations
  //                               math.vec is not a KG domain at all; the
  //                               vector generator is reachable via its own
  //                               live keys
  // Removing a row is only legitimate when the content stays reachable — that
  // was checked per generator before deleting, not assumed from the name.

  // Physics — Mechanics (P2: eliminate broad domain-default dependence).
  // Audit of every phys.mech concept previously resolved ONLY through the
  // 'phys.mech' → force_diagram domain default (see DOMAIN_VISUALS below,
  // which no longer carries a 'phys.mech' entry at all — every concept that
  // legitimately needs force_diagram now has an explicit entry here, so the
  // over-broad default is removed rather than narrowed). Three outcomes per
  // concept, each cited:
  //   (a) force_diagram genuinely fits (force/equilibrium analysis) — kept.
  //   (b) an existing, different visual type fits better — remapped.
  //   (c) no existing visual fits (pure energy/fluids/advanced Lagrangian-
  //       Hamiltonian formalism) — deliberately left OUT of this map, so
  //       lookupConceptVisual returns null and the caller's existing
  //       fallback chain (detectVisual's keyword match, then honest text)
  //       runs instead of a wrong force_diagram substitution.

  // (a) Force/equilibrium analysis — force_diagram is correct.
  'phys.mech.force':                  { primary: 'force_diagram', all: ['force_diagram'] },
  'phys.mech.free-body-diagram':      { primary: 'force_diagram', all: ['force_diagram'] },
  'phys.mech.tension':                { primary: 'force_diagram', all: ['force_diagram'] },
  // 2026-10-12: its own interactive figure. The shared force-diagram CARD (level surface only) cannot show the lesson's
  // objectives — N = mg cos θ on a slope, N > mg under an extra push, N is not the weight's Third-Law partner —
  // so for this concept it agreed with the misconception the lesson exists to correct (EB MC-NORMAL-EQUALS-WEIGHT).
  'phys.mech.normal-force':           { primary: 'force_diagram', all: ['force_diagram'], sceneGenerator: 'normal_force' },
  'phys.mech.inclined-plane':         { primary: 'force_diagram', all: ['force_diagram'] },
  'phys.mech.equilibrium':            { primary: 'force_diagram', all: ['force_diagram'] },
  'phys.mech.conservative-forces':    { primary: 'force_diagram', all: ['force_diagram'] },
  'phys.mech.hookes-law':             { primary: 'force_diagram', all: ['force_diagram'] },
  // Rotational analog of force/dynamics — reuses the existing torque_diagram
  // scene generator (already authored for phys.mech.torque above).
  'phys.mech.rotational-dynamics':    { primary: 'force_diagram', all: ['force_diagram'], sceneGenerator: 'torque_diagram' },

  // (b) A different existing visual type is the better fit.
  // Work is force-times-displacement — best shown as an F–d graph (area
  // under the curve = work), not a static force diagram.
  //
  // AUTHORING REQUIRED, investigated and confirmed. The comment above states
  // the right figure and no generator on this platform draws it. Checked, not
  // assumed:
  //   · calculus_graph plots a function and marks critical points; it shades no
  //     area and labels axes f(x)/x, not F and d.
  //   · vectorProducts renders "Dot and cross products of the same two
  //     vectors" — it would put a CROSS product beside a work lesson, which is
  //     irrelevant to W = F·d and actively confusing.
  //   · kinematics_graphs labels its axes in m/s and m/s²; force_diagram draws
  //     forces with no displacement and no projection.
  // What work needs is either an F–d graph with the area shaded, or a
  // force-at-an-angle diagram labelling d and d·cos(theta). Neither exists, and
  // swapping one insufficient figure for another is not a repair, so the
  // demotion in scope.ts stands and this is recorded as authoring work.
  'phys.mech.work':                   { primary: 'coordinate_plane', all: ['coordinate_plane'] },
  // REMOVED (live P0, Lesson 39): 'phys.mech.angular-kinematics' ->
  // coordinate_plane. Reproduced against production — the tutor taught a
  // rotating bicycle wheel (θ, ω, α; "a point on a circle of radius r … arc
  // s = rθ") while the attached figure was a bare coordinate grid with a demo
  // point on it. The learner asked for a diagram of a wheel and was shown axes.
  //
  // The removed comment argued this was "exactly parallel to linear
  // kinematics-1d/2d above — same reasoning, same visual type". The reasoning
  // was right and the binding was not: kinematics-1d/2d carry
  // `sceneGenerator: 'kinematics_graphs'`, which is what DRAWS the curves;
  // this row copied the primary and not the generator, and `coordinate_plane`
  // with no generator is a blank canvas, not a graph.
  //
  // It is left UNMAPPED rather than repointed, because no authored visual on
  // this platform actually teaches angular kinematics, and every candidate is
  // worse than nothing:
  //   · kinematics_graphs labels its axes in m/s and m/s² — linear units for
  //     an angular concept. A figure with confident wrong labels is worse than
  //     no figure, because a learner believes labels.
  //   · three_circular_motion renders "Uniform Circular Motion: a_c = v²/r",
  //     which asserts α = 0 — contradicting the third of this lesson that is
  //     about angular acceleration.
  // Unmapped is this file's own documented treatment for exactly this case
  // (see the phys.therm block: "left unmapped rather than stretched onto axes
  // that don't represent them"), and phys.mech carries no domain default, so
  // the concept now falls through Tier 2 to Tier 3 or to an honest no-visual
  // response instead of inheriting a grid that represents nothing.
  // Rotational/rolling motion concepts pair naturally with the existing
  // circular-motion 3D visual rather than a static force diagram.
  'phys.mech.angular-momentum':       { primary: 'three_circular_motion', all: ['three_circular_motion'] },
  'phys.mech.conservation-of-angular-momentum': { primary: 'three_circular_motion', all: ['three_circular_motion'] },
  'phys.mech.rolling-motion':         { primary: 'three_circular_motion', all: ['three_circular_motion'] },
  // Momentum/collision concepts pair with the existing momentum-collision
  // visual already used by phys.mech.momentum/impulse above — collisions-
  // elastic/inelastic also correctly inherit the 'collision' scene
  // generator the orphaned 'phys.mech.collisions' key was clearly intended
  // for but could never reach (KG has no 'phys.mech.collisions' concept).
  // Conservation of momentum is the one concept in this family that the 3D card
  // could not teach: it draws unlabeled spheres and arrows, so nothing on screen
  // says the total is the same before and after — and its sphere sizes (the only
  // mass cue) implied masses for which the drawn velocities did NOT conserve
  // momentum. It now takes the 'collision' generator like its siblings: masses and
  // velocities are printed, the generator re-derives the total from the DRAWN vectors
  // (checkCollisionConsistency), and the learner can switch between an elastic and a
  // perfectly inelastic collision — the EB's own "individual speeds change, the sum
  // does not" example. The card stays the primary/fallback.
  'phys.mech.conservation-of-momentum': { primary: 'three_momentum_collision', all: ['three_momentum_collision'], sceneGenerator: 'collision' },
  'phys.mech.collisions-elastic':     { primary: 'three_momentum_collision', all: ['three_momentum_collision'], sceneGenerator: 'collision' },
  'phys.mech.collisions-inelastic':   { primary: 'three_momentum_collision', all: ['three_momentum_collision'], sceneGenerator: 'collision' },
  // Gravitation/orbital concepts pair with the same gravitation_orbit scene
  // as universal-gravitation/satellites above — one visual family for the
  // whole gravitation sub-area.
  'phys.mech.gravitational-field':    { primary: 'force_diagram', all: ['force_diagram'], sceneGenerator: 'gravitation_orbit' },
  'phys.mech.orbital-mechanics':      { primary: 'force_diagram', all: ['force_diagram'], sceneGenerator: 'gravitation_orbit' },
  // keplers-laws: sceneGenerator removed 2026-09-30 — the gravitation generator
  // draws a CIRCULAR orbit, contradicting Kepler's first law. Its own ellipse /
  // equal-areas figure is CONCEPT_SCENES['phys.mech.keplers-laws'].
  'phys.mech.keplers-laws':           { primary: 'force_diagram', all: ['force_diagram'] },
  // 'phys.mech.escape-velocity' was flagged 🔴 Incorrect Mapping by the new
  // visualCoverageValidator: "Escape Velocity" is fundamentally a kinematics/
  // energy-threshold quantity (a scalar speed), not a force-diagram or
  // orbit-shape concept — the P2 pass's own classification of it as
  // gravitation_orbit was already noted as "marginal" at the time. Removed
  // rather than kept on a stretched justification; falls through to Category
  // C (no visualization, honest fallback), consistent with "an incorrect
  // visualization is worse than showing no visualization."

  // (c) No existing visual type fits — deliberately NOT mapped here:
  //   Pure energy quantities/transformations (no force-diagram or graph
  //   convention already established in this registry): kinetic-energy,
  //   potential-energy, work-energy-theorem, conservation-of-energy, power,
  //   gravitational-potential.
  //   Mass-distribution/point concepts with no clear existing-type fit:
  //   moment-of-inertia, center-of-mass.
  //   Fluid mechanics (no pressure/fluid visual type exists in this
  //   registry): stress-strain, pressure-fluids, buoyancy, bernoulli,
  //   surface-tension, viscosity.
  //   Advanced Lagrangian/Hamiltonian formalism (no visual convention
  //   applies): generalized-coordinates, euler-lagrange-equation,
  //   cyclic-coordinates-conservation-laws, hamiltonian, hamiltons-
  //   equations, poisson-brackets, canonical-transformations, hamilton-
  //   jacobi-equation.
  //   These fall through to detectVisual()'s keyword fallback, then to an
  //   honest text/no-visual response — never a substituted force_diagram.

  // Physics — Vectors
  'phys.meas.scalars-vectors':        { primary: 'three_vector_visualization', all: ['three_vector_visualization'], sceneGenerator: 'vector' },
  'phys.meas.vector-addition':        { primary: 'three_vector_visualization', all: ['three_vector_visualization'], sceneGenerator: 'vector' },
  'phys.meas.vector-products':        { primary: 'three_vector_visualization', all: ['three_vector_visualization'] },

  // Physics — Optics
  // No sceneGenerator: ray_optics draws image formation, not the law. The concept's
  // own incident/normal/equal-angles figure is CONCEPT_SCENES['phys.opt.reflection'].
  'phys.opt.reflection':              { primary: 'force_diagram', all: ['force_diagram'] },
  // No sceneGenerator: the shared ray_optics kind draws a LENS. The concept's own
  // boundary/normal/angles figure is CONCEPT_SCENES['phys.opt.refraction'] (2026-09-30).
  'phys.opt.refraction':              { primary: 'force_diagram', all: ['force_diagram'] },
  'phys.opt.mirrors':                 { primary: 'force_diagram', all: ['force_diagram'], sceneGenerator: 'ray_optics' },
  'phys.opt.lenses':                  { primary: 'force_diagram', all: ['force_diagram'], sceneGenerator: 'ray_optics' },
  // Lens power: P = 1/f in dioptres, and P = P1 + P2 for thin lenses IN CONTACT — the two relationships the KG node,
  // the EB entry and the blueprint teach. It is NOT the single-lens `ray_optics` figure of phys.opt.lenses (that shows
  // neither); its own interactive generator moves the three powers and the gap between the lenses, and re-derives every
  // ray and printed number from them (lensPower.pure.ts). 2026-10-09 it was a static authored figure; 2026-10-12 it is this.
  'phys.opt.lens-power':              { primary: 'force_diagram', all: ['force_diagram'], sceneGenerator: 'lens_power' },
  // Young's Double-Slit Experiment IS the double_slit visual — exact title
  // match, and the visual's own description ("particles... build up a
  // wave-like interference pattern") is this experiment. Deliberately NOT
  // extended to 'diffraction' (single-slit has a different fringe pattern —
  // fewer/wider slits — showing a two-slit diagram for it would misstate the
  // apparatus) or 'wave-optics' (the general introduction, not this specific
  // experiment) — see the P0 audit note below on this file's own standard.
  'phys.opt.youngs-experiment':       { primary: 'double_slit', all: ['double_slit', 'three_double_slit'] },
  // P0 (Physics production-completeness audit): 'total-internal-reflection',
  // 'optical-instruments' (compound eye/microscope/telescope systems — the
  // ray_optics generator models exactly ONE lens/mirror, not a system),
  // 'dispersion' (prism wavelength-splitting, no image-formation formula),
  // 'nature-of-light', 'diffraction', 'single-slit', 'polarization' and
  // 'brewsters-law' have NO existing visual that genuinely fits — left
  // unmapped, an intentional Category-C decision (see the P2 audit comment
  // at DOMAIN_VISUALS below for why the 'phys.opt' blanket default that used
  // to catch all of these — showing a static force diagram for "Diffraction
  // of Light" — was removed rather than kept).

  // Physics — Electricity (circuits — a genuine visual family)
  'phys.em.electric-current':         { primary: 'circuit_diagram', all: ['circuit_diagram'], sceneGenerator: 'electric_circuit' },
  'phys.em.ohms-law':                 { primary: 'circuit_diagram', all: ['circuit_diagram'], sceneGenerator: 'electric_circuit' },
  'phys.em.dc-circuits':              { primary: 'circuit_diagram', all: ['circuit_diagram'], sceneGenerator: 'electric_circuit' },
  'phys.em.kirchhoffs-laws':          { primary: 'circuit_diagram', all: ['circuit_diagram'], sceneGenerator: 'electric_circuit' },
  // P0 audit: these 10 concepts previously reached circuit_diagram only via
  // the 'phys.em' blanket domain default — correctly, since they genuinely
  // ARE circuit topics (a battery/wire/resistor network is the right picture
  // for a Wheatstone bridge or an RC-charging curve's underlying circuit).
  // Promoted to exact entries so removing that default (below) does not lose
  // this legitimate coverage — only the field/magnetism concepts the same
  // default was WRONGLY covering.
  'phys.em.resistivity':              { primary: 'circuit_diagram', all: ['circuit_diagram'] },
  'phys.em.wheatstone-bridge':        { primary: 'circuit_diagram', all: ['circuit_diagram'] },
  'phys.em.potentiometer':            { primary: 'circuit_diagram', all: ['circuit_diagram'] },
  'phys.em.electrical-power':         { primary: 'circuit_diagram', all: ['circuit_diagram'] },
  'phys.em.emf':                      { primary: 'circuit_diagram', all: ['circuit_diagram'] },
  'phys.em.rc-circuits':              { primary: 'circuit_diagram', all: ['circuit_diagram'] },
  'phys.em.lc-circuits':              { primary: 'circuit_diagram', all: ['circuit_diagram'] },
  'phys.em.ac-basics':                { primary: 'circuit_diagram', all: ['circuit_diagram'] },
  'phys.em.self-inductance':          { primary: 'circuit_diagram', all: ['circuit_diagram'] },
  'phys.em.mutual-inductance':        { primary: 'circuit_diagram', all: ['circuit_diagram'] },
  // Coverage-driven KG extension (2026-10-03): new circuit concepts.
  'phys.em.cells-combination':        { primary: 'circuit_diagram', all: ['circuit_diagram'] },
  'phys.em.moving-coil-galvanometer': { primary: 'circuit_diagram', all: ['circuit_diagram'] },
  'phys.em.domestic-electricity':     { primary: 'circuit_diagram', all: ['circuit_diagram'] },
  'phys.em.lcr-circuits':             { primary: 'circuit_diagram', all: ['circuit_diagram'] },
  'phys.em.ac-power':                 { primary: 'circuit_diagram', all: ['circuit_diagram'] },
  // P0 audit: 21 phys.em concepts are electrostatics/magnetism, NOT circuits
  // — electric-charge, coulombs-law, electric-field, electric-dipole,
  // gauss-law, electric-potential, capacitance, dielectrics, energy-
  // capacitor, magnetic-field, magnetic-force, biot-savart, amperes-law,
  // solenoid, magnetic-materials, magnetic-dipole, magnetic-flux, faradays-
  // law, lenzs-law, maxwells-equations, electromagnetic-waves. Before this
  // fix ALL of them silently inherited circuit_diagram — a battery/wire/
  // bulb picture — via the domain default. No existing visual type models a
  // field-lines diagram, so 20 of these are correctly left unmapped rather
  // than stretched onto a circuit picture (see DOMAIN_VISUALS below).
  //
  // electric-dipole is the one exception (Physics Interactive Lesson
  // Upgrade, DeepSeek recommendation #1): a dedicated interactive scene
  // generator exists for it (electricDipole.pure.ts) — two charges, the
  // dipole moment p = qd, the field E, the forces on each charge and the
  // torque τ = pE sinθ, all re-derivable live as the learner moves q, d, E
  // or θ — so it earns a real binding rather than a circuit/field-lines
  // substitute.
  'phys.em.electric-dipole':          { primary: 'force_diagram', all: ['force_diagram'], sceneGenerator: 'electric_dipole' },

  // Physics — Kinematics (P0 fix: these are NOT force/dynamics concepts —
  // 'phys.mech.displacement' had no exact entry here, so it fell through to
  // the 'phys.mech' domain-prefix default below, which is force_diagram.
  // That default is correct for dynamics (force, tension, friction) but
  // wrong for pure-kinematics concepts (position/motion description, no
  // force analysis). Exact entries here win before the domain default is
  // ever reached (lookupConceptVisual checks Tier 1 before Tier 2), closing
  // the bug for every kinematics concept in one place rather than only the
  // one reported. number_line fits displacement/velocity/acceleration/
  // relative-motion (all fundamentally "position or its rate of change
  // along a line/path" at this level); kinematics-1d/2d already had a
  // correct sceneGenerator (kinematics_graphs, which renders position/
  // velocity/acceleration-vs-time GRAPHS) but a mismatched static primary
  // (force_diagram) — corrected to coordinate_plane, which is what those
  // graphs actually look like.
  'phys.mech.displacement':           { primary: 'number_line', all: ['number_line'] },
  'phys.mech.velocity':               { primary: 'number_line', all: ['number_line', 'coordinate_plane'] },
  'phys.mech.acceleration':           { primary: 'number_line', all: ['number_line', 'coordinate_plane'] },
  'phys.mech.relative-motion':        { primary: 'number_line', all: ['number_line'] },
  'phys.mech.kinematics-1d':          { primary: 'coordinate_plane', all: ['coordinate_plane'], sceneGenerator: 'kinematics_graphs' },
  'phys.mech.kinematics-2d':          { primary: 'coordinate_plane', all: ['coordinate_plane'], sceneGenerator: 'kinematics_graphs' },

  // Physics — Waves (P1 fix: pendulum and SHM belong to phys.wave.* in the KG,
  // not phys.mech.*; the prior orphan keys phys.mech.pendulum and
  // phys.mech.simple-harmonic-motion were silently unreachable at runtime).
  'phys.wave.pendulum':               { primary: 'three_pendulum_motion', all: ['three_pendulum_motion'], sceneGenerator: 'pendulum_period' },
  'phys.wave.shm':                    { primary: 'three_pendulum_motion', all: ['three_pendulum_motion'], sceneGenerator: 'pendulum' },
  'phys.wave.shm-energy':             { primary: 'three_pendulum_motion', all: ['three_pendulum_motion'], sceneGenerator: 'pendulum' },
  // P0 audit: the remaining 14 phys.wave concepts (wave-properties,
  // transverse/longitudinal-waves, wave-speed, superposition, interference,
  // standing-waves, sound-waves, sound-intensity, doppler-effect, beats,
  // spring-mass, damped/forced-oscillations) previously inherited
  // force_diagram from the domain default below — wrong for all of them (a
  // static force arrow does not depict a travelling wave, a Doppler shift, or
  // a resonance curve). No existing visual type genuinely fits any of these;
  // intentionally left unmapped (see DOMAIN_VISUALS below for the removal).

  // Physics — Quantum Mechanics (P0 audit: 0 of 19 phys.qm concepts had ANY
  // visual — not even a wrong one, since no domain default existed for
  // phys.qm. Meanwhile 14 dedicated quantum visual types (double_slit,
  // wave_function, potential_well, quantum_tunneling, bloch_sphere,
  // energy_level_diagram, quantum_circuit, stern_gerlach, entanglement_pair,
  // plus their three_* 3D counterparts) were fully built and wired into
  // VisualCard.tsx's render switch but referenced by NOTHING in this
  // registry — the single largest coverage gap on the platform, and the
  // cheapest to close: the content already exists. Only concepts with a
  // genuine visual match are mapped; the rest (operators, pauli-exclusion,
  // perturbation-theory, variational-method, wkb-approximation, identical-
  // particles, angular-momentum-addition, scattering-theory-born-
  // approximation, s-matrix-basics, density-matrix, uncertainty-principle,
  // harmonic-oscillator-qm) have no existing visual that depicts them
  // correctly and are left unmapped rather than stretched onto a
  // near-but-wrong asset — e.g. 'harmonic-oscillator-qm' is NOT mapped to
  // potential_well: that visual's own description is specifically "an
  // INFINITE SQUARE WELL", a different potential shape from the parabolic
  // harmonic-oscillator well, and showing the wrong potential shape would
  // misteach the concept rather than merely under-illustrate it.
  'phys.qm.wave-function':            { primary: 'wave_function', all: ['wave_function'] },
  // The equation's own canonical textbook figure IS its solution ψ(x) — the
  // same asset as wave-function above; teaching "what does solving this
  // equation produce" via the solution shape is standard, not a stretch.
  'phys.qm.schrodinger-equation':     { primary: 'wave_function', all: ['wave_function'] },
  // Exact title match: "Particle in an Infinite Square Well" IS the
  // potential_well visual's own description.
  'phys.qm.particle-in-box':          { primary: 'potential_well', all: ['potential_well'] },
  'phys.qm.hydrogen-atom-qm':         { primary: 'three_hydrogen_orbital', all: ['three_hydrogen_orbital'] },
  // The concept's own KG title is "Electron Spin and the Stern-Gerlach
  // Experiment" — naming the visual exactly.
  'phys.qm.spin':                     { primary: 'stern_gerlach', all: ['stern_gerlach', 'three_stern_gerlach'] },
  'phys.qm.quantum-tunneling':        { primary: 'quantum_tunneling', all: ['quantum_tunneling', 'three_quantum_tunneling'] },
  // Selection rules govern which atomic transitions are allowed — exactly
  // what energy_level_diagram depicts (absorption/emission producing a
  // spectral line).
  'phys.qm.selection-rules':          { primary: 'energy_level_diagram', all: ['energy_level_diagram'] },

  // Physics — Modern Physics (P0 audit: 0 of 21 previously mapped; the three
  // below reuse the quantum visuals just wired above rather than duplicate
  // logic. The rest — photoelectric-effect, photons, compton-effect,
  // de-broglie, x-rays, radioactivity family, nuclear-fission/fusion/models,
  // binding-energy, energy-bands, and the whole semiconductor sub-area
  // (semiconductor-classification through diode-rectification) — have no
  // existing visual that fits: three_atomic_structure depicts a STATIC atom
  // (nucleus + electron shells), not a decay/fission/fusion PROCESS, and
  // circuit_diagram is a battery-wire-bulb circuit, not a diode/band-diagram
  // schematic — both would misrepresent rather than merely under-illustrate.
  // Left unmapped.
  // The double-slit build-up of an interference pattern FROM PARTICLES is
  // literally the textbook demonstration of wave-particle duality (the
  // visual's own description: "particles passing through two slits build up
  // a wave-like interference pattern").
  'phys.mod.wave-particle-duality':   { primary: 'double_slit', all: ['double_slit', 'three_double_slit'] },
  // The Bohr model's entire content IS quantized energy levels with photon
  // emission/absorption on transitions — energy_level_diagram's exact
  // description.
  'phys.mod.bohr-model':              { primary: 'energy_level_diagram', all: ['energy_level_diagram'] },
  'phys.mod.atomic-spectra':          { primary: 'energy_level_diagram', all: ['energy_level_diagram'] },

  // Physics — Thermodynamics (P0 audit: 0 of 18 previously mapped, and no
  // thermodynamics-specific visual type exists on the platform. Three
  // concepts are literally "plot this on P-V axes" content, and
  // coordinate_plane is a genuinely generic, unlabeled axis grid (no
  // asserted curve shape — see the P0 caution below on phys.stat for why an
  // asserted-shape visual is NOT reused this freely), matching the same
  // generic-axes reuse already established for math.calc/math.stat's domain
  // defaults. The rest (temperature, zeroth-law, thermal-expansion, heat-
  // transfer, specific-heat, calorimetry, phase-transitions, kinetic-theory,
  // first-law, internal-energy, second-law, entropy, heat-engines,
  // refrigerators, third-law) are conceptual/qualitative at this level, not
  // literally a curve a student plots, and are left unmapped rather than
  // stretched onto axes that don't represent them.
  'phys.therm.ideal-gas-law':             { primary: 'coordinate_plane', all: ['coordinate_plane'] },
  'phys.therm.thermodynamic-processes':   { primary: 'coordinate_plane', all: ['coordinate_plane'] },
  'phys.therm.carnot-cycle':              { primary: 'coordinate_plane', all: ['coordinate_plane'] },

  // Physics — Statistical Mechanics (P0 audit: 0 of 15 previously mapped.
  // three_statistical_distribution exists (built for Data Science) but its
  // renderer draws a FIXED, hardcoded symmetric bell curve (verified by
  // reading StatisticalDistribution3D.tsx — not parametrized by content) —
  // so it is mapped ONLY to the one concept that is teaching the general
  // IDEA of "here is what a probability distribution looks like: axes, data,
  // a histogram, a curve, mean and spread", not asserting any specific named
  // distribution's actual shape. It is deliberately NOT mapped to maxwell-
  // boltzmann (a skewed, non-bell speed distribution), fermi-dirac or bose-
  // einstein (step-like/divergent occupation functions) — the fixed bell
  // shape would depict the WRONG curve for all three, which is the exact
  // failure mode this whole registry exists to prevent. The remaining 11
  // concepts (boltzmann-factor, partition-function, entropy-statistical,
  // free-energy, grand-canonical-ensemble, chemical-potential, fluctuations-
  // correlations, phase-transitions, ising-model, phase-transitions-
  // critical-phenomena, monte-carlo-basics) are formalism/abstract with no
  // fitting visual and are left unmapped.
  'phys.stat.probability-basics':         { primary: 'three_statistical_distribution', all: ['three_statistical_distribution'] },

  // Physics — Particle Physics, Relativity, Astrophysics: INTENTIONAL ZERO
  // COVERAGE (P0 audit). Verified against src/lib/school/visuals/
  // visualTypes.ts: no particle-collision/detector, spacetime-curvature/
  // Minkowski-diagram, or stellar-structure/cosmology visual type exists
  // anywhere on the platform — this is a genuine missing-content gap
  // (Category B), not an oversight in this registry. Documented here rather
  // than left silent, per this file's "exact, domain-appropriate, or
  // intentional no-visual decision" standard: phys.particle (16 concepts),
  // phys.rel (8 concepts), phys.astro (6 concepts) correctly fall through to
  // detectVisual()'s keyword match or an honest no-visual response. Building
  // new renderer components for these is future content work, not a
  // registry-data fix.

  // Chemistry — Atomic structure
  // NOTE (corrected): these 5 keys previously used a stale chem.found.* /
  // chem.bond.* draft-KG naming that does not match the frozen 186-concept
  // canonical KG (docs/chemistry/kg/graph.json). Renamed to the real
  // concept IDs; visual assignments (three_* asset + sceneGenerator)
  // unchanged, since they were already thematically correct — only the
  // key was wrong, so these entries never fired for a real lesson before.
  'chem.atomic.atomic-theory':        { primary: 'three_atomic_structure', all: ['three_atomic_structure'] },
  'chem.atomic.subatomic-particles':  { primary: 'three_atomic_structure', all: ['three_atomic_structure', 'three_electron_shells'] },
  'chem.atomic.electronic-config':    { primary: 'three_electron_shells', all: ['three_electron_shells', 'three_atomic_structure'], sceneGenerator: 'electron_shells' },
  'chem.period.modern-periodic-law':  { primary: 'three_electron_shells', all: ['three_electron_shells'], sceneGenerator: 'periodic_trends' },
  'chem.period.periodic-properties':  { primary: 'three_electron_shells', all: ['three_electron_shells'], sceneGenerator: 'periodic_trends' },

  // Chemistry — Bonding
  // NOTE (corrected): 'chem.bond.ionic-bond'/'covalent-bond'/'metallic-bond'
  // renamed to their real KG suffix ('-bonding'). 'chem.bond.molecular-
  // geometry' removed as a duplicate — no such concept exists separately
  // from 'chem.bond.vsepr' in the canonical KG (VSEPR IS the molecular-
  // geometry concept), so this was an invented key mapping to the exact
  // same visual as the entry below it. 'chem.bond.crystal-structures'
  // renamed to its real KG id, which lives in the chem.solid domain, not
  // chem.bond.
  'chem.bond.ionic-bonding':          { primary: 'three_bond_formation', all: ['three_bond_formation'] },
  'chem.bond.covalent-bonding':       { primary: 'three_bond_formation', all: ['three_bond_formation', 'three_molecular_shapes'] },
  'chem.bond.metallic-bonding':       { primary: 'three_bond_formation', all: ['three_bond_formation', 'three_crystal_lattice'] },
  'chem.bond.vsepr':                  { primary: 'three_molecular_shapes', all: ['three_molecular_shapes'], sceneGenerator: 'molecule' },
  // REPAIRED by the visual semantic moat sweep (round 5), same shape as the
  // phys.mech.friction fix in round 4. Both of these had NO exact row, so they
  // inherited the chem.bond DOMAIN rule and were served its primary,
  // `three_bond_formation` — BondFormation3D, whose entire content is two
  // spheres, one "shared pair" label and one "Stable molecule AB".
  //
  // The domain rule's own `all` list names `three_molecular_shapes` second,
  // and that card (MolecularShapes3D) draws a tetrahedral molecule with
  // "109.5° tetrahedral angles" labelled. A domain rule cannot pick per
  // concept, so the better visual was listed and unreachable — the structural
  // version of the friction defect.
  //
  // Hybridization IS the geometry of the hybrid orbital set, and a bond ANGLE
  // is one of the three bond parameters, so both are strictly better served by
  // the shapes card. Both stay DEMOTED in scope.ts: the card shows only the
  // sp3/tetrahedral case, and it shows neither bond length nor bond enthalpy,
  // so the picture improves while the claim does not.
  'chem.bond.hybridization':          { primary: 'three_molecular_shapes', all: ['three_molecular_shapes', 'three_bond_formation'] },
  'chem.bond.bond-parameters':        { primary: 'three_molecular_shapes', all: ['three_molecular_shapes', 'three_bond_formation'] },
  'chem.solid.crystal-systems':       { primary: 'three_crystal_lattice', all: ['three_crystal_lattice'], sceneGenerator: 'lattice' },

  // Chemistry — States of matter
  'chem.found.states-of-matter':      { primary: 'three_crystal_lattice', all: ['three_crystal_lattice'] },

  // Biology — Genetics
  // REPAIRED (orphan census): these three keys named no concept in any KG, and
  // punnett_square was reachable through NONE of them — the generator renders
  // "Punnett Square: AA x Aa" and no learner could ever see it. All three are
  // aspects of ONE real concept, bio.gen.mendelian-genetics "Mendelian
  // Genetics", which had NO visual at all. A Punnett square is the canonical
  // figure for Mendelian crosses, so this attaches an authored figure to a
  // concept that had none and replaces nothing.
  'bio.gen.mendelian-genetics':       { primary: 'food_chain', all: ['food_chain'], sceneGenerator: 'punnett_square' },

  // Biology — Cell biology
  'bio.cell.mitosis':                 { primary: 'food_chain', all: ['food_chain'], sceneGenerator: 'cell_division' },
  'bio.cell.meiosis':                 { primary: 'food_chain', all: ['food_chain'], sceneGenerator: 'cell_division' },

  // Biology — Molecular biology
  'bio.mol.dna-replication':          { primary: 'food_chain', all: ['food_chain'], sceneGenerator: 'dna_structure' },

  // Biology — Ecology
  // REPAIRED (orphan census): ecological_pyramid was reachable through no real
  // concept. It renders "Ecological Pyramid: producers -> ..." — trophic levels
  // and the energy passing between them, which is exactly what
  // bio.eco.ecosystem-structure-function is about. That concept previously got
  // only the bio domain default (a generic food_chain card, auto-demoted by
  // provenance), so this replaces a generic card with an authored,
  // concept-specific scene. No other bio.eco concept fits the pyramid better:
  // nutrient-cycling, community-ecology and biodiversity are separate concepts.
  'bio.eco.ecosystem-structure-function': { primary: 'food_chain', all: ['food_chain'], sceneGenerator: 'ecological_pyramid' },
  'bio.eco.ecosystems':               { primary: 'food_chain', all: ['food_chain'] },
  'bio.eco.water-cycle':              { primary: 'water_cycle', all: ['water_cycle'] },

  // Mathematics — Coordinate geometry
  'math.geom.distance-formula':       { primary: 'coordinate_plane', all: ['coordinate_plane'], sceneGenerator: 'coordinate_geometry_line' },
  'math.geom.straight-lines':         { primary: 'coordinate_plane', all: ['coordinate_plane'] },

  // Mathematics — Geometry
  'math.geom.triangle':              { primary: 'geometry_shape', all: ['geometry_shape', 'three_geometric_solids'], sceneGenerator: 'triangle' },
  'math.geom.congruence':             { primary: 'geometry_shape', all: ['geometry_shape'] },
  'math.geom.similarity':             { primary: 'geometry_shape', all: ['geometry_shape'] },
  'math.geom.circle':                { primary: 'geometry_shape', all: ['geometry_shape'] },
  'math.geom.quadrilateral':         { primary: 'geometry_shape', all: ['geometry_shape'] },
  'math.geom.polygon':               { primary: 'geometry_shape', all: ['geometry_shape'] },
  'math.geom.area-perimeter':         { primary: 'geometry_shape', all: ['geometry_shape'] },
  'math.geom.surface-area-volume':    { primary: 'three_geometric_solids', all: ['three_geometric_solids', 'geometry_shape'] },
  // MATH-010 (2026-10-06): Surface Area, Volume and Three-Dimensional Solids
  // reached the flat Geometry Shapes card through the 'math.geom' default.
  // The solids card draws a cube, a sphere, a cylinder and a cone.
  'math.geom.surface-area':           { primary: 'three_geometric_solids', all: ['three_geometric_solids'] },
  'math.geom.volume':                 { primary: 'three_geometric_solids', all: ['three_geometric_solids'] },
  'math.geom.solid-3d':               { primary: 'three_geometric_solids', all: ['three_geometric_solids'] },
  'math.geom.3d-geometry':            { primary: 'three_geometric_solids', all: ['three_geometric_solids'] },
  'math.geom.transformations':        { primary: 'three_transformations', all: ['three_transformations', 'geometry_shape'] },
  'math.geom.heights-distances':      { primary: 'geometry_shape', all: ['geometry_shape'], sceneGenerator: 'heights_and_distances' },

  // Mathematics — Number system
  'math.arith.fractions':             { primary: 'fraction_bar', all: ['fraction_bar', 'number_line'] },
  'math.arith.decimals':              { primary: 'number_line', all: ['number_line', 'fraction_bar'] },
  'math.arith.percentages':           { primary: 'percentage_grid', all: ['percentage_grid', 'fraction_bar'] },
  // REPOINTED (P1 audit): these three keys named no concept in the KG, so they
  // were unreachable — the same silent-orphan defect this file already fixed
  // for phys.mech.pendulum and phys.mech.gravitation. The real ids live under
  // math.found, and all three resolved to NO figure at all before this change,
  // so the repair gives a figure to three concepts that had none rather than
  // replacing anything.
  //
  // Verified before repointing, because a rename that lands on a worse figure
  // is not a repair: NumberLine.tsx is hardcoded -5..5 with integer ticks and
  // integer labels. That IS a faithful figure of the integers. It is NOT a
  // faithful figure of the rationals or the reals — nothing is ever drawn
  // between the ticks — so those two are demoted in scope.ts rather than
  // allowed to claim they depict the concept. The picture still renders.
  //
  // NOT repointed, deliberately: 'math.trig.trigonometric-identities' is also
  // an orphan whose real id is 'math.trig.trig-identities', but that concept
  // ALREADY resolves to geometry_shape through a domain default. Repointing it
  // would replace a real figure with a bare coordinate plane — a downgrade —
  // so it stays on the reported backlog instead.
  'math.found.integers':              { primary: 'number_line', all: ['number_line'] },
  'math.found.rational-numbers':      { primary: 'number_line', all: ['number_line', 'fraction_bar'] },
  'math.found.real-numbers':          { primary: 'number_line', all: ['number_line'] },
  'math.arith.number-line':           { primary: 'number_line', all: ['number_line'] },

  // Mathematics — Algebra (graphing)
  'math.alg.linear-equations':        { primary: 'coordinate_plane', all: ['coordinate_plane'] },
  'math.alg.quadratic-equation':     { primary: 'coordinate_plane', all: ['coordinate_plane'] },
  'math.alg.polynomial':             { primary: 'coordinate_plane', all: ['coordinate_plane'] },
  'math.alg.linear-inequalities':     { primary: 'coordinate_plane', all: ['coordinate_plane', 'number_line'] },

  // Mathematics — Statistics
  // REPAIRED (orphan census): the domain is 'math.stats', not 'math.stat' — a
  // domain-prefix typo, the same class this file already fixed for physics. All
  // three keys were unreachable and statistics_bar_chart was reachable through
  // none of them.
  //
  // The generator renders "Frequency Distribution: <title>", i.e. a real
  // frequency-distribution bar chart. Wired to math.stats.data-visualization
  // "Data Visualization", which a frequency-distribution chart genuinely IS,
  // and which previously received only the domain default (a bare
  // coordinate_plane). math.stats.measures-of-center was considered and
  // REJECTED: a frequency distribution does not draw the mean, median or mode,
  // so it cannot claim to depict them.
  'math.stats.data-visualization':    { primary: 'coordinate_plane', all: ['coordinate_plane'], sceneGenerator: 'statistics_bar_chart' },
  'math.stat.probability':            { primary: 'number_line', all: ['number_line'] },

  // Mathematics — Vectors

  // Mathematics — Calculus
  // REPAIRED (orphan census): calculus_graph was reachable through no real
  // concept. It renders "<function> on [a, b] - N critical points", which is
  // precisely math.calc.critical-points "Critical Points" — a concept that
  // previously received only the domain default (a bare coordinate_plane).
  // The three removed keys (differentiation, applications-derivative,
  // maxima-minima) name no KG concept; the KG splits differentiation into
  // derivative-rules, implicit- and logarithmic-differentiation, none of which
  // is what this generator draws.
  'math.calc.critical-points':        { primary: 'coordinate_plane', all: ['coordinate_plane'], sceneGenerator: 'calculus_graph' },
  'math.calc.integration':            { primary: 'coordinate_plane', all: ['coordinate_plane'] },

  // Mathematics — Trigonometry
  'math.trig.trigonometric-ratios':   { primary: 'geometry_shape', all: ['geometry_shape'] },
  'math.trig.trigonometric-identities':{ primary: 'coordinate_plane', all: ['coordinate_plane', 'geometry_shape'] },

  // Computer Science
  'cs.found.computer-organisation':   { primary: 'three_computer_architecture', all: ['three_computer_architecture'] },
  'cs.found.memory-storage':          { primary: 'three_memory_storage', all: ['three_memory_storage'] },
  'cs.found.number-systems':          { primary: 'three_data_structure', all: ['three_data_structure'] },
  'cs.found.boolean-logic':           { primary: 'three_data_structure', all: ['three_data_structure'], sceneGenerator: 'logic_gate' },
  'cs.ds.arrays':                     { primary: 'three_data_structure', all: ['three_data_structure'] },
  'cs.ds.linked-lists':               { primary: 'three_data_structure', all: ['three_data_structure'] },
  'cs.ds.stacks-queues':              { primary: 'three_data_structure', all: ['three_data_structure'] },
  'cs.algo.sorting':                  { primary: 'three_algorithm_visualization', all: ['three_algorithm_visualization'] },
  'cs.algo.searching':                { primary: 'three_algorithm_visualization', all: ['three_algorithm_visualization'] },
  'cs.net.networking-basics':         { primary: 'three_network_packet_flow', all: ['three_network_packet_flow'] },
  // REPAIRED (orphan census): er_diagram was reachable through no real concept.
  // It renders "ER Diagram: <entities>", which is exactly
  // cs.db.er-modeling "Entity-Relationship Modeling" — a concept that had NO
  // visual at all. cs.db.relational-model was considered and rejected: the
  // relational model is tables and keys, not an ER diagram.
  'cs.db.er-modeling':                { primary: 'three_data_structure', all: ['three_data_structure'], sceneGenerator: 'er_diagram' },
}

// ── Tier 2: domain prefix → default visual ───────────────────────────────────
// Checked only when Tier 1 has no exact match. Prefix is matched greedily
// (longest match wins).

interface DomainRule {
  prefix: string
  entry: VisualEntry
}

function domainRule(prefix: string, primary: VisualType, all: VisualType[]): DomainRule {
  return { prefix, entry: { primary, all } }
}

const DOMAIN_VISUALS: DomainRule[] = [
  // Physics domains
  // P2 fix: 'phys.mech' USED TO default to force_diagram for every concept
  // in this domain — correct for dynamics, wrong for the kinematics,
  // energy, fluids, and advanced-formalism concepts also living here (the
  // P0 fix for phys.mech.displacement and this P2 audit's classification
  // of all 45 previously-domain-default-only concepts). That default is
  // now REMOVED, not narrowed: every phys.mech concept for which
  // force_diagram (or another existing visual) is genuinely correct now
  // has an explicit CONCEPT_VISUALS entry above, so the domain default is
  // no longer needed for anything legitimate. Concepts with no suitable
  // existing visual (Bucket C in the CONCEPT_VISUALS comment above) now
  // correctly fall through Tier 2 (a miss) to Tier 3 (detectVisual's
  // keyword match) or an honest no-visual response, instead of silently
  // inheriting an unrelated force diagram. The lookup ALGORITHM (three
  // tiers, checked in this order) is unchanged — only this one row of
  // domain-default DATA was removed.
  //
  // REMOVED (P0 physics production-completeness audit): domainRule(
  // 'phys.em', 'circuit_diagram', ...), domainRule('phys.opt',
  // 'force_diagram', ...), domainRule('phys.wave', 'force_diagram', ...),
  // domainRule('phys.meas', 'three_vector_visualization', ...).
  //
  // Same defect class as the chem.found removal below, found by directly
  // computing what these four defaults actually caught: 61 concepts across
  // the four domains were reaching a visual ONLY through these blanket
  // rules, and the large majority of them were WRONG —
  //   phys.em    circuit_diagram for 21 field/magnetism concepts
  //              (Gauss's Law, Magnetic Field and Field Lines, ...)
  //   phys.opt   force_diagram for 9 non-ray-optics concepts
  //              (Diffraction of Light, Young's Double-Slit Experiment, ...)
  //   phys.wave  force_diagram for 14 wave/oscillation concepts
  //              (Doppler Effect, Standing Waves, Beats, ...)
  //   phys.meas  three_vector_visualization for 5 non-vector concepts
  //              (SI Units and Measurement, Significant Figures, ...)
  // Each domain is visually heterogeneous, not uniform (exactly the
  // chem.found pattern: a handful of concepts genuinely fit the domain's
  // "obvious" visual, the rest do not). Every concept in these four domains
  // for which an existing visual genuinely fits now has an explicit
  // CONCEPT_VISUALS entry above (10 promoted for phys.em's real circuit
  // subset, 2 added for phys.opt, plus the pre-existing exact entries for
  // all four); everything else correctly falls through to Tier 3
  // (detectVisual's keyword match) or an honest no-visual response instead
  // of a wrong domain-wide substitution.

  // Chemistry domains
  domainRule('chem.bond',   'three_bond_formation', ['three_bond_formation', 'three_molecular_shapes']),
  //
  // REMOVED 2026-08-02 (production): domainRule('chem.found',
  // 'three_atomic_structure', ...).
  //
  // A domain rule asserts "every concept under this prefix is well
  // represented by this visual". That is true for chem.bond / chem.atomic /
  // chem.period / chem.solid, which are visually uniform. It is FALSE for
  // chem.found, which is the foundations domain and is deliberately
  // heterogeneous — 8 concepts, of which exactly ONE is about atoms:
  //
  //   chem.found.matter               Nature of Matter
  //   chem.found.states-of-matter     States of Matter          <- exact entry
  //   chem.found.pure-substances      Pure Substances and Mixtures
  //   chem.found.measurement          Physical Quantities and SI Units
  //   chem.found.significant-figures  Significant Figures and Error Analysis
  //   chem.found.mole-concept         Mole Concept and Avogadro's Number
  //   chem.found.stoichiometry        Stoichiometry
  //   chem.found.concentration        Concentration Units
  //
  // Only states-of-matter has an exact entry, so the other SEVEN fell through
  // to Tier 2 and were all rendered with the generic 3D atom model. Observed
  // in production on Mole Concept, Mixtures, Pure Substances and Dissolving.
  //
  // This is the rule the block below already states for the other 22
  // chemistry domains — "left unmapped rather than assigning a poorly-fitting
  // default" — applied to the one domain that violated it. Unmapped concepts
  // fall through to detectVisual()'s title keyword match, which returns null
  // when nothing genuinely fits, so no visual is claimed rather than a wrong
  // one being shown.
  //
  // Added: chem.atomic/chem.period/chem.solid previously had no domain
  // default at all (25 of chemistry's 27 KG domains had neither an exact
  // entry nor a fallback). These three reuse already-built chemistry
  // visual assets that are a genuine thematic fit for the whole domain,
  // matching the established pattern (e.g. math.calc -> coordinate_plane
  // above). Chemistry Visual Coverage programme (2026-09) closed
  // chem.thermo/chem.coord/chem.elect specifically: 20 of their 25
  // concepts now have a genuinely appropriate figure via new concept-owned
  // CONCEPT_SCENES entries in conceptSceneParams.ts (an electrochemical-
  // cell generator, an energy-cycle generator, an extended coordination-
  // geometry generator, and reuse of the existing statistics_bar_chart
  // generator) — no domain-wide default was added HERE because each
  // concept needed its own instance, not one shared card. The remaining 5
  // (chem.elect.conductance, chem.elect.corrosion, chem.thermo.entropy,
  // chem.thermo.gibbs, chem.thermo.third-law) are deliberately still
  // unmapped: each needs a genuinely different visual archetype (a
  // dual-curve concentration plot, a qualitative disorder diagram, a
  // spontaneity decision chart, a discontinuous entropy-vs-temperature
  // curve) that would be invented rather than reused — left unmapped
  // rather than assigning a poorly-fitting one. The other remaining
  // chemistry domains (chem.equil, chem.org, chem.carb, etc.) still have
  // no existing chemistry-specific visual asset that fits them without
  // inventing a new one — left unmapped for the same reason; see the
  // runtime audit report for this as a flagged content/architecture gap,
  // not a renamed bug.
  domainRule('chem.atomic', 'three_atomic_structure', ['three_atomic_structure', 'three_electron_shells']),
  domainRule('chem.period', 'three_electron_shells', ['three_electron_shells']),
  domainRule('chem.solid',  'three_crystal_lattice', ['three_crystal_lattice']),

  // Biology domains
  domainRule('bio.eco',    'food_chain', ['food_chain', 'water_cycle']),
  domainRule('bio.cell',   'food_chain', ['food_chain']),

  // Mathematics domains
  domainRule('math.geom',  'geometry_shape', ['geometry_shape']),
  domainRule('math.arith', 'number_line', ['number_line']),
  domainRule('math.alg',   'coordinate_plane', ['coordinate_plane']),
  domainRule('math.stat',  'coordinate_plane', ['coordinate_plane']),
  domainRule('math.calc',  'coordinate_plane', ['coordinate_plane']),
  domainRule('math.trig',  'geometry_shape', ['geometry_shape', 'coordinate_plane']),
  domainRule('math.vec',   'three_vector_visualization', ['three_vector_visualization']),

  // Computer Science domains
  domainRule('cs.ds',      'three_data_structure', ['three_data_structure']),
  domainRule('cs.algo',    'three_algorithm_visualization', ['three_algorithm_visualization']),
  domainRule('cs.net',     'three_network_packet_flow', ['three_network_packet_flow']),
  domainRule('cs.found',   'three_computer_architecture', ['three_computer_architecture']),
].sort((a, b) => b.prefix.length - a.prefix.length)

/**
 * Look up visual(s) for a canonical KG concept ID.
 * Returns null when no visual is registered (the caller should fall back
 * to detectVisual's title-keyword match).
 */
export function lookupConceptVisual(conceptId: string | null): VisualEntry | null {
  return lookupConceptVisualBinding(conceptId)?.entry ?? null
}

/**
 * The same lookup, plus WHO the binding actually names (M2).
 *
 * `lookupConceptVisual` answers "which visual?" and throws away the one fact
 * the identity boundary needs: whether a human named THIS concept, or named a
 * prefix that this concept happens to fall under.
 *
 *   tier 'exact'  — CONCEPT_VISUALS has a row keyed by this exact concept id.
 *                   `scope === conceptId`; the identity is DECLARED.
 *   tier 'domain' — a DOMAIN_VISUALS rule matched by prefix. `scope` is that
 *                   PREFIX ('math.arith'), not the concept. The concept-level
 *                   identity is therefore DERIVED by widening, and is recorded
 *                   as such rather than presented as a curated binding.
 *
 * Additive: DOMAIN_VISUALS and its 394 entries are untouched, and
 * lookupConceptVisual's behaviour is byte-for-byte what it was.
 */
/**
 * WHICH DOMAINS EACH DOMAIN-DEFAULT CARD FAITHFULLY ILLUSTRATES.
 *
 * A domain-prefix rule hands one stock card to every concept under the prefix
 * that has nothing better, so the card must at least depict the DOMAIN. That
 * was never checked: 'bio.cell' -> food_chain put an ecology diagram under
 * cell biology, and every one of the 24 bio.cell concepts that reached it had
 * to be retired or individually overridden (retired.ts, 1f829c0) — while the
 * rule itself stayed live for the next bio.cell concept to fall into.
 *
 * The declaration sits with the CARD (what it depicts), not with the rule, so
 * it is made once per card and a new rule is judged against it rather than
 * against a reviewer's memory. A rule whose card does not declare its prefix
 * is REFUSED by lookupConceptVisualBinding — the concept gets NO FIGURE,
 * which is safer than the wrong one — and `visualDomainFallbackSafety.test.ts`
 * names every refused rule so it cannot go unnoticed. Rules are left in
 * DOMAIN_VISUALS (reviewable, reversible); only their serving is gated.
 */
export const DOMAIN_CARD_HOME: Readonly<Partial<Record<VisualType, readonly string[]>>> = {
  three_bond_formation:          ['chem.bond'],
  three_molecular_shapes:        ['chem.bond'],
  three_atomic_structure:        ['chem.atomic'],
  three_electron_shells:         ['chem.atomic', 'chem.period'],
  three_crystal_lattice:         ['chem.solid'],
  food_chain:                    ['bio.eco'],
  water_cycle:                   ['bio.eco'],
  geometry_shape:                ['math.geom', 'math.trig'],
  number_line:                   ['math.arith'],
  coordinate_plane:              ['math.alg', 'math.stat', 'math.calc', 'math.trig'],
  three_vector_visualization:    ['math.vec'],
  three_data_structure:          ['cs.ds'],
  three_algorithm_visualization: ['cs.algo'],
  three_network_packet_flow:     ['cs.net'],
  three_computer_architecture:   ['cs.found'],
}

/**
 * A FIXED CARD MAY STAND FOR A DOMAIN ONLY WHERE IT SHOWS THE CONCEPT.
 *
 * Mathematics real-learner run (2026-10-06, MATH-010/011/012/025): the three
 * mathematics stock cards are fixed drawings — Coordinate Plane is an empty
 * grid with one point at (2, 3); Geometry Shapes is a triangle, a rectangle and
 * a circle; Number Line runs -5..5 with a dot at 0 — and the domain rules
 * handed them to 281 concepts they do not depict: Surface Area, Volume and
 * Platonic Solids got three flat shapes; Hypothesis Testing, Linear Equation in
 * One Variable and Linear Regression got the empty grid (the tutor then
 * described "a cloud of dots" and "the bell curve" that were not there);
 * column addition and Cauchy sequences got -5..5. A domain-default stock card
 * now serves only a concept whose own KG title is something the card draws;
 * every other concept gets NO FIGURE, which is safer than the wrong one (the
 * rule DOMAIN_CARD_HOME already applies to whole domains). Exact bindings
 * (CONCEPT_VISUALS) are untouched.
 */
const STOCK_CARD_SUBJECT: Readonly<Partial<Record<VisualType, { draws: RegExp; never?: RegExp }>>> = {
  coordinate_plane: { draws: /\b(?:coordinate|cartesian|plot|plotting|ordered pairs?|quadrants?|distance formula|midpoint)\b/i },
  geometry_shape: {
    draws: /\b(?:triangles?|rectangles?|squares?|circles?|polygons?|quadrilaterals?|angles?|perimeter|shapes?|congruen\w*|similar)\b/i,
    never: /\b(?:formulas?|identit\w*|equation|surface|volume|solids?|three-dimensional|3d|polyhedr\w*|theorems)\b/i,
  },
  number_line: { draws: /\b(?:number line|integers?|negative|absolute value|ordering|compar\w*|opposites?)\b/i },
  // Live 2026-10-19 (cs.net.cloud-computing): the cs.net domain card is a packet travelling a router path; Cloud Computing (IaaS / PaaS /
  // SaaS) got it, and the tutor described it as if it fit. It serves only the networking concepts it draws.
  three_network_packet_flow: { draws: /\b(?:network\w*|packets?|routing|routers?|tcp|udp|ip|dns|dhcp|osi|wireless|mobile|protocols?)\b/i },
}

export function genericCardDepictsConcept(conceptId: string, card: VisualType): boolean {
  if (!conceptId.startsWith('math.') && card !== 'three_network_packet_flow') return true
  const rule = STOCK_CARD_SUBJECT[card]
  if (!rule) return true
  const title = getKGNode(conceptId)?.title ?? ''
  // An id the KG does not know reaches no learner; nothing to judge it by.
  if (!title) return true
  return rule.draws.test(title) && !(rule.never?.test(title) ?? false)
}

/** Does this domain rule's card illustrate the domain it is bound to? */
export function domainRuleIsFaithful(rule: { prefix: string; primary: VisualType }): boolean {
  return (DOMAIN_CARD_HOME[rule.primary] ?? []).includes(rule.prefix)
}

/** Every domain rule, with whether it may serve. For tests and audits. */
export function listDomainRules(): Array<{ prefix: string; primary: VisualType; faithful: boolean }> {
  return DOMAIN_VISUALS.map((r) => ({
    prefix: r.prefix, primary: r.entry.primary,
    faithful: domainRuleIsFaithful({ prefix: r.prefix, primary: r.entry.primary }),
  }))
}

export function lookupConceptVisualBinding(
  conceptId: string | null,
): { entry: VisualEntry; scope: string; tier: 'exact' | 'domain' } | null {
  if (!conceptId) return null

  // Tier 1: exact match
  const exact = CONCEPT_VISUALS[conceptId]
  if (exact) return { entry: exact, scope: conceptId, tier: 'exact' }

  // Tier 2: domain prefix (longest match first)
  for (const rule of DOMAIN_VISUALS) {
    if (!conceptId.startsWith(rule.prefix)) continue
    // The first matching rule decides, as before — but an unfaithful rule
    // decides NO FIGURE rather than falling through to a broader one.
    if (!domainRuleIsFaithful({ prefix: rule.prefix, primary: rule.entry.primary })) return null
    if (!genericCardDepictsConcept(conceptId, rule.entry.primary)) return null
    return { entry: rule.entry, scope: rule.prefix, tier: 'domain' }
  }

  return null
}

/**
 * Get just the primary VisualType for a concept — the value the Teaching
 * Engine's turn directive needs. Returns null for unknown concepts.
 */
export function getConceptVisualType(conceptId: string | null): VisualType | null {
  return lookupConceptVisual(conceptId)?.primary ?? null
}

/**
 * Get the scene generator kind available for a concept (if any).
 * This is separate from the visual type — scene generators run the
 * parametric 3D pipeline (extract→build→validate), while visual types
 * are rendered by the existing component layer.
 */
export function getConceptSceneGenerator(conceptId: string | null): SceneGeneratorKind | null {
  if (!conceptId) return null
  return CONCEPT_VISUALS[conceptId]?.sceneGenerator ?? null
}

// ── Server-authoritative render decision (Phase 2) ────────────────────────────
//
// The registry/detectVisual match only tells the LLM's system prompt what
// visual IS AVAILABLE — the LLM was still free to describe it in prose
// instead of emitting the VISUAL:<type> tag. This mirrors the exact shape
// of the pre-mastery-gate bug (an advisory instruction the model could
// silently ignore). For an EXPLICIT learner diagram/visualize request, the
// render must not depend on LLM compliance — pure decision logic below,
// unit-testable independent of route.ts's IO.

/**
 * True when a visual request must be force-attached to the response
 * server-side, regardless of whether the LLM's own VISUAL:<type> tag
 * fired. Only for explicit learner requests ('diagram') with a known
 * available visual — never overrides a phase-driven visual-first
 * suggestion (those stay advisory, since the learner didn't ask).
 */
export function shouldForceVisualRender(
  learnerRequest: 'diagram' | 'real_life_example' | 'explain_differently' | null,
  availableVisual: VisualType | null,
): boolean {
  return learnerRequest === 'diagram' && availableVisual !== null
}

// P0 (UI/UX sprint): "Tutor Max says a visual is coming, nothing renders."
// Root cause — force-render previously fired only for an explicit STUDENT
// request ('diagram') or 3+ remediation attempts; it never looked at what
// the ASSISTANT's own turn actually said. An LLM turn is free to write
// "here's a visual example..." in prose without emitting the VISUAL:<type>
// tag (or emitting one detectVisual() doesn't recognize), and unless the
// student happened to ask for a diagram first, resolveResponseVisual() had
// nothing to force-render against — the promise in the text and the actual
// attached visual were decided by two completely independent mechanisms
// that never talked to each other. Same deterministic, no-AI-reasoning
// keyword-match pattern as the rest of this file (detectVisual, VECTOR_RE):
// scan the assistant's own cleaned text for a stated visual promise, so the
// force-render path in resolveResponseVisual() also covers "the model
// promised, the registry has something to show" — not just "the student
// asked, the registry has something to show".
// [’']? rather than '? — real model output consistently uses the
// typographic apostrophe (’, U+2019), not the ASCII one, and a straight-
// quote-only pattern silently fails to match "Here’s a diagram…" or "the
// picture you’re looking at" in production text. Measured: this exact gap
// let genuine hallucinated-visual sentences through even after the fixes
// below were added, caught only by re-testing against real transcripts
// rather than hand-written fixtures.
const APOS = '[’\']?'
const VISUAL_PROMISE_RE = new RegExp(
  `\\b(here${APOS}s|here is|below is|see the|look at the|take a look at|check out the)\\b[^.!?\\n]{0,40}\\b(visual|diagram|graph|chart|illustration|image|figure|plot|picture|flowchart|flow chart|sketch)\\b`,
  'i',
)

export function textPromisesUnfulfilledVisual(text: string): boolean {
  return VISUAL_PROMISE_RE.test(text)
}

// Grounding-contract defense-in-depth (real-learner QA, 2026-09-21). The
// VISUAL CONTRACT's NO-FIGURE prompt block (visualContract.ts) already tells
// the model, in as many words, never to say "look at the diagram/picture/
// figure", "as you can see", or "on your screen" when nothing is attached —
// but a prompt instruction is not an invariant, and real production
// transcripts across Chemistry and English concepts (concepts with no
// curated SceneSpec and no legacy registry entry) showed the model ignoring
// it repeatedly: "look at the picture on your screen", "the diagram is a
// simple flow chart", "the image is a process flow diagram" — none of it
// backed by an actual visual payload. `VISUAL_PROMISE_RE` above already
// catches the FUTURE/imperative form ("here's a diagram") for the force-
// render path; it does not catch the PRESENT-TENSE claim that something is
// already visible, which is what the observed hallucinations actually were.
//
// This is caught, never fixed, by generating more visuals — most of these
// concepts simply have none authored, and that is a content decision, not a
// bug this function should paper over. The only thing that IS this
// function's job is making sure the LEARNER never reads a false claim about
// their own screen. Scoped to the sentence, not the whole turn, so the rest
// of the (usually correct) explanation survives.
// "simulation"/"animation"/"visualization" added 2026-09-25 (synthetic run,
// phys.mech.newtons-first-law, Gemini-served, no figure attached): "Let's check
// how this applies to a brand-new scenario with the 3D Newton's Forces
// simulation on your screen." The product does ship 3D simulations, so the
// model has a real word to borrow; the claim is only false when none is
// attached, which is the only time this runs.
const SCREEN_CLAIM_RE = new RegExp(
  `\\b(diagram|figure|picture|image|graph|chart|illustration|flowchart|flow chart|sketch|drawing|simulation|animation|visuali[sz]ation)\\b[^.!?\\n]{0,60}\\b(on (your|the) screen|in front of you|you${APOS}re looking at|you have (on|in front of))\\b`,
  'i',
)
const LOOK_AT_CLAIM_RE =
  /\b(look at|take a look at|glance at)\b[^.!?\n]{0,40}\b(diagram|figure|picture|image|graph|chart|illustration|flowchart|flow chart|sketch|simulation|animation)\b[^.!?\n]{0,60}\b(on (your|the) screen|already|attached|beside)?/i
// "The diagram IS a flow chart", "the image IS a process flow diagram" —
// measured (Chemistry/English, both with no visual field returned at all):
// a bare definite-article description with no screen-reference and no
// look-at verb, so neither pattern above catches it. Scoped to "the"/"this"
// + noun + copula/description-verb so it does not fire on a hypothetical
// ("a diagram would show...") or the legitimate imperative-invitation form
// already covered by VISUAL_PROMISE_RE.
// Verbs widened 2026-10-20 (hard-concept learner run, three subjects): "This picture walks through the three-step mechanism…"
// survived on a turn with no figure because "walks" was not on the list.
const DEFINITE_DESCRIPTION_RE =
  /\b(the|this)\s+(diagram|figure|picture|image|graph|chart|illustration|flowchart|flow chart|sketch|drawing|simulation|animation)\b[^.!?\n]{0,10}\b(is|shows|depicts|illustrates|represents|split|walks|goes|traces|lays out|presents|summari[sz]es|outlines|displays|captures|highlights|contains|has)\b/i
// A part of a figure that is not there: "the left box shows how…", "the first arrow points to…". Measured 2026-10-20 (English,
// eng.linguistics.sociolinguistics-intro): after "I don't have a picture for this one" the reply went on to describe "the left box" and
// "the right box". The part noun is required, so "the left side of the equation" and "the first step" are not matched.
const FIGURE_PART_CLAIM_RE =
  /\b(the|this)\s+(left|right|top|bottom|first|second|third|fourth|fifth|last|next|middle|central|centre|center|upper|lower|blue|red|green|orange|purple|violet|grey|gray)(?:-hand)?\s+(box|boxes|panel|column|arrow|circle|block|bubble|pin|node|label|section|curve|line|region|shaded area)\b[^.!?\n]{0,80}\b(show|shows|depict|depicts|illustrate|illustrates|represent|represents|is|are|point|points|contain|contains|label|labelled|labeled|say|says|read|reads)\b/i

/** True when a sentence claims something about a figure (or a part of one) — the test `stripPhantomVisualClaims` applies per sentence. */
export function isPhantomVisualClaim(sentence: string): boolean {
  return SCREEN_CLAIM_RE.test(sentence) || LOOK_AT_CLAIM_RE.test(sentence) || VISUAL_PROMISE_RE.test(sentence)
    || DEFINITE_DESCRIPTION_RE.test(sentence) || FIGURE_PART_CLAIM_RE.test(sentence)
}

/** Splits on sentence-ending punctuation, keeping the punctuation with the
 *  sentence it ends — deliberately naive (no NLP dependency) since it only
 *  needs to isolate the one offending clause, not parse the passage. */
function splitIntoSentences(text: string): string[] {
  return text.split(/(?<=[.!?])\s+(?=\S)/)
}

/**
 * Removes sentences that claim a visual is CURRENTLY present ("the diagram
 * on your screen shows...") or promise one that never arrives ("here's a
 * diagram..."), for use ONLY once the caller has already established that no
 * visual — neither the legacy visual-registry attachment nor the V2
 * SceneSpec authority — was actually attached this turn. Never strips down
 * to an empty response: if every sentence would be removed (the whole turn
 * was about a visual that doesn't exist), the original text is returned
 * unchanged rather than silencing the tutor entirely.
 */
export function stripPhantomVisualClaims(text: string): string {
  const isClaim = (s: string) =>
    SCREEN_CLAIM_RE.test(s) || LOOK_AT_CLAIM_RE.test(s) || VISUAL_PROMISE_RE.test(s) || DEFINITE_DESCRIPTION_RE.test(s) || FIGURE_PART_CLAIM_RE.test(s)
  // PARAGRAPHS ARE KEPT, AND AN UNTOUCHED TEXT IS RETURNED AS-IS (2026-09-24).
  // This used to re-join every sentence with a single space whether or not
  // anything was removed, so every multi-paragraph reply on a no-figure turn
  // reached the learner as one flattened block — measured on all 26 production
  // lesson openings replayed through it. Sentences are now judged per
  // paragraph and paragraphs re-joined with their blank line.
  let removedAny = false
  const paragraphs = text.split(/\n{2,}/).map((paragraph) => {
    const sentences = splitIntoSentences(paragraph)
    const kept = sentences.filter((s) => !isClaim(s))
    if (kept.length === sentences.length) return paragraph
    removedAny = true
    return keepSentences(paragraph, sentences, (s) => !isClaim(s))
  })
  if (!removedAny) return text
  const out = paragraphs.filter((p) => p.trim().length > 0).join('\n\n').trim()
  return out.length === 0 ? text : out
}

/**
 * Resolve the final responseVisual for the turn: the LLM's own parsed tag
 * wins when present (it may be a more specific match than the registry
 * default); otherwise, if force-render applies, the available visual is
 * attached deterministically. Returns null when neither applies — the
 * caller's existing "no visual" path (or last-resort text description)
 * is unchanged.
 */
export function resolveResponseVisual(
  llmTag: VisualType | null,
  forceRender: boolean,
  availableVisual: VisualType | null,
  /**
   * The visuals this CONCEPT legally has (VisualEntry.all), or null when the
   * concept has no registry entry at all.
   *
   * CANONICAL OWNERSHIP (production fix 2026-08-02). The LLM's own
   * VISUAL:<type> tag used to win outright, which made the model a SECOND
   * owner of visualization selection — and one with no binding to concept
   * identity whatsoever. It could emit VISUAL:three_atomic_structure while
   * teaching Mole Concept, Mixtures or Stoichiometry, and the runtime
   * attached it. Removing a bad domain default could not fix that, because
   * the registry's answer was being overridden after the fact.
   *
   * The concept now owns WHICH visuals are legal; the model may only choose
   * among them. A tag inside the concept's own set is still honoured — that
   * is the documented reason the tag wins (it may be a more specific match
   * than the primary). A tag outside it is not a choice the model is
   * entitled to make, so the concept's own visual is used instead.
   *
   * Omitted / null preserves the previous behaviour exactly, so subjects with
   * no canonical KG entry (and detectVisual-driven matches) are unchanged.
   */
  allowedForConcept?: readonly VisualType[] | null,
): VisualType | null {
  if (llmTag) {
    // 1. The concept has a registered set — the model may pick inside it only.
    if (allowedForConcept && allowedForConcept.length > 0) {
      if (allowedForConcept.includes(llmTag)) return llmTag
      // Asked for something this concept does not have. It still wanted a
      // visual, and the concept has a correct one — serve that.
      return availableVisual ?? null
    }
    // 2. No registered set, but the runtime resolved a visual for this lesson
    //    anyway (detectVisual's title match). That is the only concept-derived
    //    answer available, so it is the one that may be shown.
    if (availableVisual) return availableVisual
    // 3. The runtime has NO concept-derived visual for this concept. The model
    //    may not invent one: an unvalidated tag is exactly how a visual built
    //    for atomic structure ended up on Mole Concept. This matches the
    //    registry's own standing rule for unmapped concepts — no visual is
    //    claimed rather than a wrong one shown.
    return null
  }
  if (forceRender && availableVisual) return availableVisual
  return null
}

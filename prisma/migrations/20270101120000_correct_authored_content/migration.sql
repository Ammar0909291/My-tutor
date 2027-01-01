-- CORRECT FOUR AUTHORED CARDS AND ONE EXPLANATION IN PLACE (2027-01-01, owner-approved).
--
-- The asset bootstrap is create-only, so an edited card keeps its old text in production until the row itself is updated.
--   math.num.stiff-ode      the keyed answer and the explanation said Robertson kinetics is stiff only during the transient. Integrating
--                           the system shows the opposite: fast eigenvalue -0.04 at t=0, -2,190 at t=0.01, -8,960 at t=10,000.
--   eng.grammar.nouns       "Which of these is a noun?" never listed the words.
--   chem.thermo.enthalpy, chem.atomic.electromagnetic-radiation   a wrong option announced its own mistake.
--
-- DATA ONLY, no schema change. Each statement touches seed-owned rows of one concept whose stem is exactly the one being corrected, is
-- idempotent, and matches zero rows on an empty database. Old text: git history of src/lib/teaching/assets. The values are generated from
-- those files and pinned to them by src/tests/authoredContentCorrections20270101.test.ts.

UPDATE "probe_assets" p SET "stem" = $txt$Is stiffness a fixed property of an ODE for all time, or can it change as the solution evolves?$txt$,
  "choices" = $txt$[{"text":"It can change: in Robertson chemical kinetics the fast eigenvalue starts near −0.04 and reaches about −2,200 within a hundredth of a second","isCorrect":true},{"text":"Stiffness is a fixed, intrinsic property of an ODE that never changes regardless of the time interval considered","isCorrect":false,"misconceptionId":"math.num.stiff-ode:MC-3"},{"text":"An ODE is permanently labeled stiff or non-stiff once classified, independent of which part of the solution trajectory is examined","isCorrect":false,"misconceptionId":"math.num.stiff-ode:MC-3"}]$txt$::jsonb
  FROM "asset_identity" i
 WHERE i."assetId" = p."assetId" AND i."authorId" = 'EDUCATIONAL_BRAIN_SEED' AND i."conceptId" = 'math.num.stiff-ode'
   AND p."stem" = $txt$Is stiffness a fixed property of an ODE for all time, or can it change as the solution evolves?$txt$;

UPDATE "asset_identity" i SET "contentHash" = 'he1dc08bc'
  FROM "probe_assets" p
 WHERE i."assetId" = p."assetId" AND i."authorId" = 'EDUCATIONAL_BRAIN_SEED' AND i."conceptId" = 'eng.grammar.nouns'
   AND p."stem" = $txt$Which of these is a noun?$txt$;

UPDATE "probe_assets" p SET "stem" = $txt$Which of these words are nouns: “table”, “happiness”, “freedom”?$txt$,
  "choices" = $txt$[{"text":"All of them — “table” is a concrete noun and “happiness” and “freedom” are abstract nouns","isCorrect":true},{"text":"Only “table” — nouns are things you can touch","isCorrect":false,"misconceptionId":"eng.grammar.nouns:MC-NOUNS-ARE-ONLY-PHYSICAL-THINGS"},{"text":"None — “happiness” and “freedom” are feelings, not words that name things","isCorrect":false,"misconceptionId":"eng.grammar.nouns:MC-NOUNS-ARE-ONLY-PHYSICAL-THINGS"}]$txt$::jsonb
  FROM "asset_identity" i
 WHERE i."assetId" = p."assetId" AND i."authorId" = 'EDUCATIONAL_BRAIN_SEED' AND i."conceptId" = 'eng.grammar.nouns'
   AND p."stem" = $txt$Which of these is a noun?$txt$;

UPDATE "probe_assets" p SET "stem" = $txt$Given: ΔH°f[CO₂(g)] = −393 kJ/mol, ΔH°f[H₂O(l)] = −286 kJ/mol, ΔH°f[C₂H₆(g)] = −85 kJ/mol. Calculate ΔH° for C₂H₆ + 7/2 O₂ → 2CO₂ + 3H₂O.$txt$,
  "choices" = $txt$[{"text":"−1559 kJ/mol — products minus reactants: [2(−393) + 3(−286)] − [(−85) + 0] = −786 − 858 + 85 = −1559","isCorrect":true},{"text":"−1729 kJ/mol — adds ΔH°f of the reactant when it should be subtracted: −786 − 858 − 85 = −1729","isCorrect":false,"misconceptionId":"chem.thermo.enthalpy:MC3"}]$txt$::jsonb
  FROM "asset_identity" i
 WHERE i."assetId" = p."assetId" AND i."authorId" = 'EDUCATIONAL_BRAIN_SEED' AND i."conceptId" = 'chem.thermo.enthalpy'
   AND p."stem" = $txt$Given: ΔH°f[CO₂(g)] = −393 kJ/mol, ΔH°f[H₂O(l)] = −286 kJ/mol, ΔH°f[C₂H₆(g)] = −85 kJ/mol. Calculate ΔH° for C₂H₆ + 7/2 O₂ → 2CO₂ + 3H₂O.$txt$;

UPDATE "probe_assets" p SET "stem" = $txt$Calculate the frequency of light with wavelength 500 nm. (c = 3×10⁸ m/s)$txt$,
  "choices" = $txt$[{"text":"6×10¹⁴ Hz — ν = c/λ = 3×10⁸ / 500×10⁻⁹ = 6×10¹⁴","isCorrect":true},{"text":"6×10⁵ Hz — leaves the wavelength in nm: 3×10⁸ / 500 = 6×10⁵","isCorrect":false,"misconceptionId":"chem.atomic.electromagnetic-radiation:MC4"}]$txt$::jsonb
  FROM "asset_identity" i
 WHERE i."assetId" = p."assetId" AND i."authorId" = 'EDUCATIONAL_BRAIN_SEED' AND i."conceptId" = 'chem.atomic.electromagnetic-radiation'
   AND p."stem" = $txt$Calculate the frequency of light with wavelength 500 nm. (c = 3×10⁸ m/s)$txt$;

UPDATE "asset_identity" i SET "contentHash" = 'hfaaef148'
  FROM "explanation_assets" x
 WHERE i."assetId" = x."assetId" AND i."authorId" = 'EDUCATIONAL_BRAIN_SEED' AND i."conceptId" = 'math.num.stiff-ode'
   AND i."familyKind" = 'core_explanation' AND x."content" LIKE '%AFTER the peak, all eigenvalues are%';

UPDATE "explanation_assets" x SET "content" = $txt$STIFF NEVER MEANS "HARD TO SOLVE" IN GENERAL — IT MEANS A SPECIFIC EIGENVALUE-SPREAD CONDITION: a nonlinear ODE where an explicit solver takes millions of tiny steps is correctly diagnosed as STIFF if the Jacobian has eigenvalues of widely different magnitude with negative real parts. But "hard to solve" is misleading — the PHYSICAL solution may be perfectly smooth (slow dynamics only); what is hard is using an EXPLICIT method, which must track every fast transient even after it has decayed. Treating "stiff" as a synonym for "numerically difficult" or "ill-conditioned" misses the SPECIFIC technical definition — the true difficulty is the INNER LINEAR SOLVE each implicit step requires, never the ODE's inherent describability.

IMPLICIT METHODS ARE PREFERRED FOR STABILITY — NEVER BECAUSE THEY ARE MORE ACCURATE: implicit Euler (BDF1) has global error $O(h)$ — the SAME order as explicit Euler; BDF2 has $O(h^2)$ — the same as the trapezoidal rule. For a NON-stiff problem, RK4 ($O(h^4)$) is MUCH more accurate than BDF2 at the SAME h. Believing implicit methods (implicit Euler, BDF) are more accurate than explicit methods (RK4) because they're used "for hard problems" is WRONG — their advantage for STIFF problems is that explicit methods are STABILITY-limited (forced to tiny h regardless of accuracy needs), while implicit methods are ACCURACY-limited (can use a much larger h, at the cost of one Jacobian solve per step) — never a claim about formal accuracy order.

STIFFNESS IS A LOCAL PROPERTY THAT EVOLVES ALONG THE TRAJECTORY — NEVER A FIXED GLOBAL LABEL: the Jacobian, evaluated at the CURRENT solution, changes as the solution evolves in a nonlinear system — so the stiffness ratio changes too. In Robertson chemical kinetics, the fast eigenvalue is only about −0.04 at the start. Within a hundredth of a second the intermediate species has built up and that eigenvalue is about −2,200; by t = 10,000 it is about −9,000, although the solution itself changes ever more slowly. So the problem starts NON-stiff, becomes stiff, and STAYS stiff after the initial transient is over. Two beliefs are wrong here: that stiffness is a fixed property of the ODE for all time, and that it goes away once the transient has decayed. The fast eigenvalue is still there when the solution looks smooth, which is exactly when an explicit method is still held to tiny steps and an implicit solver can safely INCREASE h.$txt$, "lengthChars" = 2422
  FROM "asset_identity" i
 WHERE i."assetId" = x."assetId" AND i."authorId" = 'EDUCATIONAL_BRAIN_SEED' AND i."conceptId" = 'math.num.stiff-ode'
   AND i."familyKind" = 'core_explanation' AND x."content" LIKE '%AFTER the peak, all eigenvalues are%';

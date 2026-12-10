/**
 * Core mathematics figures — batch 47 of the mathematics visual campaign (2026-12-10): Newton's method for optimisation.
 *
 * `math.opt.newton-optimization` was the one optimisation concept with no figure (live batch 12: "I don't have a picture for this one"). Newton's
 * method for MINIMISING f replaces f near the current point xₖ by its quadratic model
 *   q(x) = f(xₖ) + f′(xₖ)(x − xₖ) + ½ f″(xₖ)(x − xₖ)²
 * and jumps to the model's minimum, xₖ₊₁ = xₖ − f′(xₖ)/f″(xₖ) — Newton's root-finding applied to f′. The figure uses f(x) = eˣ − 2x (f′ = eˣ − 2,
 * f″ = eˣ > 0, minimum at x = ln 2 = 0.6931) from x₀ = 2: 2 → 1.2707 → 0.8318 → 0.7021, the error roughly squaring each step.
 *
 * Same rules as batches 1-46: one visual language from visualDesign.ts, labels are names (marks of 1-2 characters are free), three cumulative steps,
 * coordinates inside ±5, and every number drawn comes from the constants and pure helpers exported here, which the test file re-derives from the
 * DRAWN coordinates.
 */

import type { SceneSpec, SceneObject } from '@/lib/teaching/sceneSpec'
import { ROLE, arrow, curve, dot, label, line } from './visualDesign'
import { P, NO_STAGE, framed } from './mathSceneKit'

export type Pt = readonly [number, number]
/** Screen mapping (x, y) -> screen, and the plotted range. */
export const NEO = { ox: -3.4, oy: -2.5, ux: 2.7, uy: 1.45, x0: 0.05, x1: 2.15, start: 2, yTop: 3.7 } as const
export const neoAt = (x: number, y: number): Pt => [NEO.ox + NEO.ux * x, NEO.oy + NEO.uy * y]
export const neoF = (x: number) => Math.exp(x) - 2 * x
export const neoD = (x: number) => Math.exp(x) - 2
export const neoDD = (x: number) => Math.exp(x)
/** One Newton step for minimisation: the minimum of the quadratic model at x. */
export const neoStep = (x: number) => x - neoD(x) / neoDD(x)
export const neoIterates = (x0: number, n: number): number[] => { const out = [x0]; for (let i = 0; i < n; i++) out.push(neoStep(out[i])); return out }
/** The quadratic model of f at xk. */
export const neoModel = (xk: number) => (x: number) => neoF(xk) + neoD(xk) * (x - xk) + 0.5 * neoDD(xk) * (x - xk) ** 2
export const NEO_MIN = Math.LN2

const dt = (p: Pt, color: string = ROLE.ink, r = 0.14): SceneObject => dot(P(p[0], p[1]), color, r)
const lb = (text: string, p: Pt, color: string = ROLE.ink): SceneObject => label(text, P(p[0], p[1]), color, 'primary')
const ln = (a: Pt, b: Pt, color: string = ROLE.reference, t = 0.03): SceneObject => line(P(a[0], a[1]), P(b[0], b[1]), color, t)
const plot = (fn: (x: number) => number, x0: number, x1: number, color: string, n = 60): SceneObject =>
  curve(Array.from({ length: n + 1 }, (_, i) => { const x = x0 + ((x1 - x0) * i) / n, p = neoAt(x, fn(x)); return P(p[0], p[1]) }), color)

/** The model curve drawn around xk, clipped so it stays inside the frame. */
const MODEL_SPAN = [-1.0, 0.1] as const
const modelCurve = (xk: number, color: string): SceneObject => plot(neoModel(xk), Math.max(NEO.x0, xk + MODEL_SPAN[0]), Math.min(NEO.x1, xk + MODEL_SPAN[1]), color, 40)

export function buildNewtonOptimizationScene(): SceneSpec { return framed(raw_buildNewtonOptimizationScene()) }
function raw_buildNewtonOptimizationScene(): SceneSpec {
  const G = neoAt, xs = neoIterates(NEO.start, 3)
  const onCurve = (x: number): Pt => G(x, neoF(x))
  const jump = (k: number, color: string): SceneObject[] => {
    const v = neoModel(xs[k])(xs[k + 1])
    return [modelCurve(xs[k], color), dt(G(xs[k + 1], v), color, 0.12), ln(G(xs[k + 1], v), G(xs[k + 1], 0), ROLE.reference, 0.02)]
  }
  const axesObjs: SceneObject[] = [
    arrow(P(G(NEO.x0 - 0.05, 0)[0], G(0, 0)[1]), P(G(NEO.x1 + 0.1, 0)[0], G(0, 0)[1]), ROLE.reference),
    arrow(P(G(NEO.x0 - 0.05, 0)[0], G(0, 0)[1]), P(G(NEO.x0 - 0.05, 0)[0], G(0, NEO.yTop)[1]), ROLE.reference),
  ]
  const under = (x: number, name: string): SceneObject => lb(name, [G(x, 0)[0] - 0.1, G(x, 0)[1] - 0.45])
  return {
    id: 'math-newton-optimization',
    title: "Newton's method for optimisation: jump to the minimum of the quadratic model",
    sceneType: 'diagram',
    cameraDistance: 13,
    teachingGoal: "Show Newton's method for minimising f(x) = eˣ − 2x (minimum at x = ln 2 = 0.693). At xₖ replace f by its quadratic model f(xₖ) + f′(xₖ)(x − xₖ) + ½f″(xₖ)(x − xₖ)² and jump to the model's lowest point, xₖ₊₁ = xₖ − f′(xₖ)/f″(xₖ). From x₀ = 2: x₁ = 1.271, x₂ = 0.832, x₃ = 0.702. The error shrinks 1.31, 0.58, 0.14, 0.009: quadratic convergence near the minimum. It finds a point where f′ = 0, so it needs f″ > 0 to be a minimum.",
    ariaLabel:
      'The curve y equals e to the x minus 2x, a smooth bowl with its lowest point near x equal 0.69. In the first step a dot on the curve at x equals 2 and a dashed violet parabola touching the curve there; the parabola’s lowest point, a green dot, sits at x equals 1.27 with a guide line down to the axis. The second step adds a parabola at 1.27 whose lowest point is at 0.83. The third step marks the true minimum at 0.69 with the iterate 0.70 almost on top of it.',
    stage: NO_STAGE,
    steps: [
      { narration: "Minimise f(x) = eˣ − 2x. At x₀ = 2 replace f by its quadratic model (violet): same value, slope f′ = 5.39 and curvature f″ = 7.39. The model's lowest point is x₁ = 2 − 5.39/7.39 = 1.27.", objects: [...axesObjs, plot(neoF, NEO.x0, NEO.x1, ROLE.output), dt(onCurve(xs[0]), ROLE.ink), ...jump(0, ROLE.aid), lb('f', [G(2.1, neoF(2.1))[0] - 0.5, G(2.1, neoF(2.1))[1] + 0.1], ROLE.output), under(xs[0], 'x₀'), under(xs[1], 'x₁')] },
      { narration: 'Repeat at x₁ = 1.27: f′ = 1.56, f″ = 3.56, so the new model (green) has its lowest point at x₂ = 1.27 − 1.56/3.56 = 0.83. The model hugs the curve more closely each time.', objects: [dt(onCurve(xs[1]), ROLE.ink), ...jump(1, ROLE.result), under(xs[2], 'x₂')] },
      { narration: 'The true minimum is at ln 2 = 0.693. x₃ = 0.702 is already within 0.01. The errors 1.31, 0.58, 0.14, 0.009 roughly square each step: quadratic convergence. Newton seeks f′ = 0, so f″ > 0 is what makes it a minimum.', objects: [dt(onCurve(NEO_MIN), ROLE.result, 0.11), lb('min', [G(NEO_MIN, neoF(NEO_MIN))[0] - 0.55, G(NEO_MIN, neoF(NEO_MIN))[1] - 0.55], ROLE.result), dt(onCurve(xs[3]), ROLE.ink, 0.09), lb('errors 1.31, 0.58, 0.14, 0.009', [0.5, -3.75])] },
    ],
  }
}

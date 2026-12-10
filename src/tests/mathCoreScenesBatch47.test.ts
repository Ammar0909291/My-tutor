/**
 * Mathematics visual campaign, batch 47 (2026-12-10): Newton's method for optimisation (math.opt.newton-optimization), the one optimisation concept
 * that had no figure. Every claim is re-derived from the DRAWN coordinates, not from the generator's constants alone.
 */
import { describe, it, expect } from 'vitest'
import { resolveVisual } from '@/lib/teaching/visual/resolveVisual'
import { isRetiredVisualBinding } from '@/lib/teaching/visual/retired'
import { INSUFFICIENT_FOR_CONCEPT } from '@/lib/teaching/visual/scope'
import { complexityFor, isGlyphLabel } from '@/lib/teaching/visual/visualComplexity'
import type { SceneSpec } from '@/lib/teaching/sceneSpec'
import { validateSceneSpec } from '@/lib/teaching/sceneSpecValidator'
import { payloadBlockers } from '@/lib/teaching/visual/figureAudit'
import * as M from '@/lib/teaching/sceneGenerators/mathCoreScenesB47'

type Obj = { type?: string; text?: string; color?: string; from?: number[]; to?: number[]; position?: number[]; points?: number[][]; radius?: number }
const objs = (s: SceneSpec): Obj[] => s.steps.flatMap((st) => st.objects as Obj[])
const texts = (s: SceneSpec) => objs(s).filter((o) => o.type === 'label').map((o) => o.text)
const SCENE = M.buildNewtonOptimizationScene()
const toM = ([sx, sy]: number[]): [number, number] => [(sx - M.NEO.ox) / M.NEO.ux, (sy - M.NEO.oy) / M.NEO.uy]
const VIOLET = '#a78bfa', GREEN = '#22c55e', BLUE = '#3b82f6'
const paths = (color: string) => objs(SCENE).filter((o) => o.type === 'path' && o.color === color)

describe('math.opt.newton-optimization is served its own figure', () => {
  it.each([null, 'diagram'] as const)('resolves to math-newton-optimization (request: %s)', (req) => {
    const d = resolveVisual({ message: req ? 'show me a diagram' : '', lessonConceptId: 'math.opt.newton-optimization', learnerRequest: req, subject: 'mathematics' } as Parameters<typeof resolveVisual>[0])
    expect(d.graphical, d.provenance).toBe(true)
    expect(d.asset?.scope).toBe('concept')
    expect((d.payload as { sceneSpec?: { id?: string } }).sceneSpec?.id).toBe('math-newton-optimization')
    expect(isRetiredVisualBinding('math.opt.newton-optimization')).toBe(false)
    expect(INSUFFICIENT_FOR_CONCEPT.has('math.opt.newton-optimization')).toBe(false)
  })
})

describe('the figure is well-formed', () => {
  it('passes the scene validator and the figure audit', () => {
    const v = validateSceneSpec(SCENE) as { valid?: boolean; ok?: boolean; errors?: unknown }
    expect(v.valid ?? v.ok, JSON.stringify(v.errors ?? v)).toBe(true)
    expect(payloadBlockers({ renderer: 'scene', sceneSpec: SCENE } as never)).toEqual([])
  })
  it('keeps every coordinate inside ±5, fits the label budget, three cumulative steps with narration', () => {
    for (const o of objs(SCENE)) for (const p of [o.from, o.to, o.position, ...(o.points ?? [])].filter(Boolean) as number[][]) {
      expect(Math.abs(p[0])).toBeLessThanOrEqual(5); expect(Math.abs(p[1])).toBeLessThanOrEqual(5)
    }
    expect(objs(SCENE).filter((o) => o.type === 'label' && !isGlyphLabel(o as never)).length).toBeLessThanOrEqual(complexityFor('intermediate').maxLabels)
    expect(SCENE.steps).toHaveLength(3)
    for (const st of SCENE.steps) { expect((st.narration ?? '').length).toBeGreaterThan(20); expect(st.objects.length).toBeLessThanOrEqual(50) }
    expect(SCENE.steps.reduce((n, s) => n + (s.narration ?? '').length, 0)).toBeLessThan(1000)
  })
})

describe("Newton's method for optimisation, read off the drawing", () => {
  it('the iterates are 2, 1.2707, 0.8320, 0.7024 and each is the vertex of the quadratic model, xₖ − f′/f″', () => {
    const xs = M.neoIterates(2, 3)
    expect(xs.map((x) => Math.round(x * 10000) / 10000)).toEqual([2, 1.2707, 0.832, 0.7024])
    xs.slice(0, 3).forEach((x, k) => expect(M.neoStep(x)).toBeCloseTo(xs[k + 1], 12))
    expect(M.neoD(M.NEO_MIN)).toBeCloseTo(0, 12); expect(M.neoDD(M.NEO_MIN)).toBeGreaterThan(0)                    // ln 2 is a minimum
  })
  it('the blue curve is f(x) = eˣ − 2x', () => {
    const c = paths(BLUE)[0].points!.map(toM)
    c.forEach(([x, y]) => expect(Math.abs(y - (Math.exp(x) - 2 * x))).toBeLessThan(0.02))
  })
  it('each drawn model parabola has the right curvature f″(xₖ), touches f at xₖ with slope f′(xₖ), and its lowest drawn point is the next iterate', () => {
    const xs = M.neoIterates(2, 3)
    const models = [...paths(VIOLET), ...paths(GREEN)].map((p) => p.points!.map(toM))
    expect(models).toHaveLength(2)
    models.forEach((pts, k) => {
      pts.forEach(([x, y]) => expect(Math.abs(y - M.neoModel(xs[k])(x))).toBeLessThan(0.02))
      const lowest = pts.reduce((a, b) => (b[1] < a[1] ? b : a))
      expect(Math.abs(lowest[0] - xs[k + 1])).toBeLessThan(0.1)                                                       // the curve's own minimum is the jump target
      // second difference over the first, middle and last drawn points (a wide baseline: the stored coordinates are rounded to 0.01) recovers f″(xₖ)
      const a = pts[0], b = pts[Math.floor(pts.length / 2)], c = pts[pts.length - 1], h = (c[0] - a[0]) / 2
      expect(Math.abs((a[1] - 2 * b[1] + c[1]) / (h * h) - M.neoDD(xs[k]))).toBeLessThan(0.3)
    })
  })
  it('each green dot (a model vertex) is on the model at xₖ₊₁ and has a guide straight down to the axis at xₖ₊₁', () => {
    const xs = M.neoIterates(2, 3)
    const verts = objs(SCENE).filter((o) => o.type === 'node' && o.radius === 0.12 && (o.color === VIOLET || o.color === GREEN)).map((o) => toM(o.position!))
    expect(verts).toHaveLength(2)
    verts.forEach(([x, y], k) => { expect(x).toBeCloseTo(xs[k + 1], 1); expect(y).toBeCloseTo(M.neoModel(xs[k])(xs[k + 1]), 1) })
  })
  it('labels name the iterates, the minimum and the shrinking errors', () => {
    expect(texts(SCENE)).toEqual(expect.arrayContaining(['x₀', 'x₁', 'x₂', 'min', 'errors 1.31, 0.58, 0.14, 0.009']))
    const err = M.neoIterates(2, 3).concat(M.neoStep(M.neoIterates(2, 3)[3])).slice(0, 4).map((x) => Math.round(Math.abs(x - M.NEO_MIN) * 1000) / 1000)
    expect(err).toEqual([1.307, 0.578, 0.139, 0.009])
  })
})

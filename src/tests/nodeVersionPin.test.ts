/**
 * The production build must run on a Node major it is known to build on.
 *
 * 2027-01-01: `engines.node` was ">=20". Vercel made Node 26 its default, the range resolved to it, and `next build` failed inside
 * next/font on code that had not changed. Node 24 builds the same commit. Raise this only after a clean build on the new major.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import path from 'path'

const read = (f: string) => JSON.parse(readFileSync(path.resolve(__dirname, '../..', f), 'utf8'))

describe('the Node version is pinned to one major', () => {
  it('package.json and the lockfile agree on 24.x', () => {
    expect(read('package.json').engines.node).toBe('24.x')
    expect(read('package-lock.json').packages[''].engines.node).toBe('24.x')
  })
})

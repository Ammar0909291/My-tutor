/** A Google font address without a file ending must not break the production build (scripts/patch-next-font.mjs). */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import path from 'path'
// @ts-expect-error plain .mjs build script without types
import { patchLoaderSource, loaderPath } from '../../scripts/patch-next-font.mjs'

/** The address Google served on 2027-01-01 (shortened), and an ordinary one. */
const KIT = 'https://fonts.gstatic.com/l/font?kit=zYXZKVElMYYaJe8bpLHnCwDKr932-G7dytD&skey=db4d85f0f9937532&v=v23'
const PLAIN = 'https://fonts.gstatic.com/s/inter/v20/UcC73FwrK3iLTeHuS_nVMrMxCp50SjIa1ZL7.woff2'
const ORIGINAL = 'const ext = /\\.(woff|woff2|eot|ttf|otf)$/.exec(googleFontFileUrl)[1];'
const extOf = (line: string, url: string): string => new Function('googleFontFileUrl', `${line}; return ext`)(url) as string

describe('patch-next-font', () => {
  it('the unpatched line crashes exactly as production did; the patched one does not', () => {
    expect(() => extOf(ORIGINAL, KIT)).toThrow(/null/)
    const { source, status } = patchLoaderSource(ORIGINAL)
    expect(status).toBe('patched')
    expect(extOf(source, KIT)).toBe('woff2')
    expect(extOf(source, PLAIN)).toBe('woff2')
    expect(extOf(source, PLAIN.replace('woff2', 'ttf'))).toBe('ttf')
  })
  it('the installed Next.js is covered: applying the patch leaves no unpatched line', () => {
    const { source, status } = patchLoaderSource(readFileSync(loaderPath(), 'utf8'))
    expect(['patched', 'already-patched']).toContain(status)
    expect(source).toContain("|| [null, 'woff2'])[1]")
    expect(patchLoaderSource(source).status).toBe('already-patched')
  })
  it('an unknown version is left alone, and every install runs it', () => {
    expect(patchLoaderSource('something else')).toEqual({ source: 'something else', status: 'line-not-found' })
    expect(JSON.parse(readFileSync(path.resolve(__dirname, '../../package.json'), 'utf8')).scripts.postinstall).toContain('node scripts/patch-next-font.mjs')
  })
})

/**
 * NEXT.JS MUST ACCEPT A GOOGLE FONT ADDRESS WITHOUT A FILE ENDING (2027-01-01).
 *
 * Two of three production deploys failed on unchanged font code with "An error occurred in `next/font`. Cannot read properties of null
 * (reading '1')". next/font (14.2.35, the last 14.x) reads the file type from the end of the address. For a few percent of requests
 * Google answers IBM Plex Sans with "https://fonts.gstatic.com/l/font?kit=…&skey=…&v=v23", which has no ending, although the file is an
 * ordinary woff2. next/font always asks for woff2 (fixed browser user agent), so a missing ending is read as woff2.
 *
 * Runs in `postinstall`. Idempotent. Warns and changes nothing when Next.js no longer contains the line (an upgrade may have fixed it).
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const BEFORE = '/\\.(woff|woff2|eot|ttf|otf)$/.exec(googleFontFileUrl)[1]'
const AFTER = "(/\\.(woff|woff2|eot|ttf|otf)$/.exec(googleFontFileUrl) || [null, 'woff2'])[1]"

export function patchLoaderSource(source) {
  if (source.includes(AFTER)) return { source, status: 'already-patched' }
  if (source.split(BEFORE).length !== 2) return { source, status: 'line-not-found' }
  return { source: source.replace(BEFORE, () => AFTER), status: 'patched' }
}

export const loaderPath = () => createRequire(import.meta.url).resolve('next/dist/compiled/@next/font/dist/google/loader.js')

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const file = loaderPath()
    const r = patchLoaderSource(readFileSync(file, 'utf8'))
    if (r.status === 'patched') writeFileSync(file, r.source)
    console[r.status === 'line-not-found' ? 'warn' : 'log'](`[patch-next-font] ${r.status}`)
  } catch (err) {
    console.warn('[patch-next-font] skipped:', err instanceof Error ? err.message : err)
  }
}

/**
 * The app runs beside its database (owner decision, 2027-01-01). Functions ran in Singapore (sin1) with the database in Mumbai
 * (Supabase ap-south-1), and every query paid the trip. Change this only together with the database's region.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import path from 'path'

describe('function region', () => {
  it('is Mumbai, where the database is', () => {
    expect(JSON.parse(readFileSync(path.resolve(__dirname, '../../vercel.json'), 'utf8')).regions).toEqual(['bom1'])
  })
})

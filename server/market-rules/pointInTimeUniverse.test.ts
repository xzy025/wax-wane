import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { selectInvestableRows } from './pointInTimeUniverse'
import { loadPointInTimeUniverse, persistScreenerUniverse } from '../services/screenerUniverseStore'

const rows = [
  { f12: '600001', f14: '示例股份', f2: 10, f6: 80_000_000, f20: 5_000_000_000 },
  { f12: '600002', f14: 'ST示例', f2: 4, f6: 80_000_000, f20: 5_000_000_000 },
  { f12: '600003', f14: '小票', f2: 8, f6: 1_000, f20: 5_000_000_000 },
]

describe('point-in-time universe', () => {
  const previous = process.env.SCREENER_UNIVERSE_STORE
  let root = ''

  afterEach(() => {
    if (previous == null) delete process.env.SCREENER_UNIVERSE_STORE
    else process.env.SCREENER_UNIVERSE_STORE = previous
    if (root) rmSync(root, { recursive: true, force: true })
  })

  it('refuses to apply another date\'s names and liquidity to history', () => {
    expect(selectInvestableRows({
      asOfDate: '2024-01-02',
      observedOn: '2026-12-02',
      rows,
      minAmount: 50_000_000,
      minMarketCap: 1_000_000_000,
    })).toMatchObject({ status: 'unavailable', members: [] })
  })

  it('reads only the snapshot captured on the requested date', () => {
    root = mkdtempSync(join(tmpdir(), 'pit-universe-'))
    process.env.SCREENER_UNIVERSE_STORE = join(root, 'latest.json')
    persistScreenerUniverse({
      rows,
      tradeDate: '2024-01-02',
      expectedTotal: 3,
      sources: ['test'],
      validatedAt: '2024-01-02T08:00:00.000Z',
    })
    expect(loadPointInTimeUniverse('2026-12-02')).toBeNull()
    const stored = loadPointInTimeUniverse('2024-01-02')
    expect(stored?.rows).toHaveLength(3)
    const investable = selectInvestableRows({
      asOfDate: '2024-01-02',
      observedOn: stored?.tradeDate ?? '',
      rows: stored?.rows ?? [],
      minAmount: 50_000_000,
      minMarketCap: 1_000_000_000,
    })
    expect(investable.status).toBe('ready')
    if (investable.status === 'ready') expect(investable.members.map((row) => row.code)).toEqual(['600001'])
  })
})

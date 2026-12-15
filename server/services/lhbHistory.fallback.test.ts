import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ day: vi.fn() }))
vi.mock('./moneyflow', () => ({
  fetchLhbFactorDay: (...args: unknown[]) => mocks.day(...args),
}))

import { buildLhbIndex, lhbFactorFor, lhbIncompleteDates, lhbMissingDates } from './lhbHistory'

const date = '2026-03-10'
const stock = { code: '600000', name: '测试股', netAmt: 80 }

beforeEach(() => { mocks.day.mockReset() })

it('keeps an exchange backup as an incomplete day instead of dropping or zeroing it', async () => {
  mocks.day.mockResolvedValue({
    source: 'exchange',
    complete: true,
    rows: [stock],
    seats: new Map([[stock.code, { instNet: 9, instBuy: 9, instSell: 0, hotNet: 4, hotBuy: 4, hotSell: 0 }]]),
  })
  const index = await buildLhbIndex([date], { concurrency: 1 })
  expect(index.get(date)?.get(stock.code)).toMatchObject({
    net: 80,
    instNet: 9,
    quality: 'exchange',
    incomplete: ['inst', 'hot', 'lhasa'],
  })
  expect(lhbMissingDates(index, [date])).toEqual([])
  expect(lhbIncompleteDates(index, [date])).toEqual([date])
  expect(lhbFactorFor(stock.code, [date], index)).toMatchObject({ onDays: 1, netSum: 80, instDays: 0, hotDays: 0 })
})

it('does not turn a missing capture or an empty exchange payload into an empty board', async () => {
  mocks.day.mockResolvedValueOnce({ source: 'exchange', complete: true, rows: [], seats: new Map() })
  mocks.day.mockRejectedValueOnce(new Error('No verified LHB capture'))
  const emptyDir = mkdtempSync(join(tmpdir(), 'lhb-missing-'))
  const dates = [date, '2026-03-11']
  const index = await buildLhbIndex(dates, { concurrency: 1, snapshotDir: emptyDir })
  rmSync(emptyDir, { recursive: true, force: true })
  expect(index.has(date)).toBe(false)
  expect(index.has('2026-03-11')).toBe(false)
  expect(lhbMissingDates(index, dates)).toEqual(dates)
})

it('omits dates with one missing side or an upstream failure instead of fabricating zero', async () => {
  mocks.day
    .mockResolvedValueOnce({ source: 'eastmoney', complete: false, rows: [stock], seats: new Map() })
    .mockRejectedValueOnce(new Error('not available'))
  const dates = [date, '2026-03-11']
  const index = await buildLhbIndex(dates, { concurrency: 1 })
  expect(lhbMissingDates(index, dates)).toEqual(dates)
})

it('keeps an explicitly validated empty day distinct from missing, with one fetch per date', async () => {
  mocks.day.mockResolvedValue({ source: 'eastmoney', complete: true, rows: [], seats: new Map() })
  const progress = vi.fn()
  const index = await buildLhbIndex([date, date], { concurrency: 1, onProgress: progress })
  expect(index.get(date)).toEqual(new Map())
  expect(lhbMissingDates(index, [date])).toEqual([])
  expect(mocks.day).toHaveBeenCalledExactlyOnceWith(date)
  expect(progress).toHaveBeenCalledExactlyOnceWith(1, 1)
})

it('recovers a historical date from factor-v2 or a daily snapshot without another fetch', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lhb-legacy-'))
  try {
    const legacyDate = '2026-03-12'
    writeFileSync(join(root, `factor-v2-${legacyDate}.json`), JSON.stringify({
      600000: { net: 5e7, instNet: 3e7, instBuy: true, hotNet: 0, hotBuy: false },
    }))
    writeFileSync(join(root, `lhb-${legacyDate}.json`), JSON.stringify({
      tradeDate: legacyDate,
      buy: [{ code: '600000', netAmt: 1 }],
      sell: [],
    }))
    writeFileSync(join(root, 'lhb-2026-03-13.json'), JSON.stringify({
      tradeDate: '2026-03-13',
      source: 'exchange',
      buy: [{ code: '000001', netAmt: 20 }],
      sell: [],
    }))
    writeFileSync(join(root, 'factor-v2-2026-03-14.json'), '{}')
    mocks.day.mockRejectedValue(new Error('No verified LHB capture'))
    const dates = [legacyDate, '2026-03-13', '2026-03-14', '2026-03-15']
    const index = await buildLhbIndex(dates, { concurrency: 1, snapshotDir: root })
    expect(index.get(legacyDate)?.get('600000')).toMatchObject({ net: 5e7, quality: 'legacy', incomplete: ['inst', 'hot', 'lhasa'] })
    expect(index.get('2026-03-13')?.get('000001')).toMatchObject({ net: 20, quality: 'exchange' })
    expect(index.has('2026-03-14')).toBe(false)
    expect(index.has('2026-03-15')).toBe(false)
    expect(lhbFactorFor('600000', [legacyDate], index).instDays).toBe(0)
    expect(mocks.day).toHaveBeenCalledTimes(dates.length)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it('derives seat zeros only after the day has been validated', async () => {
  mocks.day.mockResolvedValue({ source: 'eastmoney', complete: true, rows: [stock], seats: new Map() })
  const index = await buildLhbIndex([date], { concurrency: 1 })
  expect(index.get(date)?.get(stock.code)).toMatchObject({ net: 80, instNet: 0, instBuy: false })
})

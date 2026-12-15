import { beforeEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ day: vi.fn() }))
vi.mock('./moneyflow', () => ({
  fetchLhbFactorDay: (...args: unknown[]) => mocks.day(...args),
}))

import { buildLhbIndex, lhbMissingDates } from './lhbHistory'

const date = '2026-03-10'
const stock = { code: '600000', name: '测试股', netAmt: 80 }

beforeEach(() => { mocks.day.mockReset() })

it('omits a date from the factor index when only fallback is available', async () => {
  mocks.day.mockResolvedValue({ source: 'exchange', complete: true, rows: [stock], seats: new Map() })
  const index = await buildLhbIndex([date], { concurrency: 1 })
  expect(index.has(date)).toBe(false)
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

it('derives seat zeros only after the day has been validated', async () => {
  mocks.day.mockResolvedValue({ source: 'eastmoney', complete: true, rows: [stock], seats: new Map() })
  const index = await buildLhbIndex([date], { concurrency: 1 })
  expect(index.get(date)?.get(stock.code)).toMatchObject({ net: 80, instNet: 0, instBuy: false })
})

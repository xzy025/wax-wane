import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { applyAShareFieldFallback } from '../market-data/collection/fieldFallback'
import { collectAShareDataFresh } from './ashare'
import { setTradingCalendarForTests } from './tradingCalendar'

const quotes = vi.hoisted(() => vi.fn())
vi.mock('../market-data/tencentQuote', () => ({
  fetchTencentQuotesBySymbols: quotes,
  fetchTencentQuotesByCodes: async () => [],
}))
vi.mock('../lib/emFetch', () => ({ emFetch: async () => { throw new Error('offline') } }))
vi.mock('../lib/llm', () => ({ fetchWithProxy: async () => { throw new Error('offline') } }))

const today = '2026-12-30'
const yesterday = '2026-12-29'

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(today + 'T09:20:00+08:00'))
  setTradingCalendarForTests({ source: 'test', isTradingDay: () => true, isKnownDate: () => true })
})

afterEach(() => {
  vi.useRealTimers()
  setTradingCalendarForTests(null)
})

function collect(sh: string | null, sz: string | null) {
  quotes.mockResolvedValue([
    { code: '000001', price: 3000, tradeDate: sh, turnoverYuan: 100 },
    { code: '399001', price: 9900, tradeDate: sz, turnoverYuan: 100 },
    { code: '399006', price: 1500, tradeDate: yesterday, turnoverYuan: 50 },
  ])
  return collectAShareDataFresh()
}

it.each([
  [yesterday, yesterday, yesterday],
  [today, yesterday, null],
  [null, today, null],
  [null, null, null],
])('rejects pre-open turnover from Shanghai %s and Shenzhen %s', async (sh, sz, asOf) => {
  const data = await collect(sh, sz)
  expect(data.totalTurnover).toBeNull()
  expect(data.quality.totalTurnover).toMatchObject({ asOf, status: 'unavailable' })
})

it('uses only the two same-day indices even when history failed and ChiNext is old', async () => {
  const data = await collect(today, today)
  expect(data.totalTurnover).toBe(200)
  expect(data.quality.totalTurnover).toMatchObject({
    status: 'full', source: 'tencent', asOf: today, receivedAt: data.quality.indices.receivedAt,
  })
  expect(data.quality.volumeHistory?.status).toBe('unavailable')
})

it('checks each previous observation date independently before carrying it forward', async () => {
  const previous = await collect(today, today)
  previous.volumeHistory = [{ date: yesterday, volume: 100, turnover: 200 }]
  previous.quality.volumeHistory = { ...previous.quality.indices, component: 'volumeHistory', asOf: yesterday }
  const current = await collect(today, null)
  const carried = applyAShareFieldFallback(current, previous, { tradeDate: today })
  expect(carried.totalTurnover).toBe(200)
  expect(carried.quality.totalTurnover).toMatchObject({ asOf: today, status: 'stale' })
  expect(carried.volumeHistory).toBeNull()

  previous.quality.volumeHistory.asOf = today
  previous.quality.totalTurnover = { ...previous.quality.indices, component: 'totalTurnover', asOf: yesterday }
  const historyOnly = applyAShareFieldFallback(current, previous, { tradeDate: today })
  expect(historyOnly.totalTurnover).toBeNull()
  expect(historyOnly.volumeHistory).toEqual(previous.volumeHistory)
  expect(historyOnly.quality.volumeHistory).toMatchObject({ asOf: today, status: 'stale' })
})

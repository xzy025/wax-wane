import { describe, expect, it, vi } from 'vitest'
import { todayShanghai } from '../lib/time'
import { setTradingCalendarForTests } from './tradingCalendar'
import { checkedPoolTotal, calculatePromotion, recentPoolDates, combineBreadth, mergeKlineMaps } from './ashare'
import { fetchEastMoneyHot } from './hotlist'

const mocks = vi.hoisted(() => ({ em: vi.fn(), tencent: vi.fn() }))
vi.mock('../lib/emFetch', () => ({ emFetch: mocks.em }))
vi.mock('../market-data/tencentQuote', () => ({ fetchTencentQuotesByCodes: mocks.tencent }))

describe('two-market completeness', () => {
  const sh = { f12: '000001', f104: 1, f105: 0, f106: 3 }
  const sz = { f12: '399001', f104: 4, f105: 5, f106: 6 }
  it('requires both markets exactly once and allows real zero counts', () => {
    expect(combineBreadth([sh, sz])).toEqual({ advance: 5, decline: 5, flat: 9 })
    for (const rows of [[sh], [sh, sz, sz], [sh, { ...sz, f104: undefined }], [sh, { ...sz, f105: -1 }]]) {
      expect(combineBreadth(rows)).toBeNull()
    }
  })
  it('only reports dates with two valid turnover records', () => {
    const row = { volume: 1, turnover: 10 }
    const a = new Map([['2026-01-01', row], ['2026-01-02', row], ['2026-01-03', row]])
    const b = new Map([['2026-01-02', row], ['2026-01-03', { ...row, turnover: 0 }]])
    expect(mergeKlineMaps([a, b])).toEqual([{ date: '01-02', volume: 2, turnover: 20 }])
  })
})

describe('ranking detail collection', () => {
  const list = () => Response.json({ data: [{ sc: 'SZ000001' }, { sc: 'SH600000' }] })
  const quotes = [{ code: '600000', name: 'A', changePct: 0 }, { code: '000001', name: 'B', changePct: 1 }].map(q => ({ ...q, price: 10, prevClose: 10, tradeDate: todayShanghai() }))
  it('skips EM details when Tencent has both symbols', async () => {
    mocks.em.mockReset().mockResolvedValueOnce(list())
    mocks.tencent.mockResolvedValueOnce(quotes)
    const result = await fetchEastMoneyHot()
    expect(result.stocks.map(s => s.name)).toEqual(['B', 'A'])
    expect(mocks.em).toHaveBeenCalledTimes(1)
  })
  it('rejects stale and invalid quotes even when they include a numeric change', async () => {
    mocks.em.mockReset().mockResolvedValueOnce(list()).mockResolvedValueOnce(Response.json({
      data: { diff: [{ f12: '600000', f14: 'A', f3: 1, f124: 12345 }] },
    }))
    mocks.tencent.mockResolvedValueOnce([{ ...quotes[0], price: 0 }, { ...quotes[1], tradeDate: '1999-01-01' }])
    const result = await fetchEastMoneyHot()
    expect(result.detail).toBe('missing')
    expect(result.stocks.map(s => s.changePct)).toEqual([null, null])
  })
  it('only sends missing symbols for enrichment and survives an outage', async () => {
    mocks.em.mockReset().mockResolvedValueOnce(list()).mockRejectedValueOnce(Error('offline'))
    mocks.tencent.mockResolvedValueOnce(quotes.slice(0, 1))
    const result = await fetchEastMoneyHot()
    expect(result.detail).toBe('missing')
    expect(mocks.em).toHaveBeenCalledTimes(2)
    expect(new URL(mocks.em.mock.calls[1][0]).searchParams.get('secids')).toBe('0.000001')
    expect(result.stocks.map(s => s.changePct)).toEqual([null, 0])
  })
})


it('resolves two distinct sessions across holidays and weekends', () => {
  setTradingCalendarForTests({ source: 'fixture', isTradingDay: day => ['2026-12-24', '2026-12-25'].includes(day) })
  try {
    for (const day of ['2026-12-26', '2026-12-27', '2026-12-28']) {
      expect(recentPoolDates(day)).toEqual({ current: '2026-12-25', previous: '2026-12-24' })
    }
  } finally {
    setTradingCalendarForTests(null)
  }
})

it('requires a complete denominator and counts only yesterday’s actual cohort', () => {
  const row = { code: '000001', consecutiveDays: 2 }
  const pool = { count: 1, stocks: [row] }
  expect(calculatePromotion({ count: 2, stocks: [row, { ...row, code: '600000' }] }, pool).rate).toBe(100)
  expect(() => calculatePromotion(pool, { ...pool, count: 2 })).toThrow('Incomplete')
  expect(() => calculatePromotion({ count: 2, stocks: [row, row] }, pool)).toThrow('duplicate')
  expect(() => calculatePromotion(pool, { count: 0, stocks: [] })).toThrow('denominator')
})

it('rejects missing and mismatched reported pool totals before computing promotion', () => {
  expect(checkedPoolTotal(0, 0)).toBe(0)
  for (const total of [undefined, null, 2, '1']) expect(() => checkedPoolTotal(total, 1)).toThrow('pool total')
})

it('does not carry forward the last session of an expired calendar', () => {
  setTradingCalendarForTests({ source: 'expired', isKnownDate: d => d <= '2026-12-25', isTradingDay: () => true })
  try {
    expect(recentPoolDates('2026-12-28').current).toBeUndefined()
  } finally {
    setTradingCalendarForTests(null)
  }
})

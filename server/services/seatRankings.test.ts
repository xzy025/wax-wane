import { beforeEach, describe, expect, it, vi } from 'vitest'
import { emFetch } from '../lib/emFetch'
import { fetchDailySeatAppearances, fetchTradingDates } from './moneyflow'
import { rankSeatAppearances, seatFeedbackPoint, summarizeSeatFeedback, type SeatRankingDay } from './seatRankings'

vi.mock('../lib/emFetch', async (original) => ({ ...await original<typeof import('../lib/emFetch')>(), emFetch: vi.fn() }))

// Keep the calendar fixture deterministic when Tencent or Sina is reachable.
vi.mock('../lib/llm', () => ({ fetchWithProxy: vi.fn().mockRejectedValue(new Error('offline fixture')) }))

const date = '2026-12-09'
const huatai = '华泰证券股份有限公司深圳彩田路证券营业部'
const lianchu = '联储证券股份有限公司深圳彩田路证券营业部'

it('uses index sessions for the 120-day window and supports a historical cutoff', async () => {
  const sessions = Array.from({ length: 210 }, (_, day) => new Date(Date.UTC(2026, 0, day + 1)))
    .filter((day) => day.getUTCDay() !== 0 && day.getUTCDay() !== 6)
    .map((day) => day.toISOString().slice(0, 10))
  const cutoff = sessions[130]
  vi.mocked(emFetch).mockResolvedValueOnce(new Response(JSON.stringify({
    data: { klines: [...sessions, cutoff].map((day) => `${day},1,1,1,1,1,1`) },
  })))
  const dates = await fetchTradingDates(cutoff)
  expect(dates).toEqual(sessions.slice(0, 131).reverse())
  expect(vi.mocked(emFetch).mock.calls.at(-1)?.[0]).toContain('secid=1.000300')
})

describe('full single-day seat disclosures', () => {
  beforeEach(() => vi.mocked(emFetch).mockReset())

  function row(reason = '日涨幅偏离', day = date) {
    return { TRADE_DATE: `${day} 00:00:00`, SECURITY_CODE: '000001', OPERATEDEPT_NAME: huatai, BUY: 100, EXPLANATION: reason }
  }

  function result(count: number, pages: number, data: ReturnType<typeof row>[]) {
    return new Response(JSON.stringify({ success: true, result: { count, pages, data } }))
  }

  it('fetches every page and removes cumulative disclosures before any ranking', async () => {
    vi.mocked(emFetch)
      .mockResolvedValueOnce(result(501, 2, Array.from({ length: 500 }, () => row('连续三个交易日内涨幅偏离值累计达20%'))))
      .mockResolvedValueOnce(result(501, 2, [row()]))
    expect(await fetchDailySeatAppearances(date, 'BUY')).toEqual([
      { code: '000001', seat: huatai, side: 'BUY', amount: 100, reason: '日涨幅偏离' },
    ])
    expect(vi.mocked(emFetch).mock.calls[1]?.[0]).toContain('pageNumber=2')
  })

  it('rejects truncated pages and a response returned for a different trading date', async () => {
    vi.mocked(emFetch).mockResolvedValueOnce(result(2, 1, [row()]))
    await expect(fetchDailySeatAppearances(date, 'BUY')).rejects.toThrow('不完整')
    vi.mocked(emFetch).mockResolvedValueOnce(result(1, 1, [row('换手率', '2026-12-08')]))
    await expect(fetchDailySeatAppearances(date, 'BUY')).rejects.toThrow('日期')
  })
})

describe('seat frequency and drill-down', () => {
  it('deduplicates stock-days per side and venue, retaining different brokerages on the same road', () => {
    const first: SeatRankingDay = {
      version: 1, date, source: 'fixture',
      stocks: [
        { code: '000001', name: '二板', consecutiveDays: 2 },
        { code: '000002', name: '首板', consecutiveDays: 1 },
        { code: '000003', name: '三板', consecutiveDays: 3 },
        { code: '000004', name: '四板', consecutiveDays: 4 },
      ],
      appearances: [
        { code: '000001', seat: huatai, side: 'BUY', amount: 100, reason: '日涨幅' },
        { code: '000001', seat: huatai, side: 'BUY', amount: 120, reason: '日换手' },
        { code: '000001', seat: huatai, side: 'SELL', amount: 50, reason: '日涨幅' },
        { code: '000001', seat: lianchu, side: 'BUY', amount: 70, reason: '日涨幅' },
        { code: '000001', seat: '联储证券股份有限公司深圳铜鼓路证券营业部', side: 'BUY', amount: 70, reason: '同营业部历史名称' },
        { code: '000002', seat: huatai, side: 'BUY', amount: 90, reason: '日涨幅' },
        { code: '000003', seat: huatai, side: 'BUY', amount: 200, reason: '日涨幅' },
        { code: '000004', seat: '机构专用', side: 'BUY', amount: 300, reason: '日涨幅' },
        { code: '000005', seat: huatai, side: 'BUY', amount: 300, reason: '炸板，未进收盘涨停池' },
      ],
    }
    const relay = rankSeatAppearances([first, { ...first, date: '2026-12-08' }], 'relay', huatai)
    expect(relay.eligibleBuyStockDays).toBe(6)
    expect(relay.entries).toEqual([
      { seat: huatai, buyCount: 4, sellCount: 2, activeDays: 2, buyShare: 4 / 6 },
      { seat: lianchu, buyCount: 2, sellCount: 0, activeDays: 2, buyShare: 2 / 6 },
    ])
    expect(relay.events[0]).toMatchObject({ date, code: '000001', boards: 2, buyAmount: 120, sellAmount: 50, reasons: ['日涨幅', '日换手'] })
    expect(relay.events[1]?.sellAmount).toBeNull()
    expect(rankSeatAppearances([first], 'relay', lianchu).events[0]?.reportedSeats).toHaveLength(2)
    expect(rankSeatAppearances([first], 'first').entries[0]?.buyCount).toBe(1)
    expect(rankSeatAppearances([first], 'all').eligibleBuyStockDays).toBe(4)
    expect(rankSeatAppearances([], 'all').entries).toEqual([])
  })
})

describe('event feedback', () => {
  it('distinguishes unavailable, unmatured and actual flat returns', () => {
    expect(seatFeedbackPoint(10).status).toBe('pending')
    expect(seatFeedbackPoint(10, date, { open: 10, close: 10, volume: 0 }).status).toBe('unavailable')
    expect(seatFeedbackPoint(10, date, { open: 11, close: 10, volume: 100 })).toMatchObject({ status: 'settled', closeReturn: 0 })
    expect(seatFeedbackPoint(10, date, { open: 11, close: 10, volume: 100 }).openReturn).toBeCloseTo(0.1)
  })

  it('keeps missing data outside the positive share denominator and counts zero as flat', () => {
    const settled = seatFeedbackPoint(10, date, { open: 10, close: 10, volume: 10 })
    const points = [settled, settled, settled, seatFeedbackPoint(10), seatFeedbackPoint(10, date)]
    expect(summarizeSeatFeedback(points, [0.03, 0, -0.02, null, null])).toEqual({
      samples: 3, pending: 1, unavailable: 1, medianExcess: 0, positiveShare: 1 / 3,
    })
  })
})

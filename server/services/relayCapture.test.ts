import { describe, it, expect, vi } from 'vitest'
import { calculateDays, cutoff, needsEarlierSession } from './relayCapture'
import { fetchPool, type Pools } from './relayPools'
import { mergeCapture } from './relayFive'
import { findGap } from './relayDaily'
import { validatePair } from './relayMatchedPools'
const date = '2026-12-28'
const a = { code: '000001', name: '样本' }
const b = { code: '600001', name: 'ST样本' }
const c = { code: '920001', name: '北交' }
const dates = ['2026-12-24', '2026-12-25', date]
const series = dates.map((date, i) => ({
  date,
  bjUp: i === 1 ? [c] : [],
  bjBroken: [],
  advancers: 5,
  decliners: 1,
  proxyPct: 2,
  turnover: 100,
  returns: { '000001': 1, '600001': 2, '920001': 3 },
  ranged: [a.code],
}))
const pools = new Map<string, Pools>(
  dates.map((date, i) => [
    date,
    { date, up: i === 0 ? [b] : i === 1 ? [a, b] : [a], broken: [], fetched: date },
  ]),
)
describe('五数补采', () => {
  it('extends the warm-up for a 13-board streak until its start is known', () => {
    const bars = Array.from({length:14}, (_, i) => ({...series[0],date:String(i)}))
    const days = bars.map(r=>r.date)
    const pairs = new Map(bars.map(({date}, i)=>[date,{date,up:[i?a:b],broken:[],fetched:date}]))
    expect(needsEarlierSession(days.slice(1,-1),pairs)).toBe(true)
    expect(needsEarlierSession(days.slice(0,-1),pairs)).toBe(false)
    expect(calculateDays(bars,pairs).at(-1)?.day.high).toBe(13)
  })
  it('never combines an A-share pair with the legacy Beijing supplement', () => {
    const native = new Map(pools)
    const pair: Pools = {
      date,
      source: 'tdx-screener',
      up: [{ ...a, boards: 4 }, c],
      broken: [b],
      fetched: date,
    }
    native.set(date, validatePair(pair, date))
    const { day } = calculateDays(
      series.map((s) => (s.date === date ? { ...s, bjUp: [c] } : s)),
      native,
    )[2]
    expect(day).toMatchObject({
      up: 2,
      broken: 1,
      brokenRate: 33.3,
      poolSource: 'tdx-screener',
      high: 4,
    })
    expect(() => validatePair({ ...pair, broken: [a] }, date)).toThrow()
    expect(() => validatePair({ ...pair, source: 'tdx-bars' }, date)).toThrow()
    expect(mergeCapture(undefined, { ...day, poolSource: undefined }, date).brokenRate).toBeNull()
    expect(findGap([{ ...day, poolSource: 'tdx-bars' }], dates[0], () => true)?.date).toBe(date)
  })
  it('retries a missing intermediate session even if the last one is complete', () => {
    const { day } = calculateDays(series, pools)[2]
    day.poolSource = 'tdx-bars'
    const gap = { ...day, date: dates[1], promotion: null }
    expect(findGap([gap, day], dates[0])).toEqual(gap)
    expect(findGap([gap, day], dates[1])).toBeUndefined()
  })
  it('uses closed sessions, only after 15:30 Shanghai', () => {
    expect(cutoff(Date.parse(date + 'T07:29:59Z'))).toBe('2026-12-27')
    expect(cutoff(Date.parse(date + 'T07:30:00Z'))).toBe(date)
  })
  it('uses strict cohorts, full returns and verified non-flat leaders', () => {
    const { day } = calculateDays(series, pools)[2]
    expect(day).toMatchObject({
      up: 1,
      first: 0,
      consecutive: 1,
      high: 2,
      emotion: 2,
      equal: 2,
      promotion: 100,
      oneToTwo: 100,
      twoToThree: null,
      method: 'e',
    })
    const partial = series.map((s) => ({ ...s, returns: {}, ranged: [], bjUp: null }))
    expect(calculateDays(partial, pools)[2].day).toMatchObject({
      up: null,
      brokenRate: null,
      equal: null,
      emotion: null,
      promotion: 100,
    })
    const missing = new Map(pools)
    missing.delete(dates[1])
    expect(calculateDays(series, missing)[2].day).toMatchObject({
      high: null,
      promotion: null,
      equal: null,
    })
  })
  it('keeps conflicting archive data and fills only missing metrics', () => {
    const { day } = calculateDays(series, pools)[2]
    const original = {
      ...day,
      broken: 1,
      brokenRate: 50,
      equal: null,
      promotion: 30,
      method: 'c' as const,
    }
    expect(mergeCapture(original, day, date)).toMatchObject({
      broken: 1,
      brokenRate: 50,
      equal: 2,
      promotion: 30,
      method: 'c',
      audit: expect.stringContaining('跨源差异'),
    })
    expect(original.equal).toBeNull()
  })
  it('rejects incorrect event dates, empty, truncated and duplicate lists', async () => {
    const time = String(Date.parse(date + 'T02:00:00Z') / 1000)
    const row = { ...a, first_limit_up_time: time, last_limit_up_time: time }
    const request = (info: unknown[], total = info.length) =>
      vi.fn(async () => Response.json({ status_code: 0, data: { page: { page: 1, total }, info } }))
    expect(await fetchPool(date, 'limit_up_pool', request([row]))).toEqual([a])
    for (const mock of [
      request([]),
      request([row], 2),
      request([row, row]),
      request([{ ...row, last_limit_up_time: '0' }]),
    ]) {
      await expect(fetchPool(date, 'limit_up_pool', mock)).rejects.toThrow()
    }
  })
})

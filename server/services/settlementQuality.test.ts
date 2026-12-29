import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { setTradingCalendarForTests } from './tradingCalendar'
import { captureMetadata } from './settlementClock'
import { validSettlementArchive } from './settlementQuality'
const date = '2026-09-07'
const dates = ['2026-09-01', '2026-09-02', '2026-09-03', '2026-09-04', date]
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(date + 'T15:20:00+08:00'))
  setTradingCalendarForTests({ source: 'fixture', isKnownDate: () => true, isTradingDay: (d) => dates.includes(d) })
})
afterEach(() => {
  vi.useRealTimers()
  setTradingCalendarForTests(null)
})
it('rejects weak forward archives and future signal inputs', () => {
  expect(validSettlementArchive({ asof: date, overall: {} }, date, 'forward')).toBe(false)
  const forward = { asof: date, overall: { n: 0 }, snapshotCount: 1, strategies: [{ picks: [{ asof: '2026-09-08', exitDate: '' }] }] }
  expect(validSettlementArchive(forward, date, 'forward')).toBe(false)
  forward.strategies[0].picks[0].asof = date
  expect(validSettlementArchive(forward, date, 'forward')).toBe(true)
})
it('requires all five confirmed benchmark dates and distinct current board rows', () => {
  const generatedAt = new Date().toISOString()
  const cells = dates.map((date) => ({ date, chg: 0 }))
  const result = { asof: date, generatedAt, dates, ...captureMetadata(Date.now(), 'daily-bars', generatedAt),
    archiveStage: 'settled', benchmark: { cells }, rows: [{ code: 'BK0001', cells }] }
  const valid = (overrides: object) => validSettlementArchive({ ...result, ...overrides }, date, 'tempo')
  expect(valid({})).toBe(true)
  expect(valid({ dates: dates.slice(0, 4) })).toBe(false)
  expect(valid({ dates: [dates[0], dates[1], dates[2], dates[2], date] })).toBe(false)
  expect(valid({ benchmark: { cells: cells.slice(0, 4) } })).toBe(false)
  expect(valid({ rows: [...result.rows, ...result.rows] })).toBe(false)
  expect(valid({ rows: [{ code: 'BK0001', cells: cells.slice(0, 4) }] })).toBe(false)
  expect(valid({ capture: undefined })).toBe(false)
  expect(valid({ archiveStage: 'preview' })).toBe(false)
})
it('does not accept empty review or missing ladder eligibility', () => {
  expect(validSettlementArchive({ asof: date, overnight: [], calendar: [] }, date, 'review')).toBe(false)
  expect(validSettlementArchive({ asof: date, generatedAt: date }, date, 'ladder')).toBe(false)
})
it('core-settled is distinct from formal eligibility', () => {
  const result = { asof: date, generatedAt: new Date().toISOString(), stocks: [{}], archiveStage: 'core-settled', formalSignalEligible: false,
    quality: { sourceDate: date, coreDataComplete: true, settled: true, sentimentStatus: 'full', limitFieldsComplete: true,
      klineTotal: 1, klineComplete: 1, receivedAt: new Date().toISOString(), adjustment: 'raw' } }
  expect(validSettlementArchive(result, date, 'ladder')).toBe(true)
  expect(validSettlementArchive({ ...result, quality: { ...result.quality, receivedAt: date } }, date, 'ladder')).toBe(false)
  expect(validSettlementArchive({ ...result, quality: { ...result.quality, receivedAt: date + 'T06:59:59.000Z' } }, date, 'ladder')).toBe(false)
  result.formalSignalEligible = true
  expect(validSettlementArchive(result, date, 'ladder')).toBe(false)
})

it('allows only pinned pre-auction frozen enrichment across the date boundary', () => {
  const next = '2026-09-08'
  vi.setSystemTime(new Date(next + 'T10:00:00+08:00'))
  setTradingCalendarForTests({ source: 'exchange', isKnownDate: () => true, isTradingDay: (d) => d === date || d === next })
  const revision = {
    asof: date, generatedAt: next + 'T08:30:00+08:00', archived: true, ruleVersion: 'limit-ladder-v6',
    revision: 2, supersedes: '/previous/analysis-limit-ladder-v6.json', stocks: [{ code: '600001' }],
    archiveStage: 'core-settled', formalSignalEligible: false,
    quality: { sourceDate: date, coreDataComplete: true, settled: true, sentimentStatus: 'full', limitFieldsComplete: true,
      klineTotal: 1, klineComplete: 1, receivedAt: date + 'T15:31:00+08:00', adjustment: 'qfq' },
  }
  const valid = (delta: object) => validSettlementArchive({ ...revision, ...delta }, date, 'ladder')
  expect(valid({})).toBe(true)
  expect(valid({ generatedAt: next + 'T09:14:59+08:00' })).toBe(true)
  expect(valid({ generatedAt: next + 'T09:15:00+08:00' })).toBe(false)
  expect(valid({ generatedAt: next + 'T10:00:01+08:00' })).toBe(false)
  expect(valid({ revision: 1 })).toBe(false)
  expect(valid({ supersedes: null })).toBe(false)
  expect(valid({ supersedes: 'analysis-limit-ladder-v5.json' })).toBe(false)
  expect(valid({ quality: { ...revision.quality, receivedAt: next + 'T08:00:00+08:00' } })).toBe(false)
  setTradingCalendarForTests({ source: 'incomplete', isKnownDate: (d) => d === date, isTradingDay: () => true })
  expect(valid({})).toBe(false)
})

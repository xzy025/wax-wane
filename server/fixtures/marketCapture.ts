/** Deterministic post-close fixtures shared by the journal and output validator. */
import { afterEach, beforeEach, vi } from 'vitest'
import { setTradingCalendarForTests } from '../services/tradingCalendar'

export function installCaptureFixture(asof: string) {
  const dates: string[] = []
  for (let ms = Date.parse(asof); dates.length < 5; ms -= 86_400_000) {
    const day = new Date(ms)
    if (day.getUTCDay() % 6 !== 0) dates.unshift(day.toISOString().slice(0, 10))
  }
  const generatedAt = new Date(asof + 'T15:20:00+08:00').toISOString()
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(generatedAt))
    setTradingCalendarForTests({ source: 'test', isKnownDate: () => true, isTradingDay: (d) => dates.includes(d) })
  })
  afterEach(() => { vi.useRealTimers(); setTradingCalendarForTests(null) })
  const metadata = (source: string) => ({
    asof, generatedAt, archiveStage: 'settled',
    capture: { source, version: 1, startedAt: generatedAt, observedAt: generatedAt, calendarSource: 'test', calendarVersion: null },
  })
  const indices = ['000001', '399001', '399006'].map((code) => ({
    code, name: code, changePct: 1.2, price: 100, dataAsOf: asof, quoteTime: '15:00:03',
  }))
  const cells = dates.map((date) => ({ date, chg: 1 }))
  return {
    review: { ...metadata('tencent'), marketDataAsOf: asof, ashare: { indices }, calendar: [], asia: [], news: [], dragonTiger: [], overnight: [] },
    structure: { ...metadata('eastmoney'), boardTotal: 1, hsCount: 1, hwCount: 0, lsCount: 0, lwCount: 0, dataAsOf: asof, qualityPassed: true, topHs: [], topLs: [] },
    tempo: { ...metadata('daily-bars'), dates, benchmark: { cells }, rows: [{ code: 'BK1001', cells }] },
    forward: { asof, overall: { n: 1 }, snapshotCount: 1, strategies: [] },
    ladder: { asof, generatedAt, archived: true, revision: 1, ruleVersion: 'limit-ladder-v6', archiveStage: 'core-settled', formalSignalEligible: false,
      stocks: [{ code: '600001' }], quality: { sourceDate: asof, coreDataComplete: true, settled: true,
        sentimentStatus: 'full', limitFieldsComplete: true, klineTotal: 1, klineComplete: 1, receivedAt: generatedAt, adjustment: 'raw' } },
  }
}

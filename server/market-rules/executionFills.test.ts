import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { netRoundTripPnl, simulateNextSessionFill } from './executionFills'
import { setTradingCalendarForTests } from '../services/tradingCalendar'
import type { Bar } from '../services/taMath'

const next = (overrides: Partial<Bar> = {}): Bar => ({
  date: '2026-09-09',
  open: 10.2,
  high: 10.6,
  low: 10.1,
  close: 10.4,
  volume: 1000,
  adjustment: 'raw',
  ...overrides,
})

describe('next-session fills', () => {
  const base = { code: '600001', signalDate: '2026-09-08', signalClose: 10, previousClose: 10 }
  beforeEach(() => {
    const dates = new Set(['2026-09-04', '2026-09-08', '2026-09-09', '2026-09-10', '2026-09-11', '2026-09-14'])
    setTradingCalendarForTests({ source: 'fixture', isTradingDay: (date) => dates.has(date) })
  })
  afterEach(() => setTradingCalendarForTests(null))

  it('accepts only the next confirmed session, including across a holiday', () => {
    for (const date of ['2026-09-07', base.signalDate, '2026-09-10', 'not-a-date']) {
      expect(simulateNextSessionFill({ ...base, nextBar: next({ date }) }))
        .toMatchObject({ includeInPerformance: false, entry: null, costCny: null })
    }
    const holiday = { ...base, signalDate: '2026-09-04', nextBar: next({ date: '2026-09-08' }) }
    expect(simulateNextSessionFill(holiday).status).toBe('filled')
    setTradingCalendarForTests({
      source: 'partial', isTradingDay: (date) => date === '2026-09-04' || date === '2026-09-08',
      isKnownDate: (date) => date !== '2026-09-07',
    })
    expect(simulateNextSessionFill(holiday).includeInPerformance).toBe(false)
    setTradingCalendarForTests({ source: 'weekdays-only', isTradingDay: () => true, isKnownDate: () => false })
    expect(simulateNextSessionFill({ ...base, nextBar: next() }).includeInPerformance).toBe(false)
  })

  it('does not assume an IPO has aged five sessions over a weekend or holiday', () => {
    const security = { listingDate: '2026-09-04' }
    const fill = (signalDate: string, date: string) => simulateNextSessionFill({ ...base, security, signalDate, nextBar: next({ date }) })
    expect(fill('2026-09-10', '2026-09-11').includeInPerformance).toBe(false)
    expect(fill('2026-09-11', '2026-09-14').includeInPerformance).toBe(true)
  })

  it('excludes unknown provenance, inconsistent bars, invalid prices and quantities', () => {
    const invalid: Partial<Bar>[] = [
      { adjustment: undefined }, { adjustment: 'unknown' }, { adjustment: 'hfq' }, { settled: false },
      { suspended: true }, { tradable: false }, { volume: 0 }, { volume: Infinity },
      { open: NaN }, { high: Infinity }, { low: -1 }, { close: 10.001 }, { low: 10.3 },
      { high: 11.01 }, { low: 8.99 },
    ]
    for (const values of invalid) {
      expect(simulateNextSessionFill({ ...base, nextBar: next(values) }))
        .toMatchObject({ includeInPerformance: false, entry: null, costCny: null })
    }
    for (const overrides of [{ shares: -1 }, { shares: 0.5 }, { trigger: NaN }, { trigger: 10.005 }, { previousClose: Infinity }]) {
      expect(simulateNextSessionFill({ ...base, ...overrides, nextBar: next() }).includeInPerformance).toBe(false)
    }
    expect(simulateNextSessionFill({ ...base, nextBar: next({ adjustment: 'none' }) }).status).toBe('filled')
  })

  it('rejects the exact limit and impossible prices, not the adjacent valid tick', () => {
    const fill = (price: number, side: 'buy' | 'sell') => simulateNextSessionFill({
      ...base, previousClose: 10.04, side, nextBar: next({ open: price, high: price, low: price, close: price }),
    })
    expect([11.03, 11.04, 11.05].map((price) => fill(price, 'buy').status)).toEqual(['filled', 'unfilled', 'skipped'])
    expect([9.03, 9.04, 9.05].map((price) => fill(price, 'sell').status)).toEqual(['skipped', 'unfilled', 'filled'])
  })

  it('fills the next open, keeps the signal close, and charges costs', () => {
    const fill = simulateNextSessionFill({
      code: '600001',
      signalDate: '2026-09-08',
      signalClose: 10,
      previousClose: 10,
      nextBar: next(),
      shares: 100,
      group: 'breakout',
    })
    expect(fill.status).toBe('filled')
    expect(fill.entry).toBe(10.2)
    expect(fill.entry).not.toBe(fill.signalClose)
    expect(fill.includeInPerformance).toBe(true)
    expect(fill.costCny).toBeGreaterThan(0)

    const round = netRoundTripPnl({ entryPrice: 10.2, exitPrice: 11, shares: 100, entryDate: '2026-09-09', exitDate: '2026-09-10' })
    expect(round.costCny).toBeGreaterThan(0)
    expect(round.netCny).toBeLessThan(round.grossCny)
  })

  it('does not fill a limit-up buy, a limit-down sell, a qfq bar, or a monitor group', () => {
    const sealed = next({ open: 11, high: 11, low: 11, close: 11 })
    expect(simulateNextSessionFill({
      code: '600001', signalDate: '2026-09-08', signalClose: 10, previousClose: 10, nextBar: sealed, group: 'breakout',
    }).reasons).toContain('涨停价买入无法成交')

    const down = next({ open: 9, high: 9, low: 9, close: 9 })
    expect(simulateNextSessionFill({
      code: '600001', signalDate: '2026-09-08', signalClose: 10, previousClose: 10, nextBar: down, side: 'sell', group: 'breakout',
    }).reasons).toContain('跌停价卖出无法成交')

    expect(simulateNextSessionFill({
      code: '600001', signalDate: '2026-09-08', signalClose: 10, previousClose: 10, nextBar: next({ adjustment: 'qfq' }), group: 'breakout',
    }).status).toBe('skipped')

    const monitor = simulateNextSessionFill({
      code: '600001', signalDate: '2026-09-08', signalClose: 10, previousClose: 10, nextBar: next(), group: 'trigger',
    })
    expect(monitor.status).toBe('monitor-only')
    expect(monitor.includeInPerformance).toBe(false)
    expect(monitor.entry).toBeNull()
  })

  it('uses a confirmation trigger and leaves a missing next bar pending', () => {
    const triggered = simulateNextSessionFill({
      code: '600001', signalDate: '2026-09-08', signalClose: 10, previousClose: 10, nextBar: next(), trigger: 10.4, group: 'bhold',
    })
    expect(triggered.entry).toBe(10.4)
    const missed = simulateNextSessionFill({
      code: '600001', signalDate: '2026-09-08', signalClose: 10, previousClose: 10, nextBar: next({ high: 10.3, close: 10.3 }), trigger: 10.4, group: 'bhold',
    })
    expect(missed.status).toBe('unfilled')
    expect(simulateNextSessionFill({
      code: '600001', signalDate: '2026-09-08', signalClose: 10, previousClose: 10, nextBar: null, group: 'breakout',
    }).status).toBe('pending')
  })
})

import { describe, expect, it } from 'vitest'
import { netRoundTripPnl, simulateNextSessionFill } from './executionFills'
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
      code: '600001', signalDate: '2026-09-08', signalClose: 10, previousClose: 10, nextBar: next({ high: 10.3 }), trigger: 10.4, group: 'bhold',
    })
    expect(missed.status).toBe('unfilled')
    expect(simulateNextSessionFill({
      code: '600001', signalDate: '2026-09-08', signalClose: 10, previousClose: 10, nextBar: null, group: 'breakout',
    }).status).toBe('pending')
  })
})

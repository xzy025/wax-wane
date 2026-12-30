import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTradingCalendarForTests } from '../../services/tradingCalendar'
import { resetMarketCenterHealthStore } from './healthStore'
import { resetMarketCenterStore } from './store'
import { marketCenterPhaseAt } from './phase'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ensureSettledAShare,
  marketCenterIntradayActive,
  marketCenterSettlementDue,
  resetMarketCenterSchedulerState,
  runMarketCenterSchedulerTick,
} from './scheduler'
import { resetMarketCenterModeCache } from './mode'

afterEach(() => {
  vi.unstubAllEnvs()
  setTradingCalendarForTests(null)
  resetMarketCenterModeCache()
  resetMarketCenterSchedulerState()
  vi.restoreAllMocks()
})

describe('market-center scheduler windows', () => {
  it('is active in morning and afternoon sessions only', () => {
    // 2026-12-30 is Wednesday.
    expect(marketCenterIntradayActive(Date.parse('2026-12-30T01:29:00Z'))).toBe(false) // 09:29 SH
    expect(marketCenterIntradayActive(Date.parse('2026-12-30T01:30:00Z'))).toBe(true) // 09:30
    expect(marketCenterIntradayActive(Date.parse('2026-12-30T03:29:00Z'))).toBe(true) // 11:29
    expect(marketCenterIntradayActive(Date.parse('2026-12-30T03:30:00Z'))).toBe(false) // 11:30 lunch
    expect(marketCenterIntradayActive(Date.parse('2026-12-30T05:00:00Z'))).toBe(true) // 13:00
    expect(marketCenterIntradayActive(Date.parse('2026-12-30T07:00:00Z'))).toBe(false) // 15:00
  })

  it('uses the confirmed archive window even when retrying after 16:00', () => {
    setTradingCalendarForTests({ source: 'test', isTradingDay: () => true, isKnownDate: () => true })
    const at = (time: string) => Date.parse('2026-12-30T' + time + '+08:00')
    expect(marketCenterSettlementDue(at('15:09:59'))).toBe(false)
    expect(marketCenterSettlementDue(at('15:10:00'))).toBe(true)
    expect(marketCenterSettlementDue(at('16:30:00'))).toBe(true)
    expect(marketCenterPhaseAt(at('16:30:00'))).toBe('settlement')
    expect(marketCenterSettlementDue(at('23:30:00'))).toBe(false)
    setTradingCalendarForTests({ source: 'test', isTradingDay: () => true, isKnownDate: () => false })
    expect(marketCenterSettlementDue(at('15:10:00'))).toBe(false)
  })

  it('keeps the closing hotlist independent and deduplicates A-share attempts across restarts', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-close-'))
    try {
      vi.stubEnv('MARKET_CENTER_ROOT', root)
      vi.stubEnv('MARKET_CENTER_MODE', 'local')
      setTradingCalendarForTests({ source: 'test', isTradingDay: () => true, isKnownDate: () => true })
      resetMarketCenterHealthStore(root)
      resetMarketCenterStore(root)
      const collect = vi.spyOn(await import('./collector'), 'collectMarketCenterDataset')
        .mockImplementation(async dataset => ({ ok: false, dataset, kind: 'transport', reason: 'offline' }))
      const date = '2026-12-30'
      const early = Date.parse(date + 'T15:02:00+08:00')
      const now = Date.parse(date + 'T15:10:00+08:00')
      await runMarketCenterSchedulerTick(early)
      await runMarketCenterSchedulerTick(now)
      expect(collect.mock.calls.map(([name]) => name)).toEqual(['hotlist'])
      await expect(ensureSettledAShare(date, early, 1, 90000)).rejects.toThrow()
      await expect(ensureSettledAShare(date, now, 1, 90000)).rejects.toThrow('transport')
      resetMarketCenterStore(root)
      await expect(ensureSettledAShare(date, now, 1, 90000)).rejects.toThrow()
      await expect(ensureSettledAShare(date, now + 120000, 2, 90000)).rejects.toThrow('transport')
      expect(collect.mock.calls.map(([name]) => name)).toEqual(['hotlist', 'ashare', 'ashare'])
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('no-ops outside local mode', async () => {
    vi.stubEnv('MARKET_CENTER_MODE', 'legacy')
    resetMarketCenterModeCache()
    const spy = vi.spyOn(await import('./collector'), 'collectMarketCenterDataset')
    await runMarketCenterSchedulerTick(Date.parse('2026-12-30T02:00:00Z'))
    expect(spy).not.toHaveBeenCalled()
  })
})

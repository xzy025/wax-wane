import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  marketCenterIntradayActive,
  marketCenterSettlementDue,
  resetMarketCenterSchedulerState,
  runMarketCenterSchedulerTick,
} from './scheduler'
import { resetMarketCenterModeCache } from './mode'

afterEach(() => {
  delete process.env.MARKET_CENTER_MODE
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
    expect(marketCenterSettlementDue(Date.parse('2026-12-30T07:02:00Z'))).toBe(true)
  })

  it('no-ops outside local mode', async () => {
    process.env.MARKET_CENTER_MODE = 'legacy'
    resetMarketCenterModeCache()
    const spy = vi.spyOn(await import('./collector'), 'collectMarketCenterDataset')
    await runMarketCenterSchedulerTick(Date.parse('2026-12-30T02:00:00Z'))
    expect(spy).not.toHaveBeenCalled()
  })
})

import { isTradingDayAt, shanghaiClockAt } from '../../services/tradingCalendar'
import { collectMarketCenterDataset } from './collector'
import { getMarketCenterMode } from './mode'
import { getMarketCenterHealthStore } from './healthStore'
import type { MarketCenterDataset } from './types'

const INTRADAY_INTERVAL_MS = 60_000
/** Stagger hotlist 20s after ashare within the same minute slot. */
const HOTLIST_OFFSET_MS = 20_000

let lastAshareSlot = ''
let lastHotlistSlot = ''
let lastSettlementKey = ''

export function resetMarketCenterSchedulerState(): void {
  lastAshareSlot = ''
  lastHotlistSlot = ''
  lastSettlementKey = ''
}

export function marketCenterIntradayActive(nowMs = Date.now()): boolean {
  if (!isTradingDayAt(nowMs)) return false
  const { minutes } = shanghaiClockAt(nowMs)
  const morning = minutes >= 9 * 60 + 30 && minutes < 11 * 60 + 30
  const afternoon = minutes >= 13 * 60 && minutes < 15 * 60
  return morning || afternoon
}

export function marketCenterSettlementDue(nowMs = Date.now()): boolean {
  if (!isTradingDayAt(nowMs)) return false
  const { minutes } = shanghaiClockAt(nowMs)
  // One settlement reconciliation pass after the close, before late moneyflow polls.
  return minutes >= 15 * 60 && minutes < 15 * 60 + 5
}

function slotKey(dataset: MarketCenterDataset, nowMs: number): string {
  const tradeDay = new Date(nowMs + 8 * 3_600_000).toISOString().slice(0, 10)
  const slot = Math.floor(nowMs / INTRADAY_INTERVAL_MS)
  return `${dataset}:${tradeDay}:${slot}`
}

/**
 * Coordinator tick for local market-center collection.
 * No-op in legacy/shadow. Does not run during 09:15–09:30 auction reserve.
 * Page visits never call this.
 */
export async function runMarketCenterSchedulerTick(nowMs = Date.now()): Promise<void> {
  if (getMarketCenterMode() !== 'local') return
  if (!isTradingDayAt(nowMs)) return

  const { minutes } = shanghaiClockAt(nowMs)
  // Auction reserve: do not start intraday collection loops.
  if (minutes >= 9 * 60 + 15 && minutes < 9 * 60 + 30) return

  const health = getMarketCenterHealthStore()

  if (marketCenterIntradayActive(nowMs)) {
    const ashareKey = slotKey('ashare', nowMs)
    if (ashareKey !== lastAshareSlot) {
      lastAshareSlot = ashareKey
      health.setNextDue('ashare', new Date(nowMs + INTRADAY_INTERVAL_MS).toISOString())
      await collectMarketCenterDataset('ashare', { nowMs })
    }

    // Hotlist staggered
    const hotlistNow = nowMs - HOTLIST_OFFSET_MS
    if (marketCenterIntradayActive(hotlistNow)) {
      const hotKey = slotKey('hotlist', hotlistNow)
      if (hotKey !== lastHotlistSlot) {
        lastHotlistSlot = hotKey
        health.setNextDue('hotlist', new Date(nowMs + INTRADAY_INTERVAL_MS).toISOString())
        await collectMarketCenterDataset('hotlist', { nowMs })
      }
    }
    return
  }

  if (marketCenterSettlementDue(nowMs)) {
    const day = new Date(nowMs + 8 * 3_600_000).toISOString().slice(0, 10)
    const key = `settlement:${day}`
    if (key === lastSettlementKey) return
    lastSettlementKey = key
    await collectMarketCenterDataset('ashare', { nowMs })
    await collectMarketCenterDataset('hotlist', { nowMs })
  }
}

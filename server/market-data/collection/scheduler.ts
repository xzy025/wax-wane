import { isTradingDayAt, shanghaiClockAt } from '../../services/tradingCalendar'
import { todayShanghai } from '../../lib/time'
import { collectMarketCenterDataset } from './collector'
import { getMarketCenterMode } from './mode'
import { getMarketCenterHealthStore } from './healthStore'
import { resolveMarketCenterRoot } from './paths'
import { tryClaimCollectionSlot } from './slotDedup'
import type { MarketCenterDataset } from './types'

const INTRADAY_INTERVAL_MS = 60_000
/** Stagger hotlist 20s after ashare within the same minute slot. */
const HOTLIST_OFFSET_MS = 20_000

export function resetMarketCenterSchedulerState(): void {
  // Slot dedup is persistent on disk; nothing process-local to clear for correctness.
  // Kept for test API compatibility.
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

export function collectionSlotId(dataset: MarketCenterDataset, nowMs: number, kind: 'intraday' | 'settlement' = 'intraday'): string {
  const tradeDay = todayShanghai(nowMs)
  if (kind === 'settlement') return `settlement:${tradeDay}`
  const slot = Math.floor(nowMs / INTRADAY_INTERVAL_MS)
  return `${dataset}:${tradeDay}:${slot}`
}

async function claimAndCollect(
  dataset: MarketCenterDataset,
  nowMs: number,
  slotId: string,
): Promise<boolean> {
  const root = resolveMarketCenterRoot()
  const tradeDate = todayShanghai(nowMs)
  const claimed = tryClaimCollectionSlot({
    root,
    dataset,
    tradeDate,
    slotId,
    owner: `pid:${process.pid}:scheduler`,
  })
  if (!claimed) return false
  getMarketCenterHealthStore().setNextDue(dataset, new Date(nowMs + INTRADAY_INTERVAL_MS).toISOString())
  await collectMarketCenterDataset(dataset, { nowMs, root })
  return true
}

/**
 * Coordinator tick for local market-center collection.
 * No-op in legacy/shadow. Does not run during 09:15–09:30 auction reserve.
 * Page visits never call this.
 * Slot claims are durable so multi-process ticks and restarts cannot double-collect.
 */
export async function runMarketCenterSchedulerTick(nowMs = Date.now()): Promise<void> {
  if (getMarketCenterMode() !== 'local') return
  if (!isTradingDayAt(nowMs)) return

  const { minutes } = shanghaiClockAt(nowMs)
  // Auction reserve: do not start intraday collection loops.
  if (minutes >= 9 * 60 + 15 && minutes < 9 * 60 + 30) return

  if (marketCenterIntradayActive(nowMs)) {
    await claimAndCollect('ashare', nowMs, collectionSlotId('ashare', nowMs, 'intraday'))

    // Hotlist staggered
    const hotlistNow = nowMs - HOTLIST_OFFSET_MS
    if (marketCenterIntradayActive(hotlistNow)) {
      await claimAndCollect('hotlist', nowMs, collectionSlotId('hotlist', hotlistNow, 'intraday'))
    }
    return
  }

  if (marketCenterSettlementDue(nowMs)) {
    const slotId = collectionSlotId('ashare', nowMs, 'settlement')
    // One shared settlement slot key; both datasets claim independently under that minute.
    await claimAndCollect('ashare', nowMs, `${slotId}:ashare`)
    await claimAndCollect('hotlist', nowMs, `${slotId}:hotlist`)
  }
}

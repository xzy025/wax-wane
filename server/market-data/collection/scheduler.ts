import { captureTime, inSettlementWindow } from '../../services/settlementClock'
import { validReviewIndices } from '../../services/settlementQuality'
import { settlementDeadlineAt, settlementNextRetryAt } from '../../services/settlementArchiveRetry'
import { readLatestAShare } from './reader'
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
  return inSettlementWindow(nowMs)
}

function hotListCloseDue(nowMs: number): boolean {
  const { minutes } = shanghaiClockAt(nowMs)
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

function hasSettledAShare(date: string, nowMs: number): boolean {
  const read = readLatestAShare({ allowEmpty: true, nowMs })
  const { indices, quality } = read.data
  const q = quality.indices
  const observed = captureTime(q.receivedAt)
  return !read.stale && read.snapshot?.tradeDate === date && read.snapshot.phase === 'settlement' &&
    q.status === 'full' && !q.stale && q.asOf === date &&
    observed <= nowMs && inSettlementWindow(observed) && todayShanghai(observed) === date &&
    validReviewIndices(indices, q.source, date, observed)
}

/** Only the archive pipeline initiates this read-through. Each retry has its
 * own durable claim, so a failed attempt cannot consume the whole day's slot. */
export async function ensureSettledAShare(date: string, nowMs: number, attempt: number, budgetMs: number): Promise<void> {
  if (getMarketCenterMode() !== 'local') return
  if (!marketCenterSettlementDue(nowMs) || todayShanghai(nowMs) !== date) throw new Error('不在当日收盘采集窗口')
  if (hasSettledAShare(date, nowMs)) return
  const root = resolveMarketCenterRoot()
  const slotId = collectionSlotId('ashare', nowMs, 'settlement') + ':ashare:' + attempt
  const deadlineMs = Math.min(45_000, budgetMs, settlementDeadlineAt(date) - nowMs)
  if (deadlineMs <= 0) throw new Error('收盘行情采集已超时')
  const claimed = tryClaimCollectionSlot({ root, dataset: 'ashare', tradeDate: date, slotId })
  const health = getMarketCenterHealthStore()
  if (claimed) {
    const retry = settlementNextRetryAt(date, attempt, nowMs)
    health.setNextDue('ashare', retry === null ? null : new Date(retry).toISOString())
    const result = await collectMarketCenterDataset('ashare', { nowMs, root, deadlineMs })
    if (!result.ok) throw new Error('收盘行情采集失败 ' + result.kind)
  }
  // Check the published data even after a successful transport or another writer's claim.
  if (!hasSettledAShare(date, Date.now())) throw new Error('缺少已核验的收盘指数快照')
  health.setNextDue('ashare', null)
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

  // A-share settlement is coordinated with the archive attempt, not this tick.
  if (hotListCloseDue(nowMs)) {
    const slotId = collectionSlotId('hotlist', nowMs, 'settlement')
    await claimAndCollect('hotlist', nowMs, slotId + ':hotlist')
  }
}

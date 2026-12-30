import type { AShareData } from '../../services/ashare'
import type { HotListData } from '../../services/hotlist'
import type { DataComponentQuality } from '../dataQuality'
import { fallbackComponentFromPrevious } from './freshness'

/** Only true unknown/failure states may fall back. Confirmed empty is a valid observation. */
function isUnavailable(q: DataComponentQuality | undefined): boolean {
  return !q || q.status === 'unavailable'
}

function sameTradeDate(q: DataComponentQuality | undefined, tradeDate: string | undefined): boolean {
  if (!tradeDate) return true
  const asOf = q?.asOf?.trim()
  return Boolean(asOf && asOf === tradeDate)
}

function copyQuality(
  component: string,
  previous: DataComponentQuality | undefined,
  reason: string,
): DataComponentQuality | null {
  return fallbackComponentFromPrevious(component, previous, reason)
}

export interface FieldFallbackOptions {
  /** Snapshot trade date being published. Cross-day strategy fields must not mix in. */
  tradeDate: string
}

/**
 * Fill missing/unavailable ashare fields from the last valid same-day observation.
 * Preserves original source, times, derived and marks stale.
 * Confirmed empty/zero observations are never backfilled.
 * Strategy fields never cross trade dates.
 * volumeHistory and totalTurnover fall back independently; current valid values win.
 */
export function applyAShareFieldFallback(
  current: AShareData,
  previous: AShareData | null | undefined,
  options?: FieldFallbackOptions,
): AShareData {
  if (!previous) return current
  const tradeDate = options?.tradeDate
  const reason = 'field-level fallback to last valid observation'
  let next: AShareData = {
    ...current,
    quality: { ...current.quality },
  }

  if (isUnavailable(current.quality.indices) && previous.indices.length > 0 && sameTradeDate(previous.quality.indices, tradeDate)) {
    const q = copyQuality('indices', previous.quality.indices, reason)
    if (q) next = { ...next, indices: previous.indices, quality: { ...next.quality, indices: q } }
  }

  if (
    isUnavailable(current.quality.breadth)
    && previous.advance != null
    && sameTradeDate(previous.quality.breadth, tradeDate)
  ) {
    const q = copyQuality('breadth', previous.quality.breadth, reason)
    if (q) {
      next = {
        ...next,
        advance: previous.advance,
        decline: previous.decline,
        flat: previous.flat,
        quality: { ...next.quality, breadth: q },
      }
    }
  }

  if (
    isUnavailable(current.quality.limitUp)
    && previous.limitUpStocks != null
    && sameTradeDate(previous.quality.limitUp, tradeDate)
  ) {
    const q = copyQuality('limitUp', previous.quality.limitUp, reason)
    if (q) {
      next = {
        ...next,
        limitUpCount: previous.limitUpCount,
        limitUpStocks: previous.limitUpStocks,
        quality: { ...next.quality, limitUp: q },
      }
    }
  }

  if (
    isUnavailable(current.quality.limitDown)
    && previous.limitDownStocks != null
    && sameTradeDate(previous.quality.limitDown, tradeDate)
  ) {
    const q = copyQuality('limitDown', previous.quality.limitDown, reason)
    if (q) {
      next = {
        ...next,
        limitDownCount: previous.limitDownCount,
        limitDownStocks: previous.limitDownStocks,
        quality: { ...next.quality, limitDown: q },
      }
    }
  }

  if (
    isUnavailable(current.quality.promotion)
    && previous.promotionRate != null
    && sameTradeDate(previous.quality.promotion, tradeDate)
  ) {
    const q = copyQuality('promotion', previous.quality.promotion, reason)
    if (q) {
      next = {
        ...next,
        promotionRate: previous.promotionRate,
        promotedCount: previous.promotedCount,
        promotionTotal: previous.promotionTotal,
        quality: { ...next.quality, promotion: { ...q, derived: true } },
      }
    }
  }

  // Independent volume sides: never let an older value overwrite a newer valid one.
  let volumeHistory = current.volumeHistory
  let totalTurnover = current.totalTurnover
  let volumeQuality = current.quality.volume
  let volumeHistoryQuality = current.quality.volumeHistory ?? current.quality.volume
  let totalTurnoverQuality = current.quality.totalTurnover ?? current.quality.volume
  const prevSameDay = sameTradeDate(previous.quality.volume, tradeDate)
  let historyBackfilled = false
  let turnoverBackfilled = false

  if (volumeHistory == null && previous.volumeHistory != null && prevSameDay) {
    const q = copyQuality('volumeHistory', previous.quality.volumeHistory ?? previous.quality.volume, reason + ' (volumeHistory)')
    if (q) {
      volumeHistory = previous.volumeHistory
      volumeHistoryQuality = q
      historyBackfilled = true
      if (isUnavailable(volumeQuality)) volumeQuality = q
    }
  }

  if (totalTurnover == null && previous.totalTurnover != null && prevSameDay) {
    const q = copyQuality('totalTurnover', previous.quality.totalTurnover ?? previous.quality.volume, reason + ' (totalTurnover)')
    if (q) {
      totalTurnover = previous.totalTurnover
      totalTurnoverQuality = { ...q, status: 'stale', stale: true }
      turnoverBackfilled = true
    }
  }

  if (current.volumeHistory != null) {
    volumeHistory = current.volumeHistory
    if (!historyBackfilled) volumeHistoryQuality = current.quality.volumeHistory ?? current.quality.volume
  }
  if (current.totalTurnover != null) {
    totalTurnover = current.totalTurnover
    if (!turnoverBackfilled) totalTurnoverQuality = current.quality.totalTurnover ?? current.quality.volume
  }
  if (turnoverBackfilled) {
    totalTurnoverQuality = {
      ...totalTurnoverQuality,
      component: 'totalTurnover',
      status: 'stale',
      stale: true,
    }
  }
  if (!turnoverBackfilled && !historyBackfilled && !isUnavailable(current.quality.volume) && current.volumeHistory != null && current.totalTurnover != null) {
    volumeQuality = current.quality.volume
  }

  next = {
    ...next,
    volumeHistory,
    totalTurnover,
    quality: {
      ...next.quality,
      volume: volumeQuality,
      volumeHistory: volumeHistoryQuality,
      totalTurnover: totalTurnoverQuality,
    },
  }

  return next
}

export function applyHotListFieldFallback(
  current: HotListData,
  previous: HotListData | null | undefined,
  options?: FieldFallbackOptions,
): HotListData {
  if (!previous) return current
  const tradeDate = options?.tradeDate
  const reason = 'field-level fallback to last valid observation'
  let next: HotListData = {
    ...current,
    sourceStatus: { ...current.sourceStatus },
  }

  if (
    isUnavailable(current.sourceStatus.eastmoney)
    && previous.eastmoney.length > 0
    && sameTradeDate(previous.sourceStatus.eastmoney, tradeDate)
  ) {
    const q = copyQuality('eastmoney', previous.sourceStatus.eastmoney, reason)
    if (q) next = { ...next, eastmoney: previous.eastmoney, sourceStatus: { ...next.sourceStatus, eastmoney: q } }
  }
  if (
    isUnavailable(current.sourceStatus.ths)
    && previous.ths.length > 0
    && sameTradeDate(previous.sourceStatus.ths, tradeDate)
  ) {
    const q = copyQuality('ths', previous.sourceStatus.ths, reason)
    if (q) next = { ...next, ths: previous.ths, sourceStatus: { ...next.sourceStatus, ths: q } }
  }
  if (
    isUnavailable(current.sourceStatus.dragonTiger)
    && previous.dragonTiger.length > 0
    && sameTradeDate(previous.sourceStatus.dragonTiger, tradeDate)
  ) {
    const q = copyQuality('dragonTiger', previous.sourceStatus.dragonTiger, reason)
    if (q) {
      next = {
        ...next,
        dragonTiger: previous.dragonTiger,
        sourceStatus: { ...next.sourceStatus, dragonTiger: q },
      }
    }
  }

  return next
}

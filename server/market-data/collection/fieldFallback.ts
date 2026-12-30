import type { AShareData } from '../../services/ashare'
import type { HotListData } from '../../services/hotlist'
import type { DataComponentQuality } from '../dataQuality'
import { fallbackComponentFromPrevious } from './freshness'

function isUnavailable(q: DataComponentQuality | undefined): boolean {
  return !q || q.status === 'unavailable' || q.status === 'empty'
}

function copyQuality(
  component: string,
  previous: DataComponentQuality | undefined,
  reason: string,
): DataComponentQuality | null {
  return fallbackComponentFromPrevious(component, previous, reason)
}

/**
 * Fill missing/unavailable ashare fields from the last valid snapshot.
 * Preserves original source, times, derived and marks stale.
 */
export function applyAShareFieldFallback(current: AShareData, previous: AShareData | null | undefined): AShareData {
  if (!previous) return current
  const reason = 'field-level fallback to last valid observation'
  let next: AShareData = {
    ...current,
    quality: { ...current.quality },
  }

  if (isUnavailable(current.quality.indices) && previous.indices.length > 0) {
    const q = copyQuality('indices', previous.quality.indices, reason)
    if (q) {
      next = { ...next, indices: previous.indices, quality: { ...next.quality, indices: q } }
    }
  }

  if (isUnavailable(current.quality.breadth) && previous.advance != null) {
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

  if (isUnavailable(current.quality.limitUp) && previous.limitUpStocks != null) {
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

  if (isUnavailable(current.quality.limitDown) && previous.limitDownStocks != null) {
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

  if (isUnavailable(current.quality.promotion) && previous.promotionRate != null) {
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

  if (isUnavailable(current.quality.volume) && previous.volumeHistory != null) {
    const q = copyQuality('volume', previous.quality.volume, reason)
    if (q) {
      next = {
        ...next,
        volumeHistory: previous.volumeHistory,
        totalTurnover: previous.totalTurnover,
        quality: { ...next.quality, volume: q },
      }
    }
  }

  return next
}

export function applyHotListFieldFallback(current: HotListData, previous: HotListData | null | undefined): HotListData {
  if (!previous) return current
  const reason = 'field-level fallback to last valid observation'
  let next: HotListData = {
    ...current,
    sourceStatus: { ...current.sourceStatus },
  }

  if (isUnavailable(current.sourceStatus.eastmoney) && previous.eastmoney.length > 0) {
    const q = copyQuality('eastmoney', previous.sourceStatus.eastmoney, reason)
    if (q) next = { ...next, eastmoney: previous.eastmoney, sourceStatus: { ...next.sourceStatus, eastmoney: q } }
  }
  if (isUnavailable(current.sourceStatus.ths) && previous.ths.length > 0) {
    const q = copyQuality('ths', previous.sourceStatus.ths, reason)
    if (q) next = { ...next, ths: previous.ths, sourceStatus: { ...next.sourceStatus, ths: q } }
  }
  if (isUnavailable(current.sourceStatus.dragonTiger) && previous.dragonTiger.length > 0) {
    const q = copyQuality('dragonTiger', previous.sourceStatus.dragonTiger, reason)
    if (q) next = { ...next, dragonTiger: previous.dragonTiger, sourceStatus: { ...next.sourceStatus, dragonTiger: q } }
  }
  return next
}

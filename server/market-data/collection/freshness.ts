import { todayShanghai } from '../../lib/time'
import { isTradingDay, shanghaiClockAt } from '../../services/tradingCalendar'
import type { DataComponentQuality, DataStatus } from '../dataQuality'
import { createComponentQuality } from '../dataQuality'
import type { MarketCenterPhase, MarketCenterSnapshot } from './types'

/** Intraday snapshots stay "full" for one scheduler slot plus a short grace window. */
export const INTRADAY_FULL_TTL_MS = 90_000

export interface FreshnessDecision {
  expired: boolean
  wrongTradeDate: boolean
  /** True when the snapshot must not stay quality=full for today. */
  demoteFromFull: boolean
  /** True when formal/scoring strategy inputs must reject this snapshot. */
  rejectForStrategy: boolean
  reasons: string[]
  effectiveStatus: DataStatus
}

function shanghaiWallMs(tradeDate: string, hour: number, minute: number): number {
  // tradeDate is Shanghai calendar date; convert to an instant at that local wall time.
  return Date.parse(`${tradeDate}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00+08:00`)
}

/** Compute expiresAt when publishing a snapshot. */
export function computeExpiresAt(input: {
  tradeDate: string
  phase: MarketCenterPhase
  receivedAt: string
  nowMs?: number
}): string {
  const receivedMs = Date.parse(input.receivedAt)
  if (input.phase === 'premarket') {
    return new Date(shanghaiWallMs(input.tradeDate, 9, 30)).toISOString()
  }
  if (input.phase === 'intraday') {
    const sessionEnd = shanghaiWallMs(input.tradeDate, 15, 0)
    const soft = (Number.isFinite(receivedMs) ? receivedMs : (input.nowMs ?? Date.now())) + INTRADAY_FULL_TTL_MS
    return new Date(Math.min(soft, sessionEnd)).toISOString()
  }
  if (input.phase === 'settlement') {
    // Settled print is valid through the rest of the Shanghai calendar day.
    return new Date(shanghaiWallMs(input.tradeDate, 23, 59) + 59_000).toISOString()
  }
  // historical: long display window; strategy still gated by tradeDate match
  const base = Number.isFinite(receivedMs) ? receivedMs : (input.nowMs ?? Date.now())
  return new Date(base + 30 * 86_400_000).toISOString()
}

export function evaluateSnapshotFreshness(
  snapshot: Pick<MarketCenterSnapshot, 'tradeDate' | 'phase' | 'expiresAt' | 'receivedAt' | 'publishedAt' | 'firstSeenAt'>,
  nowMs = Date.now(),
): FreshnessDecision {
  const reasons: string[] = []
  const today = todayShanghai(nowMs)
  const wrongTradeDate = snapshot.tradeDate !== today
  if (wrongTradeDate) {
    reasons.push(`tradeDate ${snapshot.tradeDate} is not today ${today}`)
  }
  if (snapshot.tradeDate && !isTradingDay(snapshot.tradeDate)) {
    reasons.push(`tradeDate ${snapshot.tradeDate} is not a trading day`)
  }

  let expired = false
  if (snapshot.expiresAt) {
    const exp = Date.parse(snapshot.expiresAt)
    if (Number.isFinite(exp) && nowMs > exp) {
      expired = true
      reasons.push(`expiresAt ${snapshot.expiresAt} passed`)
    }
  } else if (snapshot.phase === 'intraday') {
    const receivedMs = Date.parse(snapshot.receivedAt)
    if (Number.isFinite(receivedMs) && nowMs - receivedMs > INTRADAY_FULL_TTL_MS) {
      expired = true
      reasons.push('intraday TTL exceeded without expiresAt')
    }
  }

  // Premarket data after the open is expired for live use.
  if (snapshot.phase === 'premarket') {
    const { minutes } = shanghaiClockAt(nowMs)
    if (snapshot.tradeDate === today && minutes >= 9 * 60 + 30) {
      expired = true
      reasons.push('premarket snapshot after open')
    }
  }

  const demoteFromFull = expired || wrongTradeDate
  const rejectForStrategy = demoteFromFull
  const effectiveStatus: DataStatus = demoteFromFull ? 'stale' : 'full'

  return {
    expired,
    wrongTradeDate,
    demoteFromFull,
    rejectForStrategy,
    reasons,
    effectiveStatus,
  }
}

/** Downgrade component diagnostics so expired data cannot remain status=full. */
export function demoteQualityToStale<T extends DataComponentQuality>(
  quality: T,
  reason: string,
): T {
  if (quality.status === 'unavailable' || quality.status === 'empty') {
    return {
      ...quality,
      stale: true,
      warnings: [...new Set([...(quality.warnings ?? []), reason])],
    }
  }
  return {
    ...quality,
    status: 'stale',
    stale: true,
    warnings: [...new Set([...(quality.warnings ?? []), reason])],
    missingReasons: [...new Set([...(quality.missingReasons ?? []), reason])],
  }
}

export function markComponentsStale<T extends Record<string, DataComponentQuality>>(
  components: T,
  reason: string,
): T {
  const next = { ...components }
  for (const key of Object.keys(next) as Array<keyof T>) {
    next[key] = demoteQualityToStale(next[key], reason)
  }
  return next
}

export function asOfAllowsSnapshot(
  snapshot: Pick<MarketCenterSnapshot, 'firstSeenAt' | 'publishedAt'>,
  asOf: string,
): boolean {
  const asOfMs = Date.parse(asOf)
  if (!Number.isFinite(asOfMs)) return false
  const first = Date.parse(snapshot.firstSeenAt)
  const published = Date.parse(snapshot.publishedAt)
  if (!Number.isFinite(first) || !Number.isFinite(published)) return false
  return first <= asOfMs && published <= asOfMs
}

/** Build a stale component that preserves the previous valid observation metadata. */
export function fallbackComponentFromPrevious(
  component: string,
  previous: DataComponentQuality | undefined,
  reason: string,
): DataComponentQuality | null {
  if (!previous) return null
  if (previous.status === 'unavailable' || previous.status === 'empty') return null
  return createComponentQuality(component, {
    source: previous.source,
    status: 'stale',
    providerAt: previous.providerAt,
    receivedAt: previous.receivedAt,
    asOf: previous.asOf,
    stale: true,
    derived: previous.derived,
    warnings: [...new Set([...(previous.warnings ?? []), reason])],
    missingReasons: [reason],
  })
}

const STRATEGY_FIELDS = new Set(['limitUp', 'limitDown', 'breadth', 'promotion', 'totalTurnover', 'indices'])

export function shanghaiCloseMs(tradeDate: string): number {
  return Date.parse(`${tradeDate}T15:00:00+08:00`)
}

/** Per-field freshness. Does not use the snapshot's oldest receivedAt. */
export function evaluateFieldFreshness(
  quality: Pick<DataComponentQuality, 'status' | 'stale' | 'receivedAt' | 'asOf'>,
  snapshot: Pick<MarketCenterSnapshot, 'tradeDate' | 'phase'>,
  nowMs = Date.now(),
  field?: string,
): { expired: boolean; historicalReference: boolean; reason: string | null } {
  if (quality.asOf && quality.asOf !== snapshot.tradeDate) {
    return { expired: true, historicalReference: true, reason: `field asOf ${quality.asOf} != snapshot tradeDate ${snapshot.tradeDate}` }
  }
  if (quality.stale || quality.status === 'stale') {
    return { expired: true, historicalReference: true, reason: 'field marked stale' }
  }
  const receivedMs = quality.receivedAt ? Date.parse(quality.receivedAt) : NaN
  if (snapshot.phase === 'intraday' && Number.isFinite(receivedMs) && nowMs - receivedMs > INTRADAY_FULL_TTL_MS) {
    return { expired: true, historicalReference: true, reason: 'field intraday TTL exceeded' }
  }
  const strategyField = !field || STRATEGY_FIELDS.has(field)
  if (strategyField && snapshot.phase === 'settlement' && Number.isFinite(receivedMs) && receivedMs < shanghaiCloseMs(snapshot.tradeDate)) {
    return { expired: true, historicalReference: true, reason: 'settlement cannot inherit unconfirmed intraday strategy field' }
  }
  return { expired: false, historicalReference: false, reason: null }
}

export function labelHistoricalReference<T extends DataComponentQuality>(quality: T, reason: string): T {
  const labeled = demoteQualityToStale(quality, reason)
  return {
    ...labeled,
    warnings: [...new Set([...(labeled.warnings ?? []), 'historical reference'])],
  }
}

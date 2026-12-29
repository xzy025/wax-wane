import { todayShanghai } from '../lib/time'
import { activeTradingCalendar, shanghaiClockAt } from './tradingCalendar'
import { SETTLEMENT_ARCHIVE_START_MINUTES, SETTLEMENT_ARCHIVE_DEADLINE_MINUTES } from './settlementArchiveRetry'

export function confirmedSession(date: string): boolean {
  const calendar = activeTradingCalendar()
  return calendar.isKnownDate?.(date) === true && calendar.isTradingDay(date)
}

export function inSettlementWindow(nowMs = Date.now()): boolean {
  if (process.env.WAX_BACKFILL_TARGET || !Number.isFinite(nowMs)) return false
  const { minutes } = shanghaiClockAt(nowMs)
  return minutes >= SETTLEMENT_ARCHIVE_START_MINUTES &&
    minutes < SETTLEMENT_ARCHIVE_DEADLINE_MINUTES && confirmedSession(todayShanghai(nowMs))
}

// Key by request START, never by completion: a late intraday response cannot
// repopulate a post-close cache. A newly confirmed calendar also changes key.
export function marketCaptureKey(nowMs = Date.now(), splitAtClose = false): string {
  const date = todayShanghai(nowMs)
  const { minutes } = shanghaiClockAt(nowMs)
  // The ladder can observe the 15:00 close before the dashboard's 15:10 gate.
  if (splitAtClose && minutes >= 15 * 60 && minutes < SETTLEMENT_ARCHIVE_START_MINUTES) return date + '/closing'
  const phase = minutes < 9 * 60 + 30 ? 'before' : minutes < SETTLEMENT_ARCHIVE_START_MINUTES ? 'live'
    : confirmedSession(date) ? 'close' : 'unconfirmed'
  return date + '/' + phase
}

export interface MarketCapture {
  archiveStage?: 'preview' | 'settled' | 'unverified'
  capture?: {
    version: 1
    startedAt: string
    /** Local observation of the core input, NOT a provider publication timestamp. */
    observedAt: string | null
    source: string
    calendarSource: string
    calendarVersion: string | null
  }
}

export function captureMetadata(startedAt: number, source: string, observedAt: string | null): Required<MarketCapture> {
  const calendar = activeTradingCalendar()
  return {
    archiveStage: 'preview',
    capture: {
      version: 1, startedAt: new Date(startedAt).toISOString(), observedAt, source,
      calendarSource: calendar.source, calendarVersion: calendar.version ?? null,
    },
  }
}

/** New writers use UTC. Older frozen K-line snapshots can use Shanghai +08:00.
 * Reject ambiguous time zones, invalid dates, and bare dates. */
export function captureTime(value: unknown): number {
  if (typeof value !== 'string') return NaN
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d{3})?(Z|\+08:00)$/.exec(value)
  if (!match) return NaN
  const ms = Date.parse(value)
  if (!Number.isFinite(ms)) return NaN
  const local = new Date(ms + (match[3] === 'Z' ? 0 : 8 * 3_600_000)).toISOString()
  return local === match[1] + (match[2] ?? '.000') + 'Z' ? ms : NaN
}

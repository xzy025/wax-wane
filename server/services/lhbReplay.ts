import { todayShanghai } from '../lib/time'
import { hashPayload } from '../market-data/pointInTime'
import { isLhbTradeDate, parseLhbInstant } from './lhbCapture'
import { buildLhbIndexAsOf, lhbFactorFor, lhbMissingDates } from './lhbHistory'
import { activeTradingCalendar, type TradingCalendar } from './tradingCalendar'

export interface LhbReplayRequest {
  date: string
  code: string
  window: 1 | 3 | 5
  asOf: string
}

export class InvalidLhbReplayRequest extends Error {}

/** Anchor is inclusive. Never replace a missing trading day with an older capture,
 * nor accept a weekday guess, an unconfirmed intervening day or a known holiday. */
function confirmedWindow(date: string, count: number, calendar: TradingCalendar) {
  const cursor = new Date(date)
  const dates: string[] = []
  for (let i = 0; i < 31 && dates.length < count; i++) {
    const day = cursor.toISOString().slice(0, 10)
    if (calendar.isKnownDate?.(day) !== true) return { dates: [], reason: 'calendar-unconfirmed' }
    if (calendar.isTradingDay(day)) dates.unshift(day)
    else if (!i) return { dates: [], reason: 'not-a-trading-day' }
    cursor.setUTCDate(cursor.getUTCDate() - 1)
  }
  return dates.length === count ? { dates, reason: null } : { dates: [], reason: 'calendar-incomplete' }
}

/** Research only. A valid empty *single-day disclosure set* is possible even
 * with a nonempty raw report (e.g. only three-day announcements). An unverified
 * empty provider response and a missing capture are never such evidence. */
export function replayLhbWindow(
  request: LhbReplayRequest,
  opts: { snapshotDir?: string; calendar?: TradingCalendar } = {},
) {
  const { date, code, window } = request
  const cutoff = parseLhbInstant(request.asOf)
  if (!Number.isFinite(cutoff) || cutoff > Date.now() || typeof date !== 'string' || !isLhbTradeDate(date) ||
      date > todayShanghai(cutoff) || typeof code !== 'string' || !/^\d{6}$/.test(code) || ![1, 3, 5].includes(window)) {
    throw new InvalidLhbReplayRequest('需要有效交易日 date、6 位 code、窗口 1/3/5 和带时区的 asOf（不得早于 date 或晚于当前时刻）')
  }
  const asOf = new Date(cutoff).toISOString()
  const calendar = opts.calendar ?? activeTradingCalendar()
  const { dates, reason } = confirmedWindow(date, window, calendar)
  const { index, days } = buildLhbIndexAsOf(dates, asOf, opts)
  const missingDates = lhbMissingDates(index, dates)
  const missingReasons = reason ? [reason] : days.flatMap((day) =>
    day.status === 'unavailable' ? [day.date + ':' + day.reason] : [])
  const manifest = {
    schema: 'lhb-factor-replay-v1', researchOnly: true,
    date, code, window, asOf, windowDates: dates,
    // The exchange calendar's version is its refresh time, not a revision of
    // these sessions. Pin the confirmed window, not an unrelated refresh.
    calendar: { source: calendar.source, windowHash: hashPayload({ date, window, dates, reason }) },
    days,
  }
  const factor = !reason && !missingDates.length && dates.length === window
    ? lhbFactorFor(code, dates, index) : null
  const result = {
    status: !factor ? 'unavailable' : factor.onDays ? 'available' : 'verified-empty',
    factor,
    coverage: { expected: window, verified: index.size, missingDates, missingReasons },
    manifest,
  }
  return { ...result, replayHash: hashPayload(result) }
}

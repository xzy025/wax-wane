import { SETTLEMENT_ARCHIVE_DEADLINE_MINUTES } from '../../services/settlementArchiveRetry'
import { shanghaiClockAt } from '../../services/tradingCalendar'
import type { MarketCenterPhase } from './types'

/** Classify Shanghai clock into collection phase. */
export function marketCenterPhaseAt(nowMs = Date.now()): MarketCenterPhase {
  const { minutes } = shanghaiClockAt(nowMs)
  if (minutes < 9 * 60 + 30) return 'premarket'
  if (minutes < 15 * 60) return 'intraday'
  if (minutes < SETTLEMENT_ARCHIVE_DEADLINE_MINUTES) return 'settlement'
  return 'historical'
}

import { shanghaiClockAt } from '../../services/tradingCalendar'
import type { MarketCenterPhase } from './types'

/** Classify Shanghai clock into collection phase. */
export function marketCenterPhaseAt(nowMs = Date.now()): MarketCenterPhase {
  const { minutes } = shanghaiClockAt(nowMs)
  if (minutes < 9 * 60 + 30) return 'premarket'
  if (minutes < 15 * 60) return 'intraday'
  if (minutes < 16 * 60) return 'settlement'
  return 'historical'
}

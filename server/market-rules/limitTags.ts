// Raw-bar limit facts. Adjusted closes cannot prove an exchange limit price.
// ST/退 status is taken from a security master, or from a name observed on the
// same date. A name from another date is ignored.

import { isLimitUpDay } from './limitDay'
import { isAtPriceLimit, priceLimitRules } from './priceLimitRules'
import type { SecurityMasterSnapshot } from './securityMaster'
import { securityObservedOnDate } from './limitPercent'
export { changePctReachesUpperLimit, securityObservedOnDate } from './limitPercent'
import type { Bar } from '../services/taMath'

export interface RawLimitFacts {
  usable: boolean
  limitUp: boolean
  limitDown: boolean
  oneWordLimitUp: boolean
  streak: number
}

export function gapNearUpperLimit(
  code: string,
  asOfDate: string,
  gapPct: number,
  name?: string | null,
  nameObservedOn?: string | null,
): boolean {
  const security = securityObservedOnDate(code, asOfDate, name, nameObservedOn ?? asOfDate)
  const rules = priceLimitRules({ code, asOfDate, previousClose: 100, security })
  if (rules.upperPct == null) return false
  return gapPct >= rules.upperPct - 0.5
}

export function isOneWordLimitUpQuote(quote: {
  code: string
  name?: string | null
  tradeDate: string
  prevClose: number
  price: number
  open: number
  high: number
  low: number
}): boolean {
  if (!(quote.prevClose > 0)) return false
  const security = securityObservedOnDate(quote.code, quote.tradeDate, quote.name, quote.tradeDate)
  const rules = priceLimitRules({
    code: quote.code,
    asOfDate: quote.tradeDate,
    previousClose: quote.prevClose,
    security,
  })
  return [quote.high, quote.low, quote.open, quote.price].every((price) => isAtPriceLimit(price, rules.upperPrice, rules.tickSize))
}

function isRawBar(bar: Bar): boolean {
  return bar.adjustment == null || bar.adjustment === 'raw' || bar.adjustment === 'none'
}

/** Limit-up, limit-down, one-word, and streak from raw OHLC only. */
export function rawLimitFacts(
  code: string,
  rawBars: Bar[],
  index: number,
  security?: Partial<SecurityMasterSnapshot> | null,
): RawLimitFacts {
  const empty: RawLimitFacts = { usable: false, limitUp: false, limitDown: false, oneWordLimitUp: false, streak: 0 }
  const bar = rawBars[index]
  if (!bar || !isRawBar(bar)) return empty
  const previous = rawBars[index - 1]
  if (!previous || !(previous.close > 0) || !isRawBar(previous)) return { ...empty, usable: true }
  const asOf = bar.date.slice(0, 10)
  const limitUp = isLimitUpDay(bar, previous.close, code, security)
  const rules = priceLimitRules({ code, asOfDate: asOf, previousClose: previous.close, security })
  const limitDown = isAtPriceLimit(bar.close, rules.lowerPrice, rules.tickSize)
  const oneWordLimitUp = limitUp && [bar.high, bar.low, bar.open].every((price) => isAtPriceLimit(price, rules.upperPrice, rules.tickSize))
  let streak = 0
  if (limitUp) {
    streak = 1
    for (let i = index - 1; i > 0; i--) {
      const day = rawBars[i]
      const prev = rawBars[i - 1]
      if (!day || !prev || !isRawBar(day) || !isRawBar(prev)) break
      if (!isLimitUpDay(day, prev.close, code, security)) break
      streak += 1
    }
  }
  return { usable: true, limitUp, limitDown, oneWordLimitUp, streak }
}

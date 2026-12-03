// Raw-bar limit facts. Adjusted closes cannot prove an exchange limit price.
// ST/退 status is taken from a security master, or from a name observed on the
// same date. A name from another date is ignored.

import { isLimitUpDay } from './limitDay'
import { priceLimitRules } from './priceLimitRules'
import { defaultSecurityMaster, type SecurityMasterSnapshot } from './securityMaster'
import type { Bar } from '../services/taMath'

export interface RawLimitFacts {
  usable: boolean
  limitUp: boolean
  limitDown: boolean
  oneWordLimitUp: boolean
  streak: number
}

export function securityObservedOnDate(
  code: string,
  asOfDate: string,
  name: string | null | undefined,
  nameObservedOn: string | null | undefined,
): Partial<SecurityMasterSnapshot> | null {
  if (!name || nameObservedOn !== asOfDate) return null
  if (!/ST|退/i.test(name)) return null
  return defaultSecurityMaster(code, asOfDate, {
    riskWarning: true,
    riskWarningEffectiveFrom: asOfDate,
    source: 'name-observed-on-as-of-date',
  })
}

function resolvedSecurity(
  code: string,
  asOfDate: string,
  security: Partial<SecurityMasterSnapshot> | null | undefined,
  name?: string | null,
  nameObservedOn?: string | null,
): Partial<SecurityMasterSnapshot> | null {
  if (security) return security
  return securityObservedOnDate(code, asOfDate, name, nameObservedOn)
}

export function changePctReachesUpperLimit(input: {
  code: string
  asOfDate: string
  changePct: number
  name?: string | null
  nameObservedOn?: string | null
  security?: Partial<SecurityMasterSnapshot> | null
}): boolean {
  const security = resolvedSecurity(input.code, input.asOfDate, input.security, input.name, input.nameObservedOn)
  const rules = priceLimitRules({
    code: input.code,
    asOfDate: input.asOfDate,
    previousClose: 100,
    security,
  })
  if (rules.upperPrice == null) return false
  const price = 100 * (1 + input.changePct / 100)
  return price + 1e-6 >= rules.upperPrice - rules.tickSize / 2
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
  if (!(quote.prevClose > 0) || Math.abs(quote.high - quote.low) >= 0.005) return false
  if (Math.abs(quote.open - quote.high) >= 0.005) return false
  const security = securityObservedOnDate(quote.code, quote.tradeDate, quote.name, quote.tradeDate)
  const rules = priceLimitRules({
    code: quote.code,
    asOfDate: quote.tradeDate,
    previousClose: quote.prevClose,
    security,
  })
  if (rules.upperPrice == null) return false
  return Math.abs(quote.high - rules.upperPrice) < 0.005 && Math.abs(quote.price - rules.upperPrice) < 0.005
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
  const limitDown = rules.lowerPrice != null && bar.close <= rules.lowerPrice
  const oneWordLimitUp =
    limitUp &&
    Math.abs(bar.high - bar.low) < 0.005 &&
    Math.abs(bar.open - bar.high) < 0.005 &&
    rules.upperPrice != null &&
    Math.abs(bar.close - rules.upperPrice) < 0.005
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

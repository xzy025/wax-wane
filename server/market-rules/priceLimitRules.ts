import { confirmedListingSessions } from '../services/tradingCalendar'
import { defaultSecurityMaster, type SecurityMasterSnapshot } from './securityMaster'
import { limitPercent } from './limitPercent'
export { MAIN_BOARD_RISK_WARNING_CHANGE_DATE } from './limitPercent'

export interface PriceLimitRuleResult {
  upperPct: number | null
  lowerPct: number | null
  upperPrice: number | null
  lowerPrice: number | null
  tickSize: number
  unrestricted: boolean
  suspended: boolean
  reasons: string[]
  ruleVersion: string
}

export interface PriceLimitInput {
  code: string
  asOfDate: string
  previousClose: number
  security?: Partial<SecurityMasterSnapshot> | null
  listedTradingDays?: number | null
}

export const PRICE_LIMIT_RULE_VERSION = 'cn-a-share-price-limit-rules-2026-07-06-ticks-v2'

export function priceLimitRules(input: PriceLimitInput): PriceLimitRuleResult {
  const security = defaultSecurityMaster(input.code, input.asOfDate, input.security ?? {})
  const reasons: string[] = []
  const close = priceUnits(input.previousClose)
  const tick = priceUnits(security.tickSize)
  const date = Date.parse(input.asOfDate)
  if (close == null || tick == null || !Number.isFinite(date) || new Date(date).toISOString().slice(0, 10) !== input.asOfDate) {
    return result(null, null, security.tickSize, true, false, ['昨收或生效日期无效'])
  }
  if (security.suspended) {
    return result(null, null, security.tickSize, false, true, ['证券停牌'])
  }
  if (security.board === 'unknown' || security.exchange === 'UNKNOWN') {
    return result(null, null, security.tickSize, true, false, ['证券交易所/板块未知'])
  }
  // A weekend or holiday must not age a new security out of the no-limit window.
  const days = input.listedTradingDays ?? (security.listingDate
    ? confirmedListingSessions(security.listingDate, input.asOfDate) : null)
  if (security.listingDate && (days == null || security.listingDate > input.asOfDate)) {
    return result(null, null, security.tickSize, true, false, ['缺少上市交易日数或尚未上市'])
  }
  if (days != null && (!Number.isSafeInteger(days) || days <= (security.board === 'beijing' ? 1 : 5))) {
    return result(null, null, security.tickSize, true, false, ['上市初期无涨跌幅限制或交易日数无效'])
  }
  const pct = limitPercent(security, input.asOfDate)
  const upper = roundedLimit(close, tick, 100 + pct)
  const lower = roundedLimit(close, tick, 100 - pct)
  if (!(upper > 0 && lower > 0 && upper > lower)) {
    return result(null, null, security.tickSize, true, false, ['价格超出可审计范围'])
  }
  return result(pct, pct, security.tickSize, false, false, reasons, upper, lower)
}

function result(
  upperPct: number | null,
  lowerPct: number | null,
  tickSize: number,
  unrestricted: boolean,
  suspended: boolean,
  reasons: string[],
  upperPrice?: number,
  lowerPrice?: number,
): PriceLimitRuleResult {
  return {
    upperPct,
    lowerPct,
    upperPrice: upperPrice ?? null,
    lowerPrice: lowerPrice ?? null,
    tickSize,
    unrestricted,
    suspended,
    reasons,
    ruleVersion: PRICE_LIMIT_RULE_VERSION,
  }
}

// Fixed-point decimal price units. Keep percentage products and half-tick
// ties integral, then divide once to return a canonical JS decimal (e.g. 11.04).
const SCALE = 1_000_000

function priceUnits(value: number): number | null {
  const scaled = value * SCALE
  const units = Math.round(scaled)
  if (!Number.isFinite(value) || units <= 0 || !Number.isSafeInteger(units * 200)) return null
  return Math.abs(units - scaled) <= 4 * Number.EPSILON * scaled ? units : null
}

function roundedLimit(close: number, tick: number, numerator: number): number {
  const ticks = Math.floor((close * numerator + tick * 50) / (tick * 100))
  return ticks * tick / SCALE
}

export function priceTicks(value: number, tickSize = 0.01): number | null {
  const units = priceUnits(value)
  const tick = priceUnits(tickSize)
  return units != null && tick != null && units % tick === 0 ? units / tick : null
}

// A malformed bar is not evidence of either a fill or a failed promotion.
export function checkedBarTicks(
  bar: { open: number; high: number; low: number; close: number },
  tickSize: number,
  limits?: PriceLimitRuleResult,
): { high: number; low: number } | null {
  const [open, high, low, close] = [bar.open, bar.high, bar.low, bar.close].map((price) => priceTicks(price, tickSize))
  if (open == null || high == null || low == null || close == null ||
      low > Math.min(open, close) || high < Math.max(open, close)) return null
  if (limits) {
    const lower = priceTicks(limits.lowerPrice ?? 0, tickSize)
    const upper = priceTicks(limits.upperPrice ?? 0, tickSize)
    if (lower == null || upper == null || high > upper || low < lower) return null
  }
  return { high, low }
}

export function roundPrice(value: number, tickSize = 0.01): number {
  const units = priceUnits(value)
  const tick = priceUnits(tickSize)
  if (units == null || tick == null) return value
  return roundedLimit(units, tick, 100)
}

export function priceLimitPrice(input: PriceLimitInput, direction: 'up' | 'down'): number | null {
  const rules = priceLimitRules(input)
  return direction === 'up' ? rules.upperPrice : rules.lowerPrice
}

export function isAtPriceLimit(price: number, limitPrice: number | null, tickSize = 0.01): boolean {
  const ticks = priceTicks(price, tickSize)
  return limitPrice != null && ticks != null && ticks === priceTicks(limitPrice, tickSize)
}

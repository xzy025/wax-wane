// Next-session tradable fills. The signal-day close is a signal, never an entry.
// Trigger and other monitor groups stay out of opportunity counts and performance.

import type { Bar } from '../services/taMath'
import { priceLimitRules } from './priceLimitRules'
import type { SecurityMasterSnapshot } from './securityMaster'
import { tradingCostsForDate, transactionCostCny } from './tradingCosts'

export type FillStatus = 'filled' | 'unfilled' | 'skipped' | 'pending' | 'monitor-only'

export interface NextSessionFillInput {
  code: string
  signalDate: string
  signalClose: number
  nextBar: Pick<Bar, 'date' | 'open' | 'high' | 'low' | 'close' | 'volume' | 'adjustment' | 'tradable' | 'suspended'> | null
  /** Previous raw close used to price the limit. Required before a limit judgment. */
  previousClose?: number | null
  side?: 'buy' | 'sell'
  /** Optional confirmation price. When omitted, the fill is the next-session open. */
  trigger?: number | null
  shares?: number
  security?: Partial<SecurityMasterSnapshot> | null
  monitorOnly?: boolean
  group?: string
}

export interface NextSessionFill {
  status: FillStatus
  signalClose: number
  entry: number | null
  tradableAt: string | null
  includeInPerformance: boolean
  costCny: number | null
  costRuleVersion: string | null
  reasons: string[]
}

const MONITOR_GROUPS = new Set([
  'trigger',
  'watch',
  'persistentHigh',
  'trendwatch',
  'dragonReady',
  'huishouOther',
  'accum',
  'accumNew',
  'accumPileStall',
  'accumContinuous',
  'accumOther',
  'instAccum',
  'orgSurvey',
  'resilience',
])

export function isMonitorGroup(group: string | undefined, monitorOnly?: boolean): boolean {
  if (monitorOnly) return true
  if (!group) return false
  return group === 'huishou' || MONITOR_GROUPS.has(group) || group.endsWith('Watch')
}

export function countsAsBuyOpportunity(input: { group?: string; monitorOnly?: boolean }): boolean {
  return !isMonitorGroup(input.group, input.monitorOnly)
}

function atLimit(price: number, limit: number | null): boolean {
  return limit != null && Math.abs(price - limit) < 0.005
}

export function simulateNextSessionFill(input: NextSessionFillInput): NextSessionFill {
  const signalClose = input.signalClose
  const base = {
    signalClose,
    entry: null as number | null,
    tradableAt: null as string | null,
    includeInPerformance: false,
    costCny: null as number | null,
    costRuleVersion: null as string | null,
    reasons: [] as string[],
  }
  if (isMonitorGroup(input.group, input.monitorOnly)) {
    return { ...base, status: 'monitor-only', reasons: ['监控或研究名单不进入成交与总体战绩'] }
  }
  const bar = input.nextBar
  if (!bar) return { ...base, status: 'pending', reasons: ['没有下一交易时段K线，信号价不是成交价'] }
  if (bar.tradable === false || bar.suspended || !(bar.volume > 0) || !(bar.open > 0)) {
    return { ...base, status: 'unfilled', tradableAt: bar.date, reasons: ['次日停牌、无量或不可交易'] }
  }
  if (bar.adjustment != null && bar.adjustment !== 'raw' && bar.adjustment !== 'none') {
    return {
      ...base,
      status: 'skipped',
      tradableAt: bar.date,
      reasons: ['复权K线不能判断涨跌停是否可成交'],
    }
  }
  const side = input.side ?? 'buy'
  const rules = input.previousClose != null && input.previousClose > 0
    ? priceLimitRules({
      code: input.code,
      asOfDate: bar.date.slice(0, 10),
      previousClose: input.previousClose,
      security: input.security,
    })
    : null
  if (!rules || rules.unrestricted || rules.suspended) {
    return { ...base, status: 'skipped', tradableAt: bar.date, reasons: ['缺少可审计的涨跌停价，不能假定成交'] }
  }

  let entry = bar.open
  if (input.trigger != null) {
    if (side === 'buy' ? bar.high < input.trigger : bar.low > input.trigger) {
      return { ...base, status: 'unfilled', tradableAt: bar.date, reasons: ['次日未触发确认价'] }
    }
    entry = side === 'buy' ? Math.max(bar.open, input.trigger) : Math.min(bar.open, input.trigger)
  }

  if (side === 'buy' && atLimit(entry, rules.upperPrice)) {
    return { ...base, status: 'unfilled', tradableAt: bar.date, reasons: ['涨停价买入无法成交'] }
  }
  if (side === 'sell' && atLimit(entry, rules.lowerPrice)) {
    return { ...base, status: 'unfilled', tradableAt: bar.date, reasons: ['跌停价卖出无法成交'] }
  }
  if (entry === signalClose && bar.date.slice(0, 10) === input.signalDate) {
    return { ...base, status: 'skipped', tradableAt: bar.date, reasons: ['信号日收盘不能当作成交价'] }
  }

  const shares = input.shares ?? 100
  const costs = tradingCostsForDate(bar.date.slice(0, 10))
  const costCny = transactionCostCny({ side, price: entry, shares }, costs)
  return {
    status: 'filled',
    signalClose,
    entry,
    tradableAt: bar.date,
    includeInPerformance: true,
    costCny,
    costRuleVersion: costs.ruleVersion,
    reasons: ['按下一交易时段可成交价计入，信号价只保留为信号'],
  }
}

export function netRoundTripPnl(input: {
  entryPrice: number
  exitPrice: number
  shares: number
  entryDate: string
  exitDate: string
}): { grossCny: number; costCny: number; netCny: number; ruleVersion: string } {
  const entryCosts = tradingCostsForDate(input.entryDate)
  const exitCosts = tradingCostsForDate(input.exitDate)
  const buy = transactionCostCny({ side: 'buy', price: input.entryPrice, shares: input.shares }, entryCosts)
  const sell = transactionCostCny({ side: 'sell', price: input.exitPrice, shares: input.shares }, exitCosts)
  const grossCny = (input.exitPrice - input.entryPrice) * input.shares
  const costCny = buy + sell
  return { grossCny, costCny, netCny: grossCny - costCny, ruleVersion: exitCosts.ruleVersion }
}

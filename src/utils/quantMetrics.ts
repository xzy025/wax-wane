import type { TradeGroup } from '../types'
import { computePayoff, computeTotalPnl, computeWinRate } from './metrics'

/**
 * Overlapping trade cycles are not daily account returns. Without dated
 * cash flows and a marked-to-market NAV series, account-level risk and
 * annualization have no defensible denominator. null means unavailable.
 */
export function computeQuantMetrics(tradeGroups: readonly TradeGroup[]) {
  const closed = tradeGroups.filter((g) => g.closed)
  const grossProfit = computeTotalPnl(closed.filter((g) => g.pnl > 0))
  const grossLoss = -computeTotalPnl(closed.filter((g) => g.pnl < 0))
  return {
    sharpeRatio: null,
    maxDrawdown: null,
    maxDrawdownPercent: null,
    annualizedReturn: null,
    volatility: null,
    winRate: computeWinRate(closed),
    payoffRatio: computePayoff(closed),
    profitFactor: grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? Infinity : 0,
    expectancy: closed.length ? computeTotalPnl(closed) / closed.length : 0,
  }
}

export type QuantMetrics = ReturnType<typeof computeQuantMetrics>

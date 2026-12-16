import type { ParsedTrade, TradeGroup } from '../types'
import { replayTrades, type AppliedFill } from './position'

interface Cycle {
  opening: ParsedTrade
  closed: string | null
  id: string
  anchors: string[]
  pnlFen: number
  investedFen: number
  feesFen: number
  turnoverFen: number
}

export function groupsFromFills(fills: readonly AppliedFill[]): TradeGroup[] {
  const cycles: Cycle[] = []
  const active = new Map<string, Cycle>()
  const ordinals = new Map<string, number>()
  for (const { trade, positionKey, remaining, grossFen, feesFen, pnlFen } of fills) {
    let cycle = active.get(positionKey)
    if (!cycle) {
      // Persisted rows use opaque opening IDs; raw, unpersisted inputs get a
      // deterministic per-stock/day fallback, never the global list index.
      const day = trade.stockCode + '-' + trade.tradeDate
      const ordinal = (ordinals.get(day) ?? 0) + 1
      ordinals.set(day, ordinal)
      cycle = {
        opening: trade,
        closed: null,
        id: 'tg-' + (trade.ledgerId ?? day + '-' + ordinal),
        anchors: [],
        pnlFen: 0,
        investedFen: 0,
        feesFen: 0,
        turnoverFen: 0,
      }
      cycles.push(cycle)
      active.set(positionKey, cycle)
    }
    if (trade.side === 'buy') {
      cycle.investedFen += grossFen + feesFen
      if (trade.reviewGroupId) cycle.anchors.push(trade.reviewGroupId)
    }
    cycle.pnlFen += pnlFen
    cycle.feesFen += feesFen
    cycle.turnoverFen += grossFen
    if (remaining === 0) {
      cycle.closed = trade.tradeDate
      active.delete(positionKey)
    }
  }

  return cycles.map((cycle) => {
    const { opening, closed, anchors } = cycle
    const end = closed ? Date.parse(closed) : Date.now()
    // A backfill can merge cycles. Do not silently assign either old review
    // to a merged cycle; retain both originals for a later correction.
    const id =
      anchors.length === 1 ? anchors[0] : anchors.length > 1 ? 'merged-' + cycle.id : cycle.id
    return {
      id,
      openTradeId: opening.ledgerId,
      code: opening.stockCode,
      name: opening.stockName,
      opened: opening.tradeDate,
      closed,
      pnl: cycle.pnlFen / 100,
      returnRate: Math.round((cycle.pnlFen / cycle.investedFen) * 1000) / 10,
      days: Math.max(1, Math.ceil((end - Date.parse(opening.tradeDate)) / 86400000)),
      totalFee: cycle.feesFen / 100,
      turnover: cycle.turnoverFen / 100,
      strategy: '',
      mistakes: [],
      status: 'Not reviewed',
    }
  })
}

export function buildTradeGroups(trades: readonly ParsedTrade[]): TradeGroup[] {
  return groupsFromFills(replayTrades(trades).fills)
}

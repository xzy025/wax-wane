import type { ParsedTrade } from '../types'
import { execution, normalizeTradeDate } from './execution'

export interface PositionState {
  quantity: number
  avgCost: number
  costBasis: number
  realizedPnl: number
  totalFees: number
}

export interface AppliedFill {
  trade: ParsedTrade
  positionKey: string
  remaining: number
  grossFen: number
  feesFen: number
  costDeltaFen: number
  pnlFen: number
}

/**
 * Multiply the decimal quote by integral units before rounding half-up.
 * Binary 10.075 * 100 is just below 1007.5; adding EPSILON does not fix it.
 */
export function toFen(amount: number, units = 1): number {
  if (!Number.isFinite(amount) || !Number.isSafeInteger(units)) return NaN
  if (Number.isSafeInteger(amount * 100)) return amount * 100 * units
  const [decimal, exponent = '0'] = Math.abs(amount).toString().split('e')
  const [whole, fraction = ''] = decimal.split('.')
  const shift = Number(exponent) + 2 - fraction.length
  const scale = 10n ** BigInt(Math.abs(shift))
  const digits = BigInt(whole + fraction) * BigInt(units)
  const fen = shift < 0 ? (digits + scale / 2n) / scale : digits * scale
  return Math.sign(amount) * Number(fen)
}

export function feeFen(
  t: Pick<ParsedTrade, 'commission' | 'stampTax' | 'transferFee' | 'otherFee'>,
) {
  return toFen(t.commission) + toFen(t.stampTax) + toFen(t.transferFee) + toFen(t.otherFee)
}

export function netCash(side: ParsedTrade['side'], gross: number, feesFen: number) {
  return (toFen(gross) + (side === 'buy' ? feesFen : -feesFen)) / 100
}

/**
 * One chronological moving-cost replay for validation, holdings and groups.
 * Round released cost to fen on partial sales; release every remaining fen at
 * flat. Account/stock inventories never borrow from one another. Equal times
 * retain statement order. A full revalidation can recover an earlier oversell
 * after a backfill; read-only projections never resurrect quarantined rows.
 */
export function replayTrades(trades: readonly ParsedTrade[], revalidate = false) {
  const books = new Map<string, { quantity: number; costFen: number }>()
  const fills: AppliedFill[] = []
  const sorted = trades
    .map((trade) => ({ trade, ...execution(trade) }))
    .sort((a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time))

  const validated = sorted.map(({ trade, date, positionKey }) => {
    if (!revalidate && trade.validationStatus === 'error') return trade
    const book = books.get(positionKey) ?? { quantity: 0, costFen: 0 }
    const grossFen = toFen(trade.grossAmount)
    const feesFen = feeFen(trade)
    const buy = trade.side === 'buy'
    let error: string | undefined
    if (
      !normalizeTradeDate(date) ||
      !trade.stockCode ||
      (revalidate && !/^\d{6}$/.test(trade.stockCode)) ||
      (!buy && trade.side !== 'sell') ||
      !Number.isSafeInteger(trade.quantity) ||
      trade.quantity <= 0 ||
      !Number.isFinite(trade.price) ||
      trade.price <= 0 ||
      !Number.isSafeInteger(grossFen) ||
      grossFen <= 0 ||
      !Number.isSafeInteger(feesFen) ||
      (buy &&
        (!Number.isSafeInteger(book.quantity + trade.quantity) ||
          !Number.isSafeInteger(book.costFen + grossFen + feesFen))) ||
      [trade.commission, trade.stampTax, trade.transferFee, trade.otherFee].some((fee) => fee < 0)
    ) {
      error = '证券代码、成交日期、方向、数量、价格或费用无效'
    } else if (!buy && trade.quantity > book.quantity) {
      error = `卖出数量(${trade.quantity})超过可用持仓(${book.quantity})`
    }
    if (error) return { ...trade, validationStatus: 'error' as const, validationMessage: error }

    const priorCostFen = book.costFen
    let pnlFen = 0
    if (buy) {
      book.costFen += grossFen + feesFen
      book.quantity += trade.quantity
    } else {
      const released =
        book.quantity === trade.quantity
          ? book.costFen
          : Number(
              (BigInt(book.costFen) * BigInt(trade.quantity) + BigInt(book.quantity) / 2n) /
                BigInt(book.quantity),
            )
      book.costFen -= released
      book.quantity -= trade.quantity
      pnlFen = grossFen - feesFen - released
    }
    books.set(positionKey, book)
    const row = {
      ...trade,
      tradeDate: date,
      validationStatus: 'valid' as const,
      validationMessage: undefined,
    }
    fills.push({
      trade: row,
      positionKey,
      remaining: book.quantity,
      grossFen,
      feesFen,
      pnlFen,
      costDeltaFen: book.costFen - priorCostFen,
    })
    return row
  })
  return { trades: validated, fills }
}

export function validateTrades(trades: readonly ParsedTrade[]): ParsedTrade[] {
  return replayTrades(trades, true).trades
}

export function getPositionQuantities(trades: readonly ParsedTrade[]): Map<string, number> {
  return new Map([...reconstructPositions(trades)].map(([code, pos]) => [code, pos.quantity]))
}

export function reconstructPositions(trades: readonly ParsedTrade[]): Map<string, PositionState> {
  const positions = new Map<string, PositionState>()
  for (const { trade, costDeltaFen, feesFen, pnlFen } of replayTrades(trades).fills) {
    const pos = positions.get(trade.stockCode) ?? {
      quantity: 0,
      avgCost: 0,
      costBasis: 0,
      realizedPnl: 0,
      totalFees: 0,
    }
    const buy = trade.side === 'buy'
    pos.quantity += buy ? trade.quantity : -trade.quantity
    pos.costBasis = (toFen(pos.costBasis) + costDeltaFen) / 100
    pos.avgCost = pos.quantity ? pos.costBasis / pos.quantity : 0
    pos.realizedPnl = (toFen(pos.realizedPnl) + pnlFen) / 100
    pos.totalFees = (toFen(pos.totalFees) + feesFen) / 100
    positions.set(trade.stockCode, pos)
  }
  return positions
}

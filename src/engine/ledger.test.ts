import { describe, expect, it, vi } from 'vitest'
import { execute as report } from '../agent/tools/calculateMetrics'
import { execute as history } from '../agent/tools/queryTrades'
import type { ParsedTrade, TradeGroup } from '../types'
import { computeFeeRatio } from '../utils/metrics'
import { computeQuantMetrics } from '../utils/quantMetrics'
import { editLedger, hydrateLedger, importLedger, type Ledger } from './ledger'
import { getPositionQuantities, reconstructPositions, toFen, validateTrades } from './position'
import { buildTradeGroups } from './tradeGroup'

const empty: Ledger = { trades: [], tradeGroups: [] }
function fill(
  side: 'buy' | 'sell',
  day: number,
  price: number,
  quantity = 100,
  raw: Record<string, string> = {},
): ParsedTrade {
  return {
    tradeDate: '2026-04-' + String(day).padStart(2, '0'),
    stockCode: '600001',
    stockName: '样例',
    side,
    quantity,
    price,
    grossAmount: price * quantity,
    netAmount: price * quantity + (side === 'buy' ? 5 : -5),
    commission: 5,
    stampTax: 0,
    transferFee: 0,
    otherFee: 0,
    raw,
  }
}
const buy = fill('buy', 2, 10)
const sell = fill('sell', 3, 11)

describe('one cash and cost replay', () => {
  it('reconciles positions, groups and close-date reports net of both sides’ fees', () => {
    const ledger = importLedger(empty, [sell, buy]).next
    const position = reconstructPositions(ledger.trades).get(buy.stockCode)
    expect(position).toMatchObject({ costBasis: 0, quantity: 0, realizedPnl: 90, totalFees: 10 })
    expect(ledger.tradeGroups[0]).toMatchObject({ pnl: 90, totalFee: 10, turnover: 2100 })
    expect(computeFeeRatio(ledger.tradeGroups)).toBeCloseTo((10 / 2100) * 100)
    expect(computeFeeRatio([{ ...ledger.tradeGroups[0], turnover: undefined }])).toBeNull()
    const state = { ...ledger, reviewNotes: {}, importBatches: [] }
    expect(report({ startDate: sell.tradeDate }, state)).toMatchObject({
      totalPnl: 90,
      totalFees: 10,
    })
    expect(report({ endDate: buy.tradeDate }, state)).toMatchObject({ totalPnl: 0, totalFees: 0 })
  })

  it('releases the remaining cost, not a historical average, after partial sell and rebuy', () => {
    const rows = [
      fill('buy', 1, 10, 200),
      fill('sell', 2, 11),
      fill('buy', 3, 8),
      fill('sell', 4, 12, 200),
    ]
    expect(reconstructPositions(rows.slice(0, 3)).get(buy.stockCode)).toMatchObject({
      costBasis: 1807.5,
      realizedPnl: 92.5,
    })
    expect(reconstructPositions(rows).get(buy.stockCode)).toMatchObject({
      costBasis: 0,
      realizedPnl: 680,
    })
    expect(buildTradeGroups(rows)[0]).toMatchObject({ pnl: 680, totalFee: 20 })
  })

  it('rounds decimal quote and exact half-fen releases up, not toward a binary artifact', () => {
    expect(toFen(10.075)).toBe(1008)
    expect(toFen(10.075, 3)).toBe(3023)
    const buy = { ...fill('buy', 1, 45.00045, 22), grossAmount: 990.01, commission: 10 }
    const sell = fill('sell', 2, 50, 3)
    const position = reconstructPositions([buy, sell]).get(buy.stockCode)
    // 100001 fen * 3 / 22 = 13636.5 fen, leaving 86364 fen.
    expect(position?.costBasis).toBe(863.64)
    expect(position?.realizedPnl).toBe(8.63)
  })

  it('carries fractional releases to the final sale without losing a fen', () => {
    const rows = [
      { ...fill('buy', 1, 10, 300), otherFee: 0.02 },
      fill('sell', 2, 11),
      fill('sell', 3, 11),
      fill('sell', 4, 11),
    ]
    expect(reconstructPositions(rows).get(buy.stockCode)).toMatchObject({
      costBasis: 0,
      realizedPnl: 279.98,
    })
    expect(buildTradeGroups(rows)[0]).toMatchObject({ pnl: 279.98, totalFee: 20.02 })
  })

  it('quarantines an oversell until an earlier statement arrives; never borrows future shares', () => {
    const invalid = importLedger(empty, [sell, fill('buy', 5, 9)]).next
    expect(invalid.trades[0].validationStatus).toBe('error')
    expect(getPositionQuantities(invalid.trades).get(buy.stockCode)).toBe(100)
    expect(buildTradeGroups([sell])).toHaveLength(0)
    expect(reconstructPositions([sell]).size).toBe(0)
    expect(history({}, { ...invalid, reviewNotes: {}, importBatches: [] })).toHaveLength(1)
    const recovered = importLedger(invalid, [buy]).next
    expect(recovered.trades.every((row) => row.validationStatus === 'valid')).toBe(true)
    expect(recovered.tradeGroups.map((g) => g.pnl)).toEqual([90, 0])
    const superseded = importLedger(recovered, [fill('sell', 2, 12)]).next
    expect(superseded.trades.find((t) => t.tradeDate === sell.tradeDate)?.validationStatus).toBe(
      'error',
    )
    expect(superseded.tradeGroups.map((g) => g.pnl)).toEqual([190, 0])
  })

  it('orders same-day rows by execution time and keeps invalid rows out of direct projections', () => {
    const early = fill('buy', 1, 10, 100, { 成交时间: '9:35:00' })
    const late = fill('sell', 1, 11, 100, { 成交时间: '13:30:00' })
    expect(validateTrades([late, early]).map((t) => t.side)).toEqual(['buy', 'sell'])
    expect(buildTradeGroups([late, early])[0].pnl).toBe(90)
    const invalid = { ...late, validationStatus: 'error' as const }
    expect(buildTradeGroups([early, invalid])[0].closed).toBeNull()
    expect(reconstructPositions([early, invalid]).get(buy.stockCode)?.quantity).toBe(100)
  })

  it('quarantines an invalid edited stock code without granting it a position', () => {
    const ledger = importLedger(empty, [buy, sell]).next
    const invalid = editLedger(ledger, 0, { ...buy, stockCode: '1' })
    expect(invalid.trades[0].validationStatus).toBe('error')
    expect(invalid.tradeGroups).toHaveLength(0)
    expect(reconstructPositions(invalid.trades).size).toBe(0)
  })

  it('revalidates each edit once and keeps the original import identity', () => {
    const ledger = importLedger(empty, [buy, sell]).next
    const invalid = editLedger(ledger, 1, { ...sell, quantity: 200, price: 12, commission: 7 })
    expect(invalid.trades[1]).toMatchObject({
      validationStatus: 'error',
      grossAmount: 2400,
      netAmount: 2393,
    })
    expect(invalid.tradeGroups[0]).toMatchObject({ closed: null, pnl: 0 })
    const valid = editLedger(invalid, 1, { ...invalid.trades[1], quantity: 100 })
    expect(valid.trades[1]).toMatchObject({
      validationStatus: 'valid',
      grossAmount: 1200,
      netAmount: 1193,
    })
    expect(valid.tradeGroups[0].pnl).toBe(188)
    expect(importLedger(valid, [buy, sell]).skipped).toBe(2)
  })
})

describe('statement identity and notes', () => {
  it('mints distinct stable IDs on LAN HTTP origins without randomUUID', () => {
    vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) })
    try {
      const { next } = importLedger(empty, [buy, sell])
      const ids = next.trades.map((t) => t.ledgerId)
      expect(new Set(ids).size).toBe(2)
      expect(hydrateLedger(next).trades.map((t) => t.ledgerId)).toEqual(ids)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('deduplicates fill IDs within and across imports but isolates broker accounts', () => {
    const a = { ...buy, raw: { 成交编号: 'E1', 资金账号: 'A', 券商: 'S' } }
    const b = { ...buy, raw: { 成交编号: 'E2', 资金账号: 'A', 券商: 'S' } }
    const c = { ...buy, raw: { 成交编号: 'E1', 资金账号: 'B', 券商: 'S' } }
    const d = { ...buy, raw: { 成交编号: 'E1', 资金账号: 'A', 券商: 'T' } }
    const initial = importLedger(empty, [a, a, b, c, d])
    expect(initial.added).toHaveLength(4)
    expect(initial.next.tradeGroups).toHaveLength(3)
    expect(importLedger(initial.next, [a, b, c, d]).skipped).toBe(4)
    const wrongBook = { ...sell, raw: { 成交编号: 'E3', 资金账号: 'C', 券商: 'S' } }
    expect(importLedger(initial.next, [wrongBook]).errors).toBe(1)
  })

  it('counts indistinguishable occurrences rather than collapsing identical partial fills', () => {
    const row = { ...buy, raw: { 委托编号: 'same-order' } }
    const initial = importLedger(empty, [row, row])
    expect(initial.added).toHaveLength(2)
    expect(initial.added[0].ledgerId).not.toEqual(initial.added[1].ledgerId)
    const repeat = importLedger(initial.next, [row, row])
    expect(repeat).toMatchObject({ skipped: 2, ambiguous: 2, added: [] })
    const overlap = importLedger(initial.next, [row, row, row])
    expect(overlap.added).toHaveLength(1)
    expect(overlap.next.trades).toHaveLength(3)
  })

  it('preserves a uniquely matched legacy note through unrelated backfill and reload', () => {
    const legacy: TradeGroup = {
      ...buildTradeGroups([buy, sell])[0],
      id: 'tg-001',
      pnl: 95,
      status: 'Reviewed',
    }
    const saved = hydrateLedger({ trades: [buy, sell], tradeGroups: [legacy] })
    const next = importLedger(saved, [{ ...fill('buy', 1, 12), stockCode: '600002' }]).next
    const reloaded = hydrateLedger(next)
    expect(reloaded.tradeGroups[1]).toMatchObject({ id: legacy.id, pnl: 90, status: 'Reviewed' })
    expect(reloaded.tradeGroups[0].id).not.toBe(legacy.id)
    const earlier = importLedger(saved, [fill('buy', 1, 9)]).next
    expect(earlier.tradeGroups[0].id).toBe(legacy.id)
  })

  it('does not guess a note target for indistinguishable legacy cycles', () => {
    const legacy = { ...buildTradeGroups([buy, sell])[0], id: 'tg-001' }
    const ambiguous = hydrateLedger({
      trades: [buy, sell],
      tradeGroups: [legacy, { ...legacy, id: 'tg-002' }],
    })
    expect(ambiguous.tradeGroups[0].id).not.toMatch(/^tg-00[12]$/)
  })

  it('computes money-based cycle statistics only and makes account-level metrics unavailable', () => {
    const group = buildTradeGroups([buy, sell])[0]
    const stats = computeQuantMetrics([
      group,
      { ...group, pnl: -30, returnRate: -50 },
      { ...group, closed: null, pnl: -400 },
    ])
    expect(stats).toMatchObject({
      winRate: 50,
      payoffRatio: 3,
      profitFactor: 3,
      expectancy: 30,
      sharpeRatio: null,
      annualizedReturn: null,
      maxDrawdown: null,
      maxDrawdownPercent: null,
      volatility: null,
    })
    expect(computeQuantMetrics([]).annualizedReturn).toBeNull()
  })
})

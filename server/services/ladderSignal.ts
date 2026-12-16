import { createHash } from 'node:crypto'
import { readFileSync } from 'fs'
import { join } from 'node:path'
import { checkedBarTicks, isAtPriceLimit, priceLimitRules } from '../market-rules/priceLimitRules'
import type { Bar } from './taMath'
import type { LimitLadderAnalysis } from './limitLadder'
import { nextConfirmedTradingDate, type TradingCalendar } from './tradingCalendar'

export interface LadderSignalPin {
  signalRevision: number
  /** SHA-256 of the exact frozen analysis file, not the latest revision. */
  signalHash: string
}

interface SignalReference {
  signalDate: string
  tradeDate: string
  ruleVersion: string
  signalRevision?: number
  signalHash?: string
}

function validStocks(stocks: LimitLadderAnalysis['stocks']): boolean {
  return Array.isArray(stocks) && stocks.every((stock) => stock && typeof stock.code === 'string' &&
    /^\d{6}$/.test(stock.code) && Number.isSafeInteger(stock.consecutiveDays) && stock.consecutiveDays > 0) &&
    new Set(stocks.map((stock) => stock.code)).size === stocks.length
}

/** Read exactly one signal snapshot. Only the writer may pin a new hash. */
export function readFrozenLadderSignal(
  dir: string,
  ref: SignalReference,
  mode: 'pin' | 'verify',
  calendar?: TradingCalendar,
): (LadderSignalPin & { analysis: LimitLadderAnalysis }) | null {
  const { signalDate, tradeDate, ruleVersion, signalRevision } = ref
  if (!/^limit-ladder-v\d+$/.test(ruleVersion) || signalRevision == null ||
      !Number.isSafeInteger(signalRevision) || signalRevision < 1 ||
      !tradeDate || nextConfirmedTradingDate(signalDate, calendar) !== tradeDate) return null
  const suffix = signalRevision === 1 ? '' : `-r${signalRevision}`
  try {
    const bytes = readFileSync(join(dir, `analysis-${ruleVersion}${suffix}.json`))
    const signalHash = createHash('sha256').update(bytes).digest('hex')
    if (mode === 'verify' && ref.signalHash !== signalHash) return null
    const analysis = JSON.parse(bytes.toString('utf8')) as LimitLadderAnalysis
    const generated = Date.parse(analysis.generatedAt)
    // A correction made after the auction opened cannot become a historical signal.
    if (analysis.asof !== signalDate || analysis.ruleVersion !== ruleVersion ||
        (analysis.revision ?? 1) !== signalRevision || analysis.archived !== true ||
        analysis.formalSignalEligible !== true || analysis.quality?.degraded !== false ||
        analysis.archiveStage === 'core-settled' || analysis.quality.settled === false ||
        !Number.isFinite(generated) || generated < Date.parse(`${signalDate}T15:00:00+08:00`) ||
        generated >= Date.parse(`${tradeDate}T09:15:00+08:00`) || !validStocks(analysis.stocks) ||
        (analysis.nextDayCandidates != null && !validStocks(analysis.nextDayCandidates))) return null
    const pool = new Map(analysis.stocks.map((stock) => [stock.code, stock]))
    if (analysis.nextDayCandidates?.some((stock) => pool.get(stock.code)?.consecutiveDays !== stock.consecutiveDays)) return null
    return { analysis, signalHash, signalRevision }
  } catch {
    return null
  }
}

/** Caller already verified the signal/trade session pair against the calendar. */
export function promotionBarEvidence(
  code: string,
  signalDate: string,
  tradeDate: string,
  bars: Bar[],
  ladderPromoted: boolean,
): { promoted: boolean | null; bar?: Bar; reason: string } {
  const index = bars.findIndex((item) => item.date === tradeDate)
  const day = bars[index]
  const prior = bars[index - 1]
  if (!day || prior?.date !== signalDate || ![day, prior].every((item) =>
    (item.adjustment === 'raw' || item.adjustment === 'none') && item.settled !== false &&
    !item.suspended && item.tradable !== false && Number.isFinite(item.volume) && item.volume > 0)) {
    return { promoted: null, reason: '缺少相邻交易日可核实的未复权K线' }
  }
  const rules = priceLimitRules({ code, asOfDate: tradeDate, previousClose: prior.close })
  if (!checkedBarTicks(prior, rules.tickSize) || !checkedBarTicks(day, rules.tickSize, rules)) {
    return { promoted: null, reason: 'K线价位或涨跌停区间无效' }
  }
  const promoted = isAtPriceLimit(day.close, rules.upperPrice, rules.tickSize)
  if (ladderPromoted && !promoted) return { promoted: null, reason: '次日天梯晋级与未复权收盘价冲突' }
  return { promoted, bar: day, reason: '缺少逐笔/分钟盘口，无法证明成交' }
}

// Official-close daily series assessment.
//
// East Money and Tencent daily endpoints publish session dates, not a per-bar
// publication timestamp. Copying receivedAt, the HTTP Date header, or a quote
// clock into providerAt would invent that timestamp. A close scan is still
// causal when the completed qfq series was received at or after the last bar's
// session close and the bars themselves are complete.

import type { Bar } from '../services/taMath'

export interface OfficialCloseObservation {
  receivedAt: string
  provider: string
  adjustment: string
}

export interface OfficialCloseAssessment {
  ok: boolean
  reasons: string[]
  /** False when the provider did not publish a per-bar providerAt. That absence is not itself a failure. */
  providerTimePublished: boolean
  providerTimeCausal: boolean
}

const AUDITABLE_PROVIDERS = new Set(['eastmoney', 'tencent'])

export function sessionCloseMs(date: string): number {
  return Date.parse(`${date.slice(0, 10)}T15:00:00+08:00`)
}

function barShapeOk(bar: Bar): boolean {
  const prices = [bar.open, bar.close, bar.high, bar.low, bar.volume]
  if (prices.some((value) => !Number.isFinite(value) || value <= 0)) return false
  if (bar.high < Math.max(bar.open, bar.close) || bar.low > Math.min(bar.open, bar.close)) return false
  return bar.turnover != null && Number.isFinite(bar.turnover) && bar.turnover > 0
}

function datesIncrease(bars: Bar[]): boolean {
  for (let i = 0; i < bars.length; i++) {
    if (!/^\d{4}-\d{2}-\d{2}/.test(bars[i].date)) return false
    if (i > 0 && bars[i].date.slice(0, 10) <= bars[i - 1].date.slice(0, 10)) return false
  }
  return true
}

/**
 * Accept a settled official-close series from the providers this host actually
 * uses. Missing providerAt does not fail the series. A non-causal providerAt,
 * an unfinished session, a non-qfq adjustment, an unauditable source, or
 * incomplete OHLCV/amount does.
 */
export function assessOfficialCloseDailyBars(
  bars: Bar[],
  observation: OfficialCloseObservation,
  minimumBars = 1,
): OfficialCloseAssessment {
  const reasons: string[] = []
  if (bars.length < minimumBars) reasons.push(`日线不足${minimumBars}根`)
  if (!datesIncrease(bars)) reasons.push('日线日期缺失、重复或未按时间升序')
  if (bars.some((bar) => !barShapeOk(bar))) reasons.push('OHLCV或成交额字段不完整')
  if (bars.some((bar) => (bar.adjustment ?? observation.adjustment) !== 'qfq') || observation.adjustment !== 'qfq') {
    reasons.push('复权口径不是前复权')
  }
  if (bars.some((bar) => !AUDITABLE_PROVIDERS.has(bar.provider ?? observation.provider)) || !AUDITABLE_PROVIDERS.has(observation.provider)) {
    reasons.push('K线来源不可审计')
  }

  const receivedMs = Date.parse(observation.receivedAt)
  const last = bars.at(-1)
  const closeMs = last ? sessionCloseMs(last.date) : Number.NaN
  if (!Number.isFinite(receivedMs) || !last || !Number.isFinite(closeMs) || receivedMs < closeMs) {
    reasons.push('日线尚未收盘')
  }
  if (bars.some((bar) => bar.settled === false)) reasons.push('日线尚未收盘')

  const stamped = bars.filter((bar) => bar.providerAt)
  const providerTimePublished = stamped.length === bars.length && bars.length > 0
  let providerTimeCausal = true
  if (stamped.some((bar) => {
    const providerMs = Date.parse(bar.providerAt ?? '')
    return !Number.isFinite(providerMs) || !Number.isFinite(receivedMs) || providerMs > receivedMs
  })) {
    providerTimeCausal = false
    reasons.push('providerAt 晚于 receivedAt 或时间格式无效')
  }

  return {
    ok: reasons.length === 0,
    reasons: [...new Set(reasons)],
    providerTimePublished,
    providerTimeCausal,
  }
}

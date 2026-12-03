import type { ScreenerLiveQuote } from '../services/screenerDataContract'

/** In-session bar. `volume` is the observed print. Projected full-day volume is advisory only. */
export interface ProvisionalIntradayBar {
  date: string
  open: number
  close: number
  high: number
  low: number
  volume: number
  turnover: number
  amplitude: number
  changePct: number
  rawVolume: number
  projectedVolume: number | null
  volumeProjected: false
  provisional: true
}

export function buildProvisionalIntradayBar(
  quote: ScreenerLiveQuote,
  tradeDate: string,
  progress: number,
): ProvisionalIntradayBar | null {
  if (quote.tradeDate !== tradeDate || quote.price <= 0 || quote.open <= 0 || quote.high <= 0 || quote.low <= 0) return null
  if (quote.high < Math.max(quote.open, quote.price) || quote.low > Math.min(quote.open, quote.price)) return null
  const p = Math.max(1 / 240, Math.min(1, progress))
  const projectedVolume = quote.volume > 0 ? quote.volume / p : null
  return {
    date: tradeDate,
    open: quote.open,
    close: quote.price,
    high: quote.high,
    low: quote.low,
    volume: quote.volume,
    turnover: quote.amount,
    amplitude: quote.prevClose > 0 ? ((quote.high - quote.low) / quote.prevClose) * 100 : 0,
    changePct: quote.changePct,
    rawVolume: quote.volume,
    projectedVolume,
    volumeProjected: false,
    provisional: true,
  }
}

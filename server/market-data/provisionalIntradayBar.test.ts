import { describe, expect, it } from 'vitest'
import { buildProvisionalIntradayBar } from './provisionalIntradayBar'
import type { ScreenerLiveQuote } from '../services/screenerDataContract'

const quote: ScreenerLiveQuote = {
  code: '600001',
  name: '示例',
  tradeDate: '2026-09-08',
  quoteTime: '10:30:00',
  capturedAt: '2026-09-08T02:30:00.000Z',
  source: 'eastmoney',
  price: 10.4,
  changePct: 4,
  open: 10,
  high: 10.5,
  low: 9.9,
  prevClose: 10,
  volume: 1000,
  amount: 1_000_000,
}

describe('buildProvisionalIntradayBar', () => {
  it('keeps observed volume as the bar volume and marks the bar provisional', () => {
    const bar = buildProvisionalIntradayBar(quote, '2026-09-08', 0.5)
    expect(bar).toMatchObject({
      volume: 1000,
      rawVolume: 1000,
      projectedVolume: 2000,
      volumeProjected: false,
      provisional: true,
    })
  })
})

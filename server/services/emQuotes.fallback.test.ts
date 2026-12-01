import { describe, expect, it } from 'vitest'
import { indexQuotesFromLoose, mergeIndexQuotes, type IndexQuote, type IndexSpec } from './emQuotes'

const quote = (code: string, price: number): IndexQuote => ({
  code,
  name: code,
  price,
  changePct: 1,
  changeAmt: 1,
  volume: 1,
  turnover: 1,
  high: price,
  low: price,
  open: price,
  prevClose: price,
})

describe('index quote fallback', () => {
  const specs: IndexSpec[] = [
    { secid: '100.HSI', code: 'HSI' },
    { secid: '124.HSTECH', code: 'HSTECH' },
  ]

  it('keeps an East Money quote and fills a missing symbol from Tencent', () => {
    const merged = mergeIndexQuotes(specs, [quote('HSI', 22000)], [quote('HSI', 1), quote('HSTECH', 3500)])
    expect(merged.map((item) => [item.code, item.price])).toEqual([
      ['HSI', 22000],
      ['HSTECH', 3500],
    ])
  })

  it('maps a loose Tencent row onto the banner key', () => {
    const [row] = indexQuotesFromLoose(
      [{ code: 'DJI', symbol: 'usDJI' }],
      [{
        symbol: 'usDJI',
        name: '道琼斯',
        price: 50823.73,
        prevClose: 50774.94,
        open: 50933,
        high: 51073,
        low: 50754,
        changeAmt: 48.79,
        changePct: 0.1,
      }],
    )
    expect(row).toMatchObject({ code: 'DJI', name: '道琼斯', price: 50823.73, changePct: 0.1, turnover: 0 })
  })
})

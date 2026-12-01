import { describe, expect, it } from 'vitest'
import { parseTencentQuoteText, tencentAshareSymbol } from './tencentQuote'

describe('tencent spot quotes', () => {
  it('reads price, turnover, and market cap from the qt.gtimg.cn row', () => {
    const parts = Array.from({ length: 50 }, () => '0')
    parts[1] = '浦发银行'
    parts[2] = '600000'
    parts[3] = '10.20'
    parts[4] = '10.00'
    parts[5] = '10.10'
    parts[6] = '100'
    parts[30] = '20261201112412'
    parts[31] = '0.20'
    parts[32] = '2.00'
    parts[33] = '10.30'
    parts[34] = '10.05'
    parts[35] = '10.20/100/200000'
    parts[37] = '20'
    parts[39] = '6.5'
    parts[44] = '10'
    parts[45] = '20'
    const [quote] = parseTencentQuoteText(`v_sh600000="${parts.join('~')}";`)
    expect(quote).toMatchObject({
      code: '600000',
      name: '浦发银行',
      price: 10.2,
      prevClose: 10,
      volumeLots: 100,
      turnoverYuan: 200000,
      changePct: 2,
      pe: 6.5,
      marketCapYuan: 2_000_000_000,
      circulatingMarketCapYuan: 1_000_000_000,
      tradeDate: '2026-12-01',
      quoteTime: '11:24:12',
    })
  })

  it('uses the Beijing namespace for Beijing symbols', () => {
    expect(tencentAshareSymbol('600000')).toBe('sh600000')
    expect(tencentAshareSymbol('000001')).toBe('sz000001')
    expect(tencentAshareSymbol('920001')).toBe('bj920001')
  })
})

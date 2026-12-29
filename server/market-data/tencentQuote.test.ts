import { describe, expect, it } from 'vitest'
import { parseTencentLooseQuotes, parseTencentQuoteText, tencentAshareSymbol } from './tencentQuote'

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

  it('reads HK and US rows that the A-share parser ignores, including a zero change', () => {
    const row = (symbol: string, fields: Record<number, string>) => {
      const parts = Array.from({ length: 40 }, () => '0')
      for (const [index, value] of Object.entries(fields)) parts[Number(index)] = value
      return `v_${symbol}="${parts.join('~')}";`
    }
    const text = [
      row('hkHSI', { 1: '恒生指数', 3: '22765.010', 4: '22902.430', 5: '22640', 31: '-137.420', 32: '-0.60', 33: '22768', 34: '22596' }),
      row('usDJI', { 1: '道琼斯', 3: '50823.73', 4: '50774.94', 31: '48.79', 32: '0.10', 33: '51073', 34: '50754' }),
      row('usINX', { 1: '标普500', 3: '10', 4: '10', 31: '0', 32: '0', 33: '10', 34: '10' }),
    ].join('\n')
    expect(parseTencentQuoteText(text)).toEqual([])
    const quotes = parseTencentLooseQuotes(text)
    expect(quotes.map((quote) => quote.symbol)).toEqual(['hkHSI', 'usDJI', 'usINX'])
    expect(quotes[0]).toMatchObject({ name: '恒生指数', price: 22765.01, changePct: -0.6 })
    expect(quotes[1]).toMatchObject({ name: '道琼斯', price: 50823.73, changePct: 0.1 })
    expect(quotes[2].changePct).toBe(0)
  })

  it('uses the Beijing namespace for Beijing symbols', () => {
    expect(tencentAshareSymbol('600000')).toBe('sh600000')
    expect(tencentAshareSymbol('000001')).toBe('sz000001')
    expect(tencentAshareSymbol('920001')).toBe('bj920001')
  })
})

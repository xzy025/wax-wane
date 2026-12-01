import { describe, expect, it } from 'vitest'
import {
  defaultProviderOrder,
  isDelayedEastMoneyQuoteHost,
  omitDelayedQuoteHosts,
} from './liveSourcePolicy'

describe('live source policy', () => {
  it('prefers Tencent for ordinary quotes and K-lines, and keeps East Money for its own datasets', () => {
    expect(defaultProviderOrder('quote')).toEqual(['tencent', 'sina', 'eastmoney'])
    expect(defaultProviderOrder('kline')).toEqual(['tencent', 'sina', 'eastmoney'])
    expect(defaultProviderOrder('limit-pool')[0]).toBe('eastmoney')
    expect(defaultProviderOrder('flow')[0]).toBe('eastmoney')
    expect(defaultProviderOrder('calendar')[0]).toBe('szse-official-calendar')
  })

  it('drops the delayed East Money quote mirror during market hours', () => {
    const hosts = ['push2delay.eastmoney.com', 'push2.eastmoney.com', '82.push2.eastmoney.com']
    expect(isDelayedEastMoneyQuoteHost('https://push2delay.eastmoney.com/api/qt/ulist.np/get')).toBe(true)
    expect(omitDelayedQuoteHosts(hosts, true)).toEqual(['push2.eastmoney.com', '82.push2.eastmoney.com'])
    expect(omitDelayedQuoteHosts(hosts, false)).toEqual(hosts)
    expect(omitDelayedQuoteHosts(['push2delay.eastmoney.com'], true)).toEqual([])
  })
})

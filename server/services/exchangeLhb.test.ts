import { describe, expect, it, vi } from 'vitest'
import { disclosureCycleDays } from './moneyflow'
import {
  fetchExchangeText,
  keepLargestDisclosure,
  loadExchangeLhb,
  parseLooseNumber,
  parseSseTradePublicLines,
  parseSzseListPayload,
  parseSzseSeatPayload,
  shouldRetrySzseInsecure,
  szseDetailUrl,
  type ExchangeHttp,
} from './exchangeLhb'

describe('parseSzseSeatPayload', () => {
  it('takes buy amounts only from buy ranks and sell amounts only from sell ranks', () => {
    const body = JSON.stringify([
      {
        metadata: { tabkey: 'tab2' },
        data: [
          { mmlb: '买1', zsmc: '机构专用', mrje: '1,000', mcje: '9,999' },
          { mmlb: '卖1', zsmc: '深股通专用', mrje: '9,999', mcje: '40' },
        ],
      },
    ])
    expect(parseSzseSeatPayload(body)).toEqual({
      buy: [{ name: '机构专用', amount: 1000 }],
      sell: [{ name: '深股通专用', amount: 40 }],
    })
  })
})

describe('parseSzseListPayload', () => {
  it('reads page count and does not treat 亿元 turnover as a yuan amount', () => {
    const body = JSON.stringify([
      {
        metadata: { pagecount: 4 },
        data: [
          {
            zqdm: '000062',
            zqjc: '深圳华强',
            cjje: '22.91',
            plyy: '日价格跌幅偏离值达到-9.02%',
            bz: "<a a-param='/ShowReport/data?SHOWTYPE=JSON&CATALOGID=1842_detal&TABKEY=tab1,tab2&DQRQ=2026-12-09&ZQDM=000062&ZBDM=0901'>查看详情</a>",
          },
        ],
      },
    ])
    const parsed = parseSzseListPayload(body)
    expect(parsed.pageCount).toBe(4)
    expect(parsed.rows).toEqual([
      {
        code: '000062',
        name: '深圳华强',
        turnoverYi: 22.91,
        reason: '日价格跌幅偏离值达到-9.02%',
        zbdm: '0901',
      },
    ])
    expect(parseLooseNumber('22.91')).toBeLessThan(100)
  })
})

describe('parseSseTradePublicLines', () => {
  const lines = [
    '一、有价格涨跌幅限制的日收盘价格涨幅偏离值达到7%的前五只证券:',
    '    (1)  603377      ST东时        10.31%        17382175            5154.55',
    '      证券代码: 603377                                                                    证券简称: ST东时  ',
    '      买入营业部名称:                                                                      累计买入金额(元):',
    '  (1) 机构专用                                                                                    150.00',
    '  (2) 沪股通专用                                                                                    50.00',
    '      卖出营业部名称:                                                                      累计卖出金额(元):',
    '  (1) 东方财富证券股份有限公司拉萨东环路第二证券营业部                                             40.00',
    '六、非S证券连续三个交易日内收盘价格涨幅偏离值累计达到20%的证券:',
    '      证券代码: 603377                                                                    证券简称: ST东时',
    '      买入营业部名称:',
    '  (1) 机构专用                                                                                    9000.00',
    '      卖出营业部名称:',
    '  (1) 机构专用                                                                                    1000.00',
  ]

  it('ignores the summary table and keeps the larger disclosure for a repeated code', () => {
    const stocks = keepLargestDisclosure(parseSseTradePublicLines(lines))
    expect(stocks).toHaveLength(1)
    expect(stocks[0].code).toBe('603377')
    expect(stocks[0].buy.map((seat) => seat.amount)).toEqual([9000])
    expect(stocks[0].sell.map((seat) => seat.amount)).toEqual([1000])
    expect(disclosureCycleDays(stocks[0].reason)).toBe(3)
  })
})

describe('loadExchangeLhb', () => {
  it('pages the SZSE list, fetches each code once, and merges an SSE block', async () => {
    const calls: string[] = []
    const http: ExchangeHttp = {
      async fetchText(url) {
        calls.push(url)
        if (url.includes('1842_xxpl') && url.includes('PAGENO=1')) {
          return {
            status: 200,
            tlsVerified: true,
            body: JSON.stringify([
              {
                metadata: { pagecount: 2 },
                data: [
                  { zqdm: '000062', zqjc: '深圳华强', cjje: '10', plyy: '日涨幅', bz: 'ZBDM=0901&ZQDM=000062' },
                  { zqdm: '000062', zqjc: '深圳华强', cjje: '1', plyy: '换手', bz: 'ZBDM=0902&ZQDM=000062' },
                ],
              },
            ]),
          }
        }
        if (url.includes('PAGENO=2')) {
          return {
            status: 200,
            tlsVerified: true,
            body: JSON.stringify([
              {
                metadata: { pagecount: 2 },
                data: [{ zqdm: '000066', zqjc: '中国长城', cjje: '3', plyy: '日跌幅', bz: 'ZBDM=0901' }],
              },
            ]),
          }
        }
        if (url.includes('1842_detal')) {
          return {
            status: 200,
            tlsVerified: true,
            body: JSON.stringify([
              {
                metadata: { tabkey: 'tab2' },
                data: [
                  { mmlb: '买1', zsmc: '机构专用', mrje: '80', mcje: '1' },
                  { mmlb: '卖1', zsmc: '机构专用', mrje: '1', mcje: '30' },
                ],
              },
            ]),
          }
        }
        if (url.includes('showTradePublicFile')) {
          return {
            status: 200,
            tlsVerified: true,
            body: 'cb({"fileContents":["一、涨幅","证券代码: 600000 证券简称: 浦发银行","买入营业部名称:","(1) 机构专用 70.00","卖出营业部名称:","(1) 沪股通专用 20.00"]})',
          }
        }
        throw new Error(`unexpected ${url}`)
      },
    }
    const day = await loadExchangeLhb('2026-12-09', http)
    expect(day.rows.map((row) => row.code).sort()).toEqual(['000062', '000066', '600000'])
    const sz = day.rows.find((row) => row.code === '000062')
    expect(sz?.netAmt).toBe(50)
    expect(day.buySeatRows.filter((seat) => seat.code === '000062')).toEqual([
      { code: '000062', name: '机构专用', amount: 80, reason: '日涨幅' },
    ])
    expect(calls.filter((url) => url.includes('1842_detal') && url.includes('ZQDM=000062'))).toHaveLength(1)
    expect(szseDetailUrl('2026-12-09', '000062', '0901')).toContain('TABKEY=tab2')
    expect(day.sseRaw).toContain('浦发银行')
    expect(day.szseListed).toBe(3)
    expect(day.tlsVerified).toBe(true)
  })

  it('keeps the SSE board when SZSE is unreachable', async () => {
    const http: ExchangeHttp = {
      async fetchText(url) {
        if (url.includes('szse.cn')) throw new Error('socket hang up')
        return {
          status: 200,
          tlsVerified: true,
          body: 'cb({"fileContents":["一、涨幅","证券代码: 600000 证券简称: 浦发银行","买入营业部名称:","(1) 机构专用 10.00","卖出营业部名称:","(1) 机构专用 4.00"]})',
        }
      },
    }
    const day = await loadExchangeLhb('2026-12-09', http)
    expect(day.rows.map((row) => row.code)).toEqual(['600000'])
    expect(day.warnings.join(' ')).toContain('深交所')
    expect(day.rows[0].netAmt).toBe(6)
  })
})

describe('fetchExchangeText', () => {
  it('retries SZSE without certificate checks only after a TLS failure', async () => {
    const insecure = vi.fn(async () => ({ status: 200, body: 'ok' }))
    const secure = vi.fn(async () => {
      throw Object.assign(new Error('fetch failed'), { cause: { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' } })
    })
    const result = await fetchExchangeText(
      'https://www.szse.cn/api/report/ShowReport/data',
      {},
      { secureFetch: secure, insecureFetch: insecure, sleep: async () => {} },
    )
    expect(result).toMatchObject({ body: 'ok', tlsVerified: false })
    expect(insecure).toHaveBeenCalledTimes(1)
  })

  it('does not disable certificate checks for an HTTP status or for the SSE host', async () => {
    expect(shouldRetrySzseInsecure('https://www.szse.cn/api', new Error('HTTP 500'))).toBe(false)
    expect(shouldRetrySzseInsecure('https://query.sse.com.cn/x', new Error('certificate'))).toBe(false)
    expect(shouldRetrySzseInsecure('https://www.szse.cn/api', new Error('certificate verify failed'))).toBe(true)
    const insecure = vi.fn()
    await expect(
      fetchExchangeText(
        'https://query.sse.com.cn/infodisplay/showTradePublicFile.do',
        {},
        {
          secureFetch: async () => {
            throw new Error('certificate')
          },
          insecureFetch: insecure,
          sleep: async () => {},
        },
      ),
    ).rejects.toThrow(/certificate/)
    expect(insecure).not.toHaveBeenCalled()
  })
})

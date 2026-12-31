import { expect, it } from 'vitest'
import { parseRawRanking, parseSnapshots } from './auctionSnapshots'
const date = '2025-03-11'
const modified = date + 'T10:00:00+08:00'
function ranking() {
  return {
    meta: {
      code: 0,
      rang: 'AG',
      pageNo: 1,
      currentPageCount: 100,
      total: 5300,
      query: '2025年3月11日集合竞价金额从大到小排名',
    },
    data: Array.from({ length: 100 }, (_, i) => ({
      sec_code: String(600000 + i),
      sec_name: '示例' + i,
      '开盘金额<br>2025.03.110#': 1000 - i,
      now_price: 99,
    })),
  }
}
function sample() {
  const stages = Object.fromEntries(
    [15, 20, 25].map((m) => {
      const time = '09:' + m + ':12',
        at = date + 'T09:' + m + ':15+08:00'
      return [
        '09' + m,
        [
          {
            code: '600000',
            name: '示例0',
            market: time,
            requestTime: at,
            responseTime: at,
            offsetSeconds: 12,
            requestDelayMs: 5000,
            virtualPrice: '10',
            matchedLots: '1',
            openAmo: '1000',
            open: '10',
            amount: '1000',
            volume: '1',
            amountCheck: 'exact',
            secondLevel: { BuyV: '5' },
          },
        ],
      ]
    }),
  )
  return { version: 1, date, source: 'workbuddy-tdx-mcp/tdx_quotes', stages }
}
it('matches by code and keeps missing second levels null', () => {
  const rankingData = parseRawRanking(ranking(), date, modified)
  expect(rankingData.rows[0].open).toBeNull()
  const [row] = parseSnapshots(sample(), date, rankingData)
  expect(row).toMatchObject({
    rank: 1,
    rankAmount: 1000,
    early: { buy: 5, sell: null, offset: 12 },
    final: { amount: 1000, buy: null },
  })
  expect(parseSnapshots(sample(), date)[0].rank).toBeNull()
})
it('rejects a stale date, mismatched symbol, reused stage, or false exact match', () => {
  expect(() => parseSnapshots(sample(), '2025-03-12')).toThrow()
  for (const patch of [
    { code: '600002' },
    { market: '09:19:59' },
    { openAmo: '1001' },
    { amountCheck: 'float32_candidate' },
  ]) {
    const doc = sample()
    Object.assign(doc.stages['0920'][0], patch)
    expect(() => parseSnapshots(doc, date)).toThrow()
  }
})
it('does not accept partial, unsorted or wrong-day ranking exports', () => {
  for (const patch of [
    { pageNo: 2 },
    { currentPageCount: 99 },
    { query: '2025年3月12日集合竞价金额排行' },
  ]) {
    const doc = ranking()
    Object.assign(doc.meta, patch)
    expect(() => parseRawRanking(doc, date, modified)).toThrow()
  }
  const doc = ranking()
  doc.data.reverse()
  expect(() => parseRawRanking(doc, date, modified)).toThrow(
    expect.objectContaining({ code: 'out-of-order' }),
  )
  for (const row of doc.data) row['开盘金额<br>2025.03.110#'] = 0
  expect(() => parseRawRanking(doc, date, modified)).toThrow(
    expect.objectContaining({ code: 'all-zero' }),
  )
})
it('checks dated fields without using the undated price', () => {
  const doc = ranking()
  const row = doc.data[0]
  Object.assign(row, { '开盘价<br>2025.03.110#': 10, '竞价量<br>2025.03.110#': 1 })
  expect(parseRawRanking(doc, date, modified).rows[0].open).toBe(10)
  Object.assign(row, { '竞价量<br>2025.03.110#': 2 })
  expect(() => parseRawRanking(doc, date, modified)).toThrow()
})

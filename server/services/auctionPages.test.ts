import { expect, it } from 'vitest'
import { AuctionRankingError } from './auctionImport'
import { normalizeAuctionPages } from './auctionPages'
const date = '2025-04-08'
const amount = '开盘金额<br>2025.04.080#'
function input(pageSize = 50) {
  return {
    scope: 'top100',
    pageSize,
    capturedAt: date + 'T09:26:00+08:00',
    pages: Array.from({ length: 100 / pageSize }, (_, page) => ({
      meta: {
        code: 0,
        rang: 'AG',
        pageNo: page + 1,
        total: 100,
        currentPageCount: pageSize,
        query: '2025年4月8日集合竞价金额排行',
      },
      data: Array.from({ length: pageSize }, (_, i) => {
        const index = page * pageSize + i
        return {
          sec_code: String(600000 + index),
          sec_name: '测试',
          [amount]: String(200 - index),
          now_price: 99,
          chg: 7,
        }
      }),
    })),
  }
}
it('imports dated turnover, never uses latest quotes for historical prices', () => {
  const raw = input()
  raw.pages[1].data[0][amount] = '151.00' // Ties across the page boundary are valid.
  raw.pages.reverse()
  const { doc, result } = normalizeAuctionPages(raw, date)
  expect(result.rows[0]).toMatchObject({ code: '600000', amount: 200, open: null, hands: null })
  expect(result.rows).toHaveLength(100)
  expect(JSON.stringify(doc)).not.toContain('now_price')
})
it('rejects a 100-row all-zero response even with valid metadata and latest prices', () => {
  const raw = input(100)
  for (const row of raw.pages[0].data) row[amount] = '0.00'
  const read = () => normalizeAuctionPages(raw, date)
  expect(read).toThrow(AuctionRankingError)
  expect(read).toThrow(expect.objectContaining({ code: 'all-zero' }))
})
it('rejects a zero tail, a cross-page increase, or a short ranking before sorting', () => {
  const raw = input()
  const read = () => normalizeAuctionPages(raw, date)
  const last = raw.pages[1]
  last.data[49][amount] = '0'
  expect(read).toThrow(expect.objectContaining({ code: 'non-positive' }))
  last.data[49][amount] = '101'
  last.data[0][amount] = '151.01'
  expect(read).toThrow(expect.objectContaining({ code: 'out-of-order' }))
  last.data[0][amount] = '150'
  last.data.pop()
  last.meta.currentPageCount--
  expect(read).toThrow(expect.objectContaining({ code: 'incomplete' }))
  for (const page of raw.pages) page.meta.total = 99
  expect(read).toThrow(expect.objectContaining({ code: 'incomplete' }))
})
it('rejects drift or cross-day rows even on the last page', () => {
  for (const patch of [
    { code: -1 },
    { rang: 'HK' },
    { total: 3 },
    { pageNo: 1 },
    { currentPageCount: 2 },
    { query: '2025年4月9日竞价金额' },
  ]) {
    const raw = input()
    Object.assign(raw.pages[1].meta, patch)
    expect(() => normalizeAuctionPages(raw, date)).toThrow()
  }
  expect(() => normalizeAuctionPages(input(), '2025-04-07')).toThrow()
  const missingTotal = input()
  Reflect.deleteProperty(missingTotal.pages[0].meta, 'total')
  expect(() => normalizeAuctionPages(missingTotal, date)).toThrow()
})

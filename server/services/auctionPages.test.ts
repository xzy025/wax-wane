import { expect, it } from 'vitest'
import { normalizeAuctionPages } from './auctionPages'
const date = '2025-04-08'
function input() {
  return {
    scope: 'top100',
    pageSize: 1,
    capturedAt: date + 'T09:26:00+08:00',
    pages: [1, 2].map((page) => ({
      meta: {
        code: 0,
        rang: 'AG',
        pageNo: page,
        total: 2,
        currentPageCount: 1,
        query: '2025年4月8日集合竞价金额排行',
      },
      data: [
        {
          sec_code: '60000' + page,
          sec_name: '测试',
          '开盘金额<br>2025.04.080#': 100 * page,
          now_price: 99,
          chg: 7,
        },
      ],
    })),
  }
}
it('imports dated turnover, never uses latest quotes for historical prices', () => {
  const { doc, result } = normalizeAuctionPages(input(), date)
  expect(result.rows[0]).toMatchObject({ code: '600002', amount: 200, open: null, hands: null })
  expect(JSON.stringify(doc)).not.toContain('now_price')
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
})

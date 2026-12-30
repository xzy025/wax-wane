import { it, expect } from 'vitest'
import { compareAuctionFields } from './auctionComparison'
const date = '2025-04-08'
function sample() {
  const data = Array.from({ length: 100 }, (_, i) => ({
    sec_code: String(600000 + i),
    sec_name: '示例' + i,
    '开盘金额<br>2025.04.080#': 1000,
    '开盘价<br>2025.04.080#': 10,
    '竞价量<br>2025.04.080#': 1,
  }))
  const page = { meta: { rang: 'AG', code: 0, total: 100, pageNo: 1, currentPageCount: 100 }, data }
  return {
    baseline: {
      scope: 'top100',
      pageSize: 100,
      capturedAt: date + 'T09:28:00+08:00',
      pages: [structuredClone(page)],
    },
    page,
  }
}
it('checks amounts by code despite reordering and identifies a price mismatch', () => {
  const { baseline, page } = sample()
  page.data.reverse()
  expect(compareAuctionFields(date, baseline, page)).toMatchObject({
    consistent: true,
    verified: 100,
  })
  page.data[0]['开盘价<br>2025.04.080#'] = 11
  page.data[1]['开盘金额<br>2025.04.080#'] = 2000
  expect(compareAuctionFields(date, baseline, page)).toMatchObject({
    consistent: false,
    verified: 98,
    changed: ['600098'],
    invalid: ['600099', '600098'],
  })
})
it('does not take undated or other-day prices and rejects duplicates', () => {
  const { baseline, page } = sample()
  Object.assign(page.data[0], {
    '开盘价<br>2025.04.080#': null,
    '开盘价<br>2025.04.090#': 10,
    now_price: 10,
  })
  expect(compareAuctionFields(date, baseline, page)).toMatchObject({
    consistent: true,
    verified: 99,
    noPriceVolume: ['600000'],
  })
  page.data[0] = page.data[1]
  expect(() => compareAuctionFields(date, baseline, page)).toThrow()
})

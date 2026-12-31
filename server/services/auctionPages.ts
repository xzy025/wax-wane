import { parseFinal } from './auctionImport'

// Keep the provider's dated column. An undated quote cannot be converted to a historical price.
export function normalizeAuctionPages(input: unknown, date: string) {
  if (!input || typeof input !== 'object') throw Error('缺少原始分页')
  const { scope, capturedAt, pageSize, pages } = input as Record<string, unknown>
  if ((scope !== 'top100' && scope !== 'market') || !Array.isArray(pages) || !pages.length)
    throw Error('缺少范围或分页')
  let total: unknown
  const amount = '开盘金额<br>' + date.replaceAll('-', '.') + '0#'
  const query =
    date.slice(0, 4) +
    '年' +
    Number(date.slice(5, 7)) +
    '月' +
    Number(date.slice(-2)) +
    '日' +
    (scope === 'top100' ? '集合竞价金额排行' : '竞价金额')
  const parts = pages.map(({ meta, data }) => {
    if (
      !meta ||
      meta.code !== 0 ||
      meta.rang !== 'AG' ||
      !Number.isSafeInteger(meta.total) ||
      !Array.isArray(data) ||
      meta.currentPageCount !== data.length ||
      (meta.pageSize != null && Number(meta.pageSize) !== pageSize) ||
      (meta.query != null && meta.query !== query) ||
      (total !== undefined && meta.total !== total)
    )
      throw Error('通达信返回范围、总数或查询不一致')
    total = meta.total
    return {
      page: meta.pageNo,
      rows: data.map((row: Record<string, unknown>) => {
        if (!row || Object.keys(row).some((k) => k.startsWith('开盘金额') && k !== amount))
          throw Error('开盘金额日期不一致')
        return { code: row.sec_code, name: row.sec_name, [amount]: row[amount] }
      }),
    }
  })
  const doc = {
    version: 1,
    source: 'workbuddy-tdx-mcp',
    phase: '0925',
    date,
    scope,
    capturedAt,
    total,
    pageSize,
    pages: parts,
  }
  const result = parseFinal(doc, date)
  return { doc, result }
}

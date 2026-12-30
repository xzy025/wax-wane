import { parseAuctionRow } from './auctionImport'
import { normalizeAuctionPages } from './auctionPages'

// Compare a second export with the frozen list. This diagnostic never publishes to the inbox.
export function compareAuctionFields(date: string, reference: unknown, input: unknown) {
  const base = normalizeAuctionPages(reference, date).result
  if (base.scope !== 'top100' || base.total !== 100) throw Error('需要完整百强基准')
  if (!input || typeof input !== 'object') throw Error('文件结构异常')
  const { meta, data } = input as { meta?: Record<string, unknown>; data?: unknown }
  if (
    !meta ||
    meta.code !== 0 ||
    meta.rang !== 'AG' ||
    meta.pageNo !== 1 ||
    !Array.isArray(data) ||
    meta.currentPageCount !== data.length ||
    !data.length ||
    data.length > 100 ||
    !Number.isSafeInteger(meta.total) ||
    Number(meta.total) < data.length
  )
    throw Error('首分页不完整')
  const suffix = '<br>' + date.replaceAll('-', '.') + '0#'
  const amount = '开盘金额' + suffix
  const open = '开盘价' + suffix
  const volume = '竞价量' + suffix
  const prior = new Map(base.rows.map((r) => [r.code, r]))
  const seen = new Set<string>()
  const fields = new Set<string>()
  const changed: string[] = [],
    invalid: string[] = [],
    noPriceVolume: string[] = [],
    extra: string[] = []
  let verified = 0
  for (const row of data) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw Error('记录异常')
    const code = row.sec_code
    if (typeof code !== 'string' || !/^\d{6}$/.test(code) || seen.has(code))
      throw Error('代码重复或无效')
    seen.add(code)
    for (const key of Object.keys(row))
      if (/^(开盘|竞价|昨日|昨收|所属|行业|概念|成交|涨跌)/.test(key)) fields.add(key)
    const original = prior.get(code)
    if (!original) extra.push(code)
    const values = { code, name: row.sec_name, [amount]: row[amount] }
    try {
      const line = parseAuctionRow(values, date).result
      if (original && (line.amount !== original.amount || original.name !== line.name))
        changed.push(code)
      if (row[open] == null || row[volume] == null) noPriceVolume.push(code)
      else {
        parseAuctionRow({ ...values, openDate: date, open: row[open], [volume]: row[volume] }, date)
        verified++
      }
    } catch {
      invalid.push(code)
    }
  }
  const missing = [...prior.keys()].filter((c) => !seen.has(c))
  return {
    date,
    fields: [...fields].sort(),
    count: data.length,
    verified,
    noPriceVolume,
    invalid,
    changed,
    extra,
    missing,
    consistent: !changed.length && !invalid.length && !missing.length && !extra.length,
  }
}

import type { Final, FinalRow } from '../../shared/auctionResearch'

type Dict = Record<string, unknown>
const MAX_ROWS = 20_000
const rankingErrors = {
  'all-zero': '开盘金额全为零，无法确认竞价排行，请稍后重采。',
  'non-positive': '百强榜含非正开盘金额，请核对数据源。',
  'out-of-order': '百强榜未按开盘金额从高到低排列，请核对查询和分页。',
  incomplete: '百强榜必须包含完整的 100 条记录，请核对分页。',
}

export class AuctionRankingError extends Error {
  constructor(readonly code: keyof typeof rankingErrors) {
    super(rankingErrors[code])
    this.name = 'AuctionRankingError'
  }
}

function record(value: unknown): Dict {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('竞价文件结构异常')
  return value as Dict
}

function count(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > MAX_ROWS)
    throw Error('竞价分页参数无效')
  return value
}

function validDate(date: string) {
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(date) &&
    Number.isFinite(Date.parse(date)) &&
    new Date(date).toISOString().slice(0, 10) === date
  )
}

export function captureTime(value: unknown, date: string): string {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(
      value,
    ) ||
    !validDate(value.slice(0, 10))
  )
    throw Error('竞价采集时间必须包含时区')
  const timestamp = Date.parse(value)
  if (
    !Number.isFinite(timestamp) ||
    timestamp < Date.parse(date + 'T09:25:00+08:00') ||
    timestamp > Date.now()
  )
    throw Error('竞价采集时间早于终值或晚于当前时间')
  return value
}

// Convert decimal yuan to fen, or lots to shares, before multiplying. A fraction
// of a lot is legitimate only when it represents a whole number of shares.
export function hundredths(value: unknown): number {
  if (typeof value !== 'string' && typeof value !== 'number') throw Error('竞价值缺失')
  const text = String(value).trim()
  if (text.length > 32 || !/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2}0*)?$/.test(text))
    throw Error('竞价值格式或精度无效')
  const [integer, fraction = ''] = text.replaceAll(',', '').split('.')
  const scaled = Number(integer + fraction.slice(0, 2).padEnd(2, '0'))
  if (!Number.isSafeInteger(scaled)) throw Error('竞价值超出可核验范围')
  return scaled
}

export function parseAuctionRow(value: unknown, date: string) {
  const suffix = '<br>' + date.replaceAll('-', '.') + '0#'
  const amountKey = '开盘金额' + suffix,
    handsKey = '竞价量' + suffix
  const row = record(value)
  const code = row.code
  const name = typeof row.name === 'string' ? row.name.normalize('NFKC').trim() : ''
  if (
    typeof code !== 'string' ||
    !/^(?:[03648]\d{5}|92\d{4})$/.test(code) ||
    !/^(?:\*ST)?[\p{Script=Han}a-zA-Z0-9][\p{Script=Han}a-zA-Z0-9 .-]{0,29}$/iu.test(name)
  )
    throw Error('证券代码或简称无效')
  // A latest quote (now_price, chg) must never substitute for a historical field.
  if (
    !Object.hasOwn(row, amountKey) ||
    Object.keys(row).some(
      (k) => /^(?:竞价量|开盘金额)/.test(k) && k !== amountKey && k !== handsKey,
    ) ||
    (row.openDate != null && row.openDate !== date)
  )
    throw Error('竞价字段交易日期不符')
  const amountFen = hundredths(row[amountKey])
  const result: FinalRow = { code, name, open: null, hands: null, amount: amountFen / 100 }
  if (row.open == null && row[handsKey] == null) return { result, amountFen }
  if (row.openDate !== date || row.open == null || row[handsKey] == null)
    throw Error('开盘价、交易日期和竞价量必须同时提供')
  const priceFen = hundredths(row.open)
  const shares = hundredths(row[handsKey])
  if (!priceFen || !shares || priceFen * shares !== amountFen)
    throw Error('竞价量、开盘价与开盘金额不一致')
  result.open = priceFen / 100
  result.hands = shares / 100
  return { result, amountFen }
}

/** Validate the entire export before exposing any rows, including ranking-only rows. */
export function parseFinal(input: unknown, date: string): Final {
  const doc = record(input)
  if (doc.version !== 1 || doc.source !== 'workbuddy-tdx-mcp' || doc.phase !== '0925')
    throw Error('竞价来源、版本或阶段不符')
  if (!validDate(date) || doc.date !== date) throw Error('竞价交易日不符')
  const capturedAt = captureTime(doc.capturedAt, date)
  const scope = doc.scope
  if (scope === 'top100' && doc.total !== 100) throw new AuctionRankingError('incomplete')
  const total = count(doc.total)
  const pageSize = count(doc.pageSize)
  if (
    (scope !== 'market' && scope !== 'top100' && scope !== 'sample') ||
    (scope === 'market' && total <= 100)
  )
    throw Error('竞价名单范围与总数不符')
  const pageCount = Math.ceil(total / pageSize)
  if (!Array.isArray(doc.pages) || doc.pages.length !== pageCount) {
    if (scope === 'top100') throw new AuctionRankingError('incomplete')
    throw Error('竞价分页不完整')
  }
  const pages = new Set<number>()
  const codes = new Set<string>()
  const rows: FinalRow[] = []
  let totalFen = 0
  for (const raw of doc.pages) {
    const page = record(raw)
    const index = count(page.page)
    if (index > pageCount || pages.has(index)) throw Error('竞价页码越界或重复')
    pages.add(index)
    const start = (index - 1) * pageSize
    const expected = Math.min(pageSize, total - start)
    if (!Array.isArray(page.rows) || page.rows.length !== expected) {
      if (scope === 'top100') throw new AuctionRankingError('incomplete')
      throw Error('竞价页内记录数不符')
    }
    for (const [offset, row] of page.rows.entries()) {
      const { result, amountFen } = parseAuctionRow(row, date)
      if (codes.has(result.code)) throw Error('竞价名单含重复证券')
      codes.add(result.code)
      totalFen += amountFen
      if (!Number.isSafeInteger(totalFen)) throw Error('竞价总额超出可核验范围')
      rows[start + offset] = result
    }
  }
  // Check provider order across page boundaries before sorting for display.
  if (scope !== 'sample' && totalFen === 0) throw new AuctionRankingError('all-zero')
  if (scope === 'top100') {
    if (rows.some((row) => !row.amount)) throw new AuctionRankingError('non-positive')
    if (rows.some((row, i) => i > 0 && row.amount > rows[i - 1].amount))
      throw new AuctionRankingError('out-of-order')
  }
  rows.sort((a, b) => b.amount - a.amount || a.code.localeCompare(b.code))
  return { date, capturedAt, scope, total, rows }
}

import type { AuctionWatchlist, Final } from '../../shared/auctionResearch'
import { captureTime, hundredths } from './auctionImport'

function record(value: unknown, allowed?: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('观察池结构无效')
  if (allowed && Object.keys(value).some((key) => !allowed.includes(key)))
    throw Error('观察池含额外字段')
  return value as Record<string, unknown>
}

function amountOf(info: unknown) {
  try {
    const fen = hundredths(record(info).OpenAmo)
    return fen > 0 ? fen / 100 : null
  } catch {
    return null
  }
}

export function parseWatchlist(value: unknown, date: string, final?: Final): AuctionWatchlist {
  const {
    version,
    source,
    date: day,
    requested,
    rows,
    capturedAt,
  } = record(value, ['version', 'source', 'date', 'requested', 'rows', 'capturedAt'])
  if (
    version !== 1 ||
    source !== 'workbuddy-tdx-mcp/tdx_quotes' ||
    day !== date ||
    !Array.isArray(requested) ||
    !requested.length ||
    requested.length > 100 ||
    !Array.isArray(rows) ||
    rows.length > requested.length ||
    new Set(requested).size !== requested.length ||
    requested.some((code) => typeof code !== 'string' || !/^(?:[03648]\d{5}|92\d{4})$/.test(code))
  )
    throw Error('观察池范围无效')
  const time = captureTime(capturedAt, date)
  if (Date.parse(time) >= Date.parse(date + 'T09:30:00+08:00')) throw Error('超出观察窗口')

  const quotes = new Map<string, Record<string, unknown>>()
  for (const raw of rows) {
    const row = record(raw, ['code', 'name', 'HQDate', 'ProInfo'])
    if (row.ProInfo != null) {
      const info = record(row.ProInfo, ['OpenAmo'])
      if (info.OpenAmo != null && !['string', 'number'].includes(typeof info.OpenAmo))
        throw Error('金额类型无效')
    }
    if (row.name != null && typeof row.name !== 'string') throw Error('名称类型无效')
    if (row.HQDate != null && !['string', 'number'].includes(typeof row.HQDate))
      throw Error('行情日期类型无效')
    if (typeof row.code !== 'string' || !requested.includes(row.code) || quotes.has(row.code))
      throw Error('观察池代码重复或越界')
    quotes.set(row.code, row)
  }
  const ranking =
    final && final.scope !== 'sample' && final.date === date
      ? new Map(
          final.rows.map((row, index) => [row.code, { rank: index + 1, rankAmount: row.amount }]),
        )
      : null
  const hqDate = date.replaceAll('-', '')
  return {
    capturedAt: time,
    rows: requested.map((code: string) => {
      const quote = quotes.get(code)
      const hit = ranking?.get(code)
      const base = { code, name: null, amount: null, rank: null, rankAmount: null, ...hit }
      if (!quote || quote.HQDate == null) return { ...base, status: 'unavailable' }
      if (quote.HQDate !== hqDate && quote.HQDate !== Number(hqDate))
        return { ...base, status: 'wrongDate' }
      const name =
        typeof quote.name === 'string' && /^[\p{Script=Han}a-zA-Z0-9* .-]{1,30}$/u.test(quote.name)
          ? quote.name.trim() || null
          : null
      const amount = amountOf(quote.ProInfo)
      if (amount === null) return { ...base, name, status: 'unavailable' }
      const status = !ranking
        ? 'unverified'
        : !hit
          ? 'uncovered'
          : amount === hit.rankAmount
            ? 'match'
            : 'different'
      return { ...base, name, amount, status }
    }),
  }
}

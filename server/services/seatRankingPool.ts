import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { fetchWithProxy } from '../lib/llm'

type Row = Record<string, unknown>
type Stock = { code: string; name: string; consecutiveDays: number }

function object(value: unknown): Row | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Row : undefined
}

function trimStocks(rows: unknown[]): Stock[] {
  return rows.map((value) => {
    const row = object(value)
    return {
      code: String(row?.code ?? '').replace(/^(?:SH|SZ|BJ)[.:-]?/i, '').replace(/\.(?:SH|SZ|BJ)$/i, ''),
      name: String(row?.name ?? '').trim(),
      consecutiveDays: Number(row?.consecutiveDays ?? row?.continueNum ?? row?.level),
    }
  })
}

export function validSeatRoster(stocks: Stock[]) {
  return stocks.length > 0 && new Set(stocks.map(row => row.code)).size === stocks.length &&
    stocks.every(row => /^\d{6}$/.test(row.code) && row.name && Number.isInteger(row.consecutiveDays) && row.consecutiveDays >= 1)
}

export function rosterFromEvidence(archive: Row) {
  const total = object(archive.ashare)?.limitUpCount
  if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 1) return null
  if (Array.isArray(archive.limitUpStocks) && archive.limitUpStocks.length === total) {
    const stocks = trimStocks(archive.limitUpStocks)
    if (validSeatRoster(stocks)) return { stocks, source: 'archive:limit-up-pool' }
  }
  const pool = object(archive.kplLadder)
  if (pool && pool.source !== 'quicktiny' && pool.date === archive.asof && pool.complete === true &&
      pool.coverage === 1 && Array.isArray(pool.stocks) && pool.stocks.length === total) {
    const stocks = trimStocks(pool.stocks)
    if (validSeatRoster(stocks)) return { stocks, source: 'archive:verified-ladder' }
  }
  return null
}

/** Read a settled date from a local ladder archive when one has been retained. */
export function readSettledLimitUpRoster(date: string): { stocks: Stock[]; source: string } | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null
  const directory = new URL(`../../docs/ladder/${date.replaceAll('-', '/')}/`, import.meta.url)
  try {
    const evidence = readdirSync(fileURLToPath(directory)).filter((name) => /^evidence-limit-ladder-v\d+(?:-r\d+)?\.json$/.test(name))
      .sort((left, right) => right.localeCompare(left, 'en', { numeric: true }))
    for (const name of evidence) {
      try {
        const archive = object(JSON.parse(readFileSync(new URL(name, directory), 'utf8')))
        if (archive?.asof !== date || archive.settled !== true) continue
        // A complete ladder can still omit first boards. Require a verified full-market count.
        const roster = rosterFromEvidence(archive)
        if (roster) return roster
      } catch {
        continue
      }
    }
  } catch {
    return null
  }
  return null
}

function mcpPayload(result: Row): Row | undefined {
  const structured = object(result.structuredContent)
  if (structured?.data) return structured
  for (const entry of Array.isArray(result.content) ? result.content : []) {
    const text = object(entry)?.text
    if (typeof text !== 'string') continue
    try {
      const document = object(JSON.parse(text))
      if (document?.data) return document
    } catch { /* MCP can include explanatory text beside its JSON payload. */ }
  }
  return result.data ? result : undefined
}

export async function fetchSeatRankingPool(date: string): Promise<Stock[]> {
  const key = process.env.QUICKTINY_API_KEY?.trim()
  if (!key) throw new Error('缺少已收盘涨停池归档或 QuickTiny 数据源')
  const endpoint = process.env.QUICKTINY_MCP_URL?.trim() || 'https://stock.quicktiny.cn/api/mcp'
  const rows: unknown[] = []
  const limit = 40
  let total: number | undefined
  let pages = 1
  for (let page = 1; page <= pages; page++) {
    const response = await fetchWithProxy(endpoint, {
      method: 'POST',
      headers: { Accept: 'application/json', Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: page, method: 'tools/call', params: {
        name: 'limit_up_filter', arguments: { date, page, limit, sortBy: 'continue_num', sortOrder: 'desc', detailLevel: 'raw',
          includeFirstBoard: true, includeReasonInfo: false, format: 'json' },
      } }),
      signal: AbortSignal.timeout(12_000),
    })
    const reply = object(await response.json().catch(() => null))
    const error = object(reply?.error)
    if (typeof error?.message === 'string') throw new Error(error.message.replaceAll(key, '[redacted]'))
    if (!response.ok || reply?.jsonrpc !== '2.0' || reply.id !== page) throw new Error(`QuickTiny 涨停池 HTTP ${response.status}`)
    const result = object(reply.result)
    const payload = result && result.isError !== true ? mcpPayload(result) : undefined
    const meta = object(payload?.meta)
    const standard = object(meta?.standard)
    const data = object(payload?.data)
    const pagination = object(data?.pagination)
    const count = pagination?.total
    const pageSize = pagination?.pageSize
    const actualDate = standard?.actualTradeDate ?? standard?.tradeDate ?? meta?.tradeDate ?? data?.date
    if (payload?.success === false || actualDate !== date || object(standard?.dataFreshness)?.fallbackUsed === true
      || pagination?.page !== page || typeof count !== 'number' || !Number.isInteger(count) || count < 0
      || typeof pageSize !== 'number' || !Number.isInteger(pageSize) || pageSize <= 0
      || (total !== undefined && total !== count)
      || !Array.isArray(data?.rows) || data.rows.length !== Math.max(0, Math.min(pageSize, count - (page - 1) * pageSize))) {
      throw new Error(`涨停池第 ${page} 页的日期或覆盖未核`)
    }
    total = count
    pages = Math.max(1, Math.ceil(count / pageSize))
    if (pages > 30 || (pagination.totalPages !== pages && !(count === 0 && pagination.totalPages === 0))) {
      throw new Error('涨停池分页总数未核')
    }
    rows.push(...data.rows)
  }
  if (rows.length !== total) throw new Error('收盘涨停池覆盖未核')
  return trimStocks(rows)
}

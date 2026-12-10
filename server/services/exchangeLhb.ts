// 龙虎榜交易所官方备胎。只在东财主报表全部失败后使用，成功路径不经过这里。
//
// 深交所竞价公开信息（CATALOGID=1842_xxpl）是分页 JSON，PAGENO 才翻页；
// cjje 单位是亿元，是竞价成交额，不是龙虎榜净买入，不能直接填进 netAmt。
// 买卖席位在 1842_detal 的 tab2：买N 用买入金额，卖N 用卖出金额。同一席位会同时
// 出现在买卖两榜，两列金额都有值，只能按榜单侧取对应列，否则会把同一笔钱加两次。
//
// 上交所 showTradePublicFile.do 是 JSONP，正文在 fileContents 纯文本。
// 文本里的席位块格式稳定（证券代码 / 买入营业部 / 卖出营业部），这里解析成和
// 东财主表同形的买卖金额；原文另存，供对账。资金流、公告备胎不在这里。
//
// TLS：先走与其他行情相同的校验请求。深交所证书或握手失败时，仅对该主机改用
// 不校验证书重试一次（等价于已知的 CERT_NONE 坑），并在结果里标 tlsVerified。

import { Agent, fetch as undiciFetch } from 'undici'
import { fetchWithProxy } from '../lib/llm'

const SZSE_LIST = 'https://www.szse.cn/api/report/ShowReport/data'
const SSE_FILE = 'https://query.sse.com.cn/infodisplay/showTradePublicFile.do'
const MAX_PAGES = 20
const DETAIL_CONCURRENCY = 2

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'

export interface ExchangeSeat {
  code: string
  name: string
  amount: number
  reason: string
}

export interface ExchangeLhbStock {
  code: string
  name: string
  buyAmt: number
  sellAmt: number
  netAmt: number
  reason: string
}

export interface ExchangeLhbDay {
  tradeDate: string
  rows: ExchangeLhbStock[]
  buySeatRows: ExchangeSeat[]
  sellSeatRows: ExchangeSeat[]
  sseRaw: string
  szseListed: number
  sseListed: number
  tlsVerified: boolean
  warnings: string[]
}

export interface SzseListRow {
  code: string
  name: string
  /** 列表「成交金额」单位：亿元。只用于同一证券多条披露里挑最大的一条，不当净买入。 */
  turnoverYi: number
  reason: string
  zbdm: string
}

interface ParsedStock {
  code: string
  name: string
  reason: string
  buy: Array<{ name: string; amount: number }>
  sell: Array<{ name: string; amount: number }>
}

export function parseLooseNumber(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0
  const text = String(value ?? '')
    .replace(/,/g, '')
    .replace(/元|万元|亿元|股|份/g, '')
    .trim()
  const matched = /-?\d+(?:\.\d+)?/.exec(text)
  if (!matched) return 0
  const n = Number(matched[0])
  return Number.isFinite(n) ? n : 0
}

function cleanName(value: unknown): string {
  return String(value ?? '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/<[^>]*>/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

export function parseSzseListPayload(body: string): { pageCount: number; rows: SzseListRow[] } {
  const parsed = JSON.parse(body) as unknown
  const item = Array.isArray(parsed) ? parsed[0] : null
  if (!item || typeof item !== 'object') return { pageCount: 1, rows: [] }
  const rec = item as { metadata?: { pagecount?: unknown }; data?: unknown }
  const pageCount = Math.max(1, Number(rec.metadata?.pagecount) || 1)
  const data = Array.isArray(rec.data) ? rec.data : []
  const rows: SzseListRow[] = []
  for (const row of data) {
    if (!row || typeof row !== 'object') continue
    const r = row as Record<string, unknown>
    const code = String(r.zqdm ?? '').trim()
    if (!/^\d{6}$/.test(code)) continue
    const bz = String(r.bz ?? '')
    rows.push({
      code,
      name: cleanName(r.zqjc),
      turnoverYi: parseLooseNumber(r.cjje),
      reason: cleanName(r.plyy),
      zbdm: /ZBDM=([^&'"]+)/.exec(bz)?.[1] ?? '',
    })
  }
  return { pageCount, rows }
}

/** 买榜只累买入额，卖榜只累卖出额。卖榜行上的买入额是同一席位的另一侧，不能再加进买入。 */
export function parseSzseSeatPayload(body: string): { buy: Array<{ name: string; amount: number }>; sell: Array<{ name: string; amount: number }> } {
  const parsed = JSON.parse(body) as unknown
  const items = Array.isArray(parsed) ? parsed : []
  const item =
    items.find((entry) => {
      const tab = (entry as { metadata?: { tabkey?: unknown } })?.metadata?.tabkey
      return tab === 'tab2'
    }) ?? items[0]
  const data = Array.isArray((item as { data?: unknown })?.data) ? (item as { data: unknown[] }).data : []
  const buy: Array<{ name: string; amount: number }> = []
  const sell: Array<{ name: string; amount: number }> = []
  for (const row of data) {
    if (!row || typeof row !== 'object') continue
    const r = row as Record<string, unknown>
    const name = cleanName(r.zsmc)
    const side = String(r.mmlb ?? '')
    if (!name) continue
    if (side.startsWith('买')) {
      const amount = parseLooseNumber(r.mrje)
      if (amount > 0) buy.push({ name, amount })
    } else if (side.startsWith('卖')) {
      const amount = parseLooseNumber(r.mcje)
      if (amount > 0) sell.push({ name, amount })
    }
  }
  return { buy, sell }
}

const SECTION_RE = /^[一二三四五六七八九十]+、/
const STOCK_RE = /证券代码\s*[：:]\s*(\d{6}).*?证券简称\s*[：:]\s*(\S+)/
const SEAT_RE = /^[（(]\d+[)）]\s+(.+?)\s+([0-9][0-9,]*(?:\.\d+)?)$/

/** 上交所每日交易信息公开文本 → 按证券汇总的买卖席位。摘要表在席位标题之前，不计入金额。 */
export function parseSseTradePublicLines(lines: readonly string[]): ParsedStock[] {
  const found: ParsedStock[] = []
  let section = ''
  let current: ParsedStock | null = null
  let mode: 'none' | 'buy' | 'sell' = 'none'
  const flush = () => {
    if (!current) return
    found.push(current)
    current = null
    mode = 'none'
  }
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    if (SECTION_RE.test(trimmed)) {
      flush()
      section = trimmed.slice(0, 180)
      continue
    }
    const header = STOCK_RE.exec(trimmed)
    if (header) {
      flush()
      current = { code: header[1], name: header[2], reason: section, buy: [], sell: [] }
      mode = 'none'
      continue
    }
    if (!current) continue
    if (trimmed.includes('买入营业部')) {
      mode = 'buy'
      continue
    }
    if (trimmed.includes('卖出营业部')) {
      mode = 'sell'
      continue
    }
    if (mode === 'none') continue
    const seat = SEAT_RE.exec(trimmed)
    if (!seat) continue
    const amount = parseLooseNumber(seat[2])
    if (amount <= 0) continue
    const target = mode === 'buy' ? current.buy : current.sell
    target.push({ name: seat[1].trim(), amount })
  }
  flush()
  return found
}

export function parseSseTradePublicBody(body: string): { raw: string; stocks: ParsedStock[] } {
  const text = body.trim()
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) throw new Error('上交所龙虎榜不是 JSON/JSONP')
  const json = JSON.parse(text.slice(start, end + 1)) as { fileContents?: unknown }
  const lines = Array.isArray(json.fileContents) ? json.fileContents.map((line) => String(line ?? '')) : []
  return { raw: lines.join('\n'), stocks: parseSseTradePublicLines(lines) }
}

function dealOf(stock: ParsedStock): number {
  return sumAmount(stock.buy) + sumAmount(stock.sell)
}

function sumAmount(seats: Array<{ amount: number }>): number {
  return seats.reduce((sum, seat) => sum + seat.amount, 0)
}

/** 同一证券多段披露只留买卖合计更大的一段，避免三日累计和当日榜把同一批席位加两次。 */
export function keepLargestDisclosure(stocks: readonly ParsedStock[]): ParsedStock[] {
  const byCode = new Map<string, ParsedStock>()
  for (const stock of stocks) {
    if (!stock.buy.length && !stock.sell.length) continue
    const prev = byCode.get(stock.code)
    if (!prev || dealOf(stock) > dealOf(prev)) byCode.set(stock.code, stock)
  }
  return [...byCode.values()]
}

function toPublicStock(stock: ParsedStock): { stock: ExchangeLhbStock; buy: ExchangeSeat[]; sell: ExchangeSeat[] } {
  const buyAmt = sumAmount(stock.buy)
  const sellAmt = sumAmount(stock.sell)
  return {
    stock: {
      code: stock.code,
      name: stock.name,
      buyAmt,
      sellAmt,
      netAmt: buyAmt - sellAmt,
      reason: stock.reason,
    },
    buy: stock.buy.map((seat) => ({ code: stock.code, name: seat.name, amount: seat.amount, reason: stock.reason })),
    sell: stock.sell.map((seat) => ({ code: stock.code, name: seat.name, amount: seat.amount, reason: stock.reason })),
  }
}

export function szseListUrl(date: string, page: number): string {
  const params = new URLSearchParams({
    SHOWTYPE: 'JSON',
    CATALOGID: '1842_xxpl',
    TABKEY: 'tab1',
    txtStart: date,
    txtEnd: date,
    PAGENO: String(page),
  })
  return `${SZSE_LIST}?${params.toString()}`
}

export function szseDetailUrl(date: string, code: string, zbdm: string): string {
  const params = new URLSearchParams({
    SHOWTYPE: 'JSON',
    CATALOGID: '1842_detal',
    TABKEY: 'tab2',
    DQRQ: date,
    ZQDM: code,
  })
  if (zbdm) params.set('ZBDM', zbdm)
  return `${SZSE_LIST}?${params.toString()}`
}

export function sseTradePublicUrl(date: string): string {
  return `${SSE_FILE}?jsonCallBack=cb&isPagination=false&dateTx=${date}`
}

function assertTradeDate(date: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`invalid trade date: ${date}`)
  return date
}

function errorText(err: unknown): string {
  const parts: string[] = []
  const seen = new Set<unknown>()
  let cur: unknown = err
  while (cur && typeof cur === 'object' && !seen.has(cur)) {
    seen.add(cur)
    const rec = cur as { message?: unknown; code?: unknown; cause?: unknown }
    if (typeof rec.code === 'string') parts.push(rec.code)
    if (typeof rec.message === 'string') parts.push(rec.message)
    cur = rec.cause
  }
  if (!parts.length && typeof err === 'string') parts.push(err)
  return parts.join(' ')
}

/** 仅深交所、且不是已经拿到的 HTTP 状态错误，才允许不校验证书重试。 */
export function shouldRetrySzseInsecure(url: string, err: unknown): boolean {
  let host: string
  try {
    host = new URL(url).hostname
  } catch {
    return false
  }
  if (host !== 'www.szse.cn' && !host.endsWith('.szse.cn')) return false
  const text = errorText(err)
  if (/\bHTTP \d{3}\b/.test(text)) return false
  return /certificate|CERT_|SSL|TLS|EPROTO|ECONNRESET|ECONNREFUSED|UND_ERR|socket|syscall|eof|fetch failed|network/i.test(text)
}

export interface ExchangeTextResult {
  status: number
  body: string
  tlsVerified: boolean
}

export interface ExchangeTextDeps {
  secureFetch(url: string, headers: Record<string, string>): Promise<{ status: number; body: string }>
  insecureFetch(url: string, headers: Record<string, string>): Promise<{ status: number; body: string }>
  sleep(ms: number): Promise<void>
}

const SZSE_HEADERS = {
  'User-Agent': BROWSER_UA,
  Referer: 'https://www.szse.cn/disclosure/supervision/dealinfo/index.html',
  Accept: 'application/json, text/plain, */*',
}
const SSE_HEADERS = {
  'User-Agent': BROWSER_UA,
  Referer: 'https://www.sse.com.cn/disclosure/diclosure/public/',
  Accept: '*/*',
}

let insecureAgent: Agent | null = null
let insecureAnnounced = false

function insecureDispatcher(): Agent {
  insecureAgent ??= new Agent({ connect: { rejectUnauthorized: false } })
  return insecureAgent
}

async function defaultSecureFetch(url: string, headers: Record<string, string>): Promise<{ status: number; body: string }> {
  const res = await fetchWithProxy(url, { headers, signal: AbortSignal.timeout(15_000) })
  return { status: res.status, body: await res.text() }
}

async function defaultInsecureFetch(url: string, headers: Record<string, string>): Promise<{ status: number; body: string }> {
  const res = await undiciFetch(url, {
    headers,
    dispatcher: insecureDispatcher(),
    signal: AbortSignal.timeout(15_000),
  })
  return { status: res.status, body: await res.text() }
}

const defaultTextDeps: ExchangeTextDeps = {
  secureFetch: defaultSecureFetch,
  insecureFetch: defaultInsecureFetch,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}

export async function fetchExchangeText(
  url: string,
  headers: Record<string, string>,
  deps: ExchangeTextDeps = defaultTextDeps,
): Promise<ExchangeTextResult> {
  let last: unknown
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      if (attempt > 0) await deps.sleep(300 * attempt)
      try {
        const res = await deps.secureFetch(url, headers)
        if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`)
        return { ...res, tlsVerified: true }
      } catch (err) {
        if (!shouldRetrySzseInsecure(url, err)) throw err
        if (!insecureAnnounced) {
          insecureAnnounced = true
          console.warn('[ExchangeLhb] 深交所 TLS/连接失败，改用不校验证书重试（仅 szse.cn）')
        }
        const res = await deps.insecureFetch(url, headers)
        if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`, { cause: err })
        return { ...res, tlsVerified: false }
      }
    } catch (err) {
      last = err
    }
  }
  throw last instanceof Error ? last : new Error('交易所龙虎榜请求失败')
}

export interface ExchangeHttp {
  fetchText(url: string, headers: Record<string, string>): Promise<ExchangeTextResult>
}

const defaultHttp: ExchangeHttp = {
  fetchText: (url, headers) => fetchExchangeText(url, headers),
}

function pickSzseRows(rows: readonly SzseListRow[]): SzseListRow[] {
  const byCode = new Map<string, SzseListRow>()
  for (const row of rows) {
    const prev = byCode.get(row.code)
    if (!prev || row.turnoverYi > prev.turnoverYi) byCode.set(row.code, row)
  }
  return [...byCode.values()]
}

async function mapPool<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let cursor = 0
  const worker = async () => {
    while (cursor < items.length) {
      const index = cursor
      cursor += 1
      out[index] = await fn(items[index])
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()))
  return out
}

async function loadSzse(date: string, http: ExchangeHttp, warnings: string[]): Promise<{ stocks: ParsedStock[]; tlsVerified: boolean; listed: number }> {
  const listed: SzseListRow[] = []
  let pageCount = 1
  let tlsVerified = true
  for (let page = 1; page <= pageCount && page <= MAX_PAGES; page++) {
    const res = await http.fetchText(szseListUrl(date, page), SZSE_HEADERS)
    if (!res.tlsVerified) tlsVerified = false
    const parsed = parseSzseListPayload(res.body)
    pageCount = parsed.pageCount
    listed.push(...parsed.rows)
  }
  const picked = pickSzseRows(listed)
  const details = await mapPool(picked, DETAIL_CONCURRENCY, async (row) => {
    try {
      const res = await http.fetchText(szseDetailUrl(date, row.code, row.zbdm), SZSE_HEADERS)
      if (!res.tlsVerified) tlsVerified = false
      const seats = parseSzseSeatPayload(res.body)
      return { row, seats }
    } catch (err) {
      warnings.push(`${row.code} 席位明细失败: ${err instanceof Error ? err.message : String(err)}`)
      return { row, seats: { buy: [], sell: [] } }
    }
  })
  const stocks: ParsedStock[] = []
  for (const detail of details) {
    if (!detail.seats.buy.length && !detail.seats.sell.length) continue
    stocks.push({
      code: detail.row.code,
      name: detail.row.name,
      reason: detail.row.reason,
      buy: detail.seats.buy,
      sell: detail.seats.sell,
    })
  }
  return { stocks, tlsVerified, listed: listed.length }
}

async function loadSse(date: string, http: ExchangeHttp): Promise<{ raw: string; stocks: ParsedStock[] }> {
  const res = await http.fetchText(sseTradePublicUrl(date), SSE_HEADERS)
  return parseSseTradePublicBody(res.body)
}

/** 拉取一个交易日的沪深官方龙虎榜。两所都失败才抛错；一边失败时用另一边。 */
export async function loadExchangeLhb(date: string, http: ExchangeHttp = defaultHttp): Promise<ExchangeLhbDay> {
  const tradeDate = assertTradeDate(date)
  const warnings: string[] = []
  const [szseResult, sseResult] = await Promise.allSettled([
    loadSzse(tradeDate, http, warnings),
    loadSse(tradeDate, http),
  ])
  if (szseResult.status === 'rejected') warnings.push(`深交所: ${szseResult.reason instanceof Error ? szseResult.reason.message : String(szseResult.reason)}`)
  if (sseResult.status === 'rejected') warnings.push(`上交所: ${sseResult.reason instanceof Error ? sseResult.reason.message : String(sseResult.reason)}`)
  if (szseResult.status === 'rejected' && sseResult.status === 'rejected') {
    throw new Error(`交易所龙虎榜都不可用: ${warnings.join(' | ')}`)
  }
  const szse = szseResult.status === 'fulfilled' ? szseResult.value : { stocks: [], tlsVerified: true, listed: 0 }
  const sse = sseResult.status === 'fulfilled' ? sseResult.value : { raw: '', stocks: [] }
  const merged = keepLargestDisclosure([...szse.stocks, ...sse.stocks])
  const rows: ExchangeLhbStock[] = []
  const buySeatRows: ExchangeSeat[] = []
  const sellSeatRows: ExchangeSeat[] = []
  for (const stock of merged) {
    const pub = toPublicStock(stock)
    rows.push(pub.stock)
    buySeatRows.push(...pub.buy)
    sellSeatRows.push(...pub.sell)
  }
  rows.sort((a, b) => b.netAmt - a.netAmt)
  return {
    tradeDate,
    rows,
    buySeatRows,
    sellSeatRows,
    sseRaw: sse.raw,
    szseListed: szse.listed,
    sseListed: sse.stocks.length,
    tlsVerified: szse.tlsVerified,
    warnings,
  }
}

interface CacheEntry {
  expires: number
  value: ExchangeLhbDay
}
const cache = new Map<string, CacheEntry>()
const inflight = new Map<string, Promise<ExchangeLhbDay>>()
const CACHE_TTL = 10 * 60_000

export function clearExchangeLhbCache(): void {
  cache.clear()
  inflight.clear()
}

/** 进程内合并进行中的请求，避免主表和席位因子同时失败时把深交所明细打两遍。 */
export function fetchExchangeLhb(date: string): Promise<ExchangeLhbDay> {
  const hit = cache.get(date)
  if (hit && hit.expires > Date.now()) return Promise.resolve(hit.value)
  const pending = inflight.get(date)
  if (pending) return pending
  const task = loadExchangeLhb(date)
    .then((value) => {
      cache.set(date, { value, expires: Date.now() + CACHE_TTL })
      return value
    })
    .finally(() => {
      inflight.delete(date)
    })
  inflight.set(date, task)
  return task
}

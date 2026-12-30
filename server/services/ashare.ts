// A-share market data. Ordinary quotes and K-lines prefer Tencent, then Sina.
// East Money stays the source for limit-up pools and other datasets only it publishes.

import { withDeadline } from '../lib/deadline'
import { EM_HEADERS, SINA_HEADERS } from '../lib/emHeaders'
import { emFetch } from '../lib/emFetch'
import { staleSourceQuality } from '../lib/lastGood'
import { fetchWithProxy } from '../lib/llm'
import { createCache, createMarketCache, sessionTtl } from '../lib/cache'
import { liveQuoteHosts } from '../market-data/liveSourcePolicy'
import {
  fetchTencentQuotesByCodes,
  fetchTencentQuotesBySymbols,
  type TencentSpotQuote,
} from '../market-data/tencentQuote'
import { activeTradingCalendar } from './tradingCalendar'
import { todayShanghai } from '../lib/time'
import { inSettlementWindow } from './settlementClock'
import {
  createComponentQuality,
  unavailableComponent,
  type DataComponentQuality,
} from '../market-data/dataQuality'
import { buildPointInTimeEvidence, type PointInTimeEvidence } from '../market-data/pointInTime'
import { getMarketCenterMode } from '../market-data/collection/mode'
import { readLatestAShare } from '../market-data/collection/reader'
import { gateAShareForCalculation, gateAShareForConsumers } from '../market-data/collection/strategyGate'
import { shadowPublishDataset } from '../market-data/collection/publisher'

// hq.sinajs.cn responds in GBK; decoding it as UTF-8 turns stock names into mojibake.
let gbkDecoder: InstanceType<typeof TextDecoder> | null | undefined
function decodeGbk(buf: ArrayBuffer): string {
  if (gbkDecoder === undefined) {
    try {
      gbkDecoder = new TextDecoder('gbk')
    } catch {
      gbkDecoder = null // no ICU support — numeric fields still parse, names degrade
    }
  }
  return (gbkDecoder ?? new TextDecoder()).decode(buf)
}

/**
 * Keep market-data fallbacks bounded for the scheduler. The generic proxy
 * helper is also used by LLM calls, so its timeout policy must stay local to
 * this market-data module.
 */
async function fetchMarketJson<T>(
  url: string,
  init: RequestInit = {},
  timeoutMs = 8_000,
): Promise<{ response: Awaited<ReturnType<typeof fetchWithProxy>>; data: T }> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchWithProxy(url, { ...init, signal: controller.signal })
    const data = (await response.json()) as T
    return { response, data }
  } finally {
    clearTimeout(timeout)
  }
}

// ── Types ──────────────────────────────────────────────────

export interface IndexQuote {
  dataAsOf?: string | null
  /** Exchange-local observation from the quote, not a publication timestamp. */
  quoteTime?: string | null
  code: string
  name: string
  price: number
  changePct: number
  changeAmt: number
  volume: number
  turnover: number
  high: number
  low: number
  open: number
  prevClose: number
}

export interface LimitStock {
  code: string
  name: string
  price: number
  changePct: number
  turnoverRate: number
  amount: number
  firstTime: string
  lastTime: string
  openCount: number
  consecutiveDays: number
  industry: string
}

export interface HighStock {
  code: string
  name: string
  price: number
  changePct: number
  refHigh: number      // 参考高点价格（前期高点 或 52周高点）
  gapPct: number       // 距该参考高点的百分比；<=0 表示已突破
}

export interface VolumeRecord {
  date: string
  volume: number
  turnover: number
}

export interface AShareData {
  indices: IndexQuote[]
  limitUpCount: number | null
  limitDownCount: number | null
  limitUpStocks: LimitStock[] | null
  limitDownStocks: LimitStock[] | null
  advance: number | null
  decline: number | null
  flat: number | null
  promotionRate: number | null
  promotedCount: number | null
  promotionTotal: number | null
  volumeHistory: VolumeRecord[] | null
  /** 沪深两市当日总成交额 (元) = 上证综指 + 深证成指 turnover; null if unknown. */
  totalTurnover: number | null
  quality: {
    indices: DataComponentQuality
    breadth: DataComponentQuality
    limitUp: DataComponentQuality
    limitDown: DataComponentQuality
    promotion: DataComponentQuality
    volume: DataComponentQuality
    /** Quality of the historical volume series, independent of live turnover. */
    volumeHistory?: DataComponentQuality
    /** Quality of live total turnover, independent of the historical series. */
    totalTurnover?: DataComponentQuality
  }
}

// ── Cache (market-aware) ───────────────────────────────────
// 60s during the trading session, 30min after close/weekends. A single
// /api/ashare call fans out to ~10 upstream requests, so a long off-hours TTL
// is what keeps this review app under the free-API rate limits.

const ashareCache = createMarketCache<AShareData>({
  name: 'AShare',
  splitAtClose: true,
  ttl: sessionTtl(60_000, 30 * 60_000),
  fetcher: fetchAShareDataFresh,
  onStale: (value) => ({
    ...value,
    quality: Object.fromEntries(Object.entries(value.quality).map(([key, q]) => [
      key, q.status === 'unavailable' ? q : { ...q, ...staleSourceQuality(key, q.source, q, '行情刷新失败') },
    ])) as AShareData['quality'],
  }),
})

export function clearAShareCache() {
  ashareCache.expire()
}

// Highs analysis is expensive (per-stock kline scan) so it has its own cache and
// endpoint (/api/highs), keeping /api/ashare fast. fetchHighsAnalysis is defined
// further down (function declarations are hoisted).
const highsCache = createCache<HighsAnalysis>({
  name: 'Highs',
  ttl: sessionTtl(120_000, 30 * 60_000),
  fetcher: fetchHighsAnalysis,
})

export function fetchHighs(): Promise<HighsAnalysis> {
  return highsCache.get()
}

export function clearHighsCache() {
  highsCache.clear()
}

// ── Typed API response shapes ─────────────────────────────

/** East Money index/breadth API response item with field code mapping. */
interface EMIndexItem {
  readonly f2: number   // price
  readonly f3: number   // changePct
  readonly f4: number   // changeAmt
  readonly f5: number   // volume
  readonly f6: number   // turnover
  readonly f12: string  // code
  readonly f14: string  // name
  readonly f15: number  // high
  readonly f16: number  // low
  readonly f17: number  // open
  readonly f18: number  // prevClose
  readonly f9?: number  // PE(动)
  readonly f20?: number // 总市值(元)
  readonly f104?: number // advance count
  readonly f105?: number // decline count
  readonly f106?: number // flat count
  readonly f124?: number // quote observation, Unix seconds
}

/** East Money limit pool API response item. */
interface EMLimitPoolItem {
  readonly c: string   // code
  readonly n: string   // name
  readonly p: number   // price
  readonly zdp: number // changePct
  readonly hs: number  // turnoverRate
  readonly amount: number
  readonly fbt: string // firstTime
  readonly lbt: string // lastTime
  readonly zbc: number // openCount
  readonly lbc: number // consecutiveDays
  readonly hybk: string // industry
}

/** East Money new-high API response item. */
interface EMNewHighItem {
  readonly f2: number   // price
  readonly f3: number   // changePct
  readonly f12: string  // code
  readonly f14: string  // name
  readonly f15: number  // high (52-week)
}

/** Safely coerce an unknown value to a number, returning 0 for non-numeric values. */
function toNum(v: unknown): number {
  return typeof v === 'number' ? v : 0
}

/** Safely coerce an unknown value to a string, returning '' for non-string values. */
function toStr(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

// ── Fetchers ───────────────────────────────────────────────

interface IndicesAndBreadth {
  receivedAt: string
  indices: IndexQuote[]
  advance: number | null
  decline: number | null
  flat: number | null
  source: 'tencent' | 'sina' | 'eastmoney'
  breadthSource: string
  warnings: string[]
}

function indexQuoteFromTencent(quote: TencentSpotQuote): IndexQuote {
  return {
    code: quote.code,
    dataAsOf: quote.tradeDate,
    quoteTime: quote.quoteTime,
    name: quote.name,
    price: quote.price,
    changePct: quote.changePct,
    changeAmt: quote.changeAmt,
    volume: quote.volumeLots,
    turnover: quote.turnoverYuan,
    high: quote.high,
    low: quote.low,
    open: quote.open,
    prevClose: quote.prevClose,
  }
}

/** Advance/decline counts are not on the Tencent index quote. East Money's live host supplies them. */
async function fetchEastMoneyBreadth(): Promise<{ advance: number; decline: number; flat: number } | null> {
  const fields = 'f12,f104,f105,f106'
  const url = `https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&secids=1.000001,0.399001&fields=${fields}`
  const res = await emFetch(url, { headers: EM_HEADERS, timeoutMs: 5000 })
  if (!res.ok) return null
  const json = (await res.json()) as { data?: { diff?: Array<{ f12?: string; f104?: number; f105?: number; f106?: number }> } }
  return combineBreadth(json.data?.diff ?? [])
}

// Both exchanges must be present exactly once. A missing field is not a zero.
export function combineBreadth(rows: Partial<EMIndexItem>[]) {
  const totals = { advance: 0, decline: 0, flat: 0 }
  for (const code of ['000001', '399001']) {
    const market = rows.filter((item) => item.f12 === code)
    if (market.length !== 1) return null
    const { f104, f105, f106 } = market[0]
    if (f104 == null || f105 == null || f106 == null) return null
    if (![f104, f105, f106].every((v) => Number.isSafeInteger(v) && v >= 0)) return null
    if (f104 + f105 + f106 === 0) return null
    totals.advance += f104
    totals.decline += f105
    totals.flat += f106
  }
  return totals
}

async function fetchIndicesAndBreadth(): Promise<IndicesAndBreadth> {
  try {
    const quotes = await fetchTencentQuotesBySymbols(['sh000001', 'sz399001', 'sz399006'])
    const indices = quotes
      .filter((quote) => ['000001', '399001', '399006'].includes(quote.code) && quote.price > 0)
      .map(indexQuoteFromTencent)
    if (indices.length > 0) {
      const receivedAt = new Date().toISOString()
      let breadth: { advance: number; decline: number; flat: number } | null = null
      try {
        // Breadth is optional. A hung East Money ulist must not hide index quotes
        // that Tencent already returned.
        breadth = await withDeadline(fetchEastMoneyBreadth(), 3_000, 'A-share breadth')
      } catch {
        breadth = null
      }
      return {
        indices,
        receivedAt,
        advance: breadth?.advance ?? null,
        decline: breadth?.decline ?? null,
        flat: breadth?.flat ?? null,
        source: 'tencent',
        breadthSource: breadth ? 'eastmoney' : 'tencent',
        warnings: breadth ? [] : ['腾讯指数行情不含涨跌家数'],
      }
    }
  } catch {
    // Fall through to Sina, then East Money.
  }

  // Fallback: Sina API
  try {
    const sinaUrl = 'https://hq.sinajs.cn/list=sh000001,sz399001,sz399006'
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 5000)
    const res = await fetchWithProxy(sinaUrl, {
      headers: { ...SINA_HEADERS, Referer: 'https://finance.sina.com.cn/' },
      signal: controller.signal,
    })
    clearTimeout(timeout)

    if (res.ok) {
      const text = await res.text()
      const lines = text.split('\n').filter(l => l.trim())
      const indices: IndexQuote[] = []

      const sinaMapping: Record<string, { code: string; name: string }> = {
        sh000001: { code: '000001', name: '上证指数' },
        sz399001: { code: '399001', name: '深证成指' },
        sz399006: { code: '399006', name: '创业板指' },
      }

      for (const line of lines) {
        const match = line.match(/hq_str_(\w+)="([^"]+)"/)
        if (!match) continue
        const symbol = match[1]
        const meta = sinaMapping[symbol]
        if (!meta) continue

        const parts = match[2].split(',')
        if (parts.length < 32) continue

        const open = parseFloat(parts[1]) || 0
        const prevClose = parseFloat(parts[2]) || 0
        const price = parseFloat(parts[3]) || 0
        const high = parseFloat(parts[4]) || 0
        const low = parseFloat(parts[5]) || 0
        const volume = parseFloat(parts[8]) || 0
        const turnover = parseFloat(parts[9]) || 0

        indices.push({
          code: meta.code,
          dataAsOf: /^\d{4}-\d{2}-\d{2}$/.test(parts[30] ?? '') ? parts[30] : null,
          quoteTime: parts[31] ?? null,
          name: meta.name,
          price,
          changePct: prevClose ? ((price - prevClose) / prevClose) * 100 : 0,
          changeAmt: price - prevClose,
          volume,
          turnover,
          high,
          low,
          open,
          prevClose,
        })
      }

      if (indices.length > 0) {
        return {
          indices,
          receivedAt: new Date().toISOString(),
          advance: null,
          decline: null,
          flat: null,
          source: 'sina',
          breadthSource: 'sina',
          warnings: ['Sina index fallback does not provide market breadth'],
        }
      }
    }
  } catch {
    // Fall through to East Money.
  }

  // Last resort. push2 only: the delayed mirror is not used for live index quotes.
  try {
    const fields = 'f2,f3,f4,f5,f6,f12,f14,f15,f16,f17,f18,f104,f105,f106,f124'
    const url = `https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&secids=1.000001,0.399001,0.399006&fields=${fields}`
    const res = await emFetch(url, { headers: EM_HEADERS, timeoutMs: 5000 })

    if (res.ok) {
      const json = (await res.json()) as any
      const diff = (json?.data?.diff ?? []) as EMIndexItem[]
      if (diff.length > 0) {
        const indices: IndexQuote[] = []
        const breadth = combineBreadth(diff)

        for (const item of diff) {
          const code = toStr(item.f12)
          if (['000001', '399001', '399006'].includes(code) && toNum(item.f2) > 0) {
            const observed = typeof item.f124 === 'number' && Number.isSafeInteger(item.f124) &&
              item.f124 > 0 && item.f124 < 10_000_000_000
              ? new Date(item.f124 * 1000 + 8 * 3600_000).toISOString() : null
            indices.push({
              dataAsOf: observed?.slice(0, 10) ?? null,
              quoteTime: observed?.slice(11, 19) ?? null,
              code,
              name: toStr(item.f14),
              price: toNum(item.f2),
              changePct: toNum(item.f3),
              changeAmt: toNum(item.f4),
              volume: toNum(item.f5),
              turnover: toNum(item.f6),
              high: toNum(item.f15),
              low: toNum(item.f16),
              open: toNum(item.f17),
              prevClose: toNum(item.f18),
            })
          }
        }

        if (indices.length > 0) {
          return {
            indices,
            receivedAt: new Date().toISOString(),
            advance: breadth?.advance ?? null,
            decline: breadth?.decline ?? null,
            flat: breadth?.flat ?? null,
            source: 'eastmoney',
            breadthSource: 'eastmoney',
            warnings: ['source-fallback:tencent/sina->eastmoney'],
          }
        }
      }
    }
  } catch {
    // All three index sources failed.
  }

  throw new Error('A 股指数与市场宽度均不可用')
}

export function checkedPoolTotal(total: unknown, rows: number): number {
  if (typeof total !== 'number' || !Number.isSafeInteger(total) || total !== rows) {
    throw new Error('Missing or inconsistent East Money pool total')
  }
  return total
}

async function fetchLimitPool(type: 'up' | 'down', tradeDate = todayShanghai()): Promise<{ count: number; stocks: LimitStock[] }> {
  const endpoint = type === 'up' ? 'getTopicZTPool' : 'getTopicDTPool'
  // 这两个行情端点此前的 _ 参数只是客户端缓存破坏戳，不代表数据查询时点。
  // 移除该戳让同日同口径请求使用统一传输缓存；保留 date，不合并不同交易日。
  // 日期参数必须是上海口径:本地 getter 在非 UTC+8 进程(如沙箱 TZ=LA)会取错日。
  const date = tradeDate.replace(/-/g, '')
  const url = `https://push2ex.eastmoney.com/${endpoint}?ut=7eea3edcaed734bea9cb3fce871cbecd&dpt=wz.ztzt&date=${date}`
  const res = await emFetch(url, { headers: EM_HEADERS })
  if (!res.ok) throw new Error(`East Money ${endpoint}: ${res.status}`)
  const json = (await res.json()) as any

  const payload = json?.data
  if (!payload || !Array.isArray(payload.pool)) throw new Error(`East Money ${endpoint}: payload missing pool`)
  const pool = payload.pool as EMLimitPoolItem[]
  const count = checkedPoolTotal(payload.tc, pool.length)
  const stocks: LimitStock[] = pool.map((item) => ({
    code: toStr(item.c),
    name: toStr(item.n),
    price: toNum(item.p),
    changePct: toNum(item.zdp),
    turnoverRate: toNum(item.hs),
    amount: toNum(item.amount),
    firstTime: toStr(item.fbt),
    lastTime: toStr(item.lbt),
    openCount: toNum(item.zbc),
    consecutiveDays: toNum(item.lbc),
    industry: toStr(item.hybk),
  }))

  return { count, stocks }
}

/**
 * Fallback snapshot for the intraday first-board scanner.
 *
 * This deliberately exposes only the East Money limit-up pool. It is not
 * presented as a KPL-equivalent feed: fields that East Money does not provide
 * (themes, seal amount, amplitude) remain unavailable and the caller marks
 * the resulting observation as degraded.
 */
export interface EastMoneyLimitUpPoolSnapshot {
  date: string
  stocks: LimitStock[]
  capturedAt: string
  source: 'eastmoney-limit-pool'
}

export async function fetchEastMoneyLimitUpPoolForLadder(): Promise<EastMoneyLimitUpPoolSnapshot> {
  return {
    date: todayShanghai(),
    stocks: (await fetchLimitPool('up')).stocks,
    capturedAt: new Date().toISOString(),
    source: 'eastmoney-limit-pool',
  }
}

// ── Sina fallback for limit-up/limit-down ───────────────────

interface SinaStock {
  code: string
  name: string
  trade: string
  settlement?: string
  changepercent: number
  volume: number
  amount: number
  mktcap: number
  turnoverratio: number
}

export function isSinaStockAtLimit(
  stock: Pick<SinaStock, 'code' | 'name' | 'trade' | 'settlement'>,
  direction: 'up' | 'down',
): boolean {
  if (/^(N|C)/i.test(stock.name)) return false
  const previousClose = Number(stock.settlement)
  const price = Number(stock.trade)
  if (!(previousClose > 0) || !(price > 0) || !Number.isFinite(price) || !Number.isFinite(previousClose)) return false
  const pct = isBeijingStockCode(stock.code) ? 30
    : /^(300|301|688)/.test(stock.code) ? 20 : 10
  // Provider percentages are rounded. Compare exchange price ticks instead;
  // e.g. 71.20 / 64.77 (+9.927%) is below the actual upper limit of 71.25.
  const previousCents = Math.round(previousClose * 100)
  const limitCents = Math.round(previousCents * (100 + (direction === 'up' ? pct : -pct)) / 100)
  return Math.abs(price * 100 - limitCents) < 0.000001
}

export async function fetchSinaLimitPool(direction: 'up' | 'down'): Promise<{ count: number; stocks: LimitStock[] }> {
  const asc = direction === 'up' ? 0 : 1
  const PAGE_SIZE = 100
  const MAX_PAGES = 30

  let totalCount = 0
  const stocks: LimitStock[] = []

  for (let page = 1; page <= MAX_PAGES; page++) {
    const url = `https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.getHQNodeData?page=${page}&num=${PAGE_SIZE}&sort=changepercent&asc=${asc}&node=hs_a&symbol=&_s_r_a=srt`
    const { response: res, data } = await fetchMarketJson<SinaStock[]>(url, {
      headers: SINA_HEADERS,
    })
    if (!res.ok) throw new Error(`Sina limit pool: ${res.status}`)

    if (!Array.isArray(data) || data.length === 0) break

    for (const item of data) {
      if (item.changepercent === 0) continue
      // Skip new stocks (N prefix) - they have no price limit
      if (item.name.startsWith('N')) continue

      if (isSinaStockAtLimit(item, direction)) {
        totalCount++
        if (stocks.length < 50) {
          stocks.push({
            code: item.code,
            name: item.name,
            price: parseFloat(item.trade),
            changePct: item.changepercent,
            turnoverRate: item.turnoverratio,
            amount: item.amount,
            firstTime: '',
            lastTime: '',
            openCount: 0,
            consecutiveDays: 0,
            industry: '',
          })
        }
      }
    }

    // A page without exact hits may still precede lower-percentage sealed
    // stocks (price-tick rounding). Stop once sorted prices cross zero.
    if (data.some((item) => direction === 'up' ? item.changepercent <= 0 : item.changepercent >= 0)) break
    // If we got fewer than PAGE_SIZE results, we've reached the end
    if (data.length < PAGE_SIZE) break
  }

  return { count: totalCount, stocks }
}

interface SourcedLimitPool {
  data: { count: number; stocks: LimitStock[] }
  source: 'eastmoney' | 'sina'
  warnings: string[]
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function fetchLimitPoolWithFallback(direction: 'up' | 'down', tradeDate = todayShanghai()): Promise<SourcedLimitPool> {
  try {
    return {
      data: await withDeadline(fetchLimitPool(direction, tradeDate), 4_000, `East Money limit-${direction}`),
      source: 'eastmoney',
      warnings: [],
    }
  } catch (eastMoneyError) {
    try {
      return {
        data: await withDeadline(fetchSinaLimitPool(direction), 4_000, `Sina limit-${direction}`),
        source: 'sina',
        warnings: [`East Money limit-${direction} unavailable: ${errorMessage(eastMoneyError)}`],
      }
    } catch (sinaError) {
      throw new Error(
        `A 股${direction === 'up' ? '涨停' : '跌停'}池不可用：East Money ${errorMessage(eastMoneyError)}；Sina ${errorMessage(sinaError)}`,
        { cause: sinaError },
      )
    }
  }
}

/** Limit-up names for surfaces that must not wait on the full A-share bundle. */
export async function fetchLimitUpStocksForDisplay(): Promise<LimitStock[] | null> {
  try {
    const pool = await withDeadline(fetchLimitPoolWithFallback('up'), 5_000, 'display limit-up')
    return pool.data.stocks
  } catch (err) {
    console.warn('[AShare] limit-up pool unavailable:', err instanceof Error ? err.message : err)
    return null
  }
}

// The board and promotion metric must observe the same current pool.
export function recentPoolDates(asOf: string) {
  const calendar = activeTradingCalendar()
  const sessions: string[] = []
  // Never carry an expired calendar's last two sessions forward as today's data.
  for (let i = 0; i < 31 && sessions.length < 2; i++) {
    const day = new Date(Date.parse(asOf) - i * 86400000).toISOString().slice(0, 10)
    if (calendar.isKnownDate?.(day) === false) break
    if (calendar.isTradingDay(day)) sessions.push(day)
  }
  return { current: sessions.at(0), previous: sessions.at(1) }
}

type PromotionPool = { count: number; stocks: Pick<LimitStock, 'code' | 'consecutiveDays'>[] }

export function calculatePromotion(current: PromotionPool, previous: PromotionPool) {
  for (const pool of [current, previous]) {
    const codes = new Set(pool.stocks.map(row => row.code))
    if (pool.count !== pool.stocks.length || codes.size !== pool.count ||
        pool.stocks.some(row => !/^\d{6}$/.test(row.code))) {
      throw new Error('Incomplete or duplicate promotion pool')
    }
  }
  if (current.stocks.some(row => !Number.isInteger(row.consecutiveDays) || row.consecutiveDays < 1)) {
    throw new Error('Missing board height')
  }
  if (!previous.count) throw new Error('No promotion denominator')
  const eligible = new Set(previous.stocks.map(row => row.code))
  const promoted = current.stocks.filter(row => eligible.has(row.code) && row.consecutiveDays >= 2).length
  return { rate: Math.round(promoted / previous.count * 100), promoted, total: previous.count }
}

async function fetchPromotionRate(current: Promise<SourcedLimitPool>, priorDate?: string) {
  if (!priorDate) throw new Error('No prior trading session')
  const [today, previous] = await Promise.all([current, fetchLimitPool('up', priorDate)])
  if (today.source !== 'eastmoney') throw new Error('Promotion requires same-source pools')
  return calculatePromotion(today.data, previous)
}

// ── Highs analysis: prior swing high (前期高点) + 52-week high (52周高点) ──
//
// EM's realtime list APIs only expose the *intraday* high (f15), never the
// 52-week / historical high. So we take a bounded candidate set (today's top
// gainers) and pull each one's daily kline to derive real reference highs.
// All math lives in the pure helpers below so it can be unit-tested.

const HIGHS_CANDIDATES = 80 // top-N by today's change to enrich with kline
const HIGHS_KLINE_LMT = 520 // ~2 trading years of daily bars
const HIGHS_KLINE_TIMEOUT = 3500 // per-kline timeout (ms)
const HIGHS_WINDOW_52W = 250 // ~52 trading weeks
const HIGHS_PIVOT_W = 10 // swing-high pivot half-window
const HIGHS_NEAR_PCT = 5 // list stocks within this % below the reference
const HIGHS_LIST_MAX = 50
const HIGHS_CONCURRENCY = 15

const round2 = (n: number) => Math.round(n * 100) / 100

/** 52-week high = max high over the most recent ~250 bars (次高点). */
export function max52w(highs: number[]): number {
  if (highs.length === 0) return 0
  return Math.max(...highs.slice(-HIGHS_WINDOW_52W))
}

/**
 * Prior swing high (前期高点 / 最高点): the nearest swing-high pivot that sits
 * ABOVE the 52-week high — i.e. the next major resistance from an earlier peak.
 * A swing high is a local max within ±w bars. If no older peak exceeds the
 * 52-week high (the stock is at/near its multi-year top), falls back to the
 * 52-week high, so prevHigh >= high52w always holds.
 */
export function detectPrevSwingHigh(highs: number[], _price: number): number {
  const n = highs.length
  if (n === 0) return 0
  const w = HIGHS_PIVOT_W
  const h52 = max52w(highs)
  const pivots: number[] = []
  for (let i = 0; i < n; i++) {
    const lo = Math.max(0, i - w)
    const hi = Math.min(n - 1, i + w)
    let isMax = true
    for (let j = lo; j <= hi; j++) {
      if (highs[j] > highs[i]) { isMax = false; break }
    }
    if (isMax) pivots.push(highs[i])
  }
  const above = pivots.filter((p) => p > h52 * 1.0001)
  if (above.length > 0) return Math.min(...above) // nearest peak above the 52-week high
  return h52
}

/** Gap from price up to a reference high, in %. <=0 means price broke above it. */
export function gapPct(ref: number, price: number): number {
  if (ref <= 0) return 0
  return round2(((ref - price) / ref) * 100)
}

/** Run an async fn over items with a bounded concurrency. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let idx = 0
  async function worker() {
    while (idx < items.length) {
      const cur = idx++
      results[cur] = await fn(items[cur])
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

/** Fetch a stock's daily highs (front-adjusted, oldest→newest) from the ordinary K-line path. */
async function fetchKlineHighs(secid: string, lmt: number = HIGHS_KLINE_LMT): Promise<number[]> {
  const code = secid.split('.')[1] ?? ''
  if (!/^\d{6}$/.test(code)) return []
  try {
    const result = await fetchStockKline(code, 101, lmt, { timeoutMs: HIGHS_KLINE_TIMEOUT })
    return result.klines.map((bar) => bar.high).filter((high) => high > 0)
  } catch {
    return []
  }
}

/** EM secid prefix: Shanghai (6xxxxx) = 1, everything else (SZ/BJ) = 0. */
function toSecid(code: string): string {
  return `${code.startsWith('6') ? '1' : '0'}.${code}`
}

export interface HighsAnalysis {
  prevHigh: { count: number; stocks: HighStock[] }
  high52w: { count: number; stocks: HighStock[] }
}

async function fetchHighsAnalysis(): Promise<HighsAnalysis> {
  const empty: HighsAnalysis = { prevHigh: { count: 0, stocks: [] }, high52w: { count: 0, stocks: [] } }

  // 1. Candidate universe: today's top gainers (clist already sorted by f3 desc).
  const fields = 'f2,f3,f12,f14'
  const fs = 'm:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23'
  const url = `https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=6000&po=1&np=1&fltt=2&invt=2&fid=f3&fs=${encodeURIComponent(fs)}&fields=${fields}`
  let candidates: { code: string; name: string; price: number; changePct: number }[]
  try {
    const res = await emFetch(url, { headers: EM_HEADERS, timeoutMs: 5000 })
    if (!res.ok) return empty
    const json = (await res.json()) as any
    const diff = (json?.data?.diff ?? []) as EMNewHighItem[]
    candidates = diff
      .map((s) => ({ code: toStr(s.f12), name: toStr(s.f14), price: toNum(s.f2), changePct: toNum(s.f3) }))
      .filter((s) => s.price > 0 && s.code)
      .slice(0, HIGHS_CANDIDATES)
  } catch {
    return empty
  }
  if (candidates.length === 0) return empty

  // 2. Enrich each candidate with its real reference highs via kline.
  const enriched = await mapLimit(candidates, HIGHS_CONCURRENCY, async (s) => {
    const highs = await fetchKlineHighs(toSecid(s.code))
    if (highs.length === 0) return null
    return { ...s, h52: max52w(highs), prev: detectPrevSwingHigh(highs, s.price) }
  })
  const ok = enriched.filter((x): x is NonNullable<typeof x> => x != null)
  if (ok.length === 0) return empty

  // 3. Build the two reference views (list = within HIGHS_NEAR_PCT incl. broken).
  const build = (refOf: (s: (typeof ok)[number]) => number): { count: number; stocks: HighStock[] } => {
    const stocks: HighStock[] = ok
      .map((s) => {
        const ref = refOf(s)
        return { code: s.code, name: s.name, price: s.price, changePct: s.changePct, refHigh: round2(ref), gapPct: gapPct(ref, s.price) }
      })
      .filter((x) => x.refHigh > 0 && x.gapPct <= HIGHS_NEAR_PCT)
      .sort((a, b) => a.gapPct - b.gapPct)
    const count = stocks.filter((x) => x.gapPct <= 0).length
    return { count, stocks: stocks.slice(0, HIGHS_LIST_MAX) }
  }

  return { prevHigh: build((s) => s.prev), high52w: build((s) => s.h52) }
}

// ── Index intraday trends (分时数据) ───────────────────────

export interface TrendPoint {
  time: string
  price: number
  volume: number
  avgPrice: number
}

const INDEX_SECIDS: Record<string, string> = {
  '000001': '1.000001', // 上证指数
  '399001': '0.399001', // 深证成指
  '399006': '0.399006', // 创业板指
  '000016': '1.000016', // 上证50
  '000300': '1.000300', // 沪深300
  '000905': '1.000905', // 中证500
  '000985': '1.000985', // 中证全指
}

export async function fetchIndexTrends(code: string): Promise<{ name: string; trends: TrendPoint[] }> {
  const mapped = INDEX_SECIDS[code]
  const symbol = mapped
    ? `${mapped.startsWith('1.') ? 'sh' : 'sz'}${code}`
    : (code.startsWith('6') ? `sh${code}` : `sz${code}`)
  try {
    const tcRes = await fetchWithProxy(
      `https://web.ifzq.gtimg.cn/appstock/app/minute/query?code=${symbol}`,
      { headers: { ...SINA_HEADERS, Referer: 'https://gu.qq.com/' }, signal: AbortSignal.timeout(8_000) },
    )
    if (tcRes.ok) {
      const json = (await tcRes.json()) as any
      const node = json?.data?.[symbol]
      const rows = node?.data?.data as string[] | undefined
      const dateRaw = String(node?.data?.date ?? '')
      const date = /^\d{8}$/.test(dateRaw)
        ? `${dateRaw.slice(0, 4)}-${dateRaw.slice(4, 6)}-${dateRaw.slice(6, 8)}`
        : ''
      const name = toStr(node?.qt?.[symbol]?.[1])
      const trends: TrendPoint[] = []
      for (const line of rows ?? []) {
        const [hhmm, priceRaw, volumeRaw, amountRaw] = line.split(' ')
        const price = parseFloat(priceRaw) || 0
        const volume = parseFloat(volumeRaw) || 0
        const amount = parseFloat(amountRaw) || 0
        if (!(price > 0) || !hhmm) continue
        const average = volume > 0 ? amount / (volume * 100) : price
        trends.push({
          time: hhmm.length === 4 ? `${date} ${hhmm.slice(0, 2)}:${hhmm.slice(2)}`.trim() : hhmm,
          price,
          volume,
          avgPrice: average > price * 0.5 && average < price * 1.5 ? average : price,
        })
      }
      if (trends.length > 0) return { name, trends }
    }
  } catch {
    // East Money realtime trends are the last resort. The delayed mirror is not used.
  }

  const secid = INDEX_SECIDS[code] ?? (code.startsWith('6') ? `1.${code}` : `0.${code}`)
  const url = `https://push2.eastmoney.com/api/qt/stock/trends2/get?secid=${secid}&fields1=f1,f2,f3,f4,f5,f6,f7,f8,f9,f10,f11,f12,f13&fields2=f51,f52,f53,f54,f55,f56,f57,f58`
  const res = await emFetch(url, { headers: EM_HEADERS })
  if (!res.ok) throw new Error(`East Money trends: ${res.status}`)
  const json = (await res.json()) as any

  const name = toStr(json?.data?.name)
  const preClose = toNum(json?.data?.preClose)
  const trendsRaw = json?.data?.trends as string[] | undefined

  const trends: TrendPoint[] = []
  if (trendsRaw) {
    for (const line of trendsRaw) {
      const parts = line.split(',')
      if (parts.length >= 6) {
        trends.push({
          time: parts[0],
          price: parseFloat(parts[1]) || preClose,
          volume: parseFloat(parts[5]) || 0,
          avgPrice: parseFloat(parts[2]) || preClose,
        })
      }
    }
  }

  return { name, trends }
}

// ── Individual stock quote ───────────────────────────────

export interface StockQuote {
  code: string
  name: string
  price: number
  changePct: number
  changeAmt: number
  volume: number
  turnover: number
  high: number
  low: number
  open: number
  prevClose: number
  marketCap: number
  pe: number
}

function stockQuoteFromTencent(stockCode: string, quote: TencentSpotQuote): StockQuote {
  return {
    code: stockCode,
    name: quote.name,
    price: quote.price,
    changePct: quote.changePct,
    changeAmt: quote.changeAmt,
    volume: quote.volumeLots * 100,
    turnover: quote.turnoverYuan,
    high: quote.high,
    low: quote.low,
    open: quote.open,
    prevClose: quote.prevClose,
    marketCap: quote.marketCapYuan ?? 0,
    pe: quote.pe ?? 0,
  }
}

export async function fetchStockQuote(stockCode: string): Promise<StockQuote | null> {
  try {
    const quotes = await fetchTencentQuotesByCodes([stockCode])
    const quote = quotes.find((item) => item.code === stockCode && item.price > 0)
    if (quote) return stockQuoteFromTencent(stockCode, quote)
  } catch {
    // Fall through to Sina, then East Money.
  }

  // Sina is the secondary quote source.
  try {
    const symbol = stockCode.startsWith('6') ? `sh${stockCode}` : `sz${stockCode}`
    const url = `https://hq.sinajs.cn/list=${symbol}`
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 5000)
    const res = await fetchWithProxy(url, {
      headers: { ...SINA_HEADERS, Referer: 'https://finance.sina.com.cn/' },
      signal: controller.signal,
    })
    clearTimeout(timeout)

    if (res.ok) {
      const text = decodeGbk(await res.arrayBuffer())
      // Parse Sina format: var hq_str_sz300750="宁德时代,437.000,..."
      const match = text.match(/="([^"]+)"/)
      if (match) {
        const parts = match[1].split(',')
        if (parts.length >= 32) {
          return {
            code: stockCode,
            name: parts[0],
            price: parseFloat(parts[3]) || 0,
            changePct: parseFloat(parts[3]) && parseFloat(parts[2])
              ? ((parseFloat(parts[3]) - parseFloat(parts[2])) / parseFloat(parts[2])) * 100
              : 0,
            changeAmt: parseFloat(parts[3]) && parseFloat(parts[2])
              ? parseFloat(parts[3]) - parseFloat(parts[2])
              : 0,
            volume: parseFloat(parts[8]) || 0,
            turnover: parseFloat(parts[9]) || 0,
            high: parseFloat(parts[4]) || 0,
            low: parseFloat(parts[5]) || 0,
            open: parseFloat(parts[1]) || 0,
            prevClose: parseFloat(parts[2]) || 0,
            marketCap: 0, // Sina doesn't provide market cap in this endpoint
            pe: 0,
          }
        }
      }
    }
  } catch {
    // Fall through to EastMoney
  }

  // Fallback: EastMoney
  try {
    const prefix = stockCode.startsWith('6') ? '1' : '0'
    const secid = `${prefix}.${stockCode}`
    const fields = 'f2,f3,f4,f5,f6,f12,f14,f15,f16,f17,f18,f20,f9'
    const url = `https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&secids=${secid}&fields=${fields}`
    const res = await emFetch(url, { headers: EM_HEADERS, timeoutMs: 5000 })

    if (res.ok) {
      const json = (await res.json()) as any
      const items = json?.data?.diff as EMIndexItem[] | undefined
      if (items && items.length > 0) {
        const d = items[0]
        return {
          code: toStr(d.f12),
          name: toStr(d.f14),
          price: toNum(d.f2),
          changePct: toNum(d.f3),
          changeAmt: toNum(d.f4),
          volume: toNum(d.f5),
          turnover: toNum(d.f6),
          high: toNum(d.f15),
          low: toNum(d.f16),
          open: toNum(d.f17),
          prevClose: toNum(d.f18),
          marketCap: toNum(d.f20),
          pe: toNum(d.f9),
        }
      }
    }
  } catch {
    // Both failed
  }

  return null
}

// ── Stock K-line history ──────────────────────────────────

export interface KlineBar {
  date: string
  open: number
  close: number
  high: number
  low: number
  volume: number
  /** Transaction value is null when a provider does not expose it. */
  turnover: number | null
  amplitude: number
  changePct: number
  provider?: string
  adjustment?: KlineAdjustment
  providerAt?: string | null
  receivedAt?: string
  settled?: boolean
  /** Raw unadjusted OHLC, when the provider returns it alongside adjusted bars. */
  raw?: {
    open: number
    close: number
    high: number
    low: number
  } | null
  adjustmentFactor?: number | null
}

export type KlineAdjustment = 'raw' | 'qfq' | 'hfq' | 'none' | 'unknown'

/** Beijing Stock Exchange symbols must use the bj market namespace in Sina/Tencent URLs. */
export function isBeijingStockCode(stockCode: string): boolean {
  return /^(4|8|920)/.test(stockCode)
}

export function sinaMarketSymbol(stockCode: string): string {
  if (stockCode.startsWith('6')) return `sh${stockCode}`
  if (isBeijingStockCode(stockCode)) return `bj${stockCode}`
  return `sz${stockCode}`
}

/**
 * K-line response metadata is intentionally optional for old fixture callers,
 * but every production response returned below populates it. Consumers that
 * need execution labels must require raw + verified metadata explicitly.
 */
export interface KlineFetchResult {
  name: string
  klines: KlineBar[]
  provider?: 'eastmoney' | 'tencent' | 'sina' | 'unknown'
  adjustment?: KlineAdjustment
  providerAt?: string | null
  requestedAt?: string
  receivedAt?: string
  endpointVersion?: string | null
  quality?: 'full' | 'partial' | 'degraded' | 'unusable'
  warnings?: string[]
  evidence?: PointInTimeEvidence<KlineBar[]>
  /**
   * Present on official-close fetches. providerTimePublished stays false:
   * these endpoints do not supply a per-bar publication time.
   */
  seriesObservation?: {
    receivedAt: string
    provider: string
    adjustment: KlineAdjustment
    providerTimePublished: false
  }
}

// ── Per-host circuit breaker for kline sources ────────────────────────────
// During a batch scan (screener fetches ~600 klines at concurrency 12), when EM
// or Tencent is down / IP-rate-limited the first failing stock trips a short
// cooldown so the remaining stocks skip the dead host instead of each paying its
// round-trip. Ordinary bars prefer 前复权 Tencent, then Sina (不复权). East Money
// is the last resort and is the only verified source for intraday minutes.
// Cooldown auto-expires, re-probing the host.
const KLINE_HOST_COOLDOWN_MS = 60_000
const klineHostCooldownUntil: Record<string, number> = {}
function klineHostCooling(host: string): boolean {
  const until = klineHostCooldownUntil[host]
  return until !== undefined && Date.now() < until
}
function tripKlineHost(host: string): void {
  klineHostCooldownUntil[host] = Date.now() + KLINE_HOST_COOLDOWN_MS
}
function clearKlineHost(host: string): void {
  delete klineHostCooldownUntil[host]
}

export async function fetchStockKline(
  stockCode: string,
  period: number = 101, // 101=daily, 102=weekly, 103=monthly
  count: number = 30,
  options: { adjustment?: KlineAdjustment; timeoutMs?: number; eastmoneyOnly?: boolean; adjustedOnly?: boolean } = {},
): Promise<KlineFetchResult> {
  const requestedAt = new Date().toISOString()
  const adjustment = options.adjustment ?? 'qfq'
  const upstreamWarnings: string[] = []
  const response = (
    name: string,
    klines: KlineBar[],
    provider: KlineFetchResult['provider'],
    actualAdjustment: KlineAdjustment,
    warnings: string[] = [],
  ): KlineFetchResult => {
    // These endpoints expose bar/session dates, not a verified K-line
    // publication time. Quote timestamps and HTTP Date are not substitutes.
    warnings = [...upstreamWarnings, ...warnings, `provider-time-unavailable:${provider ?? 'unknown'}`]
    const endpointVersion = provider === 'tencent'
      ? 'tencent-fqkline-v1'
      : provider === 'sina' ? 'sina-get-kline-data-v1' : 'eastmoney-stock-kline-v1'
    const receivedAt = new Date().toISOString()
    const enriched = klines.map((bar) => ({
      ...bar,
      provider,
      adjustment: actualAdjustment,
      providerAt: null,
      receivedAt,
      raw:
        actualAdjustment === 'raw' || actualAdjustment === 'none'
          ? { open: bar.open, close: bar.close, high: bar.high, low: bar.low }
          : null,
      adjustmentFactor: actualAdjustment === 'raw' || actualAdjustment === 'none' ? 1 : null,
    }))
    return {
      name,
      klines: enriched,
      provider,
      adjustment: actualAdjustment,
      providerAt: null,
      requestedAt,
      receivedAt,
      endpointVersion,
      quality: warnings.length || (actualAdjustment !== 'raw' && adjustment === 'raw') ? 'degraded' : 'partial',
      warnings,
      evidence: buildPointInTimeEvidence({
        asOfDate: klines.at(-1)?.date.slice(0, 10) ?? todayShanghai(),
        providerAt: null,
        requestedAt,
        receivedAt,
        decisionAt: receivedAt,
        provider: provider ?? 'unknown',
        endpointVersion,
        adjustment: actualAdjustment,
        payload: enriched,
        missingReasons: warnings,
      }),
    }
  }
  const prefix = stockCode.startsWith('6') ? '1' : '0'
  const secid = `${prefix}.${stockCode}`

  const tryEastMoney = async (): Promise<KlineFetchResult | null> => {
    if (klineHostCooling('em')) return null
    try {
      const fqt = adjustment === 'raw' || adjustment === 'none' ? 0 : adjustment === 'hfq' ? 2 : 1
      const url = `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${secid}&fields1=f1,f2,f3,f4,f5,f6,f7,f8,f9,f10,f11,f12,f13&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61&klt=${period}&fqt=${fqt}&end=20500101&lmt=${count}`
      const timeoutMs = Math.min(20_000, Math.max(1000, options.timeoutMs ?? 5000))
      // This path stamps a fresh observation for PIT consumers, even outside an official-close scan.
      const res = await emFetch(url, { headers: EM_HEADERS, timeoutMs, cache: 'no-store' })

      if (res.ok) {
        const json = (await res.json()) as any
        const name = toStr(json?.data?.name)
        const klinesRaw = json?.data?.klines as string[] | undefined
        const klines: KlineBar[] = []

        if (klinesRaw && klinesRaw.length > 0) {
          for (const line of klinesRaw) {
            const parts = line.split(',')
            if (parts.length >= 7) {
              klines.push({
                date: parts[0],
                open: parseFloat(parts[1]) || 0,
                close: parseFloat(parts[2]) || 0,
                high: parseFloat(parts[3]) || 0,
                low: parseFloat(parts[4]) || 0,
                volume: parseFloat(parts[5]) || 0,
                turnover: Number.isFinite(parseFloat(parts[6])) ? parseFloat(parts[6]) : null,
                amplitude: parseFloat(parts[7]) || 0,
                changePct: parseFloat(parts[8]) || 0,
              })
            }
          }
          clearKlineHost('em')
          return response(name, klines, 'eastmoney', adjustment, options.eastmoneyOnly ? [] : ['source-fallback:tencent/sina->eastmoney'])
        }
      }
      upstreamWarnings.push(res.ok ? 'eastmoney-empty-payload' : `eastmoney-http:${res.status}`)
      tripKlineHost('em')
    } catch (error) {
      upstreamWarnings.push(`eastmoney-request-failed:${error instanceof Error ? error.name : 'unknown'}`)
      tripKlineHost('em')
    }
    return null
  }

  if (options.eastmoneyOnly) {
    return (await tryEastMoney()) ?? response('', [], 'eastmoney', adjustment, ['eastmoney-unavailable-or-cooldown'])
  }

  // Tencent fqkline is the ordinary 前复权 source. Sina (不复权) is next.
  // East Money remains the last resort, and the only verified intraday source.
  if (period >= 101 && !klineHostCooling('tencent')) {
    try {
      const tcPeriod = period === 102 ? 'week' : period === 103 ? 'month' : 'day'
      const tcSym = sinaMarketSymbol(stockCode)
      const tcMode = adjustment === 'raw' || adjustment === 'none' ? '' : adjustment === 'hfq' ? 'hfq' : 'qfq'
      const tcUrl = `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${tcSym},${tcPeriod},,,${count},${tcMode}`
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(), 5000)
      const res = await fetchWithProxy(tcUrl, { headers: SINA_HEADERS, signal: controller.signal })
      clearTimeout(timeout)

      if (res.ok) {
        const json = (await res.json()) as any
        const node = json?.data?.[tcSym]
        // qfqday/qfqweek/qfqmonth when adjusted; fall back to plain key if absent.
        const rows = (node?.[`${tcMode}${tcPeriod}`] ?? (options.adjustedOnly ? undefined : node?.[tcPeriod])) as (string | number)[][] | undefined
        const name = toStr(node?.qt?.[tcSym]?.[1])
        const klines: KlineBar[] = []

        if (rows && rows.length > 0) {
          for (let i = 0; i < rows.length; i++) {
            const r = rows[i]
            // Tencent row order: [date, open, close, high, low, volume]
            const open = parseFloat(String(r[1])) || 0
            const close = parseFloat(String(r[2])) || 0
            const high = parseFloat(String(r[3])) || 0
            const low = parseFloat(String(r[4])) || 0
            const prevClose = i > 0 ? parseFloat(String(rows[i - 1][2])) || close : open
            klines.push({
              date: String(r[0]),
              open,
              close,
              high,
              low,
              volume: parseFloat(String(r[5])) || 0,
              turnover: null, // Tencent basic row has no turnover
              amplitude: prevClose ? ((high - low) / prevClose) * 100 : 0,
              changePct: prevClose ? ((close - prevClose) / prevClose) * 100 : 0,
            })
          }
          clearKlineHost('tencent')
          const actualAdjustment = tcMode && !node?.[`${tcMode}${tcPeriod}`] ? 'raw' : adjustment
          return response(name, klines, 'tencent', actualAdjustment, [
            ...(actualAdjustment !== adjustment ? [`adjustment-fallback:${adjustment}->${actualAdjustment}`] : []),
          ])
        }
      }
      tripKlineHost('tencent') // non-ok (e.g. 501 rate-limit) or empty → cool down
    } catch {
      tripKlineHost('tencent')
    }
  }

  // Seat returns require adjusted bars. East Money remains available after Tencent.
  if (period >= 101 && !options.adjustedOnly) {
    try {
      const scale = period === 102 ? 1680 : period === 103 ? 7200 : 240
      const symbol = sinaMarketSymbol(stockCode)
      const url = `https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketData.getKLineData?symbol=${symbol}&scale=${scale}&ma=no&datalen=${count}`
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(), 5000)
      const res = await fetchWithProxy(url, { headers: SINA_HEADERS, signal: controller.signal })
      clearTimeout(timeout)

      if (res.ok) {
        const data = await res.json() as Array<{ day: string; open: string; high: string; low: string; close: string; volume: string }>
        const klines: KlineBar[] = []
        if (Array.isArray(data)) {
          for (let i = 0; i < data.length; i++) {
            const item = data[i]
            const open = parseFloat(item.open) || 0
            const close = parseFloat(item.close) || 0
            const high = parseFloat(item.high) || 0
            const low = parseFloat(item.low) || 0
            const prevClose = i > 0 ? parseFloat(data[i - 1].close) || close : open
            klines.push({
              date: item.day,
              open,
              close,
              high,
              low,
              volume: parseFloat(item.volume) || 0,
              turnover: null,
              amplitude: prevClose ? ((high - low) / prevClose) * 100 : 0,
              changePct: prevClose ? ((close - prevClose) / prevClose) * 100 : 0,
            })
          }
        }
        if (klines.length > 0) {
          return response('', klines, 'sina', 'raw', [
            'source-fallback:tencent->sina',
            ...(adjustment === 'raw' ? [] : [`adjustment-fallback:${adjustment}->raw`]),
          ])
        }
      }
      upstreamWarnings.push(res.ok ? 'sina-empty-payload' : `sina-http:${res.status}`)
    } catch (error) {
      upstreamWarnings.push(`sina-request-failed:${error instanceof Error ? error.name : 'unknown'}`)
    }
  }

  const eastmoney = await tryEastMoney()
  if (eastmoney) return eastmoney
  if (period < 101) throw new Error(`No verified adjusted intraday provider for period ${period}`)
  throw new Error('Tencent、Sina 与 East Money K线均不可用')
}

function stampOfficialCloseObservation(result: KlineFetchResult): KlineFetchResult {
  const receivedAt = result.receivedAt ?? new Date().toISOString()
  const receivedMs = Date.parse(receivedAt)
  const klines = result.klines.map((bar) => {
    const sessionCloseMs = Date.parse(`${bar.date.slice(0, 10)}T15:00:00+08:00`)
    const settled = Number.isFinite(sessionCloseMs) && Number.isFinite(receivedMs) && receivedMs >= sessionCloseMs
    return { ...bar, settled, providerAt: null }
  })
  return {
    ...result,
    klines,
    providerAt: null,
    seriesObservation: {
      receivedAt,
      provider: result.provider ?? 'unknown',
      adjustment: result.adjustment ?? 'unknown',
      providerTimePublished: false,
    },
  }
}

/**
 * Daily bars for an official-close scan. East Money qfq is preferred because
 * it publishes amount; Tencent qfq is the fallback. Sina may still appear when
 * both fail, and callers must reject it. providerAt is left null.
 */
export async function fetchOfficialCloseDailyKline(
  stockCode: string,
  count = 300,
): Promise<KlineFetchResult> {
  const eastmoney = await fetchStockKline(stockCode, 101, count, { adjustment: 'qfq', eastmoneyOnly: true })
  const eastmoneyUsable =
    eastmoney.provider === 'eastmoney' &&
    eastmoney.adjustment === 'qfq' &&
    eastmoney.klines.length > 0 &&
    eastmoney.klines.every((bar) => bar.turnover != null && bar.turnover > 0)
  const selected = eastmoneyUsable
    ? eastmoney
    : await fetchStockKline(stockCode, 101, count, { adjustment: 'qfq' })
  return stampOfficialCloseObservation(selected)
}

/** qfq bars for shape and moving averages, plus a raw series for limit tags. */
export async function fetchPairedDailyKlines(
  stockCode: string,
  count = 300,
  mode: 'ordinary' | 'official-close' = 'ordinary',
): Promise<{ qfq: KlineFetchResult; raw: KlineFetchResult | null }> {
  const qfq = mode === 'official-close'
    ? await fetchOfficialCloseDailyKline(stockCode, count)
    : await fetchStockKline(stockCode, 101, count, { adjustment: 'qfq' })
  try {
    const raw = await fetchStockKline(stockCode, 101, count, { adjustment: 'raw' })
    return { qfq, raw }
  } catch {
    return { qfq, raw: null }
  }
}

// ── Stock fundamentals ────────────────────────────────────

export interface StockFundamentals {
  code: string
  name: string
  // Valuation
  pe: number // 市盈率
  pb: number // 市净率
  ps: number // 市销率
  // Profitability
  roe: number // 净资产收益率
  grossMargin: number // 毛利率
  netMargin: number // 净利率
  // Growth
  revenueGrowth: number // 营收增长率
  profitGrowth: number // 净利润增长率
  // Scale
  marketCap: number // 总市值
  circulatingMarketCap: number // 流通市值
  totalShares: number // 总股本
  circulatingShares: number // 流通股本
  // Per share
  eps: number // 每股收益
  bvps: number // 每股净资产
  // Industry
  industry: string // 所属行业
  region: string // 所属地区
  // Other
  turnoverRate: number // 换手率
  volumeRatio: number // 量比
  amplitude: number // 振幅
  debtRatio: number // 资产负债率
}

export async function fetchStockFundamentals(stockCode: string): Promise<StockFundamentals | null> {
  // Try Sina API for basic quote data
  let name = ''
  let price = 0
  let open = 0
  let prevClose = 0
  let high = 0
  let low = 0
  let volume = 0
  let turnover = 0

  try {
    const symbol = stockCode.startsWith('6') ? `sh${stockCode}` : `sz${stockCode}`
    const url = `https://hq.sinajs.cn/list=${symbol}`
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 5000)
    const res = await fetchWithProxy(url, {
      headers: { ...SINA_HEADERS, Referer: 'https://finance.sina.com.cn/' },
      signal: controller.signal,
    })
    clearTimeout(timeout)

    if (res.ok) {
      const text = decodeGbk(await res.arrayBuffer())
      const match = text.match(/="([^"]+)"/)
      if (match) {
        const parts = match[1].split(',')
        if (parts.length >= 32) {
          name = parts[0]
          open = parseFloat(parts[1]) || 0
          prevClose = parseFloat(parts[2]) || 0
          price = parseFloat(parts[3]) || 0
          high = parseFloat(parts[4]) || 0
          low = parseFloat(parts[5]) || 0
          volume = parseFloat(parts[8]) || 0
          turnover = parseFloat(parts[9]) || 0
        }
      }
    }
  } catch {
    // Continue
  }

  // EastMoney single-stock snapshot. fltt=2 returns clean decimals.
  // f55 EPS, f50 量比, f84/f85 总/流通股本, f92 BVPS, f116/f117 总/流通市值,
  // f127 行业, f128 地区, f162 PE(动), f164 PE(TTM), f167 PB, f168 换手率,
  // f173 ROE(最新期), f184 营收同比, f185 净利同比, f186 毛利率, f187 净利率,
  // f188 资产负债率
  let em: Record<string, unknown> = {}
  try {
    const prefix = stockCode.startsWith('6') ? '1' : '0'
    const secid = `${prefix}.${stockCode}`
    const fields =
      'f50,f55,f58,f84,f85,f92,f116,f117,f127,f128,f162,f164,f167,f168,f173,f184,f185,f186,f187,f188'
    const url = `https://push2.eastmoney.com/api/qt/stock/get?fltt=2&secid=${secid}&fields=${fields}`
    const res = await emFetch(url, { headers: EM_HEADERS, timeoutMs: 5000 })

    if (res.ok) {
      const json = (await res.json()) as any
      if (json?.data && typeof json.data === 'object') {
        em = json.data as Record<string, unknown>
        // Prefer EM's name as double insurance (Sina's is GBK-decoded above).
        if (toStr(em.f58)) name = toStr(em.f58)
      }
    }
  } catch {
    // Continue with defaults
  }

  if (!name && !price) return null

  const changePct = prevClose ? ((price - prevClose) / prevClose) * 100 : 0
  const amplitude = prevClose ? ((high - low) / prevClose) * 100 : 0
  const pe = toNum(em.f164) || toNum(em.f162)
  const pb = toNum(em.f167)

  return {
    code: stockCode,
    name,
    pe,
    pb,
    ps: 0, // No direct EM field; left for a future source
    roe: toNum(em.f173),
    grossMargin: toNum(em.f186),
    netMargin: toNum(em.f187),
    revenueGrowth: toNum(em.f184),
    profitGrowth: toNum(em.f185),
    marketCap: toNum(em.f116),
    circulatingMarketCap: toNum(em.f117),
    totalShares: toNum(em.f84),
    circulatingShares: toNum(em.f85),
    eps: toNum(em.f55) || (pe ? price / pe : 0),
    bvps: toNum(em.f92) || (pb ? price / pb : 0),
    industry: toStr(em.f127) || '未知',
    region: toStr(em.f128).replace(/板块$/, '') || '未知',
    turnoverRate: toNum(em.f168),
    volumeRatio: toNum(em.f50),
    amplitude,
    debtRatio: toNum(em.f188),
  }
}

// ── Volume history (past 7 trading days) ──────────────────

// Full-market daily turnover = Shanghai Composite (1.000001, covers all SH incl.
// STAR board) + Shenzhen Component (0.399001, covers all SZ incl. ChiNext). These
// two indices' turnover fields equal the whole-exchange totals, so summing them
// gives the standard 沪深两市成交额 with no double counting. (北证 excluded by design.)
const VOLUME_MARKETS_EM = ['1.000001', '0.399001'] as const
const VOLUME_MARKETS_SINA = ['sh000001', 'sz399001'] as const

/**
 * 沪深两市成交额只在东财日线里有成交额字段。腾讯/新浪普通 K 线没有这个数，
 * 所以这里仍用东财 push2his，不用 push2delay。
 */
async function fetchEMKline(secid: string, signal: AbortSignal): Promise<Map<string, { volume: number; turnover: number }>> {
  const url = `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${secid}&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57&klt=101&fqt=0&end=20500101&lmt=7`
  const res = await emFetch(url, { headers: EM_HEADERS, timeoutMs: 3500, signal })
  if (!res.ok) throw new Error(`EM kline ${secid}: ${res.status}`)
  const json = (await res.json()) as any
  const klines = json?.data?.klines as string[] | undefined
  if (!klines || klines.length === 0) throw new Error(`EM kline ${secid}: empty`)
  const map = new Map<string, { volume: number; turnover: number }>()
  for (const line of klines) {
    const parts = line.split(',')
    const volume = Number(parts[5])
    const turnover = Number(parts[6])
    if (parts[0] && volume > 0 && turnover > 0 && Number.isFinite(volume + turnover)) {
      map.set(parts[0], { volume, turnover })
    }
  }
  return map
}

// 指数日线历史的镜像主机(EM 限流时轮换;空 klines 视为失败再换)。
const INDEX_KLINE_HOSTS = ['push2his.eastmoney.com', 'push2delay.eastmoney.com', '1.push2his.eastmoney.com']

/** 指数日线全字段(reboundRules 的「放量大阳」判据需要 OHLCV;老调用只解构 date/close 不受影响)。
 *  量的单位注意:EM 为手、Sina 为股——量比是**同源序列内**的比值,单位约掉;单次调用不混源,安全。
 *  amount(成交额,元)仅 EM 提供,Sina 兜底时为 undefined。 */
export interface IndexKlineBar {
  date: string
  open: number
  close: number
  high: number
  low: number
  volume: number
  amount?: number
}

/**
 * 取一个指数的日线序列(须传完整 secid 如 '1.000300'；指数前缀与个股不同，
 * 不能用 fetchStockKline 的 startsWith('6') 规则)。普通指数先腾讯、再新浪；
 * 东财板块(90.BK)没有腾讯代码，仍走东财。盘中不用 push2delay。按日期升序返回。
 */
export async function fetchIndexKline(secid: string, count: number): Promise<IndexKlineBar[]> {
  if (!secid.startsWith('90.')) {
    const preferred = await fetchPreferredIndexKline(secid, count)
    if (preferred) return preferred
  }
  // 东财镜像轮换。盘中丢掉 push2delay，避免把约 15 分钟延迟的 bar 当成实时。
  for (const host of liveQuoteHosts(INDEX_KLINE_HOSTS)) {
    // At 15:10 the delayed mirror can still describe a 14:55 bar.
    if (host.includes('push2delay') && inSettlementWindow()) continue
    const url = `https://${host}/api/qt/stock/kline/get?secid=${secid}&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57&klt=101&fqt=0&end=20500101&lmt=${count}`
    try {
      const res = await emFetch(url, { headers: EM_HEADERS, timeoutMs: 8000 })
      if (!res.ok) throw new Error(`EM index kline ${secid}: ${res.status}`)
      const json = (await res.json()) as any
      const klines = json?.data?.klines as string[] | undefined
      if (!klines || klines.length === 0) throw new Error(`EM index kline ${secid}: empty`)
      return klines.map((line) => {
        // EM 行序:f51日期,f52开,f53收,f54高,f55低,f56量(手),f57额(元)
        const parts = line.split(',')
        return {
          date: parts[0] ?? '',
          open: parseFloat(parts[1]) || 0,
          close: parseFloat(parts[2]) || 0,
          high: parseFloat(parts[3]) || 0,
          low: parseFloat(parts[4]) || 0,
          volume: parseFloat(parts[5]) || 0,
          amount: parseFloat(parts[6]) || undefined,
        }
      })
    } catch {
      /* 试下一个镜像 */
    }
  }
  throw new Error(`index kline ${secid}: 腾讯、新浪与东财均失败/为空`)
}

/** Tencent then Sina for an ordinary index. Sector boards are not handled here. */
async function fetchPreferredIndexKline(secid: string, count: number): Promise<IndexKlineBar[] | null> {
  // 腾讯日线比 Sina 新鲜:Sina 日线盘后仍可能缺当日 bar。量单位=手，无成交额。
  try {
    const [m, code] = secid.split('.')
    const sym = (m === '1' ? 'sh' : 'sz') + code
    const url = `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${sym},day,,,${count},qfq`
    const res = await fetchWithProxy(url, { headers: SINA_HEADERS, signal: AbortSignal.timeout(8000) })
    if (res.ok) {
      const json = (await res.json()) as any
      const node = json?.data?.[sym]
      const rows = (node?.qfqday ?? node?.day) as (string | number)[][] | undefined
      if (rows && rows.length > 0) {
        return rows.map((r) => ({
          date: String(r[0]),
          open: parseFloat(String(r[1])) || 0,
          close: parseFloat(String(r[2])) || 0,
          high: parseFloat(String(r[3])) || 0,
          low: parseFloat(String(r[4])) || 0,
          volume: parseFloat(String(r[5])) || 0,
        }))
      }
    }
  } catch {
    /* 试下一层 */
  }
  // 3) Sina 兜底(与 fetchStockKline 同源;secid '1.xxx'→shxxx、'0.xxx'→szxxx)。量单位=股、无成交额。
  try {
    const [m, code] = secid.split('.')
    const sym = (m === '1' ? 'sh' : 'sz') + code
    const url = `https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketData.getKLineData?symbol=${sym}&scale=240&ma=no&datalen=${count}`
    const res = await fetchWithProxy(url, { headers: SINA_HEADERS, signal: AbortSignal.timeout(8000) })
    if (res.ok) {
      const data = (await res.json()) as Array<{
        day: string
        open: string
        high: string
        low: string
        close: string
        volume: string
      }>
      if (Array.isArray(data) && data.length) {
        return data.map((d) => ({
          date: d.day,
          open: parseFloat(d.open) || 0,
          close: parseFloat(d.close) || 0,
          high: parseFloat(d.high) || 0,
          low: parseFloat(d.low) || 0,
          volume: parseFloat(d.volume) || 0,
        }))
      }
    }
  } catch {
    /* 交给东财最后一档 */
  }
  return null
}

/** Fetch one index's 7-day kline from Sina (no turnover → estimate via avg price). */
async function fetchSinaKline(symbol: string): Promise<Map<string, { volume: number; turnover: number }>> {
  const url = `https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketData.getKLineData?symbol=${symbol}&scale=240&ma=no&datalen=7`
  const { response: res, data } = await fetchMarketJson<
    Array<{ day: string; open: string; close: string; volume: string }>
  >(url, { headers: SINA_HEADERS })
  if (!res.ok) throw new Error(`Sina ${symbol}: ${res.status}`)
  if (!Array.isArray(data) || data.length === 0) throw new Error(`Sina ${symbol}: empty`)
  const map = new Map<string, { volume: number; turnover: number }>()
  for (const item of data) {
    const volume = parseFloat(item.volume) || 0
    const avgPrice = ((parseFloat(item.open) || 0) + (parseFloat(item.close) || 0)) / 2
    map.set(item.day, { volume, turnover: volume * avgPrice })
  }
  return map
}

/** Merge per-market kline maps, summing volume+turnover per date (full date key). */
export function mergeKlineMaps(maps: Map<string, { volume: number; turnover: number }>[]): VolumeRecord[] {
  const dates = new Set<string>()
  for (const m of maps) for (const d of m.keys()) dates.add(d)
  return [...dates]
    .filter((day) => maps.length === 2 && maps.every((market) => {
      const row = market.get(day)
      return row && row.volume > 0 && row.turnover > 0 && Number.isFinite(row.volume + row.turnover)
    }))
    .sort()
    .map((fullDate) => {
      let volume = 0
      let turnover = 0
      for (const m of maps) {
        const v = m.get(fullDate)
        if (v) {
          volume += v.volume
          turnover += v.turnover
        }
      }
      const dateParts = fullDate.split('-')
      return { date: `${dateParts[1]}-${dateParts[2]}`, volume, turnover }
    })
}

interface VolumeHistoryResult {
  rows: VolumeRecord[]
  source: 'eastmoney' | 'sina'
  warnings: string[]
  derived: boolean
}

async function fetchVolumeHistory(): Promise<VolumeHistoryResult> {
  let eastMoneyError = ''
  // Try East Money kline API first (sum SH + SZ for the two-market total).
  // push2his can hang; give up this leg quickly so Sina still runs inside the
  // page's request budget. push2delay stays unused during the session.
  try {
    const deadline = AbortSignal.timeout(3500)
    const maps = await withDeadline(
      Promise.all(VOLUME_MARKETS_EM.map((s) => fetchEMKline(s, deadline))),
      3_500,
      'East Money volume',
    )
    const merged = mergeKlineMaps(maps)
    if (merged.length > 0) {
      console.log('[Volume] East Money kline: merged', merged.length, 'days across', maps.length, 'markets')
      return { rows: merged, source: 'eastmoney', warnings: [], derived: false }
    }
  } catch (err) {
    eastMoneyError = err instanceof Error ? err.message : String(err)
    console.log('[Volume] East Money kline failed:', eastMoneyError)
  }

  // Fallback: Sina API (no turnover field, estimated from volume × avg price).
  try {
    console.log('[Volume] Trying Sina fallback...')
    const maps = await withDeadline(
      Promise.all(VOLUME_MARKETS_SINA.map((s) => fetchSinaKline(s))),
      3_500,
      'Sina volume',
    )
    const merged = mergeKlineMaps(maps)
    if (merged.length === 0) throw new Error('Sina kline payload empty')
    console.log('[Volume] Sina fallback: merged', merged.length, 'days across', maps.length, 'markets')
    return {
      rows: merged,
      source: 'sina',
      warnings: [
        ...(eastMoneyError ? [`East Money volume history unavailable: ${eastMoneyError}`] : []),
        'Sina volume turnover is derived from volume × average price',
      ],
      derived: true,
    }
  } catch (err) {
    const sinaError = err instanceof Error ? err.message : String(err)
    console.log('[Volume] Sina fallback failed:', sinaError)
    throw new Error(`A 股成交额历史不可用：${eastMoneyError || 'East Money empty'}；${sinaError}`, { cause: err })
  }
}

// ── Main export ────────────────────────────────────────────

export async function collectAShareDataFresh(options?: { signal?: AbortSignal }): Promise<AShareData> {
  options?.signal?.throwIfAborted()
  return fetchAShareDataFresh()
}


/** Local-mode read for ladder/sentiment calculations. Expired strategy fields are cleared. */
export async function fetchAShareDataForCalculation(): Promise<AShareData> {
  const mode = getMarketCenterMode()
  if (mode === 'local') {
    return gateAShareForCalculation(readLatestAShare({ allowEmpty: true }))
  }
  return fetchAShareData()
}

export async function fetchAShareData(): Promise<AShareData> {
  const mode = getMarketCenterMode()
  if (mode === 'local') {
    return gateAShareForConsumers(readLatestAShare({ allowEmpty: true }))
  }
  const collectionStartedMs = Date.now()
  const data = await ashareCache.get()
  if (mode === 'shadow') {
    try {
      shadowPublishDataset('ashare', data, {
        collectionStartedMs,
        publishMs: Date.now(),
      })
    } catch (err) {
      console.warn('[MarketCenter] shadow publish ashare failed:', err instanceof Error ? err.message : err)
    }
  }
  return data
}

async function fetchAShareDataFresh(): Promise<AShareData> {
  const previous = ashareCache.peek()
  // Indices prefer Tencent. Limit-up pools stay on East Money, with Sina as their fallback.
  // NOTE: highs analysis (per-stock kline scan) is intentionally NOT here — it is
  // slow and lives behind its own /api/highs endpoint so it can never delay or
  // time out the core market data below.
  const targetDate = todayShanghai()
  const sessions = recentPoolDates(targetDate)
  const currentPool = fetchLimitPoolWithFallback('up', sessions.current)
  const [breadthResult, limitUpResult, limitDownResult, promoResult, volumeResult] = await Promise.allSettled([
    fetchIndicesAndBreadth(),
    currentPool,
    fetchLimitPoolWithFallback('down', sessions.current),
    // Yesterday's pool is a side stat. Do not let it hold the index quotes.
    withDeadline(fetchPromotionRate(currentPool, sessions.previous), 6_000, 'promotion'),
    fetchVolumeHistory(),
  ])

  // 主源(指数+涨跌家数)失败即 throw:空壳若当"成功"返回,会以新鲜数据的身份
  // 进缓存、顶掉 serve-stale 的最后一份好数据(对齐 dailyReview/marketStructure
  // "主源失败即 throw" 的语义)。涨跌停池等副源失败仍按部分数据优雅降级。
  if (breadthResult.status === 'rejected') throw breadthResult.reason
  if (breadthResult.value.indices.length === 0) throw new Error('AShare: indices empty')

  const breadth = breadthResult.value
  const limitUp = limitUpResult.status === 'fulfilled' ? limitUpResult.value : null
  const limitDown = limitDownResult.status === 'fulfilled' ? limitDownResult.value : null
  const promo = promoResult.status === 'fulfilled' ? promoResult.value : null
  const volume = volumeResult.status === 'fulfilled' ? volumeResult.value : null
  const keptLimitUp = !limitUp && previous?.limitUpStocks != null
  const keptLimitDown = !limitDown && previous?.limitDownStocks != null
  const keptPromotion = !promo && previous?.promotionRate != null
  const keptVolume = !volume && previous?.volumeHistory != null
  const limitUpError = limitUpResult.status === 'rejected' ? errorMessage(limitUpResult.reason) : 'limit-up pool unavailable'
  const limitDownError = limitDownResult.status === 'rejected' ? errorMessage(limitDownResult.reason) : 'limit-down pool unavailable'
  const promotionError = promoResult.status === 'rejected' ? errorMessage(promoResult.reason) : 'promotion data unavailable'
  const volumeError = volumeResult.status === 'rejected' ? errorMessage(volumeResult.reason) : 'volume history unavailable'
  const receivedAt = new Date().toISOString()
  const asOf = sessions.current ?? null
  const component = (
    name: keyof AShareData['quality'],
    source: string,
    status: 'full' | 'degraded',
    warnings: string[] = [],
    derived = false,
  ) => createComponentQuality(name, { source, status, asOf, receivedAt, warnings, derived })
  const quality: AShareData['quality'] = {
    indices: createComponentQuality('indices', {
      source: breadth.source, status: breadth.source === 'sina' ? 'degraded' : 'full',
      warnings: breadth.warnings, receivedAt: breadth.receivedAt,
      asOf: breadth.indices.every((index) => index.dataAsOf === breadth.indices[0].dataAsOf)
        ? breadth.indices[0].dataAsOf ?? null : null,
    }),
    breadth: breadth.advance != null && breadth.decline != null && breadth.flat != null
      ? component('breadth', breadth.breadthSource, 'full')
      : unavailableComponent('breadth', breadth.breadthSource, '市场涨跌家数未由当前指数源提供', {
        asOf,
        receivedAt,
        warnings: breadth.warnings,
      }),
    limitUp: keptLimitUp
      ? staleSourceQuality('limitUp', previous?.quality.limitUp.source ?? 'eastmoney', previous?.quality.limitUp, limitUpError)
      : limitUp
        ? component('limitUp', limitUp.source, limitUp.source === 'eastmoney' ? 'full' : 'degraded', limitUp.warnings)
        : unavailableComponent('limitUp', 'eastmoney+sina', limitUpError, { asOf, receivedAt }),
    limitDown: keptLimitDown
      ? staleSourceQuality('limitDown', previous?.quality.limitDown.source ?? 'eastmoney', previous?.quality.limitDown, limitDownError)
      : limitDown
        ? component('limitDown', limitDown.source, limitDown.source === 'eastmoney' ? 'full' : 'degraded', limitDown.warnings)
        : unavailableComponent('limitDown', 'eastmoney+sina', limitDownError, { asOf, receivedAt }),
    promotion: keptPromotion
      ? staleSourceQuality('promotion', 'eastmoney', previous?.quality.promotion, promotionError)
      : promo
        ? component('promotion', 'eastmoney', 'full')
        : unavailableComponent('promotion', 'eastmoney', promotionError, { asOf, receivedAt }),
    volume: keptVolume
      ? { ...previous?.quality.volume, ...staleSourceQuality('volume', previous?.quality.volume.source ?? 'eastmoney', previous?.quality.volume, volumeError) }
      : volume
        ? component(
          'volume',
          volume.source,
          volume.source === 'eastmoney' ? 'full' : 'degraded',
          volume.warnings,
          volume.derived,
        )
        : unavailableComponent('volume', 'eastmoney+sina', volumeError, { asOf, receivedAt }),
  }
  quality.volumeHistory = keptVolume
    ? staleSourceQuality('volumeHistory', previous?.quality.volumeHistory?.source ?? previous?.quality.volume.source ?? 'eastmoney', previous?.quality.volumeHistory ?? previous?.quality.volume, volumeError)
    : volume
      ? component('volumeHistory', volume.source, volume.source === 'eastmoney' ? 'full' : 'degraded', volume.warnings, volume.derived)
      : unavailableComponent('volumeHistory', 'eastmoney+sina', volumeError, { asOf, receivedAt })
  // A pre-open quote may still describe yesterday. Only the two contributing
  // indices determine the observation date, never the request or volume history.
  const sh = breadth.indices.find((index) => index.code === '000001')
  const sz = breadth.indices.find((index) => index.code === '399001')
  const turnoverDate = sh?.dataAsOf && sh.dataAsOf === sz?.dataAsOf ? sh.dataAsOf : null
  const previousQuality = previous?.quality.totalTurnover
  let totalTurnover: number | null = null
  if (sh && sz && turnoverDate === targetDate && Number.isFinite(sh.turnover) && Number.isFinite(sz.turnover)) {
    totalTurnover = sh.turnover + sz.turnover
    quality.totalTurnover = createComponentQuality('totalTurnover', {
      source: breadth.source, status: breadth.source === 'sina' ? 'degraded' : 'full',
      asOf: turnoverDate, receivedAt: breadth.receivedAt, derived: true,
    })
  } else if (previous?.totalTurnover != null && previousQuality?.asOf === targetDate) {
    totalTurnover = previous.totalTurnover
    quality.totalTurnover = staleSourceQuality('totalTurnover', previousQuality.source, previousQuality,
      'live turnover unavailable; previous same-day turnover kept')
  } else {
    quality.totalTurnover = unavailableComponent('totalTurnover', breadth.source,
      '沪深指数成交额缺失或行情日期与目标交易日不一致', { asOf: turnoverDate, receivedAt: breadth.receivedAt })
  }

  const data: AShareData = {
    indices: breadth.indices,
    limitUpCount: keptLimitUp ? previous?.limitUpCount ?? null : limitUp?.data.count ?? null,
    limitDownCount: keptLimitDown ? previous?.limitDownCount ?? null : limitDown?.data.count ?? null,
    limitUpStocks: keptLimitUp ? previous?.limitUpStocks ?? null : limitUp?.data.stocks ?? null,
    limitDownStocks: keptLimitDown ? previous?.limitDownStocks ?? null : limitDown?.data.stocks ?? null,
    advance: breadth.advance,
    decline: breadth.decline,
    flat: breadth.flat,
    promotionRate: keptPromotion ? previous?.promotionRate ?? null : promo?.rate ?? null,
    promotedCount: keptPromotion ? previous?.promotedCount ?? null : promo?.promoted ?? null,
    promotionTotal: keptPromotion ? previous?.promotionTotal ?? null : promo?.total ?? null,
    volumeHistory: keptVolume ? previous?.volumeHistory ?? null : volume?.rows ?? null,
    // Two-market total = Shanghai Composite (000001) + Shenzhen Component (399001).
    // ChiNext (399006) is a subset of Shenzhen, so it is excluded to avoid double counting.
    totalTurnover,
    quality,
  }

  return data
}

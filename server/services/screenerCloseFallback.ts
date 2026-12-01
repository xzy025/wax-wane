// 盘后全市场行情腾讯兜底（公开数据层）。
//
// 当东财 push2 全市场 clist 在盘后返回 502/超时/断连或分页不完整时，切换到腾讯公开接口：
//   1. 主路径：腾讯全市场榜单分页（proxy.finance.qq.com aStock，按 sh/sz 过滤对齐 CLIST_FS，
//      含 60 日动量 zdf_d60 / 年初至今 zdf_y / 总市值 zsz / 量比 lb / 换手率 hsl），
//      再经 qt.gtimg.cn 批量补齐当日开高低收与精确交易日戳（f15/f16/f17/f18/f124）；
//      支持冷启动（本地无 last-good 股票池缓存时仍可工作）。
//   2. 次路径：榜单接口不可用时，复用已验证的 last-good 股票池（loadScreenerUniverse）
//      + qt.gtimg.cn 批量行情（与盘中兜底同构）。
//
// 质量纪律（fail-closed）：
//   · 保留严格门槛：失败页/失败分片=0、有效覆盖率 ≥97%、有效报价覆盖率 ≥98%、精确匹配目标交易日；
//   · 停牌/无成交行（state=S/D 或 OHLC/成交量全 0）按东财惯例标记 f2='-'，仅在无失败页时从活跃分母剔除；
//   · 切源时显式写入 sources=['tencent'] 与 sourceFallback 元数据，供归档追踪实际行情源。

import { SINA_HEADERS } from '../lib/emHeaders'
import { fetchWithProxy } from '../lib/llm'
import type { ScreenerLiveQuote, ScreenerSourceFallback } from './screenerDataContract'
import { fetchTencentBatchQuotesDetailed, type BatchQuoteResult } from './screenerLiveQuotes'
import { loadScreenerUniverse, type StoredScreenerUniverse } from './screenerUniverseStore'

export const CLOSE_UNIVERSE_COVERAGE_FLOOR = 0.97
export const CLOSE_QUOTE_COVERAGE_FLOOR = 0.98
const RANK_PAGE_SIZE = 200
const RANK_CONCURRENCY = 6
const RANK_TIMEOUT_MS = 10_000
const RANK_MAX_PAGES = 60
const MIN_LAST_GOOD_ROWS = 1000

const TENCENT_RANK_BASE_URL =
  'https://proxy.finance.qq.com/cgi/cgi-bin/rank/hs/getBoardRankList?_appver=11.17.0&board_code=aStock&sort_type=price&direct=down'

export interface TencentRankItem {
  /** 带市场前缀的代码，如 sh600519 / sz000001 / bj920000。 */
  symbol: string
  /** 6 位股票代码。 */
  code: string
  /** 市场前缀（sh / sz / bj）。 */
  market: 'sh' | 'sz' | 'bj'
  name: string
  price: number
  changePct: number
  /** 成交量（手）。 */
  volume: number
  /** 成交额（元）。 */
  amount: number
  turnoverRate: number
  volumeRatio: number
  /** 总市值（元）。 */
  marketCap: number
  /** 60 日涨跌幅 %（对齐 clist f24）。 */
  mom60: number
  /** 年初至今涨跌幅 %（对齐 clist f25）。 */
  ytdPct: number
  /** 停牌/退市状态标记，如 'S' / 'D'，正常交易为空串。 */
  state: string
}

export interface TencentRankCollection {
  items: TencentRankItem[]
  /** 上游上报的全市场总条数（含北交所）。 */
  reportedTotal: number
  /** 匹配 CLIST_FS（沪深 A 股）的总条数。 */
  expectedShSzTotal: number
  /** 失败或短页的 1-based 页码。 */
  failedPages: number[]
}

export interface CloseUniverseCollection {
  rows: Record<string, unknown>[]
  expectedActiveTotal: number
  uniqueValidRows: number
  universeCoverage: number
  quoteCoverage: number
  failedPages: number[]
  passed: boolean
  sources: string[]
  sourceFallback?: ScreenerSourceFallback
  fallbackMode?: 'tencent-rank+quote' | 'last-good-universe+tencent-quote'
  warnings: string[]
}

export interface CloseUniverseFallbackDeps {
  fetchRank?: () => Promise<TencentRankCollection>
  fetchQuotes?: (codes: string[]) => Promise<BatchQuoteResult>
  loadUniverse?: () => StoredScreenerUniverse | null
}

function num(value: unknown): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

function quoteEpochSec(quote: Pick<ScreenerLiveQuote, 'tradeDate' | 'quoteTime'>): number {
  if (!quote.tradeDate) return 0
  const iso = `${quote.tradeDate}T${quote.quoteTime || '00:00:00'}+08:00`
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0
}

function shanghaiDateFromEpochSec(value: unknown): string {
  const seconds = num(value)
  if (seconds <= 0) return ''
  return new Date(seconds * 1000 + 8 * 3_600_000).toISOString().slice(0, 10)
}

/** 对齐 CLIST_FS（深主/创业/沪主/科创）：只保留 sh/sz 6 位 A 股，排除 bj 北交所。 */
export function isShSzAshareSymbol(symbol: string): boolean {
  return /^(sh|sz)\d{6}$/.test(symbol)
}

export function isSuspendedQuote(quote: ScreenerLiveQuote): boolean {
  return quote.open === 0 && quote.high === 0 && quote.low === 0 && quote.volume === 0
}

export function parseTencentRankRows(rawRows: unknown[]): TencentRankItem[] {
  const out: TencentRankItem[] = []
  for (const raw of rawRows) {
    if (!raw || typeof raw !== 'object') continue
    const r = raw as Record<string, unknown>
    const symbol = String(r.code ?? '').trim().toLowerCase()
    const match = symbol.match(/^(sh|sz|bj)(\d{6})$/)
    if (!match) continue
    out.push({
      symbol,
      market: match[1] as 'sh' | 'sz' | 'bj',
      code: match[2],
      name: String(r.name ?? '').trim(),
      price: num(r.zxj),
      changePct: num(r.zdf),
      volume: num(r.volume),
      // 腾讯榜单 turnover 单位为万元，换算成元与 clist f6 对齐。
      amount: num(r.turnover) * 10_000,
      turnoverRate: num(r.hsl),
      volumeRatio: num(r.lb),
      // 腾讯榜单 zsz（总市值）单位为亿元，换算成元与 clist f20 对齐。
      marketCap: num(r.zsz) * 1e8,
      mom60: num(r.zdf_d60),
      ytdPct: num(r.zdf_y),
      state: String(r.state ?? '').trim().toUpperCase(),
    })
  }
  return out
}

async function fetchRankPage(offset: number, pageSize: number): Promise<{ total: number; list: unknown[] }> {
  const url = `${TENCENT_RANK_BASE_URL}&offset=${offset}&count=${pageSize}`
  const res = await fetchWithProxy(url, {
    headers: { ...SINA_HEADERS, Referer: 'https://gu.qq.com/' },
    signal: AbortSignal.timeout(RANK_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`Tencent rank HTTP ${res.status}`)
  const json = (await res.json()) as {
    code?: number
    msg?: string
    data?: { total?: number; rank_list?: unknown[] }
  }
  if (json.code !== 0 || !json.data) {
    throw new Error(`Tencent rank error: ${json.msg ?? json.code ?? 'empty data'}`)
  }
  return {
    total: Number(json.data.total) || 0,
    list: Array.isArray(json.data.rank_list) ? json.data.rank_list : [],
  }
}

async function fetchRankPageWithRetry(offset: number, pageSize: number): Promise<{ total: number; list: unknown[] }> {
  try {
    return await fetchRankPage(offset, pageSize)
  } catch {
    return await fetchRankPage(offset, pageSize)
  }
}

/**
 * 分页拉取腾讯全市场 A 股榜单并过滤为沪深 A 股（对齐 CLIST_FS）。
 * 任何页失败或返回条数少于该页预期，均记录到 failedPages。
 */
export async function fetchTencentFullMarketRank(): Promise<TencentRankCollection> {
  const first = await fetchRankPageWithRetry(0, RANK_PAGE_SIZE)
  const reportedTotal = first.total || first.list.length
  const totalPages = Math.min(Math.ceil(reportedTotal / RANK_PAGE_SIZE), RANK_MAX_PAGES)
  const failedPages: number[] = []
  const expectedOnPage = (page: number): number =>
    page === totalPages ? Math.max(0, reportedTotal - (totalPages - 1) * RANK_PAGE_SIZE) : RANK_PAGE_SIZE

  if (reportedTotal <= 0 || first.list.length < expectedOnPage(1)) {
    failedPages.push(1)
  }
  const allRaw: unknown[] = [...first.list]
  const pendingPages = Array.from({ length: Math.max(0, totalPages - 1) }, (_, idx) => idx + 2)
  let cursor = 0
  await Promise.all(
    Array.from({ length: Math.min(RANK_CONCURRENCY, pendingPages.length) }, async () => {
      while (cursor < pendingPages.length) {
        const page = pendingPages[cursor++]
        const offset = (page - 1) * RANK_PAGE_SIZE
        try {
          const result = await fetchRankPageWithRetry(offset, RANK_PAGE_SIZE)
          allRaw.push(...result.list)
          if (result.list.length < expectedOnPage(page)) failedPages.push(page)
        } catch {
          failedPages.push(page)
        }
      }
    }),
  )
  failedPages.sort((a, b) => a - b)

  const parsedAll = parseTencentRankRows(allRaw)
  const shSzByCode = new Map<string, TencentRankItem>()
  for (const item of parsedAll) {
    if (!isShSzAshareSymbol(item.symbol)) continue
    if (!shSzByCode.has(item.code)) shSzByCode.set(item.code, item)
  }
  const items = [...shSzByCode.values()]
  // 若所有分页完整，以去重后的沪深 A 股总数为基准；分页缺失时用 (reportedTotal - 已见北交所数) 保守上界，避免低估分母。
  const seenBjCount = new Set(parsedAll.filter((item) => item.market === 'bj').map((item) => item.code)).size
  const expectedShSzTotal =
    failedPages.length === 0 ? items.length : Math.max(items.length, reportedTotal - seenBjCount)

  return { items, reportedTotal, expectedShSzTotal, failedPages }
}

function buildQuoteMap(quotes: ScreenerLiveQuote[]): Map<string, ScreenerLiveQuote> {
  const byCode = new Map<string, ScreenerLiveQuote>()
  for (const quote of quotes) {
    if (!/^\d{6}$/.test(quote.code)) continue
    const prev = byCode.get(quote.code)
    if (!prev || quoteEpochSec(quote) >= quoteEpochSec(prev)) {
      byCode.set(quote.code, quote)
    }
  }
  return byCode
}

function evaluateCloseFallbackRows(args: {
  rows: Record<string, unknown>[]
  expectedRawTotal: number
  failedPages: number[]
  tradeDate: string
  sourceFallback: ScreenerSourceFallback
  fallbackMode: 'tencent-rank+quote' | 'last-good-universe+tencent-quote'
}): CloseUniverseCollection {
  const byCode = new Map<string, Record<string, unknown>>()
  for (const row of args.rows) {
    const code = String(row.f12 ?? '')
    if (/^\d{6}$/.test(code) && !byCode.has(code)) byCode.set(code, row)
  }
  const uniqueRows = [...byCode.values()]
  const explicitNoQuoteRows = uniqueRows.filter((row) => row.f2 === '-').length
  // 只有分页与分片零失败时，明确停牌/无成交行（f2='-'）才允许从活跃分母剔除。
  const expectedActiveTotal =
    args.failedPages.length === 0
      ? Math.max(0, args.expectedRawTotal - explicitNoQuoteRows)
      : args.expectedRawTotal

  const activeRows = uniqueRows.filter((row) => row.f2 !== '-')
  const validRows = activeRows.filter((row) => {
    const price = num(row.f2)
    const open = num(row.f17)
    const high = num(row.f15)
    const low = num(row.f16)
    const name = String(row.f14 ?? '').trim()
    const rowDate = shanghaiDateFromEpochSec(row.f124)
    return price > 0 && open > 0 && high > 0 && low > 0 && name.length > 0 && rowDate === args.tradeDate
  })

  const uniqueValidRows = validRows.length
  const universeCoverage = expectedActiveTotal > 0 ? uniqueValidRows / expectedActiveTotal : 0
  const quoteCoverage = activeRows.length > 0 ? uniqueValidRows / activeRows.length : 0

  const effectiveFailedPages =
    args.failedPages.length > 0 ? [...args.failedPages] : expectedActiveTotal <= 0 ? [1] : []
  const warnings: string[] = []
  if (effectiveFailedPages.length > 0) {
    warnings.push(`腾讯全市场兜底分页/分片失败：${effectiveFailedPages.join(',')}`)
  }
  if (universeCoverage < CLOSE_UNIVERSE_COVERAGE_FLOOR) {
    warnings.push(`腾讯全市场覆盖 ${(universeCoverage * 100).toFixed(1)}% < 97.0%`)
  }
  if (quoteCoverage < CLOSE_QUOTE_COVERAGE_FLOOR) {
    warnings.push(`腾讯有效报价覆盖 ${(quoteCoverage * 100).toFixed(1)}% < 98.0%`)
  }

  const passed =
    effectiveFailedPages.length === 0 &&
    expectedActiveTotal > 0 &&
    universeCoverage >= CLOSE_UNIVERSE_COVERAGE_FLOOR &&
    quoteCoverage >= CLOSE_QUOTE_COVERAGE_FLOOR

  return {
    rows: uniqueRows,
    expectedActiveTotal,
    uniqueValidRows,
    universeCoverage,
    quoteCoverage,
    failedPages: effectiveFailedPages,
    passed,
    sources: ['tencent'],
    sourceFallback: args.sourceFallback,
    fallbackMode: args.fallbackMode,
    warnings,
  }
}

function buildRowsFromRankAndQuotes(
  items: TencentRankItem[],
  quoteByCode: Map<string, ScreenerLiveQuote>,
  tradeDate: string,
): Record<string, unknown>[] {
  return items.map((item) => {
    const quote = quoteByCode.get(item.code)
    const isRankSuspended = item.state === 'S' || item.state === 'D'
    if (isRankSuspended) {
      return {
        f12: item.code,
        f14: item.name,
        f2: '-',
        f3: 0,
        f5: 0,
        f6: 0,
        f8: 0,
        f10: 0,
        f15: 0,
        f16: 0,
        f17: 0,
        f18: quote?.prevClose ?? item.price,
        f20: quote?.marketCap ?? item.marketCap,
        f24: item.mom60,
        f25: item.ytdPct,
        f124: quote ? quoteEpochSec(quote) : 0,
        __clistHost: 'tencent-fallback',
        __quoteSource: 'tencent',
      }
    }
    if (!quote || quote.tradeDate !== tradeDate) {
      return {
        f12: item.code,
        f14: item.name,
        f2: 0,
        f3: item.changePct,
        f5: 0,
        f6: 0,
        f8: item.turnoverRate,
        f10: item.volumeRatio,
        f15: 0,
        f16: 0,
        f17: 0,
        f18: 0,
        f20: item.marketCap,
        f24: item.mom60,
        f25: item.ytdPct,
        f124: 0,
        __expectedActive: true,
        __clistHost: 'tencent-fallback',
        __quoteSource: 'tencent',
      }
    }
    if (isSuspendedQuote(quote)) {
      return {
        f12: item.code,
        f14: quote.name || item.name,
        f2: '-',
        f3: 0,
        f5: 0,
        f6: 0,
        f8: 0,
        f10: 0,
        f15: 0,
        f16: 0,
        f17: 0,
        f18: quote.prevClose,
        f20: quote.marketCap ?? item.marketCap,
        f24: item.mom60,
        f25: item.ytdPct,
        f124: quoteEpochSec(quote),
        __clistHost: 'tencent-fallback',
        __quoteSource: 'tencent',
      }
    }
    return {
      f12: item.code,
      f14: quote.name || item.name,
      f2: quote.price,
      f3: quote.changePct,
      f5: quote.volume,
      f6: quote.amount > 0 ? quote.amount : item.amount,
      f8: quote.turnoverRate && quote.turnoverRate > 0 ? quote.turnoverRate : item.turnoverRate,
      f10: quote.volumeRatio && quote.volumeRatio > 0 ? quote.volumeRatio : item.volumeRatio,
      f15: quote.high,
      f16: quote.low,
      f17: quote.open,
      f18: quote.prevClose,
      f20: quote.marketCap && quote.marketCap > 0 ? quote.marketCap : item.marketCap,
      f24: item.mom60,
      f25: item.ytdPct,
      f124: quoteEpochSec(quote),
      __expectedActive: true,
      __clistHost: 'tencent-fallback',
      __quoteSource: 'tencent',
    }
  })
}

function buildRowsFromCachedUniverseAndQuotes(
  cachedRows: Record<string, unknown>[],
  quoteByCode: Map<string, ScreenerLiveQuote>,
  tradeDate: string,
): Record<string, unknown>[] {
  return cachedRows.map((row) => {
    const code = String(row.f12 ?? '').trim()
    const quote = quoteByCode.get(code)
    if (!quote || quote.tradeDate !== tradeDate) {
      return {
        ...row,
        f2: 0,
        f15: 0,
        f16: 0,
        f17: 0,
        f124: 0,
        __expectedActive: num(row.f2) > 0,
        __clistHost: 'tencent-fallback',
        __quoteSource: 'tencent',
      }
    }
    if (isSuspendedQuote(quote)) {
      return {
        ...row,
        f12: quote.code,
        f14: quote.name || row.f14,
        f2: '-',
        f3: 0,
        f5: 0,
        f6: 0,
        f15: 0,
        f16: 0,
        f17: 0,
        f18: quote.prevClose,
        f20: quote.marketCap && quote.marketCap > 0 ? quote.marketCap : row.f20,
        f124: quoteEpochSec(quote),
        __clistHost: 'tencent-fallback',
        __quoteSource: 'tencent',
      }
    }
    return {
      ...row,
      f12: quote.code,
      f14: quote.name || row.f14,
      f2: quote.price,
      f3: quote.changePct,
      f5: quote.volume,
      f6: quote.amount,
      f8: quote.turnoverRate && quote.turnoverRate > 0 ? quote.turnoverRate : row.f8,
      f10: quote.volumeRatio && quote.volumeRatio > 0 ? quote.volumeRatio : row.f10,
      f15: quote.high,
      f16: quote.low,
      f17: quote.open,
      f18: quote.prevClose,
      f20: quote.marketCap && quote.marketCap > 0 ? quote.marketCap : row.f20,
      f124: quoteEpochSec(quote),
      __expectedActive: true,
      __clistHost: 'tencent-fallback',
      __quoteSource: 'tencent',
    }
  })
}

/**
 * 盘后全市场腾讯兜底采集。
 * 优先走「腾讯全市场榜单 + qt.gtimg.cn 批量行情」；若榜单接口不可用，再尝试
 * 「已验证 last-good 股票池 + qt.gtimg.cn 批量行情」。始终服从严格覆盖率与零失败页门控。
 */
export async function collectCloseUniverseViaTencent(
  tradeDate: string,
  options: {
    reason?: string
    deps?: CloseUniverseFallbackDeps
  } = {},
): Promise<CloseUniverseCollection> {
  const fetchRank = options.deps?.fetchRank ?? fetchTencentFullMarketRank
  const fetchQuotes = options.deps?.fetchQuotes ?? fetchTencentBatchQuotesDetailed
  const loadUniverse = options.deps?.loadUniverse ?? loadScreenerUniverse
  const reason = options.reason?.trim() || 'East Money push2 clist unavailable'
  const sourceFallback: ScreenerSourceFallback = {
    from: 'eastmoney',
    to: 'tencent',
    reason,
  }

  let rankFailure: string | null
  try {
    const rank = await fetchRank()
    if (rank.items.length > 0) {
      const activeCodes = rank.items
        .filter((item) => item.state !== 'S' && item.state !== 'D')
        .map((item) => item.code)
      const batch = await fetchQuotes(activeCodes)
      const quoteByCode = buildQuoteMap(batch.quotes)
      const rows = buildRowsFromRankAndQuotes(rank.items, quoteByCode, tradeDate)
      const failedPages = Array.from(new Set([...rank.failedPages, ...batch.failedChunks])).sort((a, b) => a - b)
      const result = evaluateCloseFallbackRows({
        rows,
        expectedRawTotal: rank.expectedShSzTotal,
        failedPages,
        tradeDate,
        sourceFallback,
        fallbackMode: 'tencent-rank+quote',
      })
      if (result.passed) return result
      // 榜单本身未达标（如分页或分片失败）时，若本地有高质量 last-good 池可尝试次路径；
      // 若次路径也无法通过或不可用，返回本结果让上层质量门控拦截。
      const cached = loadUniverse()
      if (!cached || cached.legacy || cached.coverage < CLOSE_UNIVERSE_COVERAGE_FLOOR || cached.rows.length < MIN_LAST_GOOD_ROWS) {
        return result
      }
      const cachedCodes = cached.rows.map((row) => String(row.f12 ?? '').trim()).filter((c) => /^\d{6}$/.test(c))
      const cachedBatch = await fetchQuotes(cachedCodes)
      const cachedRows = buildRowsFromCachedUniverseAndQuotes(cached.rows, buildQuoteMap(cachedBatch.quotes), tradeDate)
      const cachedResult = evaluateCloseFallbackRows({
        rows: cachedRows,
        expectedRawTotal: Math.max(cached.expectedTotal, cachedCodes.length),
        failedPages: cachedBatch.failedChunks,
        tradeDate,
        sourceFallback,
        fallbackMode: 'last-good-universe+tencent-quote',
      })
      return cachedResult.passed ? cachedResult : result
    }
    rankFailure = '腾讯全市场榜单返回为空'
  } catch (err) {
    rankFailure = err instanceof Error ? err.message : String(err)
  }

  // 次路径：复用已验证的 last-good 股票池（与盘中兜底一致）。
  const cached = loadUniverse()
  if (!cached || cached.legacy || cached.coverage < CLOSE_UNIVERSE_COVERAGE_FLOOR || cached.rows.length < MIN_LAST_GOOD_ROWS) {
    return {
      rows: [],
      expectedActiveTotal: 0,
      uniqueValidRows: 0,
      universeCoverage: 0,
      quoteCoverage: 0,
      failedPages: [1],
      passed: false,
      sources: ['tencent'],
      sourceFallback,
      fallbackMode: 'tencent-rank+quote',
      warnings: [
        `腾讯全市场榜单失败(${rankFailure ?? '未知'})且无可用已验证 last-good 股票池`,
      ],
    }
  }

  const codes = cached.rows.map((row) => String(row.f12 ?? '').trim()).filter((c) => /^\d{6}$/.test(c))
  const batch = await fetchQuotes(codes)
  const rows = buildRowsFromCachedUniverseAndQuotes(cached.rows, buildQuoteMap(batch.quotes), tradeDate)
  return evaluateCloseFallbackRows({
    rows,
    expectedRawTotal: Math.max(cached.expectedTotal, codes.length),
    failedPages: batch.failedChunks,
    tradeDate,
    sourceFallback,
    fallbackMode: 'last-good-universe+tencent-quote',
  })
}

export interface PrimaryCloseClistResult {
  rows: Record<string, unknown>[]
  expectedActiveTotal: number
  uniqueValidRows: number
  coverage: number
  failedPages: number[]
  sources?: string[]
}

/**
 * 盘后全市场行情采集协调器：
 * 1. 先执行主源（东财 push2 clist）；若零失败页且覆盖率 ≥97%，直接返回主源结果（无 sourceFallback）。
 * 2. 若主源抛错（502/超时/断连）或覆盖不足/分页失败，自动切换腾讯全市场兜底并标注 sourceFallback。
 * 3. 若腾讯兜底也未通过质量门槛（覆盖 <97% / 有效报价 <98% / 存在失败页），返回 passed=false 由调用方拒绝出单。
 */
export async function collectCloseUniverseWithFallback(
  tradeDate: string,
  collectPrimaryEastMoney: () => Promise<PrimaryCloseClistResult>,
  deps?: CloseUniverseFallbackDeps,
): Promise<CloseUniverseCollection> {
  let primaryReason: string
  try {
    const primary = await collectPrimaryEastMoney()
    const primaryPassed =
      primary.failedPages.length === 0 &&
      primary.expectedActiveTotal > 0 &&
      primary.coverage >= CLOSE_UNIVERSE_COVERAGE_FLOOR
    if (primaryPassed) {
      const activeRows = primary.rows.filter((row) => row.f2 !== '-')
      const validQuotes = activeRows.filter(
        (row) => num(row.f2) > 0 && num(row.f17) > 0 && num(row.f15) > 0 && num(row.f16) > 0,
      )
      return {
        rows: primary.rows,
        expectedActiveTotal: primary.expectedActiveTotal,
        uniqueValidRows: primary.uniqueValidRows,
        universeCoverage: primary.coverage,
        quoteCoverage: activeRows.length > 0 ? validQuotes.length / activeRows.length : 1,
        failedPages: [],
        passed: true,
        sources: primary.sources && primary.sources.length > 0 ? primary.sources : ['eastmoney'],
        warnings: [],
      }
    }
    primaryReason =
      primary.failedPages.length > 0
        ? `East Money clist incomplete (coverage ${(primary.coverage * 100).toFixed(1)}%, failed pages ${primary.failedPages.join(',')})`
        : `East Money clist coverage ${(primary.coverage * 100).toFixed(1)}% < 97.0%`
  } catch (err) {
    primaryReason = err instanceof Error ? err.message : String(err)
  }

  return collectCloseUniverseViaTencent(tradeDate, {
    reason: primaryReason,
    deps,
  })
}

// 板块对比数据：读注册表 → 批量取成分股实时行情 + 涨停池 + 海外龙头行情 → 回填 + 算 summary。
import { createCache, sessionTtl } from '../lib/cache'
import { fetchTencentLooseQuotes, fetchTencentQuotesByCodes, type TencentSpotQuote } from '../market-data/tencentQuote'
import { fetchThemeQuotes, toSecids, type ThemeQuote } from './emQuotes'
import { fetchLimitUpStocksForDisplay } from './ashare'
import { THEMES, type OverseasPeer, type PeerMarket } from '../config/themes'

export interface ThemeRow {
  code: string
  name: string
  label: string
  price: number
  changePct: number
  pe: number | null
  pb: number | null
  marketCap: number
  chg60: number | null
  chgYtd: number | null
  found: boolean
  limitUp: boolean // 今日是否涨停（命中涨停池）
  boards: number // 连板数（首板=1；不在池=0）
}

export interface ThemeSummary {
  count: number // 取到行情的成分数
  avgChangePct: number // 今日平均涨跌%
  upCount: number
  downCount: number
  leader: { name: string; code: string; changePct: number } | null // 领涨
  divergencePct: number // 内部分歧度 = 领涨涨幅 − 领跌涨幅
  limitUpCount: number // 涨停成分数
  maxBoards: number // 最高连板数（无涨停=0）
}

/** 海外可比龙头一行：只需名称+市场+价+涨跌（跨市场不取 PE/PB/市值）。 */
export interface PeerRow {
  market: PeerMarket
  code: string
  name: string
  nameEn: string
  label?: string
  price: number
  changePct: number
  found: boolean // 是否取到实时行情（false → 仅对照，前端价格显示「—」）
}

export interface ThemeBlock {
  id: string
  name: string
  nameEn: string
  blurb: string
  summary: ThemeSummary
  constituents: ThemeRow[]
  peers: PeerRow[]
}

export type ThemeQuoteStatus = 'full' | 'degraded' | 'unavailable'

export interface ThemesPayload {
  themes: ThemeBlock[]
  /** Constituent/peer quotes can fail without removing the configured boards. */
  quoteStatus: ThemeQuoteStatus
}

const themesCache = createCache<ThemeBlock[]>({
  name: 'Themes',
  ttl: sessionTtl(60_000, 30 * 60_000),
  fetcher: fetchThemesFresh,
})

export function clearThemesCache() {
  themesCache.clear()
}

export function fetchThemes(): Promise<ThemeBlock[]> {
  return themesCache.get()
}

/** 板块 summary 计算（纯函数，无网络，便于单测）。 */
export function computeThemeSummary(rows: ThemeRow[]): ThemeSummary {
  const live = rows.filter((r) => r.found)
  const avgChangePct = live.length ? live.reduce((s, r) => s + r.changePct, 0) / live.length : 0
  const leader = live.length ? live.reduce((a, b) => (b.changePct > a.changePct ? b : a)) : null
  const divergencePct = live.length
    ? Math.max(...live.map((r) => r.changePct)) - Math.min(...live.map((r) => r.changePct))
    : 0

  return {
    count: live.length,
    avgChangePct,
    upCount: live.filter((r) => r.changePct > 0).length,
    downCount: live.filter((r) => r.changePct < 0).length,
    leader: leader ? { name: leader.name, code: leader.code, changePct: leader.changePct } : null,
    divergencePct,
    limitUpCount: rows.filter((r) => r.limitUp).length,
    maxBoards: rows.reduce((m, r) => Math.max(m, r.boards), 0),
  }
}

/**
 * 海外龙头 → 东财 secid（纯函数，便于单测）。市场由 config 显式给出，不做格式推断
 * （韩股 6 位代码会与 A 股深市格式冲突，必须靠 market 区分）。
 *   US → 105/106/107 三市场扇出（东财静默丢弃不存在的）
 *   HK → 116. + 5 位补零
 *   JP → 176. · KR → 177. · TW → 178.（东财全球行情前缀，已用 ulist.np 实测可取实时价）。
 *     每市场前缀唯一、绝不扇出：如 176.2327 会命中同号日股、178.2327 才是台股国巨；
 *     代码原样带过（仅 trim+大写），如 KR 6 位 000660、JP 字母数字 285A。
 */
export function peerSecid(market: PeerMarket, code: string): string[] {
  const c = code.trim().toUpperCase()
  switch (market) {
    case 'US':
      return [`105.${c}`, `106.${c}`, `107.${c}`]
    case 'HK':
      return [`116.${c.padStart(5, '0')}`]
    case 'JP':
      return [`176.${c}`]
    case 'KR':
      return [`177.${c}`]
    case 'TW':
      return [`178.${c}`]
  }
}

/** 归一化代码用于行情回填匹配：纯数字去前导零，否则转大写。 */
function normCode(s: string): string {
  return /^\d+$/.test(s) ? String(Number(s)) : s.trim().toUpperCase()
}

function themeQuoteFromTencent(quote: TencentSpotQuote): ThemeQuote | null {
  if (!(quote.price > 0)) return null
  return {
    code: quote.code,
    name: quote.name,
    price: quote.price,
    changePct: quote.changePct,
    pe: quote.pe,
    pb: null,
    marketCap: quote.marketCapYuan ?? 0,
    chg60: null,
    chgYtd: null,
  }
}

/** US and HK peers have a Tencent symbol. JP/KR/TW stay reference-only. */
function peerTencentSymbol(peer: OverseasPeer): string | null {
  const code = peer.code.trim().toUpperCase()
  if (!code) return null
  if (peer.market === 'US') return `us${code}`
  if (peer.market === 'HK') return `hk${code.padStart(5, '0')}`
  return null
}

async function fetchConstituentQuotes(codes: string[]): Promise<ThemeQuote[]> {
  const byCode = new Map<string, ThemeQuote>()
  try {
    for (const quote of await fetchThemeQuotes(codes.flatMap(toSecids))) {
      if (quote.price > 0) byCode.set(quote.code, quote)
    }
  } catch (err) {
    console.warn('[Themes] constituent quotes unavailable:', err instanceof Error ? err.message : err)
  }
  const missing = codes.filter((code) => !byCode.has(code))
  if (missing.length === 0) return [...byCode.values()]
  try {
    for (const quote of await fetchTencentQuotesByCodes(missing)) {
      const mapped = themeQuoteFromTencent(quote)
      if (mapped) byCode.set(mapped.code, mapped)
    }
  } catch (err) {
    console.warn('[Themes] Tencent constituent quotes unavailable:', err instanceof Error ? err.message : err)
  }
  return [...byCode.values()]
}

async function fetchPeerQuotes(peers: OverseasPeer[]): Promise<ThemeQuote[]> {
  const byCode = new Map<string, ThemeQuote>()
  const secids = Array.from(new Set(peers.flatMap((peer) => peerSecid(peer.market, peer.code))))
  if (secids.length > 0) {
    try {
      for (const quote of await fetchThemeQuotes(secids)) {
        if (quote.price > 0) byCode.set(normCode(quote.code), quote)
      }
    } catch (err) {
      console.warn('[Themes] peer quotes unavailable:', err instanceof Error ? err.message : err)
    }
  }
  const missing = peers.filter((peer) => !byCode.has(normCode(peer.code)) && peerTencentSymbol(peer))
  if (missing.length === 0) return [...byCode.values()]
  try {
    const wanted = missing.flatMap((peer) => {
      const symbol = peerTencentSymbol(peer)
      return symbol ? [{ peer, symbol }] : []
    })
    const quotes = await fetchTencentLooseQuotes(wanted.map((item) => item.symbol))
    const bySymbol = new Map(quotes.map((quote) => [quote.symbol, quote]))
    for (const { peer, symbol } of wanted) {
      const quote = bySymbol.get(symbol)
      if (!quote || !(quote.price > 0)) continue
      byCode.set(normCode(peer.code), {
        code: peer.code,
        name: quote.name || peer.name,
        price: quote.price,
        changePct: quote.changePct,
        pe: null,
        pb: null,
        marketCap: 0,
        chg60: null,
        chgYtd: null,
      })
    }
  } catch (err) {
    console.warn('[Themes] Tencent peer quotes unavailable:', err instanceof Error ? err.message : err)
  }
  return [...byCode.values()]
}

/**
 * Build the board list from the registry. Missing quotes leave `found: false`
 * and do not drop the board.
 */
export function buildThemeBlocks(
  quotes: ThemeQuote[],
  limitUp: Array<{ code: string; consecutiveDays: number }> | null,
  peerQuotes: ThemeQuote[],
): ThemeBlock[] {
  const byCode = new Map(quotes.filter((quote) => quote.price > 0).map((quote) => [quote.code, quote]))
  const limitMap = new Map((limitUp ?? []).map((stock) => [stock.code, stock]))
  const peerByCode = new Map(peerQuotes.filter((quote) => quote.price > 0).map((quote) => [normCode(quote.code), quote]))

  return THEMES.map((theme) => {
    const constituents: ThemeRow[] = theme.constituents.map((constituent) => {
      const quote = byCode.get(constituent.code)
      const limit = limitMap.get(constituent.code)
      return {
        code: constituent.code,
        name: quote?.name || constituent.code,
        label: constituent.label,
        price: quote?.price ?? 0,
        changePct: quote?.changePct ?? 0,
        pe: quote?.pe ?? null,
        pb: quote?.pb ?? null,
        marketCap: quote?.marketCap ?? 0,
        chg60: quote?.chg60 ?? null,
        chgYtd: quote?.chgYtd ?? null,
        found: !!quote,
        limitUp: !!limit,
        boards: limit ? Math.max(1, limit.consecutiveDays) : 0,
      }
    })

    const peers: PeerRow[] = (theme.peers ?? []).map((peer) => {
      const quote = peerByCode.get(normCode(peer.code))
      return {
        market: peer.market,
        code: peer.code,
        name: peer.name,
        nameEn: peer.nameEn,
        label: peer.label,
        price: quote?.price ?? 0,
        changePct: quote?.changePct ?? 0,
        found: !!quote,
      }
    })

    return {
      id: theme.id,
      name: theme.name,
      nameEn: theme.nameEn,
      blurb: theme.blurb,
      summary: computeThemeSummary(constituents),
      constituents,
      peers,
    }
  })
}

/** Full only when every configured constituent and peer quote arrived. */
export function themeQuoteStatus(blocks: ThemeBlock[]): ThemeQuoteStatus {
  const constituents = blocks.flatMap((block) => block.constituents)
  const peers = blocks.flatMap((block) => block.peers)
  const constituentFound = constituents.filter((row) => row.found).length
  if (constituents.length === 0 || constituentFound === 0) return 'unavailable'
  if (constituentFound < constituents.length || peers.some((peer) => !peer.found)) return 'degraded'
  return 'full'
}

async function fetchThemesFresh(): Promise<ThemeBlock[]> {
  // The board list does not wait on the full A-share bundle (volume history,
  // breadth, promotion). A peer-quote or limit-pool failure leaves the boards.
  const codes = Array.from(new Set(THEMES.flatMap((theme) => theme.constituents.map((constituent) => constituent.code))))
  const peers = THEMES.flatMap((theme) => theme.peers ?? [])
  const [quotes, limitUp, peerQuotes] = await Promise.all([
    fetchConstituentQuotes(codes),
    fetchLimitUpStocksForDisplay(),
    fetchPeerQuotes(peers),
  ])
  return buildThemeBlocks(quotes, limitUp, peerQuotes)
}

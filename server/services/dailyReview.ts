// 每日复盘综述:外围(日经/KOSPI/隔夜美股/恒指)→ 消息面(RSS+龙虎榜)→ 宏观日历 →
// A股三大指数 → 板块轮动,一张卡讲完当日全链路。
//
// 数据区=规则聚合(8 源 allSettled,单源失败该段消失,绝不拖垮整卡;内置规则日历
// 保证卡永不全空)。叙事段=LLM 每天盘后生成一次:当日磁盘存档就是叙事的持久层,
// 盘中刷新只更新数据区、复用已有叙事,避免短 TTL 反复打 LLM。
// 盘中结果只进预览缓存；核实盘后报价时点后才写入 review-<date>.json。
import { createMarketCache, sessionTtl, shanghaiClock } from '../lib/cache'
import { llmComplete, isLLMConfigured } from '../lib/llmComplete'
import { fetchIndexQuotes, type IndexQuote, type IndexSpec } from './emQuotes'
import { fetchUSData } from './us'
import { fetchHKData } from './hk'
import { fetchNewsFeed } from './news'
import { fetchDragonTiger } from './moneyflow'
import { fetchAShareDataForCalculation } from './ashare'
import type { DataComponentQuality } from '../market-data/dataQuality'
import { captureMetadata, captureTime, inSettlementWindow, type MarketCapture } from './settlementClock'
import { SETTLEMENT_ARCHIVE_START_MINUTES } from './settlementArchiveRetry'
import { classifyCapture } from './settlementQuality'
import { MARKET_ARCHIVE_ROOT as SCREENER_DIR, acceptMarketSeed, latestMarketArchive, readMarketArchive, writeMarketArchive } from './marketArchiveStore'
import { fetchMarketStructure } from './marketStructure'
import { getStrategy } from '../strategy/loader'
import {
  fetchMacroCalendar,
  builtinCalendar,
  isImportant,
  todayShanghai,
  type MacroEvent,
  type MacroCalendarResult,
} from './macroCalendar'
import { buildReviewFacts, extractTone, REVIEW_SYSTEM_PROMPT } from './dailyReviewPrompt'

const CLOSED_TTL = 12 * 3_600_000 // 盘后长 TTL,同 structure
const NEWS_MAX = 6
const DRAGON_TOP = 3 // 龙虎榜净买/净卖各取前 N

// 日韩指数:东财全球指数 secid(与 us.ts 的 100.DJIA 同风格,已实测 f14 名称正确)。
const ASIA_INDICES: IndexSpec[] = [
  { secid: '100.N225', code: 'N225' },
  { secid: '100.KS11', code: 'KS11' },
]

export interface ReviewQuote {
  dataAsOf?: string | null
  quoteTime?: string | null
  code: string
  name: string
  price: number
  changePct: number
}

export interface ReviewNewsItem {
  title: string
  summary: string
  source: string
  link: string
}

export interface ReviewDragonRow {
  code: string
  name: string
  changePct: number
  netAmt: number // 净买入(元),负=净卖
  reason: string
}

export interface ReviewBoardChip {
  name: string
  shortChg: number
  todayChg: number
}

export interface ReviewNarrative {
  tone: string // 一句话定调(折叠态展示)
  markdown: string // 完整叙事
  generatedAt: string
}

export interface DailyReviewData extends MarketCapture {
  asof: string
  marketDataAsOf?: string | null
  generatedAt: string
  overnight: ReviewQuote[] // 隔夜美股三大
  asia: ReviewQuote[] // 日经/KOSPI/恒指
  news: ReviewNewsItem[]
  dragonTigerObservedAt?: string | null
  dragonTiger: ReviewDragonRow[] // 净买前3 + 净卖前3
  calendar: MacroEvent[] // 未来一周,已按重要度过滤
  calendarSource: MacroCalendarResult['source']
  ashare: {
    indices: ReviewQuote[] // 上证/深成/创业板
    totalTurnover: number | null // 元
    limitUp: number | null
    limitDown: number | null
    advance: number | null
    decline: number | null
  } | null
  structure: {
    hsCount: number
    lsCount: number
    hwCount: number
    lwCount: number
    shortUpPct: number
    topHs: ReviewBoardChip[]
    topLs: ReviewBoardChip[]
  } | null
  narrative: ReviewNarrative | null // LLM 未配置/失败/盘中未生成 → null
  /** 反攻日区块(连跌后放量大阳→先锋涨停时间轴+抗跌领涨+券商佐证);可选:旧存档无此字段,
   *  取数失败=null(该段消失整卡照常),非反攻日 detected:false(前端不渲染但落盘留档)。 */
  reboundDay?: unknown | null
  fromCache?: boolean // 本次响应来自磁盘存档兜底(仅内存标记)
}

/**
 * 叙事生成门控:仅交易日(周一~五)盘后 15:10 起(给收盘数据定盘留 10 分钟缓冲)。
 * 盘中不打 LLM(盘中刷新只更新数据区);周末不生成——数据仍是上一交易日的,
 * 若给周六/周日的 asof 配新叙事既冗余又错标日期,改为借用最近存档的叙事。
 * 该纯函数只判断星期和分钟，实际生成另需交易日历与收盘行情验收。
 */
export function shouldGenerateNarrative(day: number, minutes: number): boolean {
  if (day === 0 || day === 6) return false
  return minutes >= SETTLEMENT_ARCHIVE_START_MINUTES
}

/**
 * 数据区是否有实际内容。8 源大面积挂掉(如东财限流+全局 /api/refresh 清缓存)时
 * 聚合出的"空壳"不允许落盘/进缓存——compute 抛错,交给 createCache 的
 * serve-stale + 磁盘 fallback,防止覆盖当天已有的完整存档(对齐 marketStructure
 * 模板"主源失败即 throw"的语义;builtin 日历永远有值,故不计入)。
 */
export function hasReviewContent(d: DailyReviewData): boolean {
  return (
    d.overnight.length > 0 ||
    d.asia.length > 0 ||
    d.news.length > 0 ||
    d.dragonTiger.length > 0 ||
    (d.ashare !== null && (d.ashare.indices.length > 0 || (d.ashare.totalTurnover != null && d.ashare.totalTurnover > 0))) ||
    (d.structure !== null && d.structure.hsCount + d.structure.lsCount + d.structure.hwCount + d.structure.lwCount > 0)
  )
}

const toQuote = (q: IndexQuote): ReviewQuote => ({
  code: q.code,
  name: q.name,
  price: q.price,
  changePct: q.changePct,
})

async function computeDailyReview(): Promise<DailyReviewData> {
  const startedAt = Date.now()
  const asof = todayShanghai()
  const [us, asiaQ, hk, news, lhb, cal, ashare, structure, rebound] = await Promise.allSettled([
    fetchUSData(),
    fetchIndexQuotes(ASIA_INDICES),
    fetchHKData(),
    fetchNewsFeed(),
    fetchDragonTiger(undefined, 1),
    fetchMacroCalendar(),
    fetchAShareDataForCalculation(),
    fetchMarketStructure(),
    Promise.resolve(getStrategy()?.panels?.fetchReboundSection?.() ?? null),
  ])
  const val = <T,>(r: PromiseSettledResult<T>): T | null => (r.status === 'fulfilled' ? r.value : null)

  const hsi = val(hk)?.indices.find((q) => q.code === 'HSI')
  const asia = [...(val(asiaQ) ?? []), ...(hsi ? [hsi] : [])].map(toQuote)

  // news.ts 未配置 RSS 时返回 source='system' 的占位条目,不算真实消息
  const newsItems: ReviewNewsItem[] = (val(news) ?? [])
    .filter((n) => n.source !== 'system')
    .slice(0, NEWS_MAX)
    .map((n) => ({ title: n.title, summary: n.summary.slice(0, 200), source: n.source, link: n.link }))

  // 龙虎榜通常在 16:30 后才逐步发布。只接受 tradeDate 与复盘日期一致的规范化单日榜，
  // 绝不把上一交易日榜单错标进今天的复盘。
  const lhbData = val(lhb)
  // Provisional, legacy and failed-to-persist boards remain visible intraday
  // but cannot be presented as known facts in a settled narrative.
  const lhbMs = captureTime(lhbData?.observedAt)
  const verifiedLhb = lhbData?.tradeDate === asof && lhbData.window === 1 &&
    lhbData.windowDates.length === 1 && lhbData.windowDates[0] === asof &&
    lhbData.source !== 'exchange' && !lhbData.archiveError && lhbData.quality === 'verified' &&
    lhbData.status === 'complete' && lhbMs >= Date.parse(asof + 'T15:00:00+08:00') &&
    lhbMs <= Date.now() && todayShanghai(lhbMs) === asof
  const dt = lhbData?.tradeDate === asof && (!inSettlementWindow(startedAt) || verifiedLhb)
    ? [...lhbData.buy, ...lhbData.sell] : []
  const buys = dt
    .filter((x) => x.netAmt > 0)
    .sort((a, b) => b.netAmt - a.netAmt)
    .slice(0, DRAGON_TOP)
  const sells = dt
    .filter((x) => x.netAmt <= 0)
    .sort((a, b) => a.netAmt - b.netAmt)
    .slice(0, DRAGON_TOP)
  const dragonTiger: ReviewDragonRow[] = [...buys, ...sells].map((x) => ({
    code: x.code,
    name: x.name,
    changePct: x.changePct,
    netAmt: x.netAmt,
    reason: x.reason,
  }))

  // 日历兜底的兜底:连 fetchMacroCalendar 都挂了(理论不该发生)也直接用规则日历
  const calData = val(cal) ?? { asof, events: builtinCalendar(asof, 7).filter(isImportant), source: 'builtin' as const }

  const ash = val(ashare)
  // Validate each optional observation before discarding its diagnostics. In
  // particular a settled index cannot vouch for a cached intraday limit pool.
  const settlement = inSettlementWindow(startedAt)
  const earliest = Date.parse(asof + (settlement ? 'T15:00:00+08:00' : 'T00:00:00+08:00'))
  const now = Date.now()
  const fact = (value: number | null, q?: DataComponentQuality): number | null => {
    if (value == null || !Number.isFinite(value) || value < 0 || !q || q.stale || q.asOf !== asof) return null
    if (q.status !== 'full' && !(q.status === 'empty' && value === 0) && !(q.status === 'degraded' && !settlement)) return null
    const receivedAt = captureTime(q.receivedAt)
    return receivedAt >= earliest && receivedAt <= now ? value : null
  }
  const ashareSec: DailyReviewData['ashare'] = ash
    ? {
        indices: ash.indices.map((q) => ({ ...toQuote(q), dataAsOf: q.dataAsOf, quoteTime: q.quoteTime })),
        totalTurnover: fact(ash.totalTurnover, ash.quality.totalTurnover),
        limitUp: fact(ash.limitUpCount, ash.quality.limitUp),
        limitDown: fact(ash.limitDownCount, ash.quality.limitDown),
        advance: fact(ash.advance, ash.quality.breadth),
        decline: fact(ash.decline, ash.quality.breadth),
      }
    : null

  const received = ash?.quality.indices
  const source = received?.status === 'full' && !received.stale && received.asOf === asof ? received.source : 'unverified'
  const related = val(structure)
  const st = related?.asof === asof && (!inSettlementWindow(startedAt) || related.archiveStage === 'settled')
    ? related : null
  const chip = (b: { name: string; shortChg: number; todayChg: number }): ReviewBoardChip => ({
    name: b.name,
    shortChg: b.shortChg,
    todayChg: b.todayChg,
  })
  const structureSec: DailyReviewData['structure'] = st
    ? {
        hsCount: st.hsCount,
        lsCount: st.lsCount,
        hwCount: st.hwCount,
        lwCount: st.lwCount,
        shortUpPct: st.shortUpPct,
        topHs: st.topHs.map(chip),
        topLs: st.topLs.map(chip),
      }
    : null

  const data: DailyReviewData = {
    asof,
    ...captureMetadata(startedAt, source, received?.receivedAt ?? null),
    marketDataAsOf: ash?.indices.length && ash.indices.every((index) => index.dataAsOf === ash.indices[0].dataAsOf)
      ? ash.indices[0].dataAsOf ?? null : null,
    generatedAt: new Date().toISOString(),
    overnight: (val(us)?.indices ?? []).map(toQuote),
    asia,
    news: newsItems,
    dragonTiger,
    dragonTigerObservedAt: verifiedLhb ? lhbData.observedAt : null,
    calendar: calData.events,
    calendarSource: calData.source,
    ashare: ashareSec,
    structure: structureSec,
    narrative: null,
    reboundDay: val(rebound),
  }

  // 空壳保护:上游大面积失败时不落盘不进缓存,抛给 createCache 走 serve-stale/磁盘兜底。
  if (!hasReviewContent(data)) {
    throw new Error('[DailyReview] 所有数据源均无内容,保留既有缓存/存档')
  }

  // LLM 叙事:每个交易日一次。当日磁盘存档就是叙事的持久层——已有则复用(零 LLM 调用);
  // 没有且处于盘后窗口才生成;失败 null 优雅降级(fetchDailyReview 的惰性补生成会限流重试)。
  // 周末:非交易日不打 LLM,直接借用最近存档(通常是周五)的叙事。
  const { day, minutes } = shanghaiClock()
  const isWeekend = day === 0 || day === 6
  const core = classifyCapture(data, 'review')
  const prior = readMarketArchive(SCREENER_DIR, 'review', asof, isRenderableReview)
  let narrative = prior?.archiveStage === 'settled' ? prior.narrative ?? null : null
  if (narrative === null && isWeekend) {
    narrative = loadLatestReviewDisk()?.narrative ?? null
  }
  if (core.archiveStage === 'settled' && narrative === null && isLLMConfigured() && shouldGenerateNarrative(day, minutes)) {
    lastNarrativeAttempt = Date.now()
    const done = await llmComplete(buildReviewFacts(data), {
      system: REVIEW_SYSTEM_PROMPT,
      // Gemini 2.5 的思考 token 计入 max_tokens 预算:800 时可见输出在定调句即被截断
      // (2026-07-13 实证:800→47字残句,2048→345字完整),超时同步放宽给思考留时间。
      maxTokens: 2048,
      temperature: 0.3,
      timeoutMs: 60_000,
      llmId: 'gemini',
    })
    if (done) {
      narrative = { tone: extractTone(done.text), markdown: done.text.trim(), generatedAt: new Date().toISOString() }
      console.log(`[DailyReview] 叙事生成完成(${done.totalTokens ?? '?'} tokens)`)
    } else {
      console.warn('[DailyReview] 叙事生成失败(非致命),本次仅数据区')
    }
  }
  // Recheck after the asynchronous narrative: a late job must not slip past the deadline.
  const result = classifyCapture({ ...data, narrative, generatedAt: new Date().toISOString() }, 'review')
  if (result.archiveStage === 'settled') {
    try {
      if (!writeMarketArchive(SCREENER_DIR, 'review', result)) {
        console.warn('[DailyReview] 拒绝覆盖更新或更完整的归档:', asof)
      }
    } catch (err) {
      console.warn('[DailyReview] 存档失败(非致命):', err)
    }
  }
  return result
}

export function isReviewResult(v: unknown): v is DailyReviewData {
  if (typeof v !== 'object' || v === null) return false
  const r = v as Record<string, unknown>
  return typeof r.asof === 'string' && Array.isArray(r.overnight) && Array.isArray(r.calendar)
}

function isRenderableReview(value: unknown): value is DailyReviewData {
  return isReviewResult(value) && [value.news, value.asia, value.dragonTiger].every(Array.isArray)
}

function loadLatestReviewDisk(): DailyReviewData | null {
  const raw = latestMarketArchive(SCREENER_DIR, 'review', isRenderableReview)
  return raw ? { ...raw, fromCache: true } : null
}

const reviewCache = createMarketCache<DailyReviewData>({
  name: 'DailyReview',
  ttl: sessionTtl(120_000, CLOSED_TTL),
  fetcher: computeDailyReview,
  fallback: loadLatestReviewDisk,
  acceptSeed: acceptMarketSeed,
})

// 叙事惰性补生成的限流:LLM 持续失败(如 key 失效)时最多每 30 分钟重试一次,
// 避免盘后每个 GET 都触发一次全量重算+失败的 LLM 调用。
const NARRATIVE_RETRY_MS = 30 * 60_000
let lastNarrativeAttempt = 0

// 交易阶段切换由 createMarketCache 负责，LLM 只补已验收的当日复盘。
export async function fetchDailyReview(): Promise<DailyReviewData> {
  const result = await reviewCache.get()
  if (result.archiveStage !== 'settled' || result.asof !== todayShanghai() || !inSettlementWindow() ||
      result.narrative !== null || !isLLMConfigured()) return result
  const { day, minutes } = shanghaiClock()
  if (!shouldGenerateNarrative(day, minutes)) return result
  if (Date.now() - lastNarrativeAttempt < NARRATIVE_RETRY_MS) return result
  lastNarrativeAttempt = Date.now()
  reviewCache.clear()
  return reviewCache.get()
}

export function clearDailyReviewCache(): void {
  reviewCache.clear()
}

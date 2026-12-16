// 每日市场结构快照:板块集中度(2×2象限计数+短窗宽度)+ 涨跌停/赚钱效应,
// 固化"K型分化/抱团"分析为可复用的每日数据(而非每次临时口头问)。
//
// 触发=按需(GET /api/screener/market-structure),复用 createCache + 盘后长 TTL,
// 验收盘后计算后才写入 docs/screener/structure-<today>.json。
import { createMarketCache, sessionTtl } from '../lib/cache'
import { captureMetadata, type MarketCapture } from './settlementClock'
import { classifyCapture } from './settlementQuality'
import { MARKET_ARCHIVE_ROOT as SCREENER_DIR, acceptMarketSeed, latestMarketArchive, writeMarketArchive } from './marketArchiveStore'
import { fetchSentiment, type SentimentData } from './kaipanla'
import { fetchRotation, type RotationBoard } from './rotation'

const CLOSED_TTL = 12 * 3_600_000 // 盘后长 TTL,同 screener/forward,避免盘后反复打接口
const TOP_N = 5 // Top HS/LS 板块展示上限

export interface MarketStructureBoard {
  code: string
  name: string
  longChg: number
  shortChg: number
  todayChg: number
  longExcess?: number
  shortExcess?: number
}

export interface MarketStructureSummary extends MarketCapture {
  volumeProgress?: number
  volumeAdjusted?: boolean
  asof: string
  dataAsOf?: string
  qualityPassed?: boolean
  generatedAt: string
  limitUp: number | null // 涨停家数
  limitDown: number | null // 跌停家数
  advanceCount: number | null // 上涨家数
  declineCount: number | null // 下跌家数
  breakRate: number | null // 破板率%
  sentimentStatus: SentimentData['status']
  boardTotal: number // 参与轮动统计的板块总数
  hsCount: number // 强势延续(抱团/龙头)
  lsCount: number // 底部反转
  hwCount: number // 高位回调
  lwCount: number // 持续走弱
  shortUpPct: number // 近短窗上涨板块占比%(市场宽度)
  topHs: MarketStructureBoard[] // 抱团龙头板块(按短窗涨幅降序)
  topLs: MarketStructureBoard[] // 底部反转候选板块(按短窗涨幅降序)
  fromCache?: boolean // 本次响应来自磁盘存档兜底(仅内存标记,不落盘)
}

async function computeMarketStructure(): Promise<MarketStructureSummary> {
  const startedAt = Date.now()
  const [sentiment, rotation] = await Promise.all([
    fetchSentiment().catch(() => null),
    fetchRotation('industry', 60, 5),
  ])
  // 板块象限是本卡主源:东财限流时 120 板块可能全部取不到日线(rows=0),此时的
  // "全 0 象限"是故障不是事实,绝不能落盘覆盖当日好档——throw 交给 createCache
  // 走 serve-stale/磁盘兜底(对齐 dailyReview hasReviewContent 的空壳保护语义)。
  if (rotation.summary.total === 0 || rotation.quality.degraded) {
    throw new Error('[MarketStructure] rotation 官方日线覆盖不足,不以重构小样本代表市场宽度')
  }
  // Sentiment and board structure must describe the same settled session. A
  // missing/other-date sentiment payload is retained as unavailable rather
  // than mixed into a dated structure snapshot.
  const sentimentDate = sentiment?.date?.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3')
  const datedSentiment = sentiment && sentimentDate === rotation.asof ? sentiment : null
  const byQuad = (q: RotationBoard['quadrant']) => rotation.boards.filter((b) => b.quadrant === q)
  const topBy = (boards: RotationBoard[]): MarketStructureBoard[] =>
    [...boards]
      .sort((a, b) => b.shortExcess - a.shortExcess)
      .slice(0, TOP_N)
      .map((b) => ({
        code: b.code, name: b.name, longChg: b.longChg, shortChg: b.shortChg, todayChg: b.todayChg,
        longExcess: b.longExcess, shortExcess: b.shortExcess,
      }))

  const result: MarketStructureSummary = {
    // Rotation carries the actual last settled bar date.  Do not substitute
    // the wall-clock date when upstream data is still on the prior session.
    asof: rotation.asof,
    ...captureMetadata(startedAt, rotation.provider, rotation.observedAt ?? null),
    volumeProgress: rotation.volumeProgress,
    volumeAdjusted: rotation.volumeAdjusted,
    dataAsOf: rotation.asof,
    qualityPassed: !rotation.quality.degraded,
    generatedAt: new Date().toISOString(),
    limitUp: datedSentiment?.limitUp ?? null,
    limitDown: datedSentiment?.limitDown ?? null,
    advanceCount: datedSentiment?.riseCount ?? null,
    declineCount: datedSentiment?.fallCount ?? null,
    breakRate: datedSentiment?.breakRate ?? null,
    sentimentStatus: datedSentiment?.status ?? 'unavailable',
    boardTotal: rotation.summary.total,
    hsCount: rotation.summary.hs,
    lsCount: rotation.summary.ls,
    hwCount: rotation.summary.hw,
    lwCount: rotation.summary.lw,
    shortUpPct: rotation.summary.shortUpPct,
    topHs: topBy(byQuad('hs')),
    topLs: topBy(byQuad('ls')),
  }
  const snapshot = classifyCapture(result, 'structure')
  if (snapshot.archiveStage === 'settled') {
    try {
      writeMarketArchive(SCREENER_DIR, 'structure', snapshot)
    } catch (err) {
      console.warn('[MarketStructure] 存档失败(非致命):', err)
    }
  }
  return snapshot
}

function isStructureResult(v: unknown): v is MarketStructureSummary {
  if (typeof v !== 'object' || v === null) return false
  const r = v as Record<string, unknown>
  return typeof r.asof === 'string' && typeof r.boardTotal === 'number' && r.boardTotal > 0 && Array.isArray(r.topHs) && Array.isArray(r.topLs)
}

/** 读最新 structure-YYYY-MM-DD.json(冷启动种子 + 抓取失败兜底)。 */
function loadLatestStructureDisk(): MarketStructureSummary | null {
  const raw = latestMarketArchive(SCREENER_DIR, 'structure', isStructureResult)
  return raw ? { ...raw, fromCache: true } : null
}

const structureCache = createMarketCache<MarketStructureSummary>({
  acceptSeed: acceptMarketSeed,
  name: 'MarketStructure',
  ttl: sessionTtl(120_000, CLOSED_TTL),
  fetcher: computeMarketStructure,
  fallback: loadLatestStructureDisk,
})

export function fetchMarketStructure(): Promise<MarketStructureSummary> {
  return structureCache.get()
}

export function clearMarketStructureCache(): void {
  structureCache.clear()
}

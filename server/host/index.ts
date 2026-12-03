// 公开侧的 host 入口 —— 私有包 `wax-wane-strategy` **唯一允许** import 的路径。
//
// 规则：私有包只准 `import ... from 'wax-wane/host'`，
// **不得 deep-import 公开侧的其他路径**（`wax-wane/server/services/xxx`）。
// 否则边界会重新长回去，拆分白做。
//
// 所以这里刻意保持窄：只导出私有包确实需要的稳定 API。
// 要新增导出时，先问一句「这是不是把公开侧内部结构泄露给私有包了」。

// ── 通用 TA 原语 ─────────────────────────────────────────────────────
export { atr, clamp01, mean, pivotLevels, r2, smaAt } from '../services/taMath'
export type { Bar, Pivots } from '../services/taMath'

// ── 市场配置（公开侧从 SCREENER 拆出的那部分）────────────────────────
export {
  CHINEXT_INDEX_SECID,
  CLIST_FS,
  HOLDINGS,
  HOLDERNUM,
  LIFTBAN,
  LIQUIDITY_MIN,
  MARKET_INDEX_SECID,
  MCAP_MIN,
  ORG_SURVEY_BOARD,
  RELSTR,
  STAR50_INDEX_SECID,
} from '../config/market'
export type { HoldingsConfig } from '../config/market'

// ── 选股数据层兜底（盘后全市场行情采集，纯数据层不含战法阈值）────────
export {
  CLOSE_QUOTE_COVERAGE_FLOOR,
  CLOSE_UNIVERSE_COVERAGE_FLOOR,
  collectCloseUniverseViaTencent,
  collectCloseUniverseWithFallback,
  fetchTencentFullMarketRank,
} from '../services/screenerCloseFallback'
export type {
  CloseUniverseCollection,
  CloseUniverseFallbackDeps,
  PrimaryCloseClistResult,
  TencentRankCollection,
  TencentRankItem,
} from '../services/screenerCloseFallback'
export { fetchTencentBatchQuotesDetailed } from '../services/screenerLiveQuotes'
export type { BatchQuoteResult } from '../services/screenerLiveQuotes'
export type { ScreenerSourceFallback } from '../services/screenerDataContract'
export { fetchOfficialCloseDailyKline, fetchPairedDailyKlines } from '../services/ashare'
export type { KlineFetchResult } from '../services/ashare'
export { assessOfficialCloseDailyBars, sessionCloseMs } from '../market-data/officialCloseBars'
export type { OfficialCloseAssessment, OfficialCloseObservation } from '../market-data/officialCloseBars'
export { buildProvisionalIntradayBar } from '../market-data/provisionalIntradayBar'
export type { ProvisionalIntradayBar } from '../market-data/provisionalIntradayBar'
export { loadPointInTimeUniverse } from '../services/screenerUniverseStore'
export { selectInvestableRows } from '../market-rules/pointInTimeUniverse'
export type { InvestableUniverse, InvestableMember } from '../market-rules/pointInTimeUniverse'
export {
  changePctReachesUpperLimit,
  gapNearUpperLimit,
  isOneWordLimitUpQuote,
  rawLimitFacts,
  securityObservedOnDate,
} from '../market-rules/limitTags'
export { countsAsBuyOpportunity, isMonitorGroup, netRoundTripPnl, simulateNextSessionFill } from '../market-rules/executionFills'
export type { NextSessionFill, NextSessionFillInput } from '../market-rules/executionFills'
export { dedupeBuyOpportunities } from '../market-rules/opportunityDedupe'
export { tradingCostsForDate, transactionCostCny } from '../market-rules/tradingCosts'

// ── 契约类型 ─────────────────────────────────────────────────────────
export { STRATEGY_CONTRACT_VERSION } from '../strategy/contract'
export type {
  CollectContext,
  SchedulerContext,
  StrategyEnricher,
  StrategyHooks,
  StrategyModule,
  StrategyRoutes,
  StrategyTechnicalAnalysis,
  StrategyTools,
} from '../strategy/contract'

// Market data routes: cache refresh + A-share/HK/US/hotlist quotes.
import { Router } from 'express'
import { fetchAShareData, clearAShareCache, fetchHighs, clearHighsCache } from '../services/ashare'
import { fetchHKData, clearHKCache, fetchHKStockQuotes } from '../services/hk'
import { fetchUSData, clearUSCache, fetchUSStockQuotes } from '../services/us'
import { fetchHotList, clearHotListCache } from '../services/hotlist'
import { fetchSentiment, clearSentimentCache } from '../services/kaipanla'
import { clearMacroCache } from '../services/macro'
import { clearThemesCache } from '../services/themes'
import { clearScreenerCache } from '../services/screener'
import { clearScreenerForwardCache } from '../services/screenerForward'
import { clearMarketStructureCache } from '../services/marketStructure'
import { clearDailyReviewCache } from '../services/dailyReview'
import { clearReboundCache } from '../services/reboundReview'
import { clearFundResonanceBoardCache } from '../services/fundResonanceBoard'
import { clearOrgSurveyBoardCache } from '../services/orgSurveyBoard'
import { clearRotationCache } from '../services/rotation'
import { clearRotationTempoCache } from '../services/rotationTempo'
import { fetchDragonTiger, fetchTradingDates, clearMoneyFlowCache } from '../services/moneyflow'
import { getSeatFeedback, getSeatFeedbackSummary, getSeatRankings } from '../services/seatRankings'
import { clearNewsFlashCache } from '../services/newsFlash'
import { clearResearchCache } from '../services/research'
import { resetFeishuCooldown } from '../services/feishuSync'
import { clearHoldingsTACache } from '../services/holdingsTA'

const router = Router()

// Clear market data caches (for refresh button).
// Pass ?market=ashare|hk|us|hotlist|macro to clear just one market so
// refreshing a single banner doesn't cold-start every upstream fetcher.
const cacheClearers: Record<string, () => void> = {
  ashare: clearAShareCache,
  highs: clearHighsCache,
  hk: clearHKCache,
  us: clearUSCache,
  hotlist: clearHotListCache,
  sentiment: clearSentimentCache,
  macro: clearMacroCache,
  themes: clearThemesCache,
  moneyflow: clearMoneyFlowCache,
  screener: clearScreenerCache,
  'screener-forward': clearScreenerForwardCache,
  'market-structure': clearMarketStructureCache,
  // 复盘卡刷新连带反攻日区块(reboundDay 是 daily-review 的子区块,无独立刷新入口)
  'daily-review': () => {
    clearDailyReviewCache()
    clearReboundCache()
  },
  'fund-resonance-board': clearFundResonanceBoardCache,
  'org-survey-board': clearOrgSurveyBoardCache,
  // rotation 清缓存连带节奏表:barsCache 被清后 tempo 不连清会短暂错拍(仿 daily-review 连带先例)
  rotation: () => {
    clearRotationCache()
    clearRotationTempoCache()
  },
  'rotation-tempo': clearRotationTempoCache,
  'intel-flash': clearNewsFlashCache,
  // 研报刷新按钮兼作飞书强制同步入口:清冷却后紧跟的 GET 立即重拉群消息
  'intel-research': () => {
    clearResearchCache()
    resetFeishuCooldown()
  },
  'holdings-ta': clearHoldingsTACache,
}

// 无参 = 行情页顶栏「刷新」按钮:只清 5 张行情横幅对应的轻量缓存。选股/实盘战绩/
// 每日复盘/轮动等重扫描(数百次上游取数、盘后 LLM 叙事)各自有显式 rescan 按钮,
// 全局刷新不连坐,防一键击穿限流。
const BANNER_MARKETS = ['ashare', 'hk', 'us', 'hotlist', 'sentiment', 'macro'] as const

router.post('/api/refresh', (req, res) => {
  const market = req.query.market as string | undefined
  if (market === undefined) {
    for (const key of BANNER_MARKETS) cacheClearers[key]()
  } else if (cacheClearers[market]) {
    cacheClearers[market]()
  } else {
    // 未知名字多半是拼写错误——报 400 而不是静默清空全部缓存。
    res.status(400).json({ error: `unknown market "${market}"` })
    return
  }
  res.json({ ok: true })
})

// A-share market data
router.get('/api/ashare', async (_req, res) => {
  try {
    const data = await fetchAShareData()
    res.json(data)
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error'
    res.status(500).json({ error: message })
  }
})

// Hong Kong market data
router.get('/api/hk', async (_req, res) => {
  try {
    const data = await fetchHKData()
    res.json(data)
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error'
    res.status(500).json({ error: message })
  }
})

// HK individual stock quotes
router.get('/api/hk/quote', async (req, res) => {
  const codes = (req.query.codes as string)?.split(',').filter(Boolean) ?? []
  if (codes.length === 0) {
    res.json({ quotes: [] })
    return
  }
  try {
    const quotes = await fetchHKStockQuotes(codes)
    res.json({ quotes })
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error'
    res.status(500).json({ error: message })
  }
})

// US market data
router.get('/api/us', async (_req, res) => {
  try {
    const data = await fetchUSData()
    res.json(data)
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error'
    res.status(500).json({ error: message })
  }
})

// US individual stock quotes
router.get('/api/us/quote', async (req, res) => {
  const codes = (req.query.codes as string)?.split(',').filter(Boolean) ?? []
  if (codes.length === 0) {
    res.json({ quotes: [] })
    return
  }
  try {
    const quotes = await fetchUSStockQuotes(codes)
    res.json({ quotes })
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error'
    res.status(500).json({ error: message })
  }
})

// Hot stock rankings
router.get('/api/hotlist', async (_req, res) => {
  try {
    const data = await fetchHotList()
    res.json(data)
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error'
    res.status(500).json({ error: message })
  }
})

// 龙虎榜：净买入/卖出个股 + 主要营业部 + 概念标签。
//   ?date=YYYY-MM-DD 可选（缺省=最近交易日）；?window=1|3|5（当日/3日/5日，缺省 1）。
router.get('/api/moneyflow', async (req, res) => {
  const date = (req.query.date as string | undefined)?.trim() || undefined
  const window = Number(req.query.window) || 1
  try {
    const data = await fetchDragonTiger(date, window)
    res.json(data)
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error'
    res.status(500).json({ error: message })
  }
})

// 最近交易日列表（供前端日历屏蔽非交易日）。
router.get('/api/moneyflow/dates', async (_req, res) => {
  try {
    const dates = await fetchTradingDates()
    res.json({ dates })
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error'
    res.status(500).json({ error: message })
  }
})

function validSeatDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const time = Date.parse(`${value}T00:00:00Z`)
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value
}

router.get('/api/moneyflow/seat-rankings', async (req, res) => {
  const { date, window = '60', universe = 'relay', seat, summary } = req.query
  if ((date !== undefined && !validSeatDate(date)) || (window !== '20' && window !== '60' && window !== '120')
    || (universe !== 'all' && universe !== 'first' && universe !== 'relay')
    || (seat !== undefined && (typeof seat !== 'string' || seat.length > 150))
    || (summary !== undefined && (summary !== '1' || !seat))) {
    res.status(400).json({ error: '无效的席位排行参数' })
    return
  }
  try {
    const days = window === '20' ? 20 : window === '60' ? 60 : 120
    res.json(summary === '1' && seat
      ? await getSeatFeedbackSummary(days, universe, seat, date)
      : await getSeatRankings(days, universe, date, seat))
  } catch (error) {
    res.status(503).json({ error: error instanceof Error ? error.message : '席位排行不可用' })
  }
})

router.get('/api/moneyflow/seat-feedback', async (req, res) => {
  const { date, code } = req.query
  if (!validSeatDate(date) || typeof code !== 'string' || !/^\d{6}$/.test(code)) {
    res.status(400).json({ error: '无效的席位事件日期或股票代码' })
    return
  }
  try {
    res.json(await getSeatFeedback(date, code))
  } catch (error) {
    res.status(503).json({ error: error instanceof Error ? error.message : '反馈不可用' })
  }
})

// Prior-high / 52-week-high analysis (expensive kline scan — separate endpoint)
router.get('/api/highs', async (_req, res) => {
  try {
    const data = await fetchHighs()
    res.json(data)
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error'
    res.status(500).json({ error: message })
  }
})

// Market sentiment thermometer (开盘啦)
router.get('/api/sentiment', async (_req, res) => {
  try {
    const data = await fetchSentiment()
    res.json(data)
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error'
    res.status(500).json({ error: message })
  }
})

export default router

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMarketCache, isArchiveWindow } from '../lib/cache'
import { setTradingCalendarForTests } from './tradingCalendar'
import { clearDailyReviewCache, fetchDailyReview, isReviewResult } from './dailyReview'
import { clearMarketStructureCache, fetchMarketStructure } from './marketStructure'
import { clearRotationTempoCache, fetchRotationTempo, readRotationTempoArchive } from './rotationTempo'
import { clearRotationCache, getBoardBars } from './rotation'
import { latestMarketArchive, readMarketArchive, writeMarketArchive } from './marketArchiveStore'
import { validSettlementArchive } from './settlementQuality'
import { runSettledArchivePipeline, type SettlementArchiveDeps } from './settlementArchive'
import { resetMarketCenterStore } from '../market-data/collection/store'
import { resetMarketCenterHealthStore } from '../market-data/collection/healthStore'
import { createComponentQuality } from '../market-data/dataQuality'
import { emptyAShareWaiting } from '../market-data/collection/reader'
import { publishAShareSnapshot } from '../market-data/collection/publisher'
import { resetMarketCenterModeCache } from '../market-data/collection/mode'

const mocks = vi.hoisted(() => ({
  root: '', collect: vi.fn(), quotes: vi.fn(), bars: vi.fn(), sectors: vi.fn(), llm: vi.fn(), configured: vi.fn(() => false), lhb: vi.fn(),
}))
// Actual service aggregation, cache boundaries, file readers and writers. Only
// the external data/LLM edges and archive directory are replaced.
vi.mock('./marketArchiveStore', async (original) => ({
  ...await original<typeof import('./marketArchiveStore')>(),
  get MARKET_ARCHIVE_ROOT() { return mocks.root },
}))
vi.mock('../lib/emFetch', () => ({ emFetch: async () => { throw new Error('network forbidden') } }))
vi.mock('./ashare', () => ({
  fetchAShareDataForCalculation: mocks.quotes, fetchIndexKline: mocks.bars, collectAShareDataFresh: mocks.collect,
}))
vi.mock('./emQuotes', () => ({ fetchIndexQuotes: async () => [] }))
vi.mock('./us', () => ({ fetchUSData: async () => null }))
vi.mock('./hk', () => ({ fetchHKData: async () => null }))
vi.mock('./news', () => ({ fetchNewsFeed: async () => [] }))
vi.mock('./moneyflow', () => ({ fetchDragonTiger: mocks.lhb }))
vi.mock('./macroCalendar', async () => ({
  todayShanghai: (await import('../lib/time')).todayShanghai,
  fetchMacroCalendar: async () => ({ events: [], source: 'builtin' }),
}))
vi.mock('./kaipanla', () => ({ fetchSentiment: async () => null }))
vi.mock('./rotation', async (original) => ({
  ...await original<typeof import('./rotation')>(),
  fetchBoardUniverse: async (category: string) => category === 'industry'
    ? [{ code: 'BK1001', name: '测试行业', todayChg: 1, amount: 1000 }] : [],
  fetchBoardConstituents: async () => [],
}))
vi.mock('./quicktinyRotation', async (original) => ({
  ...await original<typeof import('./quicktinyRotation')>(),
  fetchQuickTinyRotation: mocks.sectors,
}))
vi.mock('./kplThemes', () => ({ isKplThemesEnabled: () => false }))
vi.mock('./fundFlow', () => ({ fetchBoardInflow: async () => new Map() }))
vi.mock('../strategy/loader', () => ({ getStrategy: () => null }))
vi.mock('../lib/llmComplete', () => ({ isLLMConfigured: mocks.configured, llmComplete: mocks.llm }))

const date = '2026-09-07'
const dates = ['2026-08-28', '2026-08-31', '2026-09-01', '2026-09-02', '2026-09-03', '2026-09-04', date]
const at = (time: string) => new Date(date + 'T' + time + '+08:00')
const path = (kind: string) => join(mocks.root, kind + '-' + date + '.json')
const codes = ['000001', '399001', '399006']
function quotes(quoteTime: string | null = '15:00:00') {
  return {
    indices: codes.map((code) => ({ code, name: '样本', dataAsOf: date, quoteTime, price: 100, changePct: 0 })),
    quality: { indices: { source: 'tencent', receivedAt: new Date().toISOString(), status: 'full', asOf: date, stale: false } },
  }
}

async function localAShare() {
  const root = join(mocks.root, 'center')
  vi.stubEnv('MARKET_CENTER_ROOT', root)
  vi.stubEnv('MARKET_CENTER_MODE', 'local')
  resetMarketCenterModeCache()
  resetMarketCenterStore(root)
  resetMarketCenterHealthStore(root)
  return vi.importActual<typeof import('./ashare')>('./ashare')
}

function closeSnapshot() {
  const close = emptyAShareWaiting()
  close.indices = quotes().indices.map(q => ({
    ...q, changeAmt: 0, volume: 1, turnover: 1, high: 100, low: 100, open: 100, prevClose: 100,
  }))
  close.quality.indices = createComponentQuality('indices', {
    source: 'tencent', asOf: date, status: 'full', receivedAt: new Date().toISOString(),
  })
  return close
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(at('10:00:00'))
  setTradingCalendarForTests({ source: 'exchange-fixture', version: 'fixture-v1',
    isKnownDate: () => true, isTradingDay: (d) => dates.includes(d) })
  mocks.root = mkdtempSync(join(tmpdir(), 'market-capture-'))
  mocks.collect.mockReset()
  mocks.llm.mockReset()
  mocks.configured.mockReset()
  mocks.lhb.mockReset().mockResolvedValue(null)
  mocks.quotes.mockReset().mockImplementation(async () => quotes(Date.now() < +at('15:00:00') ? '10:00:00' : '15:00:03'))
  mocks.bars.mockReset().mockImplementation(async () =>
    dates.map((date, i) => ({ date, close: 100 + i, volume: 1000 })))
  mocks.sectors.mockReset().mockImplementation(async () => ({
    meta: { date, sectorCount: 1, volumeProgress: Date.now() < +at('15:00:00') ? 20 : 100 },
    quadrants: { highStrong: [{ name: '行业', todayChange: 1, periodChange: 2, recentChange: 1 }], lowStrong: [], highWeak: [], lowWeak: [] },
  }))
  clearRotationCache()
  clearMarketStructureCache()
  clearDailyReviewCache()
  clearRotationTempoCache()
})
afterEach(() => {
  rmSync(mocks.root, { recursive: true, force: true })
  setTradingCalendarForTests(null)
  vi.unstubAllEnvs()
  resetMarketCenterModeCache()
  vi.useRealTimers()
})

describe('Shanghai preview and formal settlement', () => {
  it('recomputes all three products at 15:10 without cache clears or LLM, preserving same-phase deduplication', async () => {
    const run = () => Promise.all([fetchDailyReview(), fetchMarketStructure(), fetchRotationTempo(), fetchDailyReview()])
    const preview = await run()
    expect(preview.map((item) => item.archiveStage)).toEqual(Array(4).fill('preview'))
    expect(mocks.quotes).toHaveBeenCalledTimes(1)
    expect(mocks.sectors).toHaveBeenCalledTimes(1)
    expect(mocks.bars).toHaveBeenCalledTimes(2)
    expect(readdirSync(mocks.root)).toEqual([])
    vi.setSystemTime(at('15:10:00'))
    const closed = await run()
    expect(closed.map((item) => item.archiveStage)).toEqual(Array(4).fill('settled'))
    expect(mocks.quotes).toHaveBeenCalledTimes(2)
    expect(mocks.sectors).toHaveBeenCalledTimes(2)
    expect(mocks.bars).toHaveBeenCalledTimes(4)
    expect(mocks.llm).not.toHaveBeenCalled()
    for (const kind of ['review', 'structure', 'tempo'] as const) {
      expect(validSettlementArchive(JSON.parse(readFileSync(path(kind), 'utf8')), date, kind)).toBe(true)
    }
    expect(readRotationTempoArchive(date)).toMatchObject({ archiveStage: 'settled', fromArchive: true })
    expect(closed[0].ashare?.indices[0].quoteTime).toBe('15:00:03')
  })

  it.each([false, true])('collects one verified close before local ladder and review (first attempt fails: %s)', async (fails) => {
    const ashare = await localAShare()
    mocks.quotes.mockImplementation(ashare.fetchAShareDataForCalculation)
    vi.setSystemTime(at('15:02:00'))
    publishAShareSnapshot(closeSnapshot(), Date.now())
    vi.setSystemTime(at('15:10:00'))
    expect((await fetchDailyReview()).archiveStage).toBe('preview')
    expect(existsSync(path('review'))).toBe(false)

    let ladder = false
    const review = vi.fn(async () => {
      clearDailyReviewCache()
      return fetchDailyReview()
    })
    const deps: SettlementArchiveDeps = {
      hasScreenerArchive: () => true, hasStructureArchive: () => true, hasTempoArchive: () => true,
      hasForwardArchive: () => true, hasLadderArchive: () => ladder,
      hasReviewArchive: () => existsSync(path('review')),
      fetchMarketStructure, fetchRotationTempo, fetchDailyReview: review,
      fetchLimitLadderAnalysis: async () => {
        const data = await ashare.fetchAShareDataForCalculation()
        expect(data.quality.indices.receivedAt).toBe(new Date().toISOString())
        ladder = true
        return { asof: date } as never
      },
      fetchLimitLadderNextDay: async () => { throw new Error('unexpected next-day request') },
      listLimitLadderArchiveDates: () => [], loadPromotionInputs: () => [],
      buildPromotionReview: () => { throw new Error('unexpected promotion review') },
      writePromotionReview: () => undefined,
      syncDailyJournal: () => ({ written: false, action: 'skipped', reason: 'narrative-unavailable', path: '' }),
    }
    const run = (attemptCount: number) => runSettledArchivePipeline(date, deps, { nowMs: Date.now(), attemptCount })
    if (fails) {
      mocks.collect.mockRejectedValueOnce(new Error('provider offline'))
      const failed = await run(1)
      expect(failed).toMatchObject({ action: 'partial', nextRetryAt: at('15:12:00').toISOString() })
      expect(ladder).toBe(false)
      expect(review).not.toHaveBeenCalled()
      expect(mocks.collect).toHaveBeenCalledTimes(1)
      vi.setSystemTime(at('15:12:00'))
    }

    const observedAt = new Date().toISOString()
    const attempts = fails ? 2 : 1
    mocks.collect.mockImplementationOnce(async () => closeSnapshot())
    expect((await run(attempts)).action).toBe('completed')
    expect(ladder).toBe(true)
    expect(review).toHaveBeenCalledTimes(1)
    expect(mocks.collect).toHaveBeenCalledTimes(attempts)
    const archived = JSON.parse(readFileSync(path('review'), 'utf8'))
    expect(archived).toMatchObject({ archiveStage: 'settled', capture: { observedAt } })
    expect(validSettlementArchive(archived, date, 'review')).toBe(true)

    // A new reader can repair a missing review from disk without another request.
    rmSync(path('review'))
    vi.setSystemTime(at('16:20:00'))
    await localAShare()
    expect((await run(attempts + 1)).action).toBe('completed')
    expect(review).toHaveBeenCalledTimes(2)
    expect(mocks.collect).toHaveBeenCalledTimes(attempts)
    expect(JSON.parse(readFileSync(path('review'), 'utf8')).capture.observedAt).toBe(observedAt)
  })

  it('omits morning fallback values from both the settled review on disk and its actual LLM input', async () => {
    const ashare = await localAShare()
    const quality = (component: string) => createComponentQuality(component, {
      source: 'tencent', asOf: date, status: 'full', receivedAt: new Date().toISOString(),
    })
    const morning = emptyAShareWaiting()
    morning.limitUpCount = 1
    morning.limitUpStocks = [{
      code: '600001', name: '样本', price: 10, changePct: 10, turnoverRate: 1, amount: 1,
      firstTime: '09:35', lastTime: '09:35', openCount: 0, consecutiveDays: 1, industry: '行业',
    }]
    morning.quality.limitUp = quality('limitUp')
    morning.totalTurnover = 2e12
    morning.quality.totalTurnover = quality('totalTurnover')
    morning.quality.volume = quality('volume')
    publishAShareSnapshot(morning, Date.now())

    vi.setSystemTime(at('15:30:00'))
    const close = closeSnapshot()
    close.limitDownCount = 0
    close.limitDownStocks = []
    close.quality.limitDown = quality('limitDown')
    close.advance = 1500
    close.decline = 2500
    close.quality.breadth = quality('breadth')
    publishAShareSnapshot(close, Date.now())
    expect(await ashare.fetchAShareData()).toMatchObject({ limitUpCount: 1, totalTurnover: 2e12 })
    mocks.quotes.mockImplementationOnce(ashare.fetchAShareDataForCalculation)
    mocks.configured.mockReturnValueOnce(true)
    mocks.llm.mockResolvedValueOnce({ text: '模拟复盘' })
    const daily = await fetchDailyReview()
    const verified = { limitUp: null, limitDown: 0, totalTurnover: null, advance: 1500, decline: 2500 }
    expect(daily).toMatchObject({ archiveStage: 'settled', ashare: verified })
    expect(JSON.parse(readFileSync(path('review'), 'utf8')).ashare).toMatchObject(verified)
    const prompt = mocks.llm.mock.lastCall?.[0]
    expect(prompt).toContain('跌停 0')
    expect(prompt).toContain('上涨 1500 / 下跌 2500')
    expect(prompt).not.toMatch(/涨停|两市成交|null|undefined/)
  })

  it('checks individual observations before dropping diagnostics from non-local review inputs', async () => {
    vi.setSystemTime(at('15:30:00'))
    const data = quotes()
    const fresh = data.quality.indices
    mocks.quotes.mockResolvedValueOnce({
      ...data, advance: 1400, decline: 2400, limitUpCount: 77, limitDownCount: 3, totalTurnover: 1e12,
      quality: {
        ...data.quality,
        limitUp: { ...fresh, receivedAt: at('14:59:59').toISOString() },
        limitDown: { ...fresh, stale: true },
        breadth: { ...fresh, asOf: '2026-09-04' },
        totalTurnover: fresh,
      },
    })
    expect(await fetchDailyReview()).toMatchObject({
      archiveStage: 'settled',
      ashare: { limitUp: null, limitDown: null, advance: null, decline: null, totalTurnover: 1e12 },
    })
  })

  it('does not promote an in-flight preview that finishes after a valid close', async () => {
    let complete!: (value: ReturnType<typeof quotes>) => void
    mocks.quotes.mockImplementationOnce(() => new Promise((resolve) => { complete = resolve }))
    const late = fetchDailyReview()
    vi.setSystemTime(at('15:15:00'))
    const settled = await fetchDailyReview()
    const archived = readFileSync(path('review'), 'utf8')
    complete(quotes())
    expect((await late).archiveStage).toBe('preview')
    expect(await fetchDailyReview()).toBe(settled)
    expect(readFileSync(path('review'), 'utf8')).toBe(archived)
  })

  it.each([null, '14:59:59', '15:78:00', '15:21:00'])('keeps an unverified same-day quote time %s as preview', async (time) => {
    vi.setSystemTime(at('15:20:00'))
    const data = quotes()
    data.indices[1].quoteTime = time
    mocks.quotes.mockResolvedValueOnce(data)
    expect((await fetchDailyReview()).archiveStage).toBe('preview')
    expect(existsSync(path('review'))).toBe(false)
  })

  it('omits provisional, partially captured, late and failed-to-persist LHB without blocking the core review', async () => {
    vi.setSystemTime(at('17:00:00'))
    const board = { tradeDate: date, window: 1, windowDates: [date], status: 'complete', quality: 'verified',
      observedAt: at('16:45:00').toISOString(), buy: [{ code: '600001', name: '样本', changePct: 1, netAmt: 1, reason: '样本' }], sell: [] }
    for (const delta of [{ status: 'provisional' }, { archiveError: true }, { quality: 'partial' },
      { source: 'exchange' }, { observedAt: at('17:00:01').toISOString() }]) {
      clearDailyReviewCache()
      vi.setSystemTime(Date.now() + 1)
      mocks.lhb.mockResolvedValueOnce({ ...board, ...delta })
      expect(await fetchDailyReview()).toMatchObject({ archiveStage: 'settled', dragonTiger: [], dragonTigerObservedAt: null })
    }
    vi.setSystemTime(at('17:00:02'))
    clearDailyReviewCache()
    mocks.lhb.mockResolvedValueOnce(board)
    expect(await fetchDailyReview()).toMatchObject({ archiveStage: 'settled', dragonTiger: board.buy, dragonTigerObservedAt: board.observedAt })
  })

  it('rejects holiday, missing exchange coverage, and a simulated backfill clock', async () => {
    vi.setSystemTime(at('15:20:00'))
    setTradingCalendarForTests({ source: 'holiday', isKnownDate: () => true, isTradingDay: () => false })
    expect(isArchiveWindow()).toBe(false)
    expect((await fetchDailyReview()).archiveStage).toBe('preview')
    setTradingCalendarForTests({ source: 'estimate', isKnownDate: () => false, isTradingDay: () => true })
    clearDailyReviewCache()
    expect((await fetchDailyReview()).archiveStage).toBe('preview')
    setTradingCalendarForTests({ source: 'exchange', isKnownDate: () => true, isTradingDay: () => true })
    vi.stubEnv('WAX_BACKFILL_TARGET', date)
    expect((await fetchDailyReview()).archiveStage).toBe('preview')
    expect(readdirSync(mocks.root)).toEqual([])
  })

  it('keeps old artifacts displayable but never accepts them as settlement or loses them during upgrade', async () => {
    const preview = await fetchDailyReview()
    const legacy = JSON.stringify({ ...preview, archiveStage: undefined, capture: undefined, narrative: { markdown: '旧叙事' } })
    writeFileSync(path('review'), legacy)
    writeFileSync(join(mocks.root, 'review-2026-09-08.json'), legacy)
    expect(latestMarketArchive(mocks.root, 'review', isReviewResult)?.archiveStage).toBe('unverified')
    expect(validSettlementArchive(JSON.parse(legacy), date, 'review')).toBe(false)
    vi.setSystemTime(at('15:10:00'))
    const current = await fetchDailyReview()
    expect(current).toMatchObject({ archiveStage: 'settled', narrative: null })
    expect(readMarketArchive(mocks.root, 'review', date, isReviewResult)?.archiveStage).toBe('settled')
    const backup = join(mocks.root, 'unverified')
    const saved = readdirSync(backup)
    expect(readFileSync(join(backup, saved[0]), 'utf8')).toBe(legacy)
    writeFileSync(path('review'), legacy)
    expect(writeMarketArchive(mocks.root, 'review', current)).toBe(true)
    expect(readdirSync(backup)).toEqual(saved)
  })

  it('rejects stale, duplicate, reordered and lower-quality writes, including behind a slow narrative', async () => {
    vi.setSystemTime(at('15:17:00'))
    const good = await fetchDailyReview()
    const original = readFileSync(path('review'), 'utf8')
    const write = (delta: object) => writeMarketArchive(mocks.root, 'review', { ...good, ...delta })
    vi.setSystemTime(at('16:00:00'))
    const now = new Date().toISOString()
    const later = { ...good.capture, startedAt: now, observedAt: now }
    expect(write({})).toBe(false)
    expect(write({ archiveStage: 'preview' })).toBe(false)
    expect(write({ generatedAt: now, capture: { ...later, startedAt: at('15:15:00').toISOString() } })).toBe(false)
    expect(write({ generatedAt: now, capture: { ...later, observedAt: at('15:14:00').toISOString() } })).toBe(false)
    expect(write({ generatedAt: now, capture: later, ashare: { indices: quotes('15:00:01').indices } })).toBe(false)
    expect(write({ generatedAt: now, capture: later, ashare: { indices: [quotes().indices[0], ...quotes().indices.slice(0, 2)] } })).toBe(false)
    expect(write({ generatedAt: now, capture: { ...later, version: 2 } })).toBe(false)
    expect(readFileSync(path('review'), 'utf8')).toBe(original)
    expect(write({ generatedAt: now, capture: later })).toBe(true)
    vi.setSystemTime(at('23:30:00'))
    expect(write({ generatedAt: now, capture: later })).toBe(false)
  })

  it('does not relabel a stale benchmark or an incomplete sector-progress observation as formal', async () => {
    vi.setSystemTime(at('15:18:00'))
    mocks.bars.mockResolvedValueOnce(dates.slice(0, -1).map((date) => ({ date, close: 100, volume: 10 })))
    mocks.sectors.mockResolvedValueOnce({ meta: { date, volumeProgress: 88, sectorCount: 1 },
      quadrants: { highStrong: [{ name: '行业', todayChange: 1, periodChange: 2, recentChange: 1 }], lowStrong: [], highWeak: [], lowWeak: [] } })
    const [tempo, structure] = await Promise.all([fetchRotationTempo(), fetchMarketStructure()])
    expect(tempo.archiveStage).toBe('preview')
    expect(structure.archiveStage).toBe('preview')
    expect(readdirSync(mocks.root)).toEqual([])
  })

  it('refreshes ladder inputs at 15:00 and dashboard inputs at 15:10 without a redundant board scan', async () => {
    const quotes = vi.fn(async () => Date.now())
    const boards = vi.fn(async () => Date.now())
    const a = createMarketCache({ fetcher: quotes, ttl: 86_400_000, splitAtClose: true })
    const b = createMarketCache({ fetcher: boards, ttl: 86_400_000 })
    for (const time of ['14:59:59', '15:00:00', '15:09:59', '15:10:00']) {
      vi.setSystemTime(at(time))
      await Promise.all([a.get(), b.get()])
    }
    expect(quotes).toHaveBeenCalledTimes(3)
    expect(boards).toHaveBeenCalledTimes(2)
  })

  it('shares a board request in-phase and discards a new-day or old-phase cache entry', async () => {
    await Promise.all([getBoardBars('90.BK1001'), getBoardBars('90.BK1001')])
    expect(mocks.bars).toHaveBeenCalledTimes(1)
    vi.setSystemTime(at('15:10:00'))
    await getBoardBars('90.BK1001')
    expect(mocks.bars).toHaveBeenCalledTimes(2)
    vi.setSystemTime(new Date('2026-09-08T09:31:00+08:00'))
    await getBoardBars('90.BK1001')
    expect(mocks.bars).toHaveBeenCalledTimes(3)
  })

  it('keeps a rejected cold seed useful on failure without letting it suppress a required refresh', async () => {
    const fetcher = vi.fn(async () => { throw new Error('offline fixture') })
    const cache = createMarketCache({ fetcher, fallback: () => 'legacy', acceptSeed: () => false, ttl: 10_000 })
    expect(await cache.get()).toBe('legacy')
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
})

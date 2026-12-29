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

const mocks = vi.hoisted(() => ({
  root: '', quotes: vi.fn(), bars: vi.fn(), sectors: vi.fn(), llm: vi.fn(), lhb: vi.fn(),
}))
// Actual service aggregation, cache boundaries, file readers and writers. Only
// the external data/LLM edges and archive directory are replaced.
vi.mock('./marketArchiveStore', async (original) => ({
  ...await original<typeof import('./marketArchiveStore')>(),
  get MARKET_ARCHIVE_ROOT() { return mocks.root },
}))
vi.mock('../lib/emFetch', () => ({ emFetch: async () => { throw new Error('network forbidden') } }))
vi.mock('./ashare', () => ({ fetchAShareData: mocks.quotes, fetchIndexKline: mocks.bars }))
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
vi.mock('../lib/llmComplete', () => ({ isLLMConfigured: () => false, llmComplete: mocks.llm }))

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

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(at('10:00:00'))
  setTradingCalendarForTests({ source: 'exchange-fixture', version: 'fixture-v1',
    isKnownDate: () => true, isTradingDay: (d) => dates.includes(d) })
  mocks.root = mkdtempSync(join(tmpdir(), 'market-capture-'))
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

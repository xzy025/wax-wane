import { describe, expect, it, vi } from 'vitest'
import { evaluateFormalScreenerSnapshot } from '../market-data/snapshotPolicy'
import { normalizeConfirmedScreenerArchive } from './screenerArchive'
import { evaluateScreenerQuality, type ScreenerLiveQuote } from './screenerDataContract'
import {
  collectCloseUniverseViaTencent,
  collectCloseUniverseWithFallback,
  parseTencentRankRows,
  type TencentRankItem,
} from './screenerCloseFallback'
import { parseTencentBatchQuotes } from './screenerLiveQuotes'
import type { StoredScreenerUniverse } from './screenerUniverseStore'

const TRADE_DATE = '2026-12-01'

function makeRankItem(index: number, overrides: Partial<TencentRankItem> = {}): TencentRankItem {
  const code = String(600000 + index).padStart(6, '0')
  return {
    symbol: `sh${code}`,
    code,
    market: 'sh',
    name: `测试股${index}`,
    price: 10 + (index % 20),
    changePct: 1.5,
    volume: 10_000,
    amount: 100_000_000,
    turnoverRate: 2.3,
    volumeRatio: 1.25,
    marketCap: 15_000_000_000,
    mom60: 12.4,
    ytdPct: 18.2,
    state: '',
    ...overrides,
  }
}

function makeQuote(code: string, overrides: Partial<ScreenerLiveQuote> = {}): ScreenerLiveQuote {
  return {
    code,
    name: `测试股${code}`,
    tradeDate: TRADE_DATE,
    quoteTime: '15:00:03',
    capturedAt: `${TRADE_DATE}T07:05:00.000Z`,
    source: 'tencent',
    price: 12.5,
    changePct: 2.46,
    open: 12.2,
    high: 12.6,
    low: 12.1,
    prevClose: 12.2,
    volume: 25_000,
    amount: 312_500_000,
    turnoverRate: 1.85,
    volumeRatio: 1.32,
    marketCap: 18_500_000_000,
    ...overrides,
  }
}

describe('parseTencentBatchQuotes extended fields', () => {
  it('parses precise turnover from parts[35], volumeRatio from parts[49], and marketCap from parts[45]', () => {
    const parts = Array(55).fill('')
    parts[1] = '浦发银行'
    parts[2] = '600000'
    parts[3] = '10.26'
    parts[4] = '10.23'
    parts[5] = '10.12'
    parts[6] = '731915'
    parts[30] = '20261201150003'
    parts[32] = '0.29'
    parts[33] = '10.26'
    parts[34] = '10.03'
    parts[35] = '10.26/731915/744227664'
    parts[37] = '74423'
    parts[38] = '0.22'
    parts[45] = '3417.18'
    parts[49] = '0.89'

    const [quote] = parseTencentBatchQuotes(`v_sh600000="${parts.join('~')}";`)
    expect(quote).toMatchObject({
      code: '600000',
      name: '浦发银行',
      tradeDate: '2026-12-01',
      quoteTime: '15:00:03',
      source: 'tencent',
      price: 10.26,
      amount: 744227664,
      turnoverRate: 0.22,
      volumeRatio: 0.89,
      marketCap: 3417.18 * 1e8,
    })
  })
})

describe('parseTencentRankRows', () => {
  it('converts turnover (万元) and zsz (亿元) to yuan and preserves momentum fields', () => {
    const rows = parseTencentRankRows([
      {
        code: 'sh600519',
        name: '贵州茅台',
        zxj: '1481.06',
        zdf: '1.06',
        volume: '38560.00',
        turnover: '567988',
        hsl: '0.31',
        lb: '0.92',
        zsz: '18514.46',
        zdf_d60: '13.97',
        zdf_y: '9.78',
        state: '',
      },
      {
        code: 'bj920000',
        name: '北交所示例',
        zxj: '10.08',
        zdf: '-2.23',
        volume: '7018',
        turnover: '708',
        hsl: '1.2',
        lb: '0.8',
        zsz: '12.5',
        zdf_d60: '5.1',
        zdf_y: '3.2',
        state: 'S',
      },
    ])

    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({
      symbol: 'sh600519',
      code: '600519',
      market: 'sh',
      amount: 567988 * 10_000,
      marketCap: 18514.46 * 1e8,
      mom60: 13.97,
      ytdPct: 9.78,
      volumeRatio: 0.92,
      turnoverRate: 0.31,
      state: '',
    })
    expect(rows[1]).toMatchObject({ symbol: 'bj920000', market: 'bj', state: 'S' })
  })
})

describe('collectCloseUniverseWithFallback', () => {
  it('uses East Money primary without invoking Tencent when East Money passes quality', async () => {
    const fetchRank = vi.fn()
    const fetchQuotes = vi.fn()
    const ts = Math.floor(Date.parse(`${TRADE_DATE}T15:00:00+08:00`) / 1000)
    const result = await collectCloseUniverseWithFallback(
      TRADE_DATE,
      async () => ({
        rows: [
          { f12: '600000', f14: '浦发银行', f2: 10.26, f15: 10.3, f16: 10.1, f17: 10.12, f124: ts },
          { f12: '000001', f14: '平安银行', f2: 11.4, f15: 11.5, f16: 11.2, f17: 11.3, f124: ts },
        ],
        expectedActiveTotal: 2,
        uniqueValidRows: 2,
        coverage: 1,
        failedPages: [],
        sources: ['eastmoney:push2.eastmoney.com'],
      }),
      { fetchRank, fetchQuotes },
    )

    expect(result.passed).toBe(true)
    expect(result.sources).toEqual(['eastmoney:push2.eastmoney.com'])
    expect(result.sourceFallback).toBeUndefined()
    expect(fetchRank).not.toHaveBeenCalled()
    expect(fetchQuotes).not.toHaveBeenCalled()
  })

  it('falls back to Tencent rank+quote on East Money HTTP 502 (cold start, no cached universe) and marks metadata', async () => {
    const items = [
      ...Array.from({ length: 100 }, (_, i) => makeRankItem(i)),
      makeRankItem(999, { symbol: 'sh688059', code: '688059', name: '停牌股', state: 'S', volume: 0, amount: 0 }),
    ]
    const result = await collectCloseUniverseWithFallback(
      TRADE_DATE,
      async () => {
        throw new Error('clist HTTP 502')
      },
      {
        fetchRank: async () => ({
          items,
          reportedTotal: 105,
          expectedShSzTotal: items.length,
          failedPages: [],
        }),
        fetchQuotes: async (codes) => ({
          quotes: codes.map((code) => makeQuote(code)),
          failedChunks: [],
          totalChunks: 2,
        }),
        loadUniverse: () => null,
      },
    )

    expect(result.passed).toBe(true)
    expect(result.fallbackMode).toBe('tencent-rank+quote')
    expect(result.expectedActiveTotal).toBe(100)
    expect(result.uniqueValidRows).toBe(100)
    expect(result.universeCoverage).toBe(1)
    expect(result.quoteCoverage).toBe(1)
    expect(result.failedPages).toEqual([])
    expect(result.sources).toEqual(['tencent'])
    expect(result.sourceFallback).toEqual({
      from: 'eastmoney',
      to: 'tencent',
      reason: 'clist HTTP 502',
    })
    const activeRow = result.rows.find((row) => row.f12 === '600000')
    expect(activeRow).toMatchObject({
      f2: 12.5,
      f10: 1.32,
      f20: 18_500_000_000,
      f24: 12.4,
      __clistHost: 'tencent-fallback',
      __quoteSource: 'tencent',
    })
    const suspendedRow = result.rows.find((row) => row.f12 === '688059')
    expect(suspendedRow).toMatchObject({ f2: '-', __quoteSource: 'tencent' })
  })

  it('switches to Tencent fallback when East Money returns failed pages or coverage < 97%', async () => {
    const items = Array.from({ length: 50 }, (_, i) => makeRankItem(i))
    const result = await collectCloseUniverseWithFallback(
      TRADE_DATE,
      async () => ({
        rows: [],
        expectedActiveTotal: 5000,
        uniqueValidRows: 4200,
        coverage: 0.84,
        failedPages: [3, 4],
      }),
      {
        fetchRank: async () => ({
          items,
          reportedTotal: 50,
          expectedShSzTotal: 50,
          failedPages: [],
        }),
        fetchQuotes: async (codes) => ({
          quotes: codes.map((code) => makeQuote(code)),
          failedChunks: [],
          totalChunks: 1,
        }),
        loadUniverse: () => null,
      },
    )

    expect(result.passed).toBe(true)
    expect(result.sources).toEqual(['tencent'])
    expect(result.sourceFallback?.from).toBe('eastmoney')
    expect(result.sourceFallback?.to).toBe('tencent')
    expect(result.sourceFallback?.reason).toContain('failed pages 3,4')
  })

  it('fails closed when Tencent fallback has failed pages, failed quote chunks, stale dates, or coverage < 97%', async () => {
    const items = Array.from({ length: 100 }, (_, i) => makeRankItem(i))

    // 1. Failed rank page -> must fail even if rows returned have valid quotes
    const failedPage = await collectCloseUniverseViaTencent(TRADE_DATE, {
      reason: 'clist HTTP 502',
      deps: {
        fetchRank: async () => ({
          items,
          reportedTotal: 100,
          expectedShSzTotal: 100,
          failedPages: [2],
        }),
        fetchQuotes: async (codes) => ({
          quotes: codes.map((code) => makeQuote(code)),
          failedChunks: [],
          totalChunks: 2,
        }),
        loadUniverse: () => null,
      },
    })
    expect(failedPage.passed).toBe(false)
    expect(failedPage.failedPages).toEqual([2])

    // 2. Failed quote chunk -> must fail
    const failedChunk = await collectCloseUniverseViaTencent(TRADE_DATE, {
      reason: 'clist HTTP 502',
      deps: {
        fetchRank: async () => ({
          items,
          reportedTotal: 100,
          expectedShSzTotal: 100,
          failedPages: [],
        }),
        fetchQuotes: async (codes) => ({
          quotes: codes.slice(0, 99).map((code) => makeQuote(code)),
          failedChunks: [2],
          totalChunks: 2,
        }),
        loadUniverse: () => null,
      },
    })
    expect(failedChunk.passed).toBe(false)
    expect(failedChunk.failedPages).toEqual([2])

    // 3. Stale quotes from previous trading day -> coverage=0, must fail (never treated as suspended)
    const staleDate = await collectCloseUniverseViaTencent(TRADE_DATE, {
      reason: 'clist HTTP 502',
      deps: {
        fetchRank: async () => ({
          items,
          reportedTotal: 100,
          expectedShSzTotal: 100,
          failedPages: [],
        }),
        fetchQuotes: async (codes) => ({
          quotes: codes.map((code) => makeQuote(code, { tradeDate: '2026-11-30', open: 0, high: 0, low: 0, volume: 0 })),
          failedChunks: [],
          totalChunks: 2,
        }),
        loadUniverse: () => null,
      },
    })
    expect(staleDate.passed).toBe(false)
    expect(staleDate.universeCoverage).toBe(0)

    // 4. Coverage 95% (< 97% gate) -> must fail
    const lowCoverage = await collectCloseUniverseViaTencent(TRADE_DATE, {
      reason: 'clist HTTP 502',
      deps: {
        fetchRank: async () => ({
          items,
          reportedTotal: 100,
          expectedShSzTotal: 100,
          failedPages: [],
        }),
        fetchQuotes: async (codes) => ({
          quotes: codes.slice(0, 95).map((code) => makeQuote(code)),
          failedChunks: [],
          totalChunks: 2,
        }),
        loadUniverse: () => null,
      },
    })
    expect(lowCoverage.passed).toBe(false)
    expect(lowCoverage.universeCoverage).toBeCloseTo(0.95, 4)
  })

  it('falls back to validated last-good universe + qt.gtimg.cn when Tencent rank list fails', async () => {
    const cachedRows = Array.from({ length: 1000 }, (_, i) => ({
      f12: String(600000 + i).padStart(6, '0'),
      f14: `缓存股${i}`,
      f2: 10,
      f20: 10_000_000_000,
      f24: 15.5,
      f25: 22.0,
    }))
    const cachedUniverse: StoredScreenerUniverse = {
      version: 2,
      savedAt: '2026-11-30T07:30:00.000Z',
      tradeDate: '2026-11-30',
      expectedTotal: 1000,
      validCount: 1000,
      coverage: 1,
      sources: ['eastmoney:push2.eastmoney.com'],
      validatedAt: '2026-11-30T07:30:00.000Z',
      legacy: false,
      rows: cachedRows,
    }

    const result = await collectCloseUniverseViaTencent(TRADE_DATE, {
      reason: 'clist HTTP 502',
      deps: {
        fetchRank: async () => {
          throw new Error('Tencent rank HTTP 503')
        },
        fetchQuotes: async (codes) => ({
          quotes: codes.map((code) => makeQuote(code)),
          failedChunks: [],
          totalChunks: 13,
        }),
        loadUniverse: () => cachedUniverse,
      },
    })

    expect(result.passed).toBe(true)
    expect(result.fallbackMode).toBe('last-good-universe+tencent-quote')
    expect(result.universeCoverage).toBe(1)
    expect(result.sources).toEqual(['tencent'])
    expect(result.sourceFallback).toEqual({
      from: 'eastmoney',
      to: 'tencent',
      reason: 'clist HTTP 502',
    })
    // Preserves cached f24 (60-day momentum) while refreshing close quote fields from Tencent.
    expect(result.rows[0]).toMatchObject({ f2: 12.5, f24: 15.5, __quoteSource: 'tencent' })
  })

  it('refuses legacy or under-covered cached universe when Tencent rank list fails', async () => {
    const legacyUniverse: StoredScreenerUniverse = {
      version: 0,
      savedAt: '2026-11-30T07:30:00.000Z',
      tradeDate: 'legacy',
      expectedTotal: 1000,
      validCount: 1000,
      coverage: 0,
      sources: [],
      validatedAt: '2026-11-30T07:30:00.000Z',
      legacy: true,
      rows: Array.from({ length: 1000 }, (_, i) => ({ f12: String(600000 + i), f14: 'x', f2: 10 })),
    }

    const result = await collectCloseUniverseViaTencent(TRADE_DATE, {
      reason: 'clist HTTP 502',
      deps: {
        fetchRank: async () => {
          throw new Error('rank unreachable')
        },
        fetchQuotes: vi.fn(),
        loadUniverse: () => legacyUniverse,
      },
    })

    expect(result.passed).toBe(false)
    expect(result.failedPages).toEqual([1])
    expect(result.rows).toEqual([])
  })
})

describe('archive metadata preservation on source fallback', () => {
  const emptyArrays = {
    breakout: [],
    trigger: [],
    watch: [],
    pullback: [],
    highdiv: [],
    volbreak: [],
    fundres: [],
    bhold: [],
    bholdWatch: [],
    trendnew: [],
    trendwatch: [],
    accum: [],
    bigbreak: [],
    bigbreakWatch: [],
    huishou: [],
    yuncong: [],
  }

  it('preserves sources=tencent and sourceFallback in normalized confirmed close archives while enforcing gates', () => {
    const quality = evaluateScreenerQuality({
      sources: ['tencent'],
      universeCoverage: 0.99,
      quoteCoverage: 0.995,
      freshQuoteCoverage: 1,
      historyCoverage: 0.98,
      crossSourceAgreement: 1,
      sourceFallback: { from: 'eastmoney', to: 'tencent', reason: 'clist HTTP 502' },
    })
    expect(quality.passed).toBe(true)
    expect(quality.sourceFallback).toEqual({
      from: 'eastmoney',
      to: 'tencent',
      reason: 'clist HTTP 502',
    })

    const archive = {
      asof: TRADE_DATE,
      marketDataAsOf: TRADE_DATE,
      marketDataDegraded: false,
      scanMode: 'close' as const,
      signalState: 'confirmed' as const,
      closed: true,
      regime: { phase: 'neutral' },
      dataQuality: quality,
      universe: 5200,
      scanned: 100,
      fetched: 98,
      ...emptyArrays,
    }

    expect(evaluateFormalScreenerSnapshot(archive).allowed).toBe(true)
    const normalized = normalizeConfirmedScreenerArchive(archive)
    expect(normalized).not.toBeNull()
    expect(normalized?.dataQuality?.sources).toEqual(['tencent'])
    expect(normalized?.dataQuality?.sourceFallback).toEqual({
      from: 'eastmoney',
      to: 'tencent',
      reason: 'clist HTTP 502',
    })

    // Still rejects under-covered fallback snapshots (< 97%)
    const weakArchive = {
      ...archive,
      dataQuality: { ...quality, universeCoverage: 0.96 },
    }
    expect(normalizeConfirmedScreenerArchive(weakArchive)).toBeNull()
  })
})

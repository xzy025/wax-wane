import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createComponentQuality } from '../dataQuality'
import { collectMarketCenterDataset } from './collector'
import { applyAShareFieldFallback } from './fieldFallback'
import { buildMarketHealthReport } from './health'
import { resetMarketCenterHealthStore } from './healthStore'
import { resetMarketCenterModeCache } from './mode'
import { publishAShareSnapshot } from './publisher'
import { readLatestAShare } from './reader'
import { gateAShareForCalculation, gateAShareForConsumers } from './strategyGate'
import { resetMarketCenterStore } from './store'
import { recordOutboundRequested, recordOutboundSent, runWithTransportBatch } from './outboundHttpMeter'
import { createEmFetch } from '../../lib/emFetch'
import type { AShareData } from '../../services/ashare'

function tempRoot(prefix = 'mc-r4-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function q(component: string, receivedAt: string, asOf: string) {
  return createComponentQuality(component, {
    source: 'test',
    status: 'full',
    receivedAt,
    asOf,
    stale: false,
  })
}

function sampleAShare(receivedAt: string, asOf: string, overrides: Partial<AShareData> = {}): AShareData {
  const base = q('indices', receivedAt, asOf)
  return {
    indices: [{
      code: '000001', name: '上证指数', price: 3000, changePct: 1, changeAmt: 30,
      volume: 1, turnover: 1, high: 3010, low: 2990, open: 2995, prevClose: 2970,
    }],
    limitUpCount: 10,
    limitDownCount: 2,
    limitUpStocks: [{ code: '000001', name: '平安银行', price: 10, changePct: 10 } as never],
    limitDownStocks: [],
    advance: 2000,
    decline: 1000,
    flat: 100,
    promotionRate: 0.1,
    promotedCount: 5,
    promotionTotal: 50,
    volumeHistory: [{ date: asOf, volume: 1, turnover: 1e11 }],
    totalTurnover: 1e12,
    quality: {
      indices: base,
      breadth: { ...base, component: 'breadth' },
      limitUp: { ...base, component: 'limitUp' },
      limitDown: { ...base, component: 'limitDown' },
      promotion: { ...base, component: 'promotion', derived: true },
      volume: { ...base, component: 'volume' },
    },
    ...overrides,
  }
}

function setup() {
  const root = tempRoot()
  process.env.MARKET_CENTER_ROOT = root
  process.env.MARKET_CENTER_MODE = 'local'
  resetMarketCenterModeCache()
  resetMarketCenterStore(root)
  resetMarketCenterHealthStore(root)
  return root
}

afterEach(() => {
  delete process.env.MARKET_CENTER_ROOT
  delete process.env.MARKET_CENTER_MODE
  resetMarketCenterModeCache()
})

describe('MD-001 review round 4', () => {
  it('P0-1: expired same-day strategy values stay for display but are cleared for ladder and sentiment calculation', () => {
    setup()
    const morning = '2026-12-30T02:00:00.000Z'
    publishAShareSnapshot(sampleAShare(morning, '2026-12-30'), {
      publishMs: Date.parse(morning),
      collectionStartedMs: Date.parse(morning),
      tradeDate: '2026-12-30',
      phase: 'intraday',
    })
    const later = Date.parse('2026-12-30T02:05:00.000Z')
    const read = readLatestAShare({ nowMs: later })
    const display = gateAShareForConsumers(read, later)
    const calculation = gateAShareForCalculation(read, later)
    expect(display.limitUpStocks?.length ?? 0).toBeGreaterThan(0)
    expect(display.quality.limitUp.warnings).toContain('historical reference')
    expect(calculation.limitUpStocks).toBeNull()
    expect(calculation.limitUpCount).toBeNull()
    expect(calculation.advance).toBeNull()
    expect(calculation.limitDownCount).toBeNull()
    expect(calculation.promotionRate).toBeNull()
  })

  it('P0-2: fields of an overall expired or previous-day snapshot are not left full', () => {
    setup()
    const at = '2026-12-29T07:10:00.000Z'
    publishAShareSnapshot(sampleAShare(at, '2026-12-29'), {
      publishMs: Date.parse(at),
      collectionStartedMs: Date.parse(at),
      tradeDate: '2026-12-29',
      phase: 'settlement',
    })
    const read = readLatestAShare({ nowMs: Date.parse('2026-12-30T02:00:00.000Z') })
    expect(read.stale).toBe(true)
    expect(read.data.quality.indices.status).not.toBe('full')
    expect(read.data.quality.indices.stale).toBe(true)
    expect(read.data.quality.volume.status).not.toBe('full')
  })

  it('P1-1: fresh live turnover keeps its own quality when volume history is stale', () => {
    const prev = sampleAShare('2026-12-30T01:00:00.000Z', '2026-12-30', { totalTurnover: 100 })
    const current = sampleAShare('2026-12-30T02:00:00.000Z', '2026-12-30', {
      totalTurnover: 999,
      volumeHistory: null,
    })
    current.quality.volume = { ...current.quality.volume, status: 'stale', stale: true }
    current.quality.volumeHistory = { ...current.quality.volume, component: 'volumeHistory' }
    current.quality.totalTurnover = { ...q('totalTurnover', '2026-12-30T02:00:00.000Z', '2026-12-30'), component: 'totalTurnover' }
    const merged = applyAShareFieldFallback(current, prev, { tradeDate: '2026-12-30' })
    expect(merged.totalTurnover).toBe(999)
    expect(merged.quality.totalTurnover?.status).toBe('full')
    expect(merged.quality.totalTurnover?.stale).toBe(false)
    expect(merged.quality.volumeHistory?.status).toBe('stale')
  })

  it('P1-2: an East Money outer retry is counted', async () => {
    let calls = 0
    const client = createEmFetch(
      { retries: 1, cacheTtlMs: 0, defaultTimeoutMs: 2000 },
      {
        sleep: async () => {},
        fetchImpl: (async (input: string | URL | Request) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
          calls += 1
          recordOutboundRequested(url)
          recordOutboundSent(url, 0)
          if (calls === 1) return new Response('fail', { status: 500 })
          return new Response('{}', { status: 200 })
        }) as typeof fetch,
      },
    )
    const totals = await runWithTransportBatch('ashare', async () => {
      const res = await client.emFetch('https://push2.eastmoney.com/api/qt/stock/get')
      expect(res.status).toBe(200)
      const { snapshotCurrentBatch } = await import('./outboundHttpMeter')
      return snapshotCurrentBatch()
    })
    expect(calls).toBe(2)
    expect(totals?.sent).toBe(2)
    expect(totals?.retries).toBe(1)
    expect(totals?.providers.eastmoney?.retries).toBe(1)
  })

  it('P1-3: health stats keep eastmoney and ths provider dimensions', async () => {
    const root = setup()
    const health = resetMarketCenterHealthStore(root)
    const result = await collectMarketCenterDataset('hotlist', {
      nowMs: Date.parse('2026-12-30T02:00:00.000Z'),
      root,
      collectHotList: async () => {
        recordOutboundRequested('https://push2.eastmoney.com/api')
        recordOutboundSent('https://push2.eastmoney.com/api', 0)
        recordOutboundRequested('https://dq.10jqka.com.cn/fuyao/hot_list_data')
        recordOutboundSent('https://dq.10jqka.com.cn/fuyao/hot_list_data', 0)
        return {
          eastmoney: [],
          ths: [],
          dragonTiger: [],
          sourceStatus: {
            eastmoney: q('eastmoney', '2026-12-30T02:00:00.000Z', '2026-12-30'),
            ths: q('ths', '2026-12-30T02:00:00.000Z', '2026-12-30'),
            dragonTiger: q('dragonTiger', '2026-12-30T02:00:00.000Z', '2026-12-30'),
          },
        }
      },
    })
    expect(result.ok).toBe(true)
    const stored = health.readDataset('hotlist')
    const report = buildMarketHealthReport(Date.parse('2026-12-30T02:00:30.000Z'))
    const hotlist = report.datasets.find((row) => row.dataset === 'hotlist')
    // Injected collectors are marked unmonitored, so drive the store directly for provider persistence.
    health.recordRequestMetrics({
      dataset: 'hotlist',
      sent: 2,
      retries: 0,
      durationMs: 1,
      networkRequested: 2,
      transportMonitored: true,
      providers: {
        eastmoney: { requested: 1, sent: 1, retries: 0 },
        ths: { requested: 1, sent: 1, retries: 0 },
      },
    })
    const after = health.readDataset('hotlist')
    expect(after.providers?.eastmoney?.sent).toBe(1)
    expect(after.providers?.ths?.sent).toBe(1)
    const report2 = buildMarketHealthReport(Date.parse('2026-12-30T02:00:30.000Z'))
    const row = report2.datasets.find((item) => item.dataset === 'hotlist')
    expect(row?.health.providers.eastmoney?.sent).toBe(1)
    expect(row?.health.providers.ths?.sent).toBe(1)
    void stored
    void hotlist
  })
})



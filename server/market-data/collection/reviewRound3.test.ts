import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import express from 'express'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createComponentQuality, unavailableComponent } from '../dataQuality'
import { collectMarketCenterDataset } from './collector'
import { applyAShareFieldFallback } from './fieldFallback'
import { resetMarketCenterHealthStore } from './healthStore'
import { resetMarketCenterModeCache } from './mode'
import { publishAShareSnapshot, publishHotListSnapshot } from './publisher'
import { readLatestAShare } from './reader'
import { gateAShareForConsumers } from './strategyGate'
import { resetMarketCenterStore } from './store'
import { recordOutboundRequested, recordOutboundSent, runWithTransportBatch, snapshotCurrentBatch } from './outboundHttpMeter'
import type { AShareData } from '../../services/ashare'
import type { HotListData } from '../../services/hotlist'

function tempRoot(prefix = 'mc-r3-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function q(component: string, receivedAt: string, asOf: string, status: 'full' | 'empty' | 'unavailable' | 'stale' = 'full') {
  if (status === 'unavailable') return unavailableComponent(component, 'test', 'unavailable', { receivedAt, asOf })
  return createComponentQuality(component, {
    source: 'test',
    status,
    receivedAt,
    asOf,
    stale: status === 'stale',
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
  vi.restoreAllMocks()
})

describe('MD-001 review round 3', () => {
  it('P0-1: same-day stale limit-up pool is not valid strategy input and stays labeled historical reference', () => {
    const root = setup()
    const morning = '2026-12-30T02:00:00.000Z' // 10:00 +08
    publishAShareSnapshot(sampleAShare(morning, '2026-12-30'), {
      publishMs: Date.parse(morning),
      collectionStartedMs: Date.parse(morning),
      tradeDate: '2026-12-30',
      phase: 'intraday',
    })

    for (const at of ['2026-12-30T02:01:00.000Z', '2026-12-30T02:03:00.000Z', '2026-12-30T07:00:00.000Z']) {
      const failed = sampleAShare(at, '2026-12-30', {
        limitUpCount: null,
        limitUpStocks: null,
        quality: {
          indices: q('indices', at, '2026-12-30'),
          breadth: q('breadth', at, '2026-12-30'),
          limitUp: unavailableComponent('limitUp', 'test', 'limit-up pool failed', { receivedAt: at, asOf: '2026-12-30' }),
          limitDown: q('limitDown', at, '2026-12-30'),
          promotion: q('promotion', at, '2026-12-30'),
          volume: q('volume', at, '2026-12-30'),
        },
      })
      const phase = at.endsWith('07:00:00.000Z') ? 'settlement' : 'intraday'
      publishAShareSnapshot(failed, {
        publishMs: Date.parse(at),
        collectionStartedMs: Date.parse(at),
        tradeDate: '2026-12-30',
        phase,
      })
    }

    const read = readLatestAShare({ nowMs: Date.parse('2026-12-30T07:00:00.000Z') })
    expect(read.rejectForStrategy).toBe(true)
    expect(read.data.quality.limitUp.stale || read.data.quality.limitUp.status === 'stale').toBe(true)
    const gated = gateAShareForConsumers(read, Date.parse('2026-12-30T07:00:00.000Z'))
    expect(gated.limitUpStocks?.length ?? 0).toBeGreaterThan(0)
    expect(gated.quality.limitUp.warnings).toContain('historical reference')
    expect(gated.quality.limitUp.stale).toBe(true)
    expect(gated.quality.indices.status).toBe('full')
    void root
  })

  it('P0-2: one old field does not expire a fresh index across three partial collection slots', () => {
    setup()
    const slots = [
      '2026-12-30T02:00:00.000Z',
      '2026-12-30T02:02:00.000Z',
      '2026-12-30T02:04:00.000Z',
    ]
    publishAShareSnapshot(sampleAShare(slots[0], '2026-12-30'), {
      publishMs: Date.parse(slots[0]),
      collectionStartedMs: Date.parse(slots[0]),
      tradeDate: '2026-12-30',
      phase: 'intraday',
    })
    for (const at of slots.slice(1)) {
      publishAShareSnapshot(sampleAShare(at, '2026-12-30', {
        limitUpCount: null,
        limitUpStocks: null,
        quality: {
          indices: q('indices', at, '2026-12-30'),
          breadth: q('breadth', at, '2026-12-30'),
          limitUp: unavailableComponent('limitUp', 'test', 'missing', { receivedAt: at, asOf: '2026-12-30' }),
          limitDown: q('limitDown', at, '2026-12-30'),
          promotion: q('promotion', at, '2026-12-30'),
          volume: q('volume', at, '2026-12-30'),
        },
      }), {
        publishMs: Date.parse(at),
        collectionStartedMs: Date.parse(at),
        tradeDate: '2026-12-30',
        phase: 'intraday',
      })
    }
    const read = readLatestAShare({ nowMs: Date.parse('2026-12-30T02:04:30.000Z') })
    expect(read.data.quality.indices.status).toBe('full')
    expect(read.data.quality.indices.stale).toBe(false)
    expect(read.stale).toBe(false)
    expect(read.data.quality.limitUp.stale || read.data.quality.limitUp.status === 'stale').toBe(true)
    expect(read.snapshot?.expiresAt).toBeTruthy()
    const expires = Date.parse(read.snapshot!.expiresAt!)
    expect(expires).toBeGreaterThan(Date.parse('2026-12-30T02:04:30.000Z'))
  })

  it('P1-1: backfilled live turnover is stale even when volume history is current', () => {
    const prev = sampleAShare('2026-12-30T01:00:00.000Z', '2026-12-30', {
      volumeHistory: [{ date: '2026-12-30', volume: 1, turnover: 1 }],
      totalTurnover: 100,
    })
    const current = sampleAShare('2026-12-30T02:00:00.000Z', '2026-12-30', {
      volumeHistory: [{ date: '2026-12-30', volume: 9, turnover: 9 }],
      totalTurnover: null,
    })
    const merged = applyAShareFieldFallback(current, prev, { tradeDate: '2026-12-30' })
    expect(merged.volumeHistory?.[0]?.volume).toBe(9)
    expect(merged.totalTurnover).toBe(100)
    expect(merged.quality.volumeHistory?.status).toBe('full')
    expect(merged.quality.totalTurnover?.status).toBe('stale')
    expect(merged.quality.totalTurnover?.stale).toBe(true)
  })

  it('P1-2: one failed batch increments source requests and errors once', async () => {
    const root = setup()
    const health = resetMarketCenterHealthStore(root)
    const result = await collectMarketCenterDataset('ashare', {
      nowMs: Date.parse('2026-12-30T02:00:00.000Z'),
      root,
      collectAShare: async () => { throw new Error('provider failed') },
    })
    expect(result.ok).toBe(false)
    const dataset = health.readDataset('ashare')
    const source = health.readSource('ashare')
    expect(dataset.requests).toBe(1)
    expect(dataset.errors).toBe(1)
    expect(source.requests).toBe(1)
    expect(source.errors).toBe(1)
  })

  it('P1-3: batch transport totals stay isolated and count provider sends', async () => {
    const seen: Array<{ dataset: string; sent: number; ths: number }> = []
    await Promise.all([
      runWithTransportBatch('ashare', async () => {
        recordOutboundRequested('https://push2.eastmoney.com/api')
        recordOutboundSent('https://push2.eastmoney.com/api', 0)
        await new Promise((r) => setTimeout(r, 20))
        const batch = snapshotCurrentBatch()!
        seen.push({ dataset: batch.dataset, sent: batch.sent, ths: batch.providers.ths?.sent ?? 0 })
      }),
      runWithTransportBatch('hotlist', async () => {
        recordOutboundRequested('https://dq.10jqka.com.cn/fuyao/hot_list_data')
        recordOutboundSent('https://dq.10jqka.com.cn/fuyao/hot_list_data', 0)
        recordOutboundSent('https://dq.10jqka.com.cn/fuyao/hot_list_data', 1)
        const batch = snapshotCurrentBatch()!
        seen.push({ dataset: batch.dataset, sent: batch.sent, ths: batch.providers.ths?.sent ?? 0 })
      }),
    ])
    const ashare = seen.find((row) => row.dataset === 'ashare')!
    const hotlist = seen.find((row) => row.dataset === 'hotlist')!
    expect(ashare.sent).toBe(1)
    expect(ashare.ths).toBe(0)
    expect(hotlist.sent).toBe(2)
    expect(hotlist.ths).toBe(2)
  })

  it('local Express reads, global refresh, and health checks make no external TCP connection', async () => {
    const attempts: string[] = []
    const originalConnect = net.Socket.prototype.connect
    net.Socket.prototype.connect = function (...args: unknown[]) {
      const first = args[0] as { host?: string; port?: number } | number | string
      let host = ''
      if (typeof first === 'object' && first) host = String(first.host ?? '')
      else if (typeof args[1] === 'string') host = args[1]
      if (host && host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') attempts.push(host)
      return originalConnect.apply(this, args as never)
    }

    try {
      for (const withSnapshot of [false, true]) {
        const root = setup()
        if (withSnapshot) {
          const nowMs = Date.now()
          const receivedAt = new Date(nowMs).toISOString()
          const { todayShanghai } = await import('../../lib/time')
          const tradeDate = todayShanghai(nowMs)
          publishAShareSnapshot(sampleAShare(receivedAt, tradeDate), {
            publishMs: nowMs,
            collectionStartedMs: nowMs,
            tradeDate,
            phase: 'settlement',
          })
          const quality = q('eastmoney', receivedAt, tradeDate)
          publishHotListSnapshot({
            eastmoney: [],
            ths: [],
            dragonTiger: [],
            sourceStatus: { eastmoney: quality, ths: quality, dragonTiger: quality },
          }, {
            publishMs: nowMs,
            collectionStartedMs: nowMs,
            tradeDate,
            phase: 'settlement',
          })
        }
        void root
        vi.resetModules()
        const marketRouter = (await import('../../routes/market')).default
        const opsRouter = (await import('../../routes/ops')).default
        const meter = await import('./outboundHttpMeter')
        meter.resetOutboundHttpForTests()
        const app = express()
        app.use(marketRouter)
        app.use(opsRouter)
        const server = http.createServer(app)
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
        const { port } = server.address() as { port: number }
        const base = `http://127.0.0.1:${port}`
        const before = meter.snapshotOutboundHttp()
        await Promise.all([
          ...Array.from({ length: 100 }, () => fetch(`${base}/api/ashare`)),
          ...Array.from({ length: 100 }, () => fetch(`${base}/api/hotlist`)),
        ])
        for (let i = 0; i < 10; i++) {
          const refresh = await fetch(`${base}/api/refresh`, { method: 'POST' })
          expect(refresh.ok).toBe(true)
        }
        const health = await fetch(`${base}/api/ops/market-health`)
        expect(health.ok).toBe(true)
        const after = meter.snapshotOutboundHttp()
        expect(after.requested - before.requested).toBe(0)
        expect(after.sent - before.sent).toBe(0)
        await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
      }
      expect(attempts).toEqual([])
    } finally {
      net.Socket.prototype.connect = originalConnect
    }
  }, 60000)
})

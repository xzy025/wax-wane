import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createComponentQuality } from '../dataQuality'
import { resetMarketCenterHealthStore } from './healthStore'
import { resetMarketCenterModeCache } from './mode'
import { publishAShareSnapshot, publishHotListSnapshot } from './publisher'
import { resetMarketCenterStore } from './store'
import type { AShareData } from '../../services/ashare'
import type { HotListData } from '../../services/hotlist'

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mc-wire-'))
}

function ashare(receivedAt: string): AShareData {
  const q = createComponentQuality('indices', { source: 'tencent', status: 'full', receivedAt, asOf: '2026-12-30' })
  return {
    indices: [],
    limitUpCount: null,
    limitDownCount: null,
    limitUpStocks: null,
    limitDownStocks: null,
    advance: null,
    decline: null,
    flat: null,
    promotionRate: null,
    promotedCount: null,
    promotionTotal: null,
    volumeHistory: null,
    totalTurnover: null,
    quality: { indices: q, breadth: q, limitUp: q, limitDown: q, promotion: q, volume: q },
  }
}

function hot(receivedAt: string): HotListData {
  const q = createComponentQuality('eastmoney', { source: 'eastmoney', status: 'full', receivedAt, asOf: '2026-12-30' })
  return {
    eastmoney: [],
    ths: [],
    dragonTiger: [],
    sourceStatus: { eastmoney: q, ths: q, dragonTiger: q },
  }
}

describe('ashare/hotlist local wiring', () => {
  beforeEach(() => {
    const root = tempRoot()
    process.env.MARKET_CENTER_ROOT = root
    process.env.MARKET_CENTER_MODE = 'local'
    resetMarketCenterModeCache()
    resetMarketCenterStore(root)
    resetMarketCenterHealthStore(root)
  })

  afterEach(() => {
    delete process.env.MARKET_CENTER_MODE
    delete process.env.MARKET_CENTER_ROOT
    resetMarketCenterModeCache()
    vi.resetModules()
  })

  it('fetchAShareData/fetchHotList read disk in local mode and refresh does not collect', async () => {
    const nowMs = Date.now()
    const receivedAt = new Date(nowMs).toISOString()
    const { todayShanghai } = await import('../../lib/time')
    const tradeDate = todayShanghai(nowMs)
    const a = ashare(receivedAt)
    const h = hot(receivedAt)
    // Keep component asOf aligned with the live trade date so consumer gates do not scrub diagnostics.
    for (const key of Object.keys(a.quality) as Array<keyof typeof a.quality>) {
      const current = a.quality[key]
      if (!current) continue
      a.quality[key] = { ...current, asOf: tradeDate, receivedAt }
    }
    for (const key of Object.keys(h.sourceStatus) as Array<keyof typeof h.sourceStatus>) {
      h.sourceStatus[key] = { ...h.sourceStatus[key], asOf: tradeDate, receivedAt }
    }
    publishAShareSnapshot(a, { publishMs: nowMs, collectionStartedMs: nowMs, tradeDate, phase: 'settlement' })
    publishHotListSnapshot(h, { publishMs: nowMs, collectionStartedMs: nowMs, tradeDate, phase: 'settlement' })

    const ashareMod = await import('../../services/ashare')
    const hotMod = await import('../../services/hotlist')
    const freshA = vi.spyOn(ashareMod, 'collectAShareDataFresh')
    const freshH = vi.spyOn(hotMod, 'collectHotListDataFresh')

    const a1 = await ashareMod.fetchAShareData()
    const h1 = await hotMod.fetchHotList()
    expect(a1.quality.indices.receivedAt).toBe(receivedAt)
    expect(h1.sourceStatus.eastmoney.receivedAt).toBe(receivedAt)

    // Simulate banner refresh.
    ashareMod.clearAShareCache()
    hotMod.clearHotListCache()
    const reads = await Promise.all([
      ...Array.from({ length: 10 }, () => ashareMod.fetchAShareData()),
      ...Array.from({ length: 10 }, () => hotMod.fetchHotList()),
    ])
    expect(reads).toHaveLength(20)
    expect(freshA).not.toHaveBeenCalled()
    expect(freshH).not.toHaveBeenCalled()
  })
})

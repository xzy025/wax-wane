import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createComponentQuality } from '../dataQuality'
import { resetMarketCenterHealthStore } from './healthStore'
import { resetMarketCenterModeCache } from './mode'
import { publishAShareSnapshot, publishHotListSnapshot } from './publisher'
import { resetMarketCenterStore } from './store'
import { collectMarketCenterDataset } from './collector'
import { buildMarketHealthReport } from './health'
import type { AShareData } from '../../services/ashare'
import type { HotListData } from '../../services/hotlist'

function tempRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mc-local-'))
}

function sampleAShare(receivedAt: string): AShareData {
  const q = createComponentQuality('indices', {
    source: 'tencent',
    status: 'full',
    receivedAt,
    asOf: '2026-12-30',
  })
  return {
    indices: [{
      code: '000001', name: '上证指数', price: 3000, changePct: 1, changeAmt: 30,
      volume: 1, turnover: 1, high: 3010, low: 2990, open: 2995, prevClose: 2970,
    }],
    limitUpCount: 1,
    limitDownCount: 0,
    limitUpStocks: [],
    limitDownStocks: [],
    advance: 1,
    decline: 0,
    flat: 0,
    promotionRate: null,
    promotedCount: null,
    promotionTotal: null,
    volumeHistory: [],
    totalTurnover: 1,
    quality: {
      indices: q,
      breadth: q,
      limitUp: q,
      limitDown: q,
      promotion: q,
      volume: q,
    },
  }
}

function sampleHot(receivedAt: string): HotListData {
  const q = createComponentQuality('eastmoney', {
    source: 'eastmoney',
    status: 'full',
    receivedAt,
    asOf: '2026-12-30',
  })
  return {
    eastmoney: [{ rank: 1, code: '000001', name: '平安银行', changePct: 1, tags: [] }],
    ths: [],
    dragonTiger: [],
    sourceStatus: { eastmoney: q, ths: q, dragonTiger: q },
  }
}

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
  vi.restoreAllMocks()
})

describe('local mode read path', () => {
  it('serves published snapshots without calling fresh collectors', async () => {
    const receivedAt = '2026-12-30T01:00:00.000Z'
    publishAShareSnapshot(sampleAShare(receivedAt), Date.parse(receivedAt))
    publishHotListSnapshot(sampleHot(receivedAt), Date.parse(receivedAt))

    const ashareFresh = vi.fn(async () => sampleAShare(receivedAt))
    const hotFresh = vi.fn(async () => sampleHot(receivedAt))
    vi.doMock('../../services/ashare', async () => {
      const actual = await vi.importActual<typeof import('../../services/ashare')>('../../services/ashare')
      return {
        ...actual,
        collectAShareDataFresh: ashareFresh,
        fetchAShareData: async () => {
          const { readLatestAShare } = await import('./reader')
          return readLatestAShare({ allowEmpty: true }).data
        },
      }
    })
    vi.doMock('../../services/hotlist', async () => {
      const actual = await vi.importActual<typeof import('../../services/hotlist')>('../../services/hotlist')
      return {
        ...actual,
        collectHotListDataFresh: hotFresh,
        fetchHotList: async () => {
          const { readLatestHotList } = await import('./reader')
          return readLatestHotList({ allowEmpty: true }).data
        },
      }
    })

    const { readLatestAShare, readLatestHotList } = await import('./reader')
    const reads = await Promise.all([
      ...Array.from({ length: 100 }, () => Promise.resolve(readLatestAShare({ allowEmpty: true }).data)),
      ...Array.from({ length: 100 }, () => Promise.resolve(readLatestHotList({ allowEmpty: true }).data)),
    ])
    expect(reads).toHaveLength(200)
    expect(ashareFresh).not.toHaveBeenCalled()
    expect(hotFresh).not.toHaveBeenCalled()

    // Health page must also stay read-only.
    const report = buildMarketHealthReport(Date.parse(receivedAt))
    expect(report.mode).toBe('local')
    expect(report.datasets[0]?.latest?.receivedAt || report.datasets.find(d => d.dataset === 'ashare')?.latest?.receivedAt).toBe(receivedAt)
    expect(ashareFresh).not.toHaveBeenCalled()
  })

  it('keeps original times after store re-open (restart simulation)', () => {
    const receivedAt = '2026-12-29T07:30:00.000Z'
    publishAShareSnapshot(sampleAShare(receivedAt), Date.parse('2026-12-29T07:31:00.000Z'))
    const root = process.env.MARKET_CENTER_ROOT!
    const again = resetMarketCenterStore(root).readLatest('ashare')
    expect(again?.receivedAt).toBe(receivedAt)
    expect(again?.firstSeenAt).toBe(receivedAt)
  })

  it('shadow collector path refuses dedicated network collect', async () => {
    process.env.MARKET_CENTER_MODE = 'shadow'
    resetMarketCenterModeCache()
    const result = await collectMarketCenterDataset('ashare')
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.skipped).toBe(true)
  })

  it('empty local store returns waiting payload, not fabricated quotes', async () => {
    const { readLatestAShare } = await import('./reader')
    const { data } = readLatestAShare({ allowEmpty: true })
    expect(data.indices).toEqual([])
    expect(data.quality.indices.status).toBe('unavailable')
    expect(data.limitUpCount).toBeNull()
  })
})

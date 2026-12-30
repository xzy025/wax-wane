import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createComponentQuality } from '../dataQuality'
import { sha256Json } from './hash'
import { resetMarketCenterHealthStore } from './healthStore'
import { publishAShareSnapshot } from './publisher'
import { resetMarketCenterStore } from './store'
import type { AShareData } from '../../services/ashare'

function tempRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mc-store-'))
}

function sampleAShare(receivedAt: string): AShareData {
  const q = createComponentQuality('indices', {
    source: 'tencent',
    status: 'full',
    receivedAt,
    providerAt: null,
    asOf: '2026-12-30',
  })
  return {
    indices: [{
      code: '000001', name: '上证指数', price: 3000, changePct: 1, changeAmt: 30,
      volume: 1, turnover: 1, high: 3010, low: 2990, open: 2995, prevClose: 2970,
    }],
    limitUpCount: 10,
    limitDownCount: 2,
    limitUpStocks: [],
    limitDownStocks: [],
    advance: 2000,
    decline: 1000,
    flat: 100,
    promotionRate: 0.1,
    promotedCount: 5,
    promotionTotal: 50,
    volumeHistory: [],
    totalTurnover: 1e12,
    quality: {
      indices: q,
      breadth: q,
      limitUp: q,
      limitDown: q,
      promotion: { ...q, component: 'promotion', derived: true },
      volume: q,
    },
  }
}

afterEach(() => {
  delete process.env.MARKET_CENTER_ROOT
})

describe('market-center store', () => {
  it('atomically publishes and preserves original receivedAt across reload', () => {
    const root = tempRoot()
    process.env.MARKET_CENTER_ROOT = root
    const store = resetMarketCenterStore(root)
    resetMarketCenterHealthStore(root)

    const receivedAt = '2026-12-30T02:15:00.000Z'
    const data = sampleAShare(receivedAt)
    publishAShareSnapshot(data, Date.parse('2026-12-30T02:16:00.000Z'))

    // Simulate process restart with a new store instance.
    const store2 = resetMarketCenterStore(root)
    const latest = store2.readLatest<AShareData>('ashare')
    expect(latest).not.toBeNull()
    expect(latest!.receivedAt).toBe(receivedAt)
    expect(latest!.firstSeenAt).toBe(receivedAt)
    expect(latest!.payloadHash).toBe(sha256Json(data))
    expect(latest!.payload.indices[0]?.name).toBe('上证指数')
  })

  it('does not let an older write advance latest', () => {
    const root = tempRoot()
    process.env.MARKET_CENTER_ROOT = root
    resetMarketCenterStore(root)
    resetMarketCenterHealthStore(root)

    publishAShareSnapshot(sampleAShare('2026-12-30T03:00:00.000Z'), Date.parse('2026-12-30T03:00:00.000Z'))
    const afterNew = resetMarketCenterStore(root).readLatest('ashare')!
    publishAShareSnapshot(sampleAShare('2026-12-30T02:00:00.000Z'), Date.parse('2026-12-30T02:00:00.000Z'))
    const afterOld = resetMarketCenterStore(root).readLatest('ashare')!
    expect(afterOld.snapshotId).toBe(afterNew.snapshotId)
    expect(afterOld.receivedAt).toBe('2026-12-30T03:00:00.000Z')
  })

  it('rejects path traversal dataset/date', () => {
    const root = tempRoot()
    const store = resetMarketCenterStore(root)
    expect(() => store.readSnapshot('ashare', '../etc/passwd')).toThrow(/Invalid/)
    expect(() => store.listSnapshotPaths('ashare', '2026/12/30')).toThrow()
  })

  it('failure health does not clear last success', () => {
    const root = tempRoot()
    process.env.MARKET_CENTER_ROOT = root
    resetMarketCenterStore(root)
    const health = resetMarketCenterHealthStore(root)
    publishAShareSnapshot(sampleAShare('2026-12-30T04:00:00.000Z'), Date.parse('2026-12-30T04:00:00.000Z'))
    const success = health.readDataset('ashare')
    expect(success.lastSuccessAt).toBeTruthy()
    health.recordFailure({ dataset: 'ashare', kind: 'timeout', errorClass: 'Timeout' })
    const after = health.readDataset('ashare')
    expect(after.lastSuccessAt).toBe(success.lastSuccessAt)
    expect(after.lastSuccessSnapshotId).toBe(success.lastSuccessSnapshotId)
    expect(after.consecutiveFailures).toBe(1)
    expect(after.failureKind).toBe('timeout')
  })
})

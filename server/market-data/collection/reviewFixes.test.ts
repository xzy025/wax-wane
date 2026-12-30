import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createComponentQuality, unavailableComponent } from '../dataQuality'
import { collectMarketCenterDataset } from './collector'
import { drainLockRecoveryEvents, lockFilePath, tryAcquireDatasetLock } from './lock'
import { resetMarketCenterHealthStore } from './healthStore'
import { resetMarketCenterModeCache } from './mode'
import { publishAShareSnapshot } from './publisher'
import {
  isValidStrategyMarketInput,
  readAShareAsOf,
  readLatestAShare,
} from './reader'
import { resetMarketCenterSchedulerState, runMarketCenterSchedulerTick, collectionSlotId } from './scheduler'
import { hasCollectionSlotClaim, tryClaimCollectionSlot } from './slotDedup'
import { resetMarketCenterStore } from './store'
import { evaluateSnapshotFreshness } from './freshness'
import type { AShareData } from '../../services/ashare'
import type { HotListData } from '../../services/hotlist'

function tempRoot(prefix = 'mc-review-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function sampleAShare(receivedAt: string, overrides: Partial<AShareData> = {}): AShareData {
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
      breadth: { ...q, component: 'breadth' },
      limitUp: { ...q, component: 'limitUp' },
      limitDown: { ...q, component: 'limitDown' },
      promotion: { ...q, component: 'promotion', derived: true },
      volume: { ...q, component: 'volume' },
    },
    ...overrides,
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

afterEach(() => {
  delete process.env.MARKET_CENTER_ROOT
  delete process.env.MARKET_CENTER_MODE
  resetMarketCenterModeCache()
  resetMarketCenterSchedulerState()
  vi.restoreAllMocks()
})

describe('MD-001 review fixes', () => {
  it('P0-1: expired / wrong-day snapshots demote from full and reject strategy input', () => {
    const root = tempRoot()
    process.env.MARKET_CENTER_ROOT = root
    resetMarketCenterStore(root)
    resetMarketCenterHealthStore(root)

    // Publish as intraday on 2026-12-30 10:00 SH (02:00Z)
    publishAShareSnapshot(sampleAShare('2026-12-30T02:00:00.000Z'), Date.parse('2026-12-30T02:00:00.000Z'))
    const snap = resetMarketCenterStore(root).readLatest('ashare')!
    expect(snap.expiresAt).toBeTruthy()

    // Still within TTL → full / strategy ok
    const fresh = readLatestAShare({ nowMs: Date.parse('2026-12-30T02:00:30.000Z') })
    expect(fresh.stale).toBe(false)
    expect(fresh.data.quality.indices.status).toBe('full')
    expect(isValidStrategyMarketInput(fresh)).toBe(true)

    // After TTL → stale / strategy rejected
    const expired = readLatestAShare({ nowMs: Date.parse('2026-12-30T02:05:00.000Z') })
    expect(expired.stale).toBe(true)
    expect(expired.data.quality.indices.status).toBe('stale')
    expect(isValidStrategyMarketInput(expired)).toBe(false)

    const decision = evaluateSnapshotFreshness(snap, Date.parse('2026-12-31T02:00:00.000Z'))
    expect(decision.wrongTradeDate).toBe(true)
    expect(decision.rejectForStrategy).toBe(true)
    expect(decision.effectiveStatus).toBe('stale')
  })

  it('P0-2: corrupt latest falls back to previous valid snapshot as stale with original times', () => {
    const root = tempRoot()
    process.env.MARKET_CENTER_ROOT = root
    const store = resetMarketCenterStore(root)
    resetMarketCenterHealthStore(root)

    publishAShareSnapshot(sampleAShare('2026-12-30T01:00:00.000Z'), Date.parse('2026-12-30T01:00:00.000Z'))
    const first = store.readLatest('ashare')!
    publishAShareSnapshot(sampleAShare('2026-12-30T02:00:00.000Z'), Date.parse('2026-12-30T02:00:00.000Z'))
    const second = store.readLatest('ashare')!
    expect(second.snapshotId).not.toBe(first.snapshotId)

    // Corrupt the newest snapshot file and break payloadHash in pointer.
    const newestPath = path.join(root, 'ashare', second.tradeDate, second.phase, `${second.snapshotId}.json`)
    fs.writeFileSync(newestPath, '{not-json', 'utf8')
    const pointerPath = path.join(root, 'ashare', 'latest.json')
    const pointer = JSON.parse(fs.readFileSync(pointerPath, 'utf8'))
    pointer.payloadHash = 'deadbeef'
    fs.writeFileSync(pointerPath, JSON.stringify(pointer, null, 2))

    const store2 = resetMarketCenterStore(root)
    const detailed = store2.readLatestDetailed('ashare')!
    expect(detailed.recoveredFromCorruption).toBe(true)
    expect(detailed.stale).toBe(true)
    expect(detailed.snapshot.snapshotId).toBe(first.snapshotId)
    expect(detailed.snapshot.receivedAt).toBe('2026-12-30T01:00:00.000Z')
    expect(detailed.snapshot.firstSeenAt).toBe('2026-12-30T01:00:00.000Z')

    const read = readLatestAShare()
    expect(read.recoveredFromCorruption).toBe(true)
    expect(read.stale).toBe(true)
    expect(read.snapshot!.receivedAt).toBe('2026-12-30T01:00:00.000Z')
  })

  it('P0-3: persistent slot dedup survives restart and same-minute repeat ticks', async () => {
    const root = tempRoot()
    process.env.MARKET_CENTER_ROOT = root
    process.env.MARKET_CENTER_MODE = 'local'
    resetMarketCenterModeCache()
    resetMarketCenterStore(root)
    resetMarketCenterHealthStore(root)

    const nowMs = Date.parse('2026-12-30T02:10:00.000Z') // 10:10 SH Wednesday
    const slotId = collectionSlotId('ashare', nowMs, 'intraday')
    const tradeDate = '2026-12-30'

    expect(tryClaimCollectionSlot({ root, dataset: 'ashare', tradeDate, slotId })).toBe(true)
    expect(tryClaimCollectionSlot({ root, dataset: 'ashare', tradeDate, slotId })).toBe(false)
    expect(hasCollectionSlotClaim({ root, dataset: 'ashare', tradeDate, slotId })).toBe(true)

    // Simulate process restart: in-memory state cleared, disk claim remains.
    resetMarketCenterSchedulerState()
    const calls: string[] = []
    const spy = vi.spyOn(await import('./collector'), 'collectMarketCenterDataset').mockImplementation(async (dataset) => {
      calls.push(dataset)
      return { ok: true, dataset, snapshotId: 'x', publishedAt: new Date().toISOString() }
    })

    await runMarketCenterSchedulerTick(nowMs)
    await runMarketCenterSchedulerTick(nowMs + 1_000)
    expect(calls.filter((d) => d === 'ashare')).toHaveLength(0)
    spy.mockRestore()
  })

  it('P0-4: AbortSignal reaches work, timeout discards late result, publishedAt is actual publish time', async () => {
    const root = tempRoot()
    process.env.MARKET_CENTER_ROOT = root
    process.env.MARKET_CENTER_MODE = 'local'
    resetMarketCenterModeCache()
    resetMarketCenterStore(root)
    resetMarketCenterHealthStore(root)

    let seenSignal: AbortSignal | undefined
    const started = Date.now()
    const result = await collectMarketCenterDataset('ashare', {
      nowMs: started,
      deadlineMs: 50,
      root,
      collectAShare: async (signal) => {
        seenSignal = signal
        await new Promise((r) => setTimeout(r, 200))
        if (signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' })
        return sampleAShare(new Date().toISOString())
      },
    })
    expect(seenSignal).toBeInstanceOf(AbortSignal)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.kind).toBe('timeout')
    expect(resetMarketCenterStore(root).readLatest('ashare')).toBeNull()

    // Successful publish uses actual publish time, not tick start.
    const tickStart = Date.parse('2026-12-30T02:00:00.000Z')
    const ok = await collectMarketCenterDataset('ashare', {
      nowMs: tickStart,
      deadlineMs: 5_000,
      root,
      collectAShare: async (signal) => {
        expect(signal.aborted).toBe(false)
        await new Promise((r) => setTimeout(r, 30))
        return sampleAShare('2026-12-30T02:00:00.500Z')
      },
    })
    expect(ok.ok).toBe(true)
    if (ok.ok) {
      const publishedMs = Date.parse(ok.publishedAt)
      expect(publishedMs).toBeGreaterThan(tickStart)
    }
  })

  it('P1-5: health request counters are not double-counted and record duration/sent', async () => {
    const root = tempRoot()
    process.env.MARKET_CENTER_ROOT = root
    process.env.MARKET_CENTER_MODE = 'local'
    resetMarketCenterModeCache()
    resetMarketCenterStore(root)
    const health = resetMarketCenterHealthStore(root)

    await collectMarketCenterDataset('ashare', {
      nowMs: Date.parse('2026-12-30T02:00:00.000Z'),
      root,
      collectAShare: async () => sampleAShare('2026-12-30T02:00:00.000Z'),
    })
    const after = health.readDataset('ashare')
    expect(after.requests).toBe(1)
    expect(after.sent).toBeGreaterThanOrEqual(1)
    expect(after.errors).toBe(0)
    const source = health.readSource('ashare')
    expect(source.monitored).toBe(true)
    expect(source.lastDurationMs).not.toBeNull()
  })

  it('P1-6: recovers stale lock only when owner pid is dead', () => {
    const root = tempRoot()
    const tradeDate = '2026-12-30'
    const phase = 'intraday'
    const scope = 'default'
    const lockPath = lockFilePath(root, 'ashare', tradeDate, phase, scope)
    fs.mkdirSync(path.dirname(lockPath), { recursive: true })
    fs.writeFileSync(lockPath, JSON.stringify({
      owner: 'pid:999999:ashare',
      pid: 999999,
      createdAt: new Date(Date.now() - 10 * 60_000).toISOString(),
      dataset: 'ashare',
      tradeDate,
      phase,
      scope,
    }, null, 2))
    // Force old mtime
    const past = new Date(Date.now() - 10 * 60_000)
    fs.utimesSync(lockPath, past, past)

    drainLockRecoveryEvents()
    const handle = tryAcquireDatasetLock({
      root,
      dataset: 'ashare',
      tradeDate,
      phase,
      scope,
      owner: `pid:${process.pid}:ashare`,
      staleMs: 60_000,
    })
    expect(handle).not.toBeNull()
    expect(handle!.recoveredStaleLock).toBe(true)
    const events = drainLockRecoveryEvents()
    expect(events.length).toBeGreaterThan(0)
    expect(events[0]!.previousPid).toBe(999999)
    handle!.release()

    // Living owner: current process holds a fresh lock — another owner cannot steal.
    const live = tryAcquireDatasetLock({
      root,
      dataset: 'ashare',
      tradeDate,
      phase,
      scope,
      owner: `pid:${process.pid}:ashare`,
    })
    expect(live).not.toBeNull()
    const blocked = tryAcquireDatasetLock({
      root,
      dataset: 'ashare',
      tradeDate,
      phase,
      scope,
      owner: 'pid:other:ashare',
      staleMs: 60_000,
    })
    expect(blocked).toBeNull()
    live!.release()
  })

  it('P1-7: field-level fallback preserves source/time/derived/stale', () => {
    const root = tempRoot()
    process.env.MARKET_CENTER_ROOT = root
    resetMarketCenterStore(root)
    resetMarketCenterHealthStore(root)

    const prevReceived = '2026-12-30T01:00:00.000Z'
    publishAShareSnapshot(sampleAShare(prevReceived), Date.parse(prevReceived))

    const degraded = sampleAShare('2026-12-30T02:00:00.000Z', {
      limitUpCount: null,
      limitUpStocks: null,
      quality: {
        indices: createComponentQuality('indices', { source: 'tencent', status: 'full', receivedAt: '2026-12-30T02:00:00.000Z', asOf: '2026-12-30' }),
        breadth: createComponentQuality('breadth', { source: 'tencent', status: 'full', receivedAt: '2026-12-30T02:00:00.000Z', asOf: '2026-12-30' }),
        limitUp: unavailableComponent('limitUp', 'eastmoney', 'pool failed'),
        limitDown: createComponentQuality('limitDown', { source: 'eastmoney', status: 'full', receivedAt: '2026-12-30T02:00:00.000Z', asOf: '2026-12-30' }),
        promotion: createComponentQuality('promotion', { source: 'derived', status: 'full', receivedAt: '2026-12-30T02:00:00.000Z', asOf: '2026-12-30', derived: true }),
        volume: createComponentQuality('volume', { source: 'eastmoney', status: 'full', receivedAt: '2026-12-30T02:00:00.000Z', asOf: '2026-12-30' }),
      },
    })
    // Ensure previous has limitUp stocks to fall back to
    const prev = resetMarketCenterStore(root).readLatest<AShareData>('ashare')!
    expect(prev.payload.limitUpStocks).not.toBeNull()

    publishAShareSnapshot(degraded, Date.parse('2026-12-30T02:00:00.000Z'))
    const latest = resetMarketCenterStore(root).readLatest<AShareData>('ashare')!
    expect(latest.payload.quality.limitUp.status).toBe('stale')
    expect(latest.payload.quality.limitUp.stale).toBe(true)
    expect(latest.payload.quality.limitUp.receivedAt).toBe(prevReceived)
    expect(latest.payload.quality.limitUp.source).toBe('tencent')
    expect(latest.payload.limitUpCount).toBe(10)
  })

  it('P1-8: tradeDate + asOf historical read never leaks future snapshots', () => {
    const root = tempRoot()
    process.env.MARKET_CENTER_ROOT = root
    resetMarketCenterStore(root)
    resetMarketCenterHealthStore(root)

    publishAShareSnapshot(sampleAShare('2026-12-30T01:00:00.000Z'), Date.parse('2026-12-30T01:00:00.000Z'))
    publishAShareSnapshot(sampleAShare('2026-12-30T03:00:00.000Z'), Date.parse('2026-12-30T03:00:00.000Z'))

    const asOf = readAShareAsOf({
      tradeDate: '2026-12-30',
      asOf: '2026-12-30T02:00:00.000Z',
    })
    expect(asOf.snapshot).not.toBeNull()
    expect(asOf.snapshot!.receivedAt).toBe('2026-12-30T01:00:00.000Z')
    expect(Date.parse(asOf.snapshot!.publishedAt)).toBeLessThanOrEqual(Date.parse('2026-12-30T02:00:00.000Z'))
    expect(Date.parse(asOf.snapshot!.firstSeenAt)).toBeLessThanOrEqual(Date.parse('2026-12-30T02:00:00.000Z'))
  })

  it('P1-9: HTTP integration + multiprocess contention + cross-day', async () => {
    const root = tempRoot()
    process.env.MARKET_CENTER_ROOT = root
    process.env.MARKET_CENTER_MODE = 'local'
    resetMarketCenterModeCache()
    resetMarketCenterStore(root)
    resetMarketCenterHealthStore(root)

    // Real HTTP mock market source
    const server = http.createServer((req, res) => {
      if (req.url === '/quote') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, price: 3000 }))
        return
      }
      if (req.url === '/slow') {
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true, late: true }))
        }, 300)
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as { port: number }

    const quick = await fetch(`http://127.0.0.1:${port}/quote`)
    expect(quick.ok).toBe(true)

    // Timeout fault injection against slow endpoint through collector signal
    const timed = await collectMarketCenterDataset('ashare', {
      root,
      deadlineMs: 50,
      collectAShare: async (signal) => {
        const res = await fetch(`http://127.0.0.1:${port}/slow`, { signal })
        return sampleAShare(new Date().toISOString())
      },
    })
    expect(timed.ok).toBe(false)
    if (!timed.ok) expect(timed.kind).toBe('timeout')

    // Multiprocess-style contention: two overlapping lock acquires
    const lockA = tryAcquireDatasetLock({
      root,
      dataset: 'hotlist',
      tradeDate: '2026-12-30',
      phase: 'intraday',
      scope: 'default',
      owner: `pid:${process.pid}:a`,
    })
    expect(lockA).not.toBeNull()
    const lockB = tryAcquireDatasetLock({
      root,
      dataset: 'hotlist',
      tradeDate: '2026-12-30',
      phase: 'intraday',
      scope: 'default',
      owner: `pid:${process.pid}:b`,
    })
    expect(lockB).toBeNull()
    lockA!.release()

    // Cross-day: yesterday snapshot is not valid strategy input for today
    publishAShareSnapshot(sampleAShare('2026-12-29T06:00:00.000Z'), Date.parse('2026-12-29T06:00:00.000Z'))
    // Force tradeDate on published snapshot by publishing with that day's nowMs
    const cross = readLatestAShare({ nowMs: Date.parse('2026-12-30T02:00:00.000Z') })
    expect(cross.rejectForStrategy).toBe(true)
    expect(cross.stale).toBe(true)

    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
  })
})

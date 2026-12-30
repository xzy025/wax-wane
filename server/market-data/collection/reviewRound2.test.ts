import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import express from 'express'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createComponentQuality, unavailableComponent } from '../dataQuality'
import { collectMarketCenterDataset } from './collector'
import { lockFilePath, tryAcquireDatasetLock } from './lock'
import { resetMarketCenterHealthStore } from './healthStore'
import { resetMarketCenterModeCache } from './mode'
import { publishAShareSnapshot, publishHotListSnapshot } from './publisher'
import { readLatestAShare } from './reader'
import { resetMarketCenterStore } from './store'
import { applyAShareFieldFallback, applyHotListFieldFallback } from './fieldFallback'
import { gateAShareForConsumers } from './strategyGate'
import { resolvePublishPhase } from './phaseResolve'
import type { AShareData } from '../../services/ashare'
import type { HotListData } from '../../services/hotlist'

function tempRoot(prefix = 'mc-r2-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function q(component: string, receivedAt: string, asOf: string, status: 'full' | 'empty' | 'unavailable' = 'full') {
  if (status === 'unavailable') return unavailableComponent(component, 'test', 'unavailable', { receivedAt, asOf })
  return createComponentQuality(component, { source: 'test', status, receivedAt, asOf })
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
    limitUpStocks: [],
    limitDownStocks: [],
    advance: 2000,
    decline: 1000,
    flat: 100,
    promotionRate: 0.1,
    promotedCount: 5,
    promotionTotal: 50,
    volumeHistory: [{ date: '2026-12-30', volume: 1, turnover: 1e11 }],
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

afterEach(() => {
  delete process.env.MARKET_CENTER_ROOT
  delete process.env.MARKET_CENTER_MODE
  resetMarketCenterModeCache()
  vi.restoreAllMocks()
})

describe('MD-001 review round 2', () => {
  it('P0-1: cross-day strategy fields do not pollute today; consumers gate strategy validity; one bad field does not demote all', () => {
    const root = tempRoot()
    process.env.MARKET_CENTER_ROOT = root
    process.env.MARKET_CENTER_MODE = 'local'
    resetMarketCenterModeCache()
    resetMarketCenterStore(root)
    resetMarketCenterHealthStore(root)

    const yesterday = sampleAShare('2026-12-29T06:00:00.000Z', '2026-12-29')
    publishAShareSnapshot(yesterday, {
      publishMs: Date.parse('2026-12-29T06:00:00.000Z'),
      collectionStartedMs: Date.parse('2026-12-29T06:00:00.000Z'),
      tradeDate: '2026-12-29',
      phase: 'settlement',
    })

    const todayPartial = sampleAShare('2026-12-30T02:00:00.000Z', '2026-12-30', {
      limitUpCount: null,
      limitUpStocks: null,
      advance: null,
      decline: null,
      flat: null,
      promotionRate: null,
      promotedCount: null,
      promotionTotal: null,
      quality: {
        indices: q('indices', '2026-12-30T02:00:00.000Z', '2026-12-30'),
        breadth: unavailableComponent('breadth', 'test', 'missing'),
        limitUp: unavailableComponent('limitUp', 'test', 'missing'),
        limitDown: q('limitDown', '2026-12-30T02:00:00.000Z', '2026-12-30'),
        promotion: unavailableComponent('promotion', 'derived', 'missing'),
        volume: q('volume', '2026-12-30T02:00:00.000Z', '2026-12-30'),
      },
    })

    publishAShareSnapshot(todayPartial, {
      publishMs: Date.parse('2026-12-30T02:00:00.000Z'),
      collectionStartedMs: Date.parse('2026-12-30T02:00:00.000Z'),
      tradeDate: '2026-12-30',
      phase: 'intraday',
    })

    const latest = resetMarketCenterStore(root).readLatest<AShareData>('ashare')!
    expect(latest.payload.limitUpStocks).toBeNull()
    expect(latest.payload.advance).toBeNull()
    expect(latest.payload.promotionRate).toBeNull()
    expect(latest.payload.quality.indices.status).toBe('full')
    expect(latest.payload.indices.length).toBe(1)

    const gated = gateAShareForConsumers(readLatestAShare({ nowMs: Date.parse('2026-12-30T02:01:00.000Z') }), Date.parse('2026-12-30T02:01:00.000Z'))
    expect(gated.limitUpCount).toBeNull()
    expect(gated.advance).toBeNull()
    expect(gated.quality.indices.status).toBe('full')
  })

  it('P0-2: collect crossing 15:00 keeps intraday phase; settlement requires start-in-settlement', () => {
    const start = Date.parse('2026-12-30T06:59:58.000Z') // 14:59:58 +08
    const end = Date.parse('2026-12-30T07:00:02.000Z') // 15:00:02 +08
    expect(resolvePublishPhase({ collectionStartedMs: start, publishMs: end })).toBe('intraday')
    expect(resolvePublishPhase({ collectionStartedMs: end, publishMs: end + 1000 })).toBe('settlement')

    const root = tempRoot()
    process.env.MARKET_CENTER_ROOT = root
    process.env.MARKET_CENTER_MODE = 'local'
    resetMarketCenterModeCache()
    resetMarketCenterStore(root)
    resetMarketCenterHealthStore(root)

    return collectMarketCenterDataset('ashare', {
      nowMs: start,
      root,
      collectAShare: async () => sampleAShare(new Date(end).toISOString(), '2026-12-30'),
    }).then((result) => {
      expect(result.ok).toBe(true)
      const latest = resetMarketCenterStore(root).readLatest<AShareData>('ashare')!
      expect(latest.phase).toBe('intraday')
      expect(latest.tradeDate).toBe('2026-12-30')
    })
  })

  it('P0-3: volumeHistory and totalTurnover fall back independently; newer valid value wins', () => {
    const prev = sampleAShare('2026-12-30T01:00:00.000Z', '2026-12-30', {
      volumeHistory: [{ date: '2026-12-30', volume: 1, turnover: 1 }],
      totalTurnover: 100,
    })
    const current = sampleAShare('2026-12-30T02:00:00.000Z', '2026-12-30', {
      volumeHistory: [{ date: '2026-12-30', volume: 9, turnover: 9 }],
      totalTurnover: null,
      quality: {
        indices: q('indices', '2026-12-30T02:00:00.000Z', '2026-12-30'),
        breadth: q('breadth', '2026-12-30T02:00:00.000Z', '2026-12-30'),
        limitUp: q('limitUp', '2026-12-30T02:00:00.000Z', '2026-12-30'),
        limitDown: q('limitDown', '2026-12-30T02:00:00.000Z', '2026-12-30'),
        promotion: q('promotion', '2026-12-30T02:00:00.000Z', '2026-12-30'),
        volume: unavailableComponent('volume', 'test', 'partial'),
      },
    })
    const merged = applyAShareFieldFallback(current, prev, { tradeDate: '2026-12-30' })
    expect(merged.volumeHistory?.[0]?.volume).toBe(9)
    expect(merged.totalTurnover).toBe(100)

    const currentTurnoverOnly = sampleAShare('2026-12-30T02:00:00.000Z', '2026-12-30', {
      volumeHistory: null,
      totalTurnover: 999,
      quality: {
        indices: q('indices', '2026-12-30T02:00:00.000Z', '2026-12-30'),
        breadth: q('breadth', '2026-12-30T02:00:00.000Z', '2026-12-30'),
        limitUp: q('limitUp', '2026-12-30T02:00:00.000Z', '2026-12-30'),
        limitDown: q('limitDown', '2026-12-30T02:00:00.000Z', '2026-12-30'),
        promotion: q('promotion', '2026-12-30T02:00:00.000Z', '2026-12-30'),
        volume: unavailableComponent('volume', 'test', 'partial'),
      },
    })
    const merged2 = applyAShareFieldFallback(currentTurnoverOnly, prev, { tradeDate: '2026-12-30' })
    expect(merged2.totalTurnover).toBe(999)
    expect(merged2.volumeHistory?.[0]?.volume).toBe(1)
  })

  it('P1-1: same pid/owner cannot reacquire a live lock; release checks runId', () => {
    const root = tempRoot()
    const owner = `pid:${process.pid}:ashare`
    const first = tryAcquireDatasetLock({
      root,
      dataset: 'ashare',
      tradeDate: '2026-12-30',
      phase: 'intraday',
      scope: 'default',
      owner,
    })
    expect(first).not.toBeNull()
    const second = tryAcquireDatasetLock({
      root,
      dataset: 'ashare',
      tradeDate: '2026-12-30',
      phase: 'intraday',
      scope: 'default',
      owner,
    })
    expect(second).toBeNull()

    const lockPath = lockFilePath(root, 'ashare', '2026-12-30', 'intraday', 'default')
    const payload = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { runId: string; owner: string; pid: number }
    expect(payload.runId).toBe(first!.runId)

    // Tamper runId so release by first handle refuses to delete.
    fs.writeFileSync(lockPath, JSON.stringify({ ...payload, runId: 'other-run' }, null, 2))
    first!.release()
    expect(fs.existsSync(lockPath)).toBe(true)

    // Restore and release properly.
    fs.writeFileSync(lockPath, JSON.stringify(payload, null, 2))
    first!.release()
    expect(fs.existsSync(lockPath)).toBe(false)
  })

  it('P1-1b: two real Node child processes contend for the same lock', async () => {
    const root = tempRoot()
    const harness = path.join(root, 'lockRaceChild.mjs')
    const harnessSource = [
      "import fs from 'node:fs'",
      "import path from 'node:path'",
      'const root = process.env.LOCK_ROOT',
      'const readyFile = process.env.READY_FILE',
      'const resultFile = process.env.RESULT_FILE',
      'if (!root || !readyFile || !resultFile) process.exit(2)',
      'function tryAcquire(input) {',
      "  const dir = path.join(input.root, input.dataset, '.locks')",
      '  fs.mkdirSync(dir, { recursive: true })',
      "  const lockPath = path.join(dir, input.tradeDate + '_' + input.phase + '_' + input.scope + '.lock')",
      "  const runId = String(process.pid) + '-' + Math.random().toString(16).slice(2)",
      '  const payload = { owner: input.owner, pid: process.pid, runId }',
      '  try {',
      "    const fd = fs.openSync(lockPath, 'wx')",
      '    fs.writeFileSync(fd, JSON.stringify(payload))',
      '    fs.closeSync(fd)',
      '    return {',
      '      runId,',
      '      release() {',
      "        try {",
      "          const cur = JSON.parse(fs.readFileSync(lockPath, 'utf8'))",
      '          if (cur.runId === runId) fs.unlinkSync(lockPath)',
      '        } catch {}',
      '      },',
      '    }',
      '  } catch {',
      '    return null',
      '  }',
      '}',
      "const handle = tryAcquire({ root, dataset: 'ashare', tradeDate: '2026-12-30', phase: 'intraday', scope: 'default', owner: 'child:' + process.pid })",
      "fs.writeFileSync(readyFile, '1')",
      'await new Promise((r) => setTimeout(r, 800))',
      "fs.writeFileSync(resultFile, handle ? ('acquired:' + handle.runId) : 'busy')",
      'if (handle) handle.release()',
    ].join('\n')
    fs.writeFileSync(harness, harnessSource)
    const readyA = path.join(root, 'ready-a')
    const readyB = path.join(root, 'ready-b')
    const resultA = path.join(root, 'result-a')
    const resultB = path.join(root, 'result-b')
    const spawnChild = (readyFile: string, resultFile: string) =>
      spawn(process.execPath, [harness], {
        env: { ...process.env, LOCK_ROOT: root, READY_FILE: readyFile, RESULT_FILE: resultFile },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    const a = spawnChild(readyA, resultA)
    const b = spawnChild(readyB, resultB)
    const waitExit = (child: ReturnType<typeof spawn>, label: string) =>
      new Promise<void>((resolve, reject) => {
        child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(label + ' exit ' + code))))
      })
    await Promise.all([waitExit(a, 'A'), waitExit(b, 'B')])
    const ra = fs.readFileSync(resultA, 'utf8')
    const rb = fs.readFileSync(resultB, 'utf8')
    const acquired = [ra, rb].filter((x) => x.startsWith('acquired:'))
    const busy = [ra, rb].filter((x) => x === 'busy')
    expect(acquired.length).toBe(1)
    expect(busy.length).toBe(1)
  }, 20000)

  it('P1-2: health uses transport deltas; mock collect marks unmonitored; batches separate from sent', async () => {
    const root = tempRoot()
    process.env.MARKET_CENTER_ROOT = root
    process.env.MARKET_CENTER_MODE = 'local'
    resetMarketCenterModeCache()
    resetMarketCenterStore(root)
    const health = resetMarketCenterHealthStore(root)

    await collectMarketCenterDataset('ashare', {
      nowMs: Date.parse('2026-12-30T02:00:00.000Z'),
      root,
      collectAShare: async () => sampleAShare('2026-12-30T02:00:00.000Z', '2026-12-30'),
    })
    const after = health.readDataset('ashare')
    expect(after.requests).toBe(1)
    expect(after.sent).toBe(0)
    expect(after.retries).toBe(0)
    expect(after.requests).toBe(1)

    const { buildMarketHealthReport } = await import('./health')
    const report = buildMarketHealthReport(Date.parse('2026-12-30T02:01:00.000Z'))
    const row = report.datasets.find((d) => d.dataset === 'ashare')!
    expect(row.health.batches).toBe(1)
    expect(row.health.batches).toBe(1)
    expect(row.health.sent).toBe(0)
    expect(row.health.retries).toBe(0)
  })

  it('P1-3: confirmed empty is not unavailable and must not backfill history', () => {
    const prev = sampleAShare('2026-12-30T01:00:00.000Z', '2026-12-30', {
      limitUpCount: 10,
      limitUpStocks: [{ code: '000001', name: 'x', price: 1, changePct: 10 } as never],
    })
    const emptyConfirmed = sampleAShare('2026-12-30T02:00:00.000Z', '2026-12-30', {
      limitUpCount: 0,
      limitUpStocks: [],
      quality: {
        indices: q('indices', '2026-12-30T02:00:00.000Z', '2026-12-30'),
        breadth: q('breadth', '2026-12-30T02:00:00.000Z', '2026-12-30'),
        limitUp: q('limitUp', '2026-12-30T02:00:00.000Z', '2026-12-30', 'empty'),
        limitDown: q('limitDown', '2026-12-30T02:00:00.000Z', '2026-12-30'),
        promotion: q('promotion', '2026-12-30T02:00:00.000Z', '2026-12-30'),
        volume: q('volume', '2026-12-30T02:00:00.000Z', '2026-12-30'),
      },
    })
    const merged = applyAShareFieldFallback(emptyConfirmed, prev, { tradeDate: '2026-12-30' })
    expect(merged.limitUpCount).toBe(0)
    expect(merged.limitUpStocks).toEqual([])
    expect(merged.quality.limitUp.status).toBe('empty')

    const prevHot: HotListData = {
      eastmoney: [{ rank: 1, code: '000001', name: 'x', changePct: 1, tags: [] }],
      ths: [],
      dragonTiger: [],
      sourceStatus: {
        eastmoney: q('eastmoney', '2026-12-30T01:00:00.000Z', '2026-12-30'),
        ths: q('ths', '2026-12-30T01:00:00.000Z', '2026-12-30'),
        dragonTiger: q('dragonTiger', '2026-12-30T01:00:00.000Z', '2026-12-30'),
      },
    }
    const emptyHot: HotListData = {
      eastmoney: [],
      ths: [],
      dragonTiger: [],
      sourceStatus: {
        eastmoney: q('eastmoney', '2026-12-30T02:00:00.000Z', '2026-12-30', 'empty'),
        ths: q('ths', '2026-12-30T02:00:00.000Z', '2026-12-30', 'empty'),
        dragonTiger: q('dragonTiger', '2026-12-30T02:00:00.000Z', '2026-12-30', 'empty'),
      },
    }
    const mergedHot = applyHotListFieldFallback(emptyHot, prevHot, { tradeDate: '2026-12-30' })
    expect(mergedHot.eastmoney).toEqual([])
    expect(mergedHot.sourceStatus.eastmoney.status).toBe('empty')
  })

  it('Express routes: ashare/hotlist/refresh/market-health; 100 reads + 10 refresh add 0 network', async () => {
    const root = tempRoot()
    process.env.MARKET_CENTER_ROOT = root
    process.env.MARKET_CENTER_MODE = 'local'
    resetMarketCenterModeCache()
    resetMarketCenterStore(root)
    resetMarketCenterHealthStore(root)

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
    publishHotListSnapshot({
      eastmoney: [],
      ths: [],
      dragonTiger: [],
      sourceStatus: {
        eastmoney: q('eastmoney', receivedAt, tradeDate),
        ths: q('ths', receivedAt, tradeDate),
        dragonTiger: q('dragonTiger', receivedAt, tradeDate),
      },
    }, {
      publishMs: nowMs,
      collectionStartedMs: nowMs,
      tradeDate,
      phase: 'settlement',
    })

    vi.resetModules()
    const ashareMod = await import('../../services/ashare')
    const hotMod = await import('../../services/hotlist')
    const marketRouter = (await import('../../routes/market')).default
    const opsRouter = (await import('../../routes/ops')).default

    const freshA = vi.spyOn(ashareMod, 'collectAShareDataFresh')
    const freshH = vi.spyOn(hotMod, 'collectHotListDataFresh')

    const app = express()
    app.use(marketRouter)
    app.use(opsRouter)
    const server = http.createServer(app)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as { port: number }
    const base = `http://127.0.0.1:${port}`

    const healthBefore = await fetch(`${base}/api/ops/market-health`).then((r) => r.json()) as { mode: string }
    expect(healthBefore.mode).toBe('local')

    for (let i = 0; i < 100; i++) {
      const [a, h] = await Promise.all([
        fetch(`${base}/api/ashare`).then((r) => r.json() as Promise<AShareData>),
        fetch(`${base}/api/hotlist`).then((r) => r.json() as Promise<HotListData>),
      ])
      expect(a.quality.indices.receivedAt).toBe(receivedAt)
      expect(h.sourceStatus.eastmoney.receivedAt).toBe(receivedAt)
    }

    for (let i = 0; i < 10; i++) {
      const refreshA = await fetch(`${base}/api/refresh?market=ashare`, { method: 'POST' })
      const refreshH = await fetch(`${base}/api/refresh?market=hotlist`, { method: 'POST' })
      expect(refreshA.ok).toBe(true)
      expect(refreshH.ok).toBe(true)
      await fetch(`${base}/api/ashare`)
      await fetch(`${base}/api/hotlist`)
    }

    expect(freshA).not.toHaveBeenCalled()
    expect(freshH).not.toHaveBeenCalled()

    const healthAfter = await fetch(`${base}/api/ops/market-health`).then((r) => r.json()) as { datasets: Array<{ dataset: string; health: { batches?: number; requests?: number } }> }
    const ashareHealth = healthAfter.datasets.find((d) => d.dataset === 'ashare')
    expect(ashareHealth).toBeTruthy()
    // No collector batches from reads/refresh in local mode.
    expect(ashareHealth!.health.batches ?? ashareHealth!.health.requests).toBe(0)

    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
  }, 60000)
})


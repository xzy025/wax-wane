import { getMarketCenterMode } from './mode'
import { tryAcquireDatasetLock } from './lock'
import { getMarketCenterHealthStore } from './healthStore'
import { marketCenterPhaseAt } from './phase'
import { publishAShareSnapshot, publishHotListSnapshot } from './publisher'
import { resolveMarketCenterRoot } from './paths'
import { runWithCollectionAbort } from './collectionAbort'
import { readBatchTransportTotals, readEmTransportTotals, transportDelta } from './transportMetrics'
import { runWithTransportBatch } from './outboundHttpMeter'
import { todayShanghai } from '../../lib/time'
import type { FailureKind, MarketCenterDataset } from './types'

export type CollectResult =
  | { ok: true; dataset: MarketCenterDataset; snapshotId: string; publishedAt: string }
  | { ok: false; dataset: MarketCenterDataset; kind: FailureKind; reason: string; skipped?: boolean }

function classifyError(err: unknown): { kind: FailureKind; errorClass: string } {
  const message = err instanceof Error ? err.message : String(err)
  const name = err instanceof Error ? err.name : 'Error'
  if (/timeout|Timeout|aborted|AbortError|deadline/i.test(message) || name === 'AbortError') {
    return { kind: 'timeout', errorClass: name }
  }
  if (/HTTP\s*[45]\d\d|status\s*[45]\d\d/i.test(message)) {
    return { kind: 'http', errorClass: name }
  }
  if (/ECONN|ENOTFOUND|EAI_AGAIN|fetch failed|network|socket/i.test(message)) {
    return { kind: 'transport', errorClass: name }
  }
  if (/payloadHash|schema|Invalid|validation/i.test(message)) {
    return { kind: 'validation', errorClass: name }
  }
  if (/cancel/i.test(message)) return { kind: 'cancelled', errorClass: name }
  return { kind: 'unknown', errorClass: name }
}

class CollectionTimeoutError extends Error {
  constructor(ms: number) {
    super(`collection deadline exceeded ${ms}ms`)
    this.name = 'AbortError'
  }
}

async function withCollectionDeadline<T>(
  ms: number,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ms)
  const abortPromise = new Promise<never>((_, reject) => {
    const onAbort = () => reject(new CollectionTimeoutError(ms))
    if (controller.signal.aborted) {
      onAbort()
      return
    }
    controller.signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    const result = await runWithCollectionAbort(controller.signal, () =>
      Promise.race([work(controller.signal), abortPromise]),
    )
    if (controller.signal.aborted) {
      throw new CollectionTimeoutError(ms)
    }
    return result
  } finally {
    clearTimeout(timer)
    if (!controller.signal.aborted) controller.abort()
  }
}

/**
 * Scheduler-only collect. Always hits upstream adapters (fresh), then publishes.
 * Never used by page reads in local mode.
 */

function batchDelta(
  usingInjectedCollector: boolean,
  transportBefore: ReturnType<typeof readEmTransportTotals>,
) {
  if (usingInjectedCollector) return { monitored: false, requested: 0, sent: 0, retries: 0, providers: {} }
  const batch = readBatchTransportTotals()
  if (batch) {
    return { monitored: true, requested: batch.requested, sent: batch.sent, retries: batch.retries, providers: batch.providers }
  }
  return { ...transportDelta(transportBefore, readEmTransportTotals()), providers: {} }
}

export async function collectMarketCenterDataset(
  dataset: MarketCenterDataset,
  options?: {
    nowMs?: number
    deadlineMs?: number
    owner?: string
    root?: string
    collectAShare?: (signal: AbortSignal) => Promise<unknown>
    collectHotList?: (signal: AbortSignal) => Promise<unknown>
  },
): Promise<CollectResult> {
  const mode = getMarketCenterMode()
  if (mode === 'legacy') {
    return { ok: false, dataset, kind: 'cancelled', reason: 'collector idle in legacy mode', skipped: true }
  }
  if (mode === 'shadow') {
    return { ok: false, dataset, kind: 'cancelled', reason: 'shadow mode forbids dedicated collector network path', skipped: true }
  }

  const startedMs = options?.nowMs ?? Date.now()
  const tradeDate = todayShanghai(startedMs)
  const phase = marketCenterPhaseAt(startedMs)
  const scope = 'default'
  const root = options?.root ?? resolveMarketCenterRoot()
  const owner = options?.owner ?? `pid:${process.pid}:${dataset}`
  const health = getMarketCenterHealthStore()

  const lock = tryAcquireDatasetLock({
    root,
    dataset,
    tradeDate,
    phase,
    scope,
    owner,
  })
  if (!lock) {
    health.recordFailure({ dataset, kind: 'lock', errorClass: 'lock_busy', at: new Date(startedMs).toISOString() })
    return { ok: false, dataset, kind: 'lock', reason: 'writer lock busy' }
  }

  // Logical batch counter (distinct from actual network sends).
  health.recordAttempt(dataset, new Date(startedMs).toISOString())
  const deadlineMs = options?.deadlineMs ?? 45_000
  const metricsStarted = Date.now()
  const usingInjectedCollector = Boolean(
    (dataset === 'ashare' && options?.collectAShare) ||
    (dataset === 'hotlist' && options?.collectHotList)
  )
  const transportBefore = usingInjectedCollector ? null : readEmTransportTotals()

  try {
    return await runWithTransportBatch(dataset, async () => {
    try {
    if (dataset === 'ashare') {
      const data = await withCollectionDeadline(deadlineMs, async (signal) => {
        if (options?.collectAShare) return options.collectAShare(signal)
        const { collectAShareDataFresh } = await import('../../services/ashare')
        return collectAShareDataFresh({ signal })
      })
      const publishMs = Date.now()
      const pointer = publishAShareSnapshot(data as never, {
        publishMs,
        collectionStartedMs: startedMs,
        phase,
        tradeDate,
      })
      const delta = batchDelta(usingInjectedCollector, transportBefore)
      health.recordRequestMetrics({
        dataset,
        sent: delta.sent,
        retries: delta.retries,
        networkRequested: delta.requested,
        durationMs: Date.now() - metricsStarted,
        at: pointer.publishedAt,
        transportMonitored: !usingInjectedCollector && delta.monitored,
        providers: delta.providers,
      })
      return { ok: true, dataset, snapshotId: pointer.snapshotId, publishedAt: pointer.publishedAt }
    }

    const data = await withCollectionDeadline(deadlineMs, async (signal) => {
      if (options?.collectHotList) return options.collectHotList(signal)
      const { collectHotListDataFresh } = await import('../../services/hotlist')
      return collectHotListDataFresh({ signal })
    })
    const publishMs = Date.now()
    const pointer = publishHotListSnapshot(data as never, {
      publishMs,
      collectionStartedMs: startedMs,
      phase,
      tradeDate,
    })
    const delta = batchDelta(usingInjectedCollector, transportBefore)
    health.recordRequestMetrics({
      dataset,
      sent: delta.sent,
      retries: delta.retries,
      networkRequested: delta.requested,
      durationMs: Date.now() - metricsStarted,
      at: pointer.publishedAt,
      transportMonitored: !usingInjectedCollector && delta.monitored,
      providers: delta.providers,
    })
    return { ok: true, dataset, snapshotId: pointer.snapshotId, publishedAt: pointer.publishedAt }
    } catch (err) {
    const classified = classifyError(err)
    const delta = batchDelta(usingInjectedCollector, transportBefore)
    health.recordFailure({
      dataset,
      kind: classified.kind,
      errorClass: classified.errorClass,
      at: new Date().toISOString(),
      durationMs: Date.now() - metricsStarted,
    })
    health.recordRequestMetrics({
      dataset,
      sent: delta.sent,
      retries: delta.retries,
      networkRequested: delta.requested,
      durationMs: Date.now() - metricsStarted,
      transportMonitored: !usingInjectedCollector && delta.monitored,
      failureKind: classified.kind,
      providers: delta.providers,
    })
    return {
      ok: false,
      dataset,
      kind: classified.kind,
      reason: err instanceof Error ? err.message : String(err),
    }
    }
    })
  } finally {
    lock.release()
  }
}


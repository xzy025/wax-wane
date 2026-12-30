import { getMarketCenterMode } from './mode'
import { tryAcquireDatasetLock } from './lock'
import { getMarketCenterHealthStore } from './healthStore'
import { marketCenterPhaseAt } from './phase'
import { publishAShareSnapshot, publishHotListSnapshot } from './publisher'
import { resolveMarketCenterRoot } from './paths'
import { todayShanghai } from '../../lib/time'
import type { FailureKind, MarketCenterDataset } from './types'

export type CollectResult =
  | { ok: true; dataset: MarketCenterDataset; snapshotId: string }
  | { ok: false; dataset: MarketCenterDataset; kind: FailureKind; reason: string; skipped?: boolean }

function classifyError(err: unknown): { kind: FailureKind; errorClass: string } {
  const message = err instanceof Error ? err.message : String(err)
  const name = err instanceof Error ? err.name : 'Error'
  if (/timeout|Timeout|aborted|AbortError/i.test(message) || name === 'AbortError') {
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

async function withDeadline<T>(ms: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ms)
  try {
    return await work(controller.signal)
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Scheduler-only collect. Always hits upstream adapters (fresh), then publishes.
 * Never used by page reads in local mode.
 */
export async function collectMarketCenterDataset(
  dataset: MarketCenterDataset,
  options?: { nowMs?: number; deadlineMs?: number; owner?: string; root?: string },
): Promise<CollectResult> {
  const mode = getMarketCenterMode()
  if (mode === 'legacy') {
    return { ok: false, dataset, kind: 'cancelled', reason: 'collector idle in legacy mode', skipped: true }
  }
  // shadow mode must NOT run a second network collect — only side-save from successful legacy reads.
  if (mode === 'shadow') {
    return { ok: false, dataset, kind: 'cancelled', reason: 'shadow mode forbids dedicated collector network path', skipped: true }
  }

  const nowMs = options?.nowMs ?? Date.now()
  const tradeDate = todayShanghai(nowMs)
  const phase = marketCenterPhaseAt(nowMs)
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
    health.recordFailure({ dataset, kind: 'lock', errorClass: 'lock_busy', at: new Date(nowMs).toISOString() })
    return { ok: false, dataset, kind: 'lock', reason: 'writer lock busy' }
  }

  health.recordAttempt(dataset, new Date(nowMs).toISOString())
  const deadlineMs = options?.deadlineMs ?? 45_000

  try {
    if (dataset === 'ashare') {
      const { collectAShareDataFresh } = await import('../../services/ashare')
      const data = await withDeadline(deadlineMs, async () => collectAShareDataFresh())
      const pointer = publishAShareSnapshot(data, nowMs)
      return { ok: true, dataset, snapshotId: pointer.snapshotId }
    }
    const { collectHotListDataFresh } = await import('../../services/hotlist')
    const data = await withDeadline(deadlineMs, async () => collectHotListDataFresh())
    const pointer = publishHotListSnapshot(data, nowMs)
    return { ok: true, dataset, snapshotId: pointer.snapshotId }
  } catch (err) {
    const classified = classifyError(err)
    health.recordFailure({
      dataset,
      kind: classified.kind,
      errorClass: classified.errorClass,
      at: new Date().toISOString(),
    })
    return {
      ok: false,
      dataset,
      kind: classified.kind,
      reason: err instanceof Error ? err.message : String(err),
    }
  } finally {
    lock.release()
  }
}

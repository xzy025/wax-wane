import fs from 'node:fs'
import path from 'node:path'
import { ensureDir, resolveMarketCenterRoot, safeJoin } from './paths'
import type { ProviderTransportTotals } from './outboundHttpMeter'
import type { DatasetHealthRecord, FailureKind, MarketCenterDataset, ProviderHealthRecord, SourceHealthRecord } from './types'

function atomicWrite(target: string, body: string): void {
  ensureDir(path.dirname(target))
  const tmp = `${target}.${process.pid}.tmp`
  fs.writeFileSync(tmp, body, 'utf8')
  fs.renameSync(tmp, target)
}

function defaultDatasetHealth(dataset: MarketCenterDataset, nowIso: string): DatasetHealthRecord {
  return {
    dataset,
    lastAttemptAt: null,
    lastSuccessAt: null,
    nextDueAt: null,
    failureKind: 'none',
    consecutiveFailures: 0,
    cooldownUntil: null,
    queueDepth: 0,
    lastErrorClass: null,
    lastSuccessSnapshotId: null,
    statsStartedAt: nowIso,
    requests: 0,
    sent: 0,
    retries: 0,
    errors: 0,
    networkRequested: 0,
    transportMonitored: false,
  }
}


type ProviderCounts = Omit<ProviderTransportTotals, 'errors' | 'completed'> & Partial<Pick<ProviderTransportTotals, 'errors' | 'completed'>>

function mergeProviderHealth(
  current: Record<string, ProviderHealthRecord> | undefined,
  incoming: Record<string, ProviderCounts> | undefined,
): Record<string, ProviderHealthRecord> | undefined {
  if (!incoming || Object.keys(incoming).length === 0) return current
  const next: Record<string, ProviderHealthRecord> = { ...(current ?? {}) }
  for (const [provider, totals] of Object.entries(incoming)) {
    const prev = next[provider] ?? { provider, requested: 0, sent: 0, retries: 0, errors: 0 }
    next[provider] = {
      provider,
      requested: prev.requested + Math.max(0, totals.requested),
      sent: prev.sent + Math.max(0, totals.sent),
      retries: prev.retries + Math.max(0, totals.retries),
      errors: (prev.errorsMonitored == null ? 0 : prev.errors) + Math.max(0, totals.errors ?? 0),
      errorsMonitored: totals.errors != null && totals.completed === totals.requested,
    }
  }
  return next
}

export class MarketCenterHealthStore {
  constructor(private readonly root = resolveMarketCenterRoot()) {
    ensureDir(safeJoin(this.root, 'health'))
  }

  private datasetPath(dataset: MarketCenterDataset): string {
    return safeJoin(this.root, 'health', `${dataset}.json`)
  }

  private sourcePath(source: string): string {
    return safeJoin(this.root, 'health', 'sources', `${source}.json`)
  }

  readDataset(dataset: MarketCenterDataset): DatasetHealthRecord {
    const p = this.datasetPath(dataset)
    if (!fs.existsSync(p)) return defaultDatasetHealth(dataset, new Date().toISOString())
    try {
      return JSON.parse(fs.readFileSync(p, 'utf8')) as DatasetHealthRecord
    } catch {
      return defaultDatasetHealth(dataset, new Date().toISOString())
    }
  }

  /**
   * Mark an attempt without bumping request counters again in success/failure.
   * requests increments exactly once per attempt here.
   */
  recordAttempt(dataset: MarketCenterDataset, at = new Date().toISOString()): DatasetHealthRecord {
    const current = this.readDataset(dataset)
    const next: DatasetHealthRecord = {
      ...current,
      lastAttemptAt: at,
      requests: current.requests + 1,
    }
    atomicWrite(this.datasetPath(dataset), JSON.stringify(next, null, 2))
    return next
  }

  recordSuccess(input: {
    dataset: MarketCenterDataset
    snapshotId: string
    at?: string
    nextDueAt?: string | null
  }): DatasetHealthRecord {
    const at = input.at ?? new Date().toISOString()
    const current = this.readDataset(input.dataset)
    const next: DatasetHealthRecord = {
      ...current,
      lastAttemptAt: current.lastAttemptAt ?? at,
      lastSuccessAt: at,
      nextDueAt: input.nextDueAt ?? current.nextDueAt,
      failureKind: 'none',
      consecutiveFailures: 0,
      cooldownUntil: null,
      lastErrorClass: null,
      lastSuccessSnapshotId: input.snapshotId,
      // Do NOT increment requests here — recordAttempt owns that counter.
    }
    atomicWrite(this.datasetPath(input.dataset), JSON.stringify(next, null, 2))
    return next
  }

  recordFailure(input: {
    dataset: MarketCenterDataset
    kind: FailureKind
    errorClass?: string
    at?: string
    cooldownUntil?: string | null
    nextDueAt?: string | null
    durationMs?: number
  }): DatasetHealthRecord {
    const at = input.at ?? new Date().toISOString()
    const current = this.readDataset(input.dataset)
    // Failures update health only — never clear lastSuccess*.
    const next: DatasetHealthRecord = {
      ...current,
      lastAttemptAt: current.lastAttemptAt ?? at,
      failureKind: input.kind,
      consecutiveFailures: current.consecutiveFailures + 1,
      lastErrorClass: input.errorClass ?? input.kind,
      cooldownUntil: input.cooldownUntil ?? current.cooldownUntil,
      nextDueAt: input.nextDueAt ?? current.nextDueAt,
      errors: current.errors + 1,
      // Do NOT increment requests here — recordAttempt owns that counter.
    }
    atomicWrite(this.datasetPath(input.dataset), JSON.stringify(next, null, 2))
    // Source request/error counters are owned by recordRequestMetrics so one
    // failed batch is not registered twice.
    return next
  }

  /** Record real send/retry/duration metrics after a collection attempt. */
  recordRequestMetrics(input: {
    dataset: MarketCenterDataset
    sent: number
    retries: number
    durationMs: number
    at?: string
    failureKind?: FailureKind
    networkRequested?: number
    transportMonitored?: boolean
    providers?: Record<string, ProviderCounts>
  }): DatasetHealthRecord {
    const current = this.readDataset(input.dataset)
    const monitored = input.transportMonitored === true
    const providers = mergeProviderHealth(
      current.providers,
      monitored ? input.providers : undefined,
    )
    const next: DatasetHealthRecord = {
      ...current,
      sent: monitored ? current.sent + Math.max(0, input.sent) : current.sent,
      retries: monitored ? current.retries + Math.max(0, input.retries) : current.retries,
      networkRequested: (current.networkRequested ?? 0) + (monitored ? Math.max(0, input.networkRequested ?? 0) : 0),
      transportMonitored: current.transportMonitored === true || monitored,
      providers,
    }
    atomicWrite(this.datasetPath(input.dataset), JSON.stringify(next, null, 2))
    this.recordSourceMetrics({
      source: input.dataset,
      durationMs: input.durationMs,
      sent: monitored ? input.sent : 0,
      retries: monitored ? input.retries : 0,
      networkRequested: monitored ? (input.networkRequested ?? 0) : 0,
      transportMonitored: monitored,
      error: Boolean(input.failureKind && input.failureKind !== 'none'),
      failureKind: input.failureKind,
    })
    return next
  }

  recordSourceMetrics(input: {
    source: string
    durationMs: number
    sent?: number
    retries?: number
    networkRequested?: number
    transportMonitored?: boolean
    error?: boolean
    failureKind?: FailureKind
  }): SourceHealthRecord {
    const current = this.readSource(input.source)
    const transportMonitored = current.transportMonitored === true || input.transportMonitored === true
    const next: SourceHealthRecord = {
      ...current,
      monitored: transportMonitored,
      transportMonitored,
      requests: current.requests + 1,
      sent: current.sent + Math.max(0, input.sent ?? 0),
      retries: current.retries + Math.max(0, input.retries ?? 0),
      networkRequested: (current.networkRequested ?? 0) + Math.max(0, input.networkRequested ?? 0),
      errors: current.errors + (input.error ? 1 : 0),
      lastDurationMs: input.durationMs,
    }
    const writable: SourceHealthRecord = {
      source: next.source,
      requests: next.requests,
      sent: next.sent,
      retries: next.retries,
      errors: next.errors,
      lastDurationMs: next.lastDurationMs,
      statsStartedAt: next.statsStartedAt,
      monitored: transportMonitored,
      networkRequested: next.networkRequested,
      transportMonitored,
    }
    ensureDir(safeJoin(this.root, 'health', 'sources'))
    atomicWrite(this.sourcePath(input.source), JSON.stringify(writable, null, 2))
    return writable
  }

  setNextDue(dataset: MarketCenterDataset, nextDueAt: string | null): void {
    const current = this.readDataset(dataset)
    atomicWrite(this.datasetPath(dataset), JSON.stringify({ ...current, nextDueAt }, null, 2))
  }

  readSource(source: string): SourceHealthRecord {
    const p = this.sourcePath(source)
    if (!fs.existsSync(p)) {
      return {
        source,
        requests: 0,
        sent: 0,
        retries: 0,
        errors: 0,
        lastDurationMs: null,
        statsStartedAt: new Date().toISOString(),
        monitored: false,
      }
    }
    try {
      return JSON.parse(fs.readFileSync(p, 'utf8')) as SourceHealthRecord
    } catch {
      return {
        source,
        requests: 0,
        sent: 0,
        retries: 0,
        errors: 0,
        lastDurationMs: null,
        statsStartedAt: new Date().toISOString(),
        monitored: false,
      }
    }
  }
}

let healthSingleton: MarketCenterHealthStore | null = null

export function getMarketCenterHealthStore(): MarketCenterHealthStore {
  if (!healthSingleton) healthSingleton = new MarketCenterHealthStore()
  return healthSingleton
}

export function resetMarketCenterHealthStore(root?: string): MarketCenterHealthStore {
  healthSingleton = new MarketCenterHealthStore(root ?? resolveMarketCenterRoot())
  return healthSingleton
}

import fs from 'node:fs'
import path from 'node:path'
import { ensureDir, resolveMarketCenterRoot, safeJoin } from './paths'
import type { DatasetHealthRecord, FailureKind, MarketCenterDataset, SourceHealthRecord } from './types'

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
  }
}

export class MarketCenterHealthStore {
  constructor(private readonly root = resolveMarketCenterRoot()) {
    ensureDir(safeJoin(this.root, 'health'))
  }

  private datasetPath(dataset: MarketCenterDataset): string {
    return safeJoin(this.root, 'health', `${dataset}.json`)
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
    sent?: number
  }): DatasetHealthRecord {
    const at = input.at ?? new Date().toISOString()
    const current = this.readDataset(input.dataset)
    const next: DatasetHealthRecord = {
      ...current,
      lastAttemptAt: at,
      lastSuccessAt: at,
      nextDueAt: input.nextDueAt ?? current.nextDueAt,
      failureKind: 'none',
      consecutiveFailures: 0,
      cooldownUntil: null,
      lastErrorClass: null,
      lastSuccessSnapshotId: input.snapshotId,
      requests: current.requests + (current.lastAttemptAt === at ? 0 : 1),
      sent: current.sent + (input.sent ?? 0),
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
  }): DatasetHealthRecord {
    const at = input.at ?? new Date().toISOString()
    const current = this.readDataset(input.dataset)
    // Failures update health only — never clear lastSuccess*.
    const next: DatasetHealthRecord = {
      ...current,
      lastAttemptAt: at,
      failureKind: input.kind,
      consecutiveFailures: current.consecutiveFailures + 1,
      lastErrorClass: input.errorClass ?? input.kind,
      cooldownUntil: input.cooldownUntil ?? current.cooldownUntil,
      nextDueAt: input.nextDueAt ?? current.nextDueAt,
      errors: current.errors + 1,
      requests: current.requests + (current.lastAttemptAt === at ? 0 : 1),
    }
    atomicWrite(this.datasetPath(input.dataset), JSON.stringify(next, null, 2))
    return next
  }

  setNextDue(dataset: MarketCenterDataset, nextDueAt: string | null): void {
    const current = this.readDataset(dataset)
    atomicWrite(this.datasetPath(dataset), JSON.stringify({ ...current, nextDueAt }, null, 2))
  }

  readSource(source: string): SourceHealthRecord {
    const p = safeJoin(this.root, 'health', 'sources', `${source}.json`)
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

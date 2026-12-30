import type { DataComponentQuality } from '../dataQuality'

export const MARKET_CENTER_DATASETS = ['ashare', 'hotlist'] as const
export type MarketCenterDataset = (typeof MARKET_CENTER_DATASETS)[number]

export type MarketCenterPhase = 'premarket' | 'intraday' | 'settlement' | 'historical'

export interface SnapshotComponentMeta {
  key: string
  source: string
  providerAt: string | null
  receivedAt: string | null
  status: DataComponentQuality['status'] | string
}

export interface MarketCenterSnapshot<T = unknown> {
  schemaVersion: 1
  dataset: MarketCenterDataset
  snapshotId: string
  tradeDate: string
  phase: MarketCenterPhase
  scope: string
  source: string
  providerAt: string | null
  receivedAt: string
  firstSeenAt: string
  publishedAt: string
  expiresAt: string | null
  payloadHash: string
  components: SnapshotComponentMeta[]
  payload: T
}

export interface LatestPointer {
  dataset: MarketCenterDataset
  snapshotId: string
  tradeDate: string
  phase: MarketCenterPhase
  relativePath: string
  publishedAt: string
  receivedAt: string
  firstSeenAt: string
  payloadHash: string
}

export type FailureKind =
  | 'none'
  | 'timeout'
  | 'http'
  | 'transport'
  | 'validation'
  | 'lock'
  | 'cancelled'
  | 'unknown'

export interface DatasetHealthRecord {
  dataset: MarketCenterDataset
  lastAttemptAt: string | null
  lastSuccessAt: string | null
  nextDueAt: string | null
  failureKind: FailureKind
  consecutiveFailures: number
  cooldownUntil: string | null
  queueDepth: number
  lastErrorClass: string | null
  lastSuccessSnapshotId: string | null
  statsStartedAt: string
  /** Logical collection batches (scheduler/manual attempts). */
  requests: number
  /** Actual upstream HTTP sends observed at the transport layer. */
  sent: number
  retries: number
  errors: number
  /** Actual upstream HTTP request attempts observed at the transport layer. */
  networkRequested?: number
  /** False when transport counters could not be observed. */
  transportMonitored?: boolean
  /** Per-provider transport totals for this dataset. */
  providers?: Record<string, ProviderHealthRecord>
}

export interface ProviderHealthRecord {
  errorsMonitored?: boolean
  provider: string
  requested: number
  sent: number
  retries: number
  errors: number
}

export interface SourceHealthRecord {
  source: string
  requests: number
  sent: number
  retries: number
  errors: number
  lastDurationMs: number | null
  statsStartedAt: string
  monitored: boolean
  networkRequested?: number
  transportMonitored?: boolean
}


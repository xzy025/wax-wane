import { randomUUID } from 'node:crypto'
import { todayShanghai } from '../../lib/time'
import type { AShareData } from '../../services/ashare'
import type { HotListData } from '../../services/hotlist'
import { ashareComponents, earliestReceivedAt, hotlistComponents, latestProviderAt } from './components'
import { applyAShareFieldFallback, applyHotListFieldFallback } from './fieldFallback'
import { computeExpiresAt } from './freshness'
import { sha256Json } from './hash'
import { getMarketCenterHealthStore } from './healthStore'
import { marketCenterPhaseAt } from './phase'
import { getMarketCenterStore } from './store'
import type { LatestPointer, MarketCenterDataset, MarketCenterSnapshot } from './types'

function buildSnapshot<T>(input: {
  dataset: MarketCenterDataset
  payload: T
  components: MarketCenterSnapshot['components']
  source: string
  tradeDate?: string
  phase?: MarketCenterSnapshot['phase']
  scope?: string
  nowMs?: number
  previousFirstSeenAt?: string | null
}): MarketCenterSnapshot<T> {
  const nowMs = input.nowMs ?? Date.now()
  // publishedAt must be the actual publish instant passed in by the collector.
  const publishedAt = new Date(nowMs).toISOString()
  const receivedAt = earliestReceivedAt(input.components, publishedAt)
  const firstSeenAt = input.previousFirstSeenAt && input.previousFirstSeenAt <= receivedAt
    ? input.previousFirstSeenAt
    : receivedAt
  const tradeDate = input.tradeDate ?? todayShanghai(nowMs)
  const phase = input.phase ?? marketCenterPhaseAt(nowMs)
  return {
    schemaVersion: 1,
    dataset: input.dataset,
    snapshotId: randomUUID(),
    tradeDate,
    phase,
    scope: input.scope ?? 'default',
    source: input.source,
    providerAt: latestProviderAt(input.components),
    receivedAt,
    firstSeenAt,
    publishedAt,
    expiresAt: computeExpiresAt({ tradeDate, phase, receivedAt, nowMs }),
    payloadHash: sha256Json(input.payload),
    components: input.components,
    payload: input.payload,
  }
}

export function publishAShareSnapshot(data: AShareData, nowMs = Date.now()): LatestPointer {
  const store = getMarketCenterStore()
  const previous = store.readLatest<AShareData>('ashare')
  const merged = applyAShareFieldFallback(data, previous?.payload)
  const hash = sha256Json(merged)
  const snapshot = buildSnapshot({
    dataset: 'ashare',
    payload: merged,
    components: ashareComponents(merged),
    source: 'ashare-adapters',
    nowMs,
    previousFirstSeenAt: previous && previous.payloadHash === hash ? previous.firstSeenAt : null,
  })
  const pointer = store.publish(snapshot)
  getMarketCenterHealthStore().recordSuccess({
    dataset: 'ashare',
    snapshotId: snapshot.snapshotId,
    at: snapshot.publishedAt,
  })
  return pointer
}

export function publishHotListSnapshot(data: HotListData, nowMs = Date.now()): LatestPointer {
  const store = getMarketCenterStore()
  const previous = store.readLatest<HotListData>('hotlist')
  const merged = applyHotListFieldFallback(data, previous?.payload)
  const hash = sha256Json(merged)
  const snapshot = buildSnapshot({
    dataset: 'hotlist',
    payload: merged,
    components: hotlistComponents(merged),
    source: 'hotlist-adapters',
    nowMs,
    previousFirstSeenAt: previous && previous.payloadHash === hash ? previous.firstSeenAt : null,
  })
  const pointer = store.publish(snapshot)
  getMarketCenterHealthStore().recordSuccess({
    dataset: 'hotlist',
    snapshotId: snapshot.snapshotId,
    at: snapshot.publishedAt,
  })
  return pointer
}

/** Shadow mode: persist a successful legacy read without a second upstream collect. */
export function shadowPublishDataset(dataset: MarketCenterDataset, payload: unknown, nowMs = Date.now()): void {
  if (dataset === 'ashare') {
    publishAShareSnapshot(payload as AShareData, nowMs)
    return
  }
  if (dataset === 'hotlist') {
    publishHotListSnapshot(payload as HotListData, nowMs)
  }
}

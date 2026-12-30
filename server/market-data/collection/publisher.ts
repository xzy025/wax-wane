import { randomUUID } from 'node:crypto'
import { todayShanghai } from '../../lib/time'
import type { AShareData } from '../../services/ashare'
import type { HotListData } from '../../services/hotlist'
import { ashareComponents, earliestReceivedAt, hotlistComponents, latestProviderAt } from './components'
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
  const publishedAt = new Date(nowMs).toISOString()
  const receivedAt = earliestReceivedAt(input.components, publishedAt)
  const firstSeenAt = input.previousFirstSeenAt && input.previousFirstSeenAt <= receivedAt
    ? input.previousFirstSeenAt
    : receivedAt
  return {
    schemaVersion: 1,
    dataset: input.dataset,
    snapshotId: randomUUID(),
    tradeDate: input.tradeDate ?? todayShanghai(nowMs),
    phase: input.phase ?? marketCenterPhaseAt(nowMs),
    scope: input.scope ?? 'default',
    source: input.source,
    providerAt: latestProviderAt(input.components),
    receivedAt,
    firstSeenAt,
    publishedAt,
    expiresAt: null,
    payloadHash: sha256Json(input.payload),
    components: input.components,
    payload: input.payload,
  }
}

export function publishAShareSnapshot(data: AShareData, nowMs = Date.now()): LatestPointer {
  const store = getMarketCenterStore()
  const previous = store.readLatest<AShareData>('ashare')
  const hash = sha256Json(data)
  const snapshot = buildSnapshot({
    dataset: 'ashare',
    payload: data,
    components: ashareComponents(data),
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
  const hash = sha256Json(data)
  const snapshot = buildSnapshot({
    dataset: 'hotlist',
    payload: data,
    components: hotlistComponents(data),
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

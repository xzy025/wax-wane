import { randomUUID } from 'node:crypto'
import { todayShanghai } from '../../lib/time'
import type { AShareData } from '../../services/ashare'
import type { HotListData } from '../../services/hotlist'
import { ashareComponents, earliestReceivedAt, hotlistComponents, latestProviderAt, latestReceivedAt } from './components'
import { applyAShareFieldFallback, applyHotListFieldFallback } from './fieldFallback'
import { computeExpiresAt } from './freshness'
import { sha256Json } from './hash'
import { getMarketCenterHealthStore } from './healthStore'
import { resolvePublishPhase } from './phaseResolve'
import { getMarketCenterStore } from './store'
import type { LatestPointer, MarketCenterDataset, MarketCenterPhase, MarketCenterSnapshot } from './types'

export interface PublishOptions {
  /** Actual publish instant. */
  publishMs?: number
  /** When the collection attempt started (drives phase/tradeDate). */
  collectionStartedMs?: number
  phase?: MarketCenterPhase
  tradeDate?: string
  scope?: string
}

function normalizePublishOptions(nowMsOrOpts?: number | PublishOptions): Required<Pick<PublishOptions, 'publishMs' | 'collectionStartedMs'>> & PublishOptions {
  if (typeof nowMsOrOpts === 'number' || nowMsOrOpts == null) {
    const publishMs = nowMsOrOpts ?? Date.now()
    return { publishMs, collectionStartedMs: publishMs }
  }
  const publishMs = nowMsOrOpts.publishMs ?? Date.now()
  const collectionStartedMs = nowMsOrOpts.collectionStartedMs ?? publishMs
  return { ...nowMsOrOpts, publishMs, collectionStartedMs }
}

function buildSnapshot<T>(input: {
  dataset: MarketCenterDataset
  payload: T
  components: MarketCenterSnapshot['components']
  source: string
  tradeDate: string
  phase: MarketCenterPhase
  scope?: string
  publishMs: number
  previousFirstSeenAt?: string | null
}): MarketCenterSnapshot<T> {
  const publishedAt = new Date(input.publishMs).toISOString()
  const receivedAt = earliestReceivedAt(input.components, publishedAt)
  const firstSeenAt = input.previousFirstSeenAt && input.previousFirstSeenAt <= receivedAt
    ? input.previousFirstSeenAt
    : receivedAt
  return {
    schemaVersion: 1,
    dataset: input.dataset,
    snapshotId: randomUUID(),
    tradeDate: input.tradeDate,
    phase: input.phase,
    scope: input.scope ?? 'default',
    source: input.source,
    providerAt: latestProviderAt(input.components),
    receivedAt,
    firstSeenAt,
    publishedAt,
    // Overall expiry follows the newest field observation so one carried old field
    // cannot expire a snapshot whose other fields were just collected.
    expiresAt: computeExpiresAt({
      tradeDate: input.tradeDate,
      phase: input.phase,
      receivedAt: latestReceivedAt(input.components, publishedAt),
      nowMs: input.publishMs,
    }),
    payloadHash: sha256Json(input.payload),
    components: input.components,
    payload: input.payload,
  }
}

export function publishAShareSnapshot(data: AShareData, nowMsOrOpts?: number | PublishOptions): LatestPointer {
  const opts = normalizePublishOptions(nowMsOrOpts)
  const tradeDate = opts.tradeDate ?? todayShanghai(opts.collectionStartedMs)
  const phase = opts.phase ?? resolvePublishPhase({
    collectionStartedMs: opts.collectionStartedMs,
    publishMs: opts.publishMs,
  })
  const store = getMarketCenterStore()
  const previous = store.readLatest<AShareData>('ashare')
  const merged = applyAShareFieldFallback(data, previous?.payload, { tradeDate })
  const hash = sha256Json(merged)
  const snapshot = buildSnapshot({
    dataset: 'ashare',
    payload: merged,
    components: ashareComponents(merged),
    source: 'ashare-adapters',
    tradeDate,
    phase,
    scope: opts.scope,
    publishMs: opts.publishMs,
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

export function publishHotListSnapshot(data: HotListData, nowMsOrOpts?: number | PublishOptions): LatestPointer {
  const opts = normalizePublishOptions(nowMsOrOpts)
  const tradeDate = opts.tradeDate ?? todayShanghai(opts.collectionStartedMs)
  const phase = opts.phase ?? resolvePublishPhase({
    collectionStartedMs: opts.collectionStartedMs,
    publishMs: opts.publishMs,
  })
  const store = getMarketCenterStore()
  const previous = store.readLatest<HotListData>('hotlist')
  const merged = applyHotListFieldFallback(data, previous?.payload, { tradeDate })
  const hash = sha256Json(merged)
  const snapshot = buildSnapshot({
    dataset: 'hotlist',
    payload: merged,
    components: hotlistComponents(merged),
    source: 'hotlist-adapters',
    tradeDate,
    phase,
    scope: opts.scope,
    publishMs: opts.publishMs,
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
export function shadowPublishDataset(
  dataset: MarketCenterDataset,
  payload: unknown,
  nowMsOrOpts?: number | PublishOptions,
): void {
  if (dataset === 'ashare') {
    publishAShareSnapshot(payload as AShareData, nowMsOrOpts)
    return
  }
  if (dataset === 'hotlist') {
    publishHotListSnapshot(payload as HotListData, nowMsOrOpts)
  }
}


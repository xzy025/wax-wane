import { unavailableComponent, type DataComponentQuality } from '../dataQuality'
import type { AShareData } from '../../services/ashare'
import type { HotListData } from '../../services/hotlist'
import { evaluateFieldFreshness, evaluateSnapshotFreshness, labelHistoricalReference, markComponentsStale } from './freshness'
import { getMarketCenterStore } from './store'
import type { MarketCenterSnapshot } from './types'

export class MarketCenterEmptyError extends Error {
  constructor(dataset: string) {
    super(`Market center has no published snapshot for ${dataset}`)
    this.name = 'MarketCenterEmptyError'
  }
}

function waitingQuality(component: string, source: string): DataComponentQuality {
  return unavailableComponent(component, source, 'waiting for first market-center collection')
}

export function emptyAShareWaiting(): AShareData {
  return {
    indices: [],
    limitUpCount: null,
    limitDownCount: null,
    limitUpStocks: null,
    limitDownStocks: null,
    advance: null,
    decline: null,
    flat: null,
    promotionRate: null,
    promotedCount: null,
    promotionTotal: null,
    volumeHistory: null,
    totalTurnover: null,
    quality: {
      indices: waitingQuality('indices', 'market-center'),
      breadth: waitingQuality('breadth', 'market-center'),
      limitUp: waitingQuality('limitUp', 'market-center'),
      limitDown: waitingQuality('limitDown', 'market-center'),
      promotion: waitingQuality('promotion', 'market-center'),
      volume: waitingQuality('volume', 'market-center'),
    },
  }
}

export function emptyHotListWaiting(): HotListData {
  return {
    eastmoney: [],
    ths: [],
    dragonTiger: [],
    sourceStatus: {
      eastmoney: waitingQuality('eastmoney', 'market-center'),
      ths: waitingQuality('ths', 'market-center'),
      dragonTiger: waitingQuality('dragonTiger', 'market-center'),
    },
  }
}

export interface MarketCenterRead<T> {
  data: T
  snapshot: MarketCenterSnapshot<T> | null
  stale: boolean
  recoveredFromCorruption: boolean
  rejectForStrategy: boolean
  freshnessReasons: string[]
}

function applyAShareFreshness(
  snapshot: MarketCenterSnapshot<AShareData>,
  opts: { recoveredFromCorruption: boolean; nowMs?: number },
): MarketCenterRead<AShareData> {
  const decision = evaluateSnapshotFreshness(snapshot, opts.nowMs)
  const reason = decision.reasons[0] ?? (opts.recoveredFromCorruption ? 'recovered from corrupt latest' : 'stale')
  const payload = snapshot.payload
  let data = payload

  if (opts.recoveredFromCorruption) {
    // Corruption recovery is snapshot-wide.
    data = {
      ...payload,
      quality: markComponentsStale(payload.quality, reason),
    }
  } else {
    // Field-level freshness. One expired field must not demote unrelated fresh quotes.
    const nextQuality = { ...payload.quality }
    let touched = false
    let strategyFieldExpired = false
    const nowMs = opts.nowMs ?? Date.now()
    for (const key of Object.keys(nextQuality) as Array<keyof typeof nextQuality>) {
      const q = nextQuality[key]
      if (!q) continue
      const field = evaluateFieldFreshness(q, snapshot, nowMs, String(key))
      if (field.expired || decision.demoteFromFull) {
        nextQuality[key] = labelHistoricalReference(q, field.reason ?? reason)
        touched = true
        if (key === 'limitUp' || key === 'limitDown' || key === 'breadth' || key === 'promotion') {
          strategyFieldExpired = true
        }
      }
    }
    if (touched) data = { ...payload, quality: nextQuality }
    ;(data as AShareData & { strategyFieldExpired?: boolean }).strategyFieldExpired = strategyFieldExpired
  }

  const stale = decision.demoteFromFull || opts.recoveredFromCorruption
  const strategyFieldExpired = Boolean((data as AShareData & { strategyFieldExpired?: boolean }).strategyFieldExpired)
  if ('strategyFieldExpired' in (data as object)) {
    const { strategyFieldExpired: _drop, ...rest } = data as AShareData & { strategyFieldExpired?: boolean }
    data = rest
  }
  return {
    data,
    snapshot,
    stale,
    recoveredFromCorruption: opts.recoveredFromCorruption,
    rejectForStrategy: decision.rejectForStrategy || opts.recoveredFromCorruption || strategyFieldExpired,
    freshnessReasons: [
      ...decision.reasons,
      ...(opts.recoveredFromCorruption ? ['recovered from corrupt latest'] : []),
    ],
  }
}

function applyHotListFreshness(
  snapshot: MarketCenterSnapshot<HotListData>,
  opts: { recoveredFromCorruption: boolean; nowMs?: number },
): MarketCenterRead<HotListData> {
  const decision = evaluateSnapshotFreshness(snapshot, opts.nowMs)
  const reason = decision.reasons[0] ?? (opts.recoveredFromCorruption ? 'recovered from corrupt latest' : 'stale')
  const payload = snapshot.payload
  let data = payload

  if (opts.recoveredFromCorruption) {
    data = {
      ...payload,
      sourceStatus: markComponentsStale(payload.sourceStatus, reason),
    }
  } else {
    const nextStatus = { ...payload.sourceStatus }
    let touched = false
    const nowMs = opts.nowMs ?? Date.now()
    for (const key of Object.keys(nextStatus) as Array<keyof typeof nextStatus>) {
      const q = nextStatus[key]
      const field = evaluateFieldFreshness(q, snapshot, nowMs, String(key))
      if (field.expired || decision.demoteFromFull) {
        nextStatus[key] = labelHistoricalReference(q, field.reason ?? reason)
        touched = true
      }
    }
    if (touched) data = { ...payload, sourceStatus: nextStatus }
  }

  const stale = decision.demoteFromFull || opts.recoveredFromCorruption
  return {
    data,
    snapshot,
    stale,
    recoveredFromCorruption: opts.recoveredFromCorruption,
    rejectForStrategy: decision.rejectForStrategy || opts.recoveredFromCorruption,
    freshnessReasons: [
      ...decision.reasons,
      ...(opts.recoveredFromCorruption ? ['recovered from corrupt latest'] : []),
    ],
  }
}

export function readLatestAShare(options?: {
  allowEmpty?: boolean
  nowMs?: number
}): MarketCenterRead<AShareData> {
  const detailed = getMarketCenterStore().readLatestDetailed<AShareData>('ashare')
  if (!detailed) {
    if (options?.allowEmpty) {
      return {
        data: emptyAShareWaiting(),
        snapshot: null,
        stale: false,
        recoveredFromCorruption: false,
        rejectForStrategy: true,
        freshnessReasons: ['empty'],
      }
    }
    throw new MarketCenterEmptyError('ashare')
  }
  return applyAShareFreshness(detailed.snapshot, {
    recoveredFromCorruption: detailed.recoveredFromCorruption,
    nowMs: options?.nowMs,
  })
}

export function readLatestHotList(options?: {
  allowEmpty?: boolean
  nowMs?: number
}): MarketCenterRead<HotListData> {
  const detailed = getMarketCenterStore().readLatestDetailed<HotListData>('hotlist')
  if (!detailed) {
    if (options?.allowEmpty) {
      return {
        data: emptyHotListWaiting(),
        snapshot: null,
        stale: false,
        recoveredFromCorruption: false,
        rejectForStrategy: true,
        freshnessReasons: ['empty'],
      }
    }
    throw new MarketCenterEmptyError('hotlist')
  }
  return applyHotListFreshness(detailed.snapshot, {
    recoveredFromCorruption: detailed.recoveredFromCorruption,
    nowMs: options?.nowMs,
  })
}

/** Point-in-time read: never returns snapshots with firstSeenAt/publishedAt after asOf. */
export function readAShareAsOf(input: {
  tradeDate: string
  asOf: string
  allowEmpty?: boolean
}): MarketCenterRead<AShareData> {
  const snapshot = getMarketCenterStore().readAsOf<AShareData>('ashare', input)
  if (!snapshot) {
    if (input.allowEmpty) {
      return {
        data: emptyAShareWaiting(),
        snapshot: null,
        stale: true,
        recoveredFromCorruption: false,
        rejectForStrategy: true,
        freshnessReasons: ['no snapshot at asOf'],
      }
    }
    throw new MarketCenterEmptyError('ashare')
  }
  // Historical reads are not "today full"; mark stale for strategy gates.
  return applyAShareFreshness(snapshot, { recoveredFromCorruption: false, nowMs: Date.parse(input.asOf) })
}

export function readHotListAsOf(input: {
  tradeDate: string
  asOf: string
  allowEmpty?: boolean
}): MarketCenterRead<HotListData> {
  const snapshot = getMarketCenterStore().readAsOf<HotListData>('hotlist', input)
  if (!snapshot) {
    if (input.allowEmpty) {
      return {
        data: emptyHotListWaiting(),
        snapshot: null,
        stale: true,
        recoveredFromCorruption: false,
        rejectForStrategy: true,
        freshnessReasons: ['no snapshot at asOf'],
      }
    }
    throw new MarketCenterEmptyError('hotlist')
  }
  return applyHotListFreshness(snapshot, { recoveredFromCorruption: false, nowMs: Date.parse(input.asOf) })
}

/** Formal/scoring strategy must not treat expired or wrong-day snapshots as valid today. */
export function isValidStrategyMarketInput(read: Pick<MarketCenterRead<unknown>, 'rejectForStrategy' | 'stale' | 'snapshot'>): boolean {
  if (!read.snapshot) return false
  if (read.rejectForStrategy || read.stale) return false
  return true
}

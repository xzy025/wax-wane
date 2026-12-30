import { todayShanghai } from '../../lib/time'
import type { AShareData } from '../../services/ashare'
import type { HotListData } from '../../services/hotlist'
import { createComponentQuality, unavailableComponent } from '../dataQuality'
import { evaluateFieldFreshness, labelHistoricalReference } from './freshness'
import type { MarketCenterRead } from './reader'

function fieldAsOfOk(asOf: string | null | undefined, tradeDate: string): boolean {
  return Boolean(asOf && asOf === tradeDate)
}

function historicalQuality(component: string, quality: NonNullable<AShareData['quality'][keyof AShareData['quality']]>, reason: string) {
  return labelHistoricalReference({ ...quality, component }, reason)
}

/**
 * Business-consumer gate for local reads.
 * Cross-day strategy fields are cleared.
 * Same-day stale strategy fields stay available as labeled historical reference,
 * and are not valid strategy input.
 * One stale field does not clear unrelated fresh quotes.
 */
export function gateAShareForConsumers(
  read: MarketCenterRead<AShareData>,
  nowMs = Date.now(),
  options?: { forCalculation?: boolean },
): AShareData {
  const forCalculation = options?.forCalculation === true
  const today = todayShanghai(nowMs)
  const tradeDate = read.snapshot?.tradeDate ?? today
  let data = read.data
  const snapshot = read.snapshot
  const crossDay = tradeDate !== today || !snapshot

  const verdict = (component: keyof AShareData['quality']) => {
    const q = data.quality[component]
    if (!q) return { bad: true, keepHistory: false, reason: 'strategy field rejected for tradeDate/freshness' }
    if (crossDay || !fieldAsOfOk(q.asOf, today)) {
      return { bad: true, keepHistory: false, reason: 'strategy field rejected for tradeDate/freshness' }
    }
    if (forCalculation) {
      const received = Date.parse(q.receivedAt ?? '')
      if (read.stale || q.status === 'unavailable' || !Number.isFinite(received) ||
          received > nowMs || todayShanghai(received) !== today) {
        return { bad: true, keepHistory: false, reason: 'unverified calculation input' }
      }
    }
    const field = evaluateFieldFreshness(q, snapshot, nowMs, String(component))
    if (field.expired || q.stale || q.status === 'stale') {
      return { bad: true, keepHistory: true, reason: field.reason ?? 'stale strategy field' }
    }
    return { bad: false, keepHistory: false, reason: '' }
  }

  const apply = (
    component: 'breadth' | 'limitUp' | 'limitDown' | 'promotion',
    clear: (d: AShareData) => AShareData,
  ) => {
    const result = verdict(component)
    if (!result.bad) return
    if (!result.keepHistory || forCalculation) {
      data = clear(data)
      return
    }
    const current = data.quality[component]
    if (!current) {
      data = clear(data)
      return
    }
    data = {
      ...data,
      quality: {
        ...data.quality,
        [component]: historicalQuality(component, current, result.reason),
      },
    }
  }

  apply('breadth', (d) => ({
    ...d,
    advance: null,
    decline: null,
    flat: null,
    quality: {
      ...d.quality,
      breadth: unavailableComponent('breadth', d.quality.breadth.source || 'market-center', 'strategy field rejected for tradeDate/freshness', {
        asOf: d.quality.breadth.asOf,
        receivedAt: d.quality.breadth.receivedAt,
        providerAt: d.quality.breadth.providerAt,
      }),
    },
  }))

  apply('limitUp', (d) => ({
    ...d,
    limitUpCount: null,
    limitUpStocks: null,
    quality: {
      ...d.quality,
      limitUp: unavailableComponent('limitUp', d.quality.limitUp.source || 'market-center', 'strategy field rejected for tradeDate/freshness', {
        asOf: d.quality.limitUp.asOf,
        receivedAt: d.quality.limitUp.receivedAt,
        providerAt: d.quality.limitUp.providerAt,
      }),
    },
  }))

  apply('limitDown', (d) => ({
    ...d,
    limitDownCount: null,
    limitDownStocks: null,
    quality: {
      ...d.quality,
      limitDown: unavailableComponent('limitDown', d.quality.limitDown.source || 'market-center', 'strategy field rejected for tradeDate/freshness', {
        asOf: d.quality.limitDown.asOf,
        receivedAt: d.quality.limitDown.receivedAt,
        providerAt: d.quality.limitDown.providerAt,
      }),
    },
  }))

  apply('promotion', (d) => ({
    ...d,
    promotionRate: null,
    promotedCount: null,
    promotionTotal: null,
    quality: {
      ...d.quality,
      promotion: createComponentQuality('promotion', {
        source: d.quality.promotion.source || 'derived',
        status: 'unavailable',
        asOf: d.quality.promotion.asOf,
        receivedAt: d.quality.promotion.receivedAt,
        providerAt: d.quality.promotion.providerAt,
        derived: true,
        missingReasons: ['strategy field rejected for tradeDate/freshness'],
        warnings: ['strategy field rejected for tradeDate/freshness'],
      }),
    },
  }))

  // MCP indices are returned without quality metadata. Never expose a rejected
  // observation as a live quote. Older snapshots may lack turnover diagnostics.
  if (forCalculation) {
    if (verdict('indices').bad) data = { ...data, indices: [] }
    // Snapshots from older writers could stamp yesterday's sum with today's date.
    const datesMatch = ['000001', '399001'].every(code =>
      read.data.indices.find(index => index.code === code)?.dataAsOf === today)
    if (!datesMatch || verdict('totalTurnover').bad) data = { ...data, totalTurnover: null }
  }
  return data
}

/**
 * Ladder and sentiment calculations must not consume expired strategy values.
 * Display reads may still keep a labeled historical reference.
 */
export function gateAShareForCalculation(
  read: MarketCenterRead<AShareData>,
  nowMs = Date.now(),
): AShareData {
  return gateAShareForConsumers(read, nowMs, { forCalculation: true })
}

export function gateHotListForConsumers(
  read: MarketCenterRead<HotListData>,
  nowMs = Date.now(),
): HotListData {
  const today = todayShanghai(nowMs)
  const snapshot = read.snapshot
  let data = read.data
  for (const key of ['eastmoney', 'ths', 'dragonTiger'] as const) {
    const q = data.sourceStatus[key]
    if (!snapshot || (q.asOf && q.asOf !== today) || (snapshot.tradeDate !== today)) {
      data = {
        ...data,
        [key]: [],
        sourceStatus: {
          ...data.sourceStatus,
          [key]: unavailableComponent(key, q.source || 'market-center', 'cross-day hotlist rejected', {
            asOf: q.asOf,
            receivedAt: q.receivedAt,
            providerAt: q.providerAt,
          }),
        },
      }
      continue
    }
    const field = evaluateFieldFreshness(q, snapshot, nowMs, key)
    if (field.expired || q.stale || q.status === 'stale') {
      data = {
        ...data,
        sourceStatus: {
          ...data.sourceStatus,
          [key]: labelHistoricalReference(q, field.reason ?? 'stale hotlist source'),
        },
      }
    }
  }
  return data
}

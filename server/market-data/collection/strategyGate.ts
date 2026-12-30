import { todayShanghai } from '../../lib/time'
import type { AShareData } from '../../services/ashare'
import type { HotListData } from '../../services/hotlist'
import { createComponentQuality, unavailableComponent } from '../dataQuality'
import type { MarketCenterRead } from './reader'
import { isValidStrategyMarketInput } from './reader'

function fieldAsOfOk(asOf: string | null | undefined, tradeDate: string): boolean {
  return Boolean(asOf && asOf === tradeDate)
}

/**
 * Business-consumer gate for local/shadow reads.
 * Rejects whole-snapshot strategy input when marked, and independently clears
 * cross-day or invalid strategy fields without demoting unrelated fresh quotes.
 */
export function gateAShareForConsumers(
  read: MarketCenterRead<AShareData>,
  nowMs = Date.now(),
): AShareData {
  const today = todayShanghai(nowMs)
  const tradeDate = read.snapshot?.tradeDate ?? today
  let data = read.data

  const rejectAllStrategy = !isValidStrategyMarketInput(read) || tradeDate !== today

  const scrub = (
    enabled: boolean,
    component: keyof AShareData['quality'],
    clear: (d: AShareData) => AShareData,
  ) => {
    const q = data.quality[component]
    const bad = enabled || !fieldAsOfOk(q.asOf, today)
    if (!bad) return
    data = clear(data)
  }

  scrub(rejectAllStrategy, 'breadth', (d) => ({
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

  scrub(rejectAllStrategy, 'limitUp', (d) => ({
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

  scrub(rejectAllStrategy, 'limitDown', (d) => ({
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

  scrub(rejectAllStrategy, 'promotion', (d) => ({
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

  return data
}

export function gateHotListForConsumers(
  read: MarketCenterRead<HotListData>,
  nowMs = Date.now(),
): HotListData {
  if (isValidStrategyMarketInput(read)) {
    const today = todayShanghai(nowMs)
    let data = read.data
    for (const key of ['eastmoney', 'ths', 'dragonTiger'] as const) {
      const q = data.sourceStatus[key]
      if (q.asOf && q.asOf !== today) {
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
      }
    }
    return data
  }
  // Whole snapshot rejected for strategy — keep display lists but mark sources unavailable for scoring.
  const data = read.data
  const stamp = (key: 'eastmoney' | 'ths' | 'dragonTiger') =>
    unavailableComponent(key, data.sourceStatus[key].source || 'market-center', 'strategy input rejected', {
      asOf: data.sourceStatus[key].asOf,
      receivedAt: data.sourceStatus[key].receivedAt,
      providerAt: data.sourceStatus[key].providerAt,
    })
  return {
    ...data,
    sourceStatus: {
      eastmoney: stamp('eastmoney'),
      ths: stamp('ths'),
      dragonTiger: stamp('dragonTiger'),
    },
  }
}


import { unavailableComponent, type DataComponentQuality } from '../dataQuality'
import type { AShareData } from '../../services/ashare'
import type { HotListData } from '../../services/hotlist'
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

export function readLatestAShare(options?: { allowEmpty?: boolean }): {
  data: AShareData
  snapshot: MarketCenterSnapshot<AShareData> | null
} {
  const snapshot = getMarketCenterStore().readLatest<AShareData>('ashare')
  if (!snapshot) {
    if (options?.allowEmpty) return { data: emptyAShareWaiting(), snapshot: null }
    throw new MarketCenterEmptyError('ashare')
  }
  return { data: snapshot.payload, snapshot }
}

export function readLatestHotList(options?: { allowEmpty?: boolean }): {
  data: HotListData
  snapshot: MarketCenterSnapshot<HotListData> | null
} {
  const snapshot = getMarketCenterStore().readLatest<HotListData>('hotlist')
  if (!snapshot) {
    if (options?.allowEmpty) return { data: emptyHotListWaiting(), snapshot: null }
    throw new MarketCenterEmptyError('hotlist')
  }
  return { data: snapshot.payload, snapshot }
}

import { getLastTradingDay } from '../utils/marketHistory'
import { fetchWithTimeout } from '../utils/fetchWithTimeout'
import { useDatedQuotes } from './useDatedQuotes'

export interface IndexQuote {
  code: string
  name: string
  price: number
  changePct: number
  changeAmt: number
  volume: number
  turnover: number
  high: number
  low: number
  open: number
  prevClose: number
}

export interface VolumeRecord {
  date: string
  volume: number
  turnover: number
}

export type MarketDataStatus = 'full' | 'degraded' | 'stale' | 'unavailable'

export interface DataComponentQuality {
  component: string
  source: string
  status: MarketDataStatus
  providerAt: string | null
  receivedAt: string | null
  asOf: string | null
  stale: boolean
  warnings: string[]
  missingReasons: string[]
  derived?: boolean
}

export interface AShareData {
  indices: IndexQuote[]
  limitUpCount: number | null
  limitDownCount: number | null
  advance: number | null
  decline: number | null
  flat: number | null
  promotionRate: number | null
  promotedCount: number | null
  promotionTotal: number | null
  volumeHistory: VolumeRecord[] | null
  /** 沪深两市当日总成交额 (元) = 上证综指 + 深证成指; null if unknown. */
  totalTurnover: number | null
  quality?: {
    indices: DataComponentQuality
    breadth: DataComponentQuality
    limitUp: DataComponentQuality
    limitDown: DataComponentQuality
    promotion: DataComponentQuality
    volume: DataComponentQuality
  }
}

export interface AShareResult {
  data: AShareData | null
  loading: boolean
  error: string | null
  lastUpdated: Date | null
  status: MarketDataStatus
  refresh: () => void
}

// ── Profitability score ────────────────────────────────────

export function calcProfitabilityScore(
  limitUp: number | null,
  limitDown: number | null,
  advance: number | null,
  decline: number | null,
): number | null {
  if (limitUp == null || limitDown == null || advance == null || decline == null) return null
  const limitRatio = limitUp / Math.max(limitDown, 1)
  const adRatio = advance / Math.max(decline, 1)
  const cappedLimit = Math.min(limitRatio, 5)
  const cappedAD = Math.min(adRatio, 5)
  const limitBonus = Math.min(limitUp, 100) / 100
  return Math.round((cappedLimit / 5) * 40 + (cappedAD / 5) * 40 + limitBonus * 20)
}

function responseStatus(data: AShareData, date: string): MarketDataStatus {
  const components = data.quality ? Object.values(data.quality) : []
  if (components.some(item => item?.stale || item?.status === 'stale' || (item?.asOf && item.asOf !== date))) {
    return 'stale'
  }
  // Legacy caches can be displayed, but without evidence they aren't full.
  const quality = data.quality
  if (!quality || [quality.indices, quality.breadth, quality.limitUp, quality.limitDown, quality.promotion, quality.volume]
    .some(item => item?.status !== 'full')) return 'degraded'
  return 'full'
}

async function fetchAShareQuotes(signal: AbortSignal): Promise<AShareData> {
  const res = await fetchWithTimeout('/api/ashare', 15_000, { signal })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

export function useAShareData(date: string = getLastTradingDay()): AShareResult {
  return useDatedQuotes('ashare', date, fetchAShareQuotes, responseStatus)
}

export type SeatRankWindow = 20 | 60 | 120
export type SeatRankUniverse = 'all' | 'first' | 'relay'

export interface SeatRankEntry {
  seat: string
  buyCount: number
  sellCount: number
  activeDays: number
  buyShare: number | null
}

export interface SeatRankEvent {
  date: string
  code: string
  stock: string
  boards: number
  buyAmount: number | null
  sellAmount: number | null
  reasons: string[]
  reportedSeats: string[]
}

export interface SeatRankResponse {
  window: SeatRankWindow
  universe: SeatRankUniverse
  dates: string[]
  coveredDates: string[]
  pendingDates: string[]
  missingDates: { date: string; reason: string }[]
  sources: string[]
  eligibleBuyStockDays: number
  entries: SeatRankEntry[]
  events: SeatRankEvent[]
}

export interface SeatFeedbackPoint {
  date: string | null
  status: 'settled' | 'pending' | 'unavailable'
  closeReturn: number | null
  openReturn: number | null
}

export interface SeatFeedback {
  next: SeatFeedbackPoint
  fifth: SeatFeedbackPoint
}

export interface SeatFeedbackStats {
  samples: number
  pending: number
  unavailable: number
  medianExcess: number | null
  positiveShare: number | null
}

export interface SeatFeedbackSummary {
  coveredDates: number
  totalBuyEvents: number
  next: SeatFeedbackStats
  fifth: SeatFeedbackStats
}

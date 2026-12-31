import type { AuctionPlan } from './auctionPlan'

export interface FinalRow {
  code: string
  name: string
  open: number | null
  hands: number | null
  amount: number
}
export interface Final {
  date: string
  capturedAt: string
  scope: 'sample' | 'top100' | 'market'
  total: number
  rows: FinalRow[]
}
export interface AuctionStage {
  phase: '0915' | '0920' | '0925'
  status: 'missing' | 'invalid' | 'live' | 'replay' | 'partial' | 'imported'
  count: number
  requested: number
  capturedAt: string | null
  note: string
}
export interface AuctionReading {
  time: string
  price: number
  lots: number
  amount: number
  delta: number
  offset: number
  delay: number
  buy: number | null
  sell: number | null
}
export interface AuctionSample {
  code: string
  name: string
  early: AuctionReading
  locked: AuctionReading
  final: AuctionReading
  rank: number | null
  rankAmount: number | null
}

export interface AuctionWatchlist {
  capturedAt: string
  rows: {
    code: string
    name: string | null
    amount: number | null
    rank: number | null
    rankAmount: number | null
    status: 'match' | 'different' | 'uncovered' | 'unavailable' | 'unverified' | 'wrongDate'
  }[]
}

export interface AuctionResearch {
  plan?: AuctionPlan
  planWarning?: string
  watchlist?: AuctionWatchlist
  samples?: AuctionSample[]
  dates: string[]
  date: string | null
  stages: AuctionStage[]
  scope: Final['scope'] | null
  total: number
  verified: number
  amount: number
  rows: (FinalRow & {
    rank: number
    boards: number | null
    previousBroken: boolean
    price0915: number | null
    price0920: number | null
  })[]
  summary: string[]
  warnings: string[]
  preview: string
  delivery: 'disabled' | 'pending' | 'sent' | 'failed' | 'unknown'
}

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
export interface AuctionResearch {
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

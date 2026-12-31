export interface CandidateExtra {
  code: string
  name: string
  reason: '自选' | '消息' | '板块核心' | '大幅回撤'
}
export interface CandidateRow {
  code: string
  name: string
  boards: number | null
  priority: 1 | 2 | 3
  reasons: string[]
}
export interface AuctionPlan {
  signalDate: string
  targetDate: string
  generatedAt: string
  rows: CandidateRow[]
  omitted: number
  warnings: string[]
  sentiment?: {
    phase: string
    expectation: string
    evidence: string[]
    checks: string[]
  }
}

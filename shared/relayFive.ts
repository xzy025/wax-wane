/** Local historical series. Rates are in percentage points, turnover in 亿元. */
export interface RelayTrendDay {
  audit?: string
  poolSource?: 'tdx-screener' | 'tdx-bars' | 'legacy' | 'archive'
  date: string
  up: number | null
  first: number | null
  consecutive: number | null
  broken: number | null
  turnover: number | null
  high: number | null
  emotion: number | null
  brokenRate: number | null
  proxyPct: number | null
  equal: number | null
  promotion: number | null
  oneToTwo: number | null
  twoToThree: number | null
  method: 'e' | 'c' | null
  advancers: number | null
  decliners: number | null
}

export interface RelayFiveRow {
  id: string
  label: string
  unit: string
  raw: number | null
  strict: number | null
  rawFraction: string | null
  strictFraction: string | null
  reference: number | null
  scope: 'raw' | 'strict' | 'unknown'
  comparison: 'match' | 'different' | 'unavailable'
}

export interface RelayFive {
  previousDate: string | null
  rows: RelayFiveRow[]
  proxyPct: number | null
  method: 'e' | 'c' | null
  warnings: string[]
  sources: string[]
}

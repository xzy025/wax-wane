// Point-in-time investable universe. A past date never borrows today's clist,
// today's names, or today's liquidity.

export interface UniverseRow {
  code: string
  name: string
  price: number
  amount: number
  marketCap: number
}

export interface InvestableMember extends UniverseRow {
  asOfDate: string
  riskWarning: boolean
  source: 'snapshot-name' | 'snapshot-clean'
}

export type InvestableUniverse =
  | { status: 'unavailable'; reason: string; members: [] }
  | { status: 'ready'; asOfDate: string; members: InvestableMember[] }

function num(value: unknown): number {
  const parsed = typeof value === 'string' ? Number.parseFloat(value) : Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

export function rowFromClist(row: Record<string, unknown>): UniverseRow | null {
  const code = String(row.f12 ?? row.code ?? '').trim()
  const name = String(row.f14 ?? row.name ?? '').trim()
  if (!/^\d{6}$/.test(code) || !name) return null
  return {
    code,
    name,
    price: num(row.f2 ?? row.price),
    amount: num(row.f6 ?? row.amount),
    marketCap: num(row.f20 ?? row.marketCap),
  }
}

/**
 * Keep names that were investable on `asOfDate`. `observedOn` must be that
 * same date; otherwise the result is unavailable instead of a substituted list.
 */
export function selectInvestableRows(input: {
  asOfDate: string
  observedOn: string
  rows: Record<string, unknown>[]
  minAmount: number
  minMarketCap: number
}): InvestableUniverse {
  if (input.observedOn !== input.asOfDate) {
    return {
      status: 'unavailable',
      reason: '不能用其他日期的股票池或证券简称代替当时可投资宇宙',
      members: [],
    }
  }
  const members: InvestableMember[] = []
  const seen = new Set<string>()
  for (const raw of input.rows) {
    const row = rowFromClist(raw)
    if (!row || !(row.price > 0) || seen.has(row.code)) continue
    seen.add(row.code)
    if (row.amount < input.minAmount || row.marketCap < input.minMarketCap) continue
    const riskWarning = /ST|退/i.test(row.name)
    if (riskWarning) continue
    members.push({ ...row, asOfDate: input.asOfDate, riskWarning: false, source: 'snapshot-clean' })
  }
  members.sort((a, b) => a.code.localeCompare(b.code))
  return { status: 'ready', asOfDate: input.asOfDate, members }
}

import { useCallback, useEffect, useRef, useState } from 'react'
import { fetchWithTimeout } from '../utils/fetchWithTimeout'

/** 营业部一行（mirror of server Seat）。金额单位：元。 */
export interface Seat {
  name: string
  amount: number
}

/** 龙虎榜个股一行（mirror of server LhbStock）。金额单位：元。 */
export interface LhbStock {
  code: string
  name: string
  close: number
  changePct: number
  netAmt: number
  buyAmt: number
  sellAmt: number
  dealAmt: number // 龙虎榜成交额（买+卖）
  days: number // 上榜天数（当日=1；窗口=窗口内上榜次数）
  reason: string // 上榜原因
  concepts: string[] // 概念标签
  buySeats: Seat[] // 主要买入营业部
  sellSeats: Seat[] // 主要卖出营业部
}

/** 机游共振个股：机构席位与游资席位都净买入。金额单位：元。 */
export interface ResonanceStock extends LhbStock {
  instBuy: number
  instSell: number
  instNet: number // 机构席位净买入
  hotBuy: number
  hotSell: number
  hotNet: number // 游资席位净买入
  resonanceBuyAmt: number // 机构买入 + 游资买入（排序键）
}

/** 概念出现次数（供筛选 chips）。 */
export interface ConceptTally {
  name: string
  count: number
}

export interface DragonTigerSummary {
  inflowCount: number
  outflowCount: number
  totalInflow: number
  totalOutflow: number
}

export interface DragonTigerData {
  tradeDate: string
  window?: 1 | 3 | 5
  windowDates?: string[]
  buy: LhbStock[] // 主力在买（净流入）
  sell: LhbStock[] // 主力在卖（净流出）
  resonance?: ResonanceStock[] // 机游共振，按 resonanceBuyAmt 降序
  summary: DragonTigerSummary
  concepts: ConceptTally[]
  lastUpdated: string
  status?: 'provisional' | 'complete'
  fromSnapshot?: boolean
  source?: 'exchange'
  quality?: 'verified' | 'partial' | 'legacy'
  observedAt?: string
  archiveError?: boolean
}

export interface MoneyFlowResult {
  data: DragonTigerData | null
  loading: boolean
  error: string | null
  lastUpdated: Date | null
  refresh: () => void
}

type FlowSnapshot = Omit<MoneyFlowResult, 'refresh'> & { key: string }

/** An undated request means the most recent *published* board, not necessarily today. */
export function useMoneyFlow(date?: string, window: 1 | 3 | 5 = 1): MoneyFlowResult {
  const key = `${date || 'latest'}:${window}`
  const initial: FlowSnapshot = { key, data: null, error: null, loading: true, lastUpdated: null }
  const [state, setState] = useState(initial)
  const active = useRef<AbortController | null>(null)

  const load = useCallback(async (refresh: boolean) => {
    if (active.current) return
    const controller = new AbortController()
    active.current = controller
    const { signal } = controller
    setState(prev => prev.key === key ? { ...prev, loading: true, error: null }
      : { key, data: null, error: null, loading: true, lastUpdated: null })
    try {
      // Re-open historical archives without invalidating the live board.
      if (refresh && !date) {
        await fetchWithTimeout('/api/refresh?market=moneyflow', 10_000, { method: 'POST', signal }).catch(() => {})
        if (signal.aborted) return
      }
      const params = new URLSearchParams()
      if (date) params.set('date', date)
      if (window !== 1) params.set('window', String(window))
      const qs = params.toString() ? `?${params}` : ''
      const res = await fetchWithTimeout(`/api/moneyflow${qs}`, 30_000, { signal })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = (await res.json()) as DragonTigerData
      if (signal.aborted || active.current !== controller) return
      // Legacy daily snapshots may omit window. Never infer a 3/5-day aggregate.
      if (!data.tradeDate || (date && data.tradeDate !== date) || (data.window ?? 1) !== window ||
        !Array.isArray(data.buy) || !Array.isArray(data.sell) || !data.summary) {
        throw new Error('Unexpected board date, window or payload')
      }
      const timestamp = Date.parse(data.observedAt ?? data.lastUpdated)
      setState({
        key, data, loading: false, error: null,
        lastUpdated: Number.isFinite(timestamp) ? new Date(timestamp) : null,
      })
    } catch {
      if (signal.aborted || active.current !== controller) return
      setState(prev => prev.key === key
        ? { ...prev, loading: false, error: 'Failed to fetch dragon-tiger board' }
        : prev)
    } finally {
      if (active.current === controller) active.current = null
    }
  }, [date, key, window])

  useEffect(() => {
    void load(false)
    return () => {
      active.current?.abort()
      active.current = null
    }
  }, [load])

  const refresh = useCallback(() => load(true), [load])
  return { ...(state.key === key ? state : initial), refresh }
}

/** Recent trading days from /api/moneyflow/dates — feeds the date picker to block non-trading days. */
export function useTradingDates(): { dates: Set<string>; latest: string | null } {
  const [dates, setDates] = useState<Set<string>>(new Set())
  const [latest, setLatest] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const res = await fetchWithTimeout('/api/moneyflow/dates', 10_000)
        if (!res.ok) return
        const json = (await res.json()) as { dates: string[] }
        if (cancelled || !json.dates?.length) return
        setDates(new Set(json.dates))
        setLatest(json.dates[0] ?? null)
      } catch {
        // leave empty → picker falls back to weekend-only filtering
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  return { dates, latest }
}

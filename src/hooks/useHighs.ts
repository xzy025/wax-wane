import { useState, useCallback, useRef, useEffect } from 'react'
import { getLastTradingDay, getDay, saveDay } from '../utils/marketHistory'
import { fetchWithTimeout } from '../utils/fetchWithTimeout'

export interface HighStock {
  code: string
  name: string
  price: number
  changePct: number
  refHigh: number // 参考高点价格（前期高点 或 52周高点）
  gapPct: number // 距该高点 %；<=0 表示已突破
}

export interface HighsData {
  prevHigh: { count: number; stocks: HighStock[] }
  high52w: { count: number; stocks: HighStock[] }
}

export interface HighsResult {
  data: HighsData | null
  loading: boolean
  error: string | null
  refresh: () => void
}

// The kline scan behind /api/highs is slow, so allow a longer client timeout
// than the default and keep it OFF the critical /api/ashare path.
const HIGHS_TIMEOUT = 20_000

/**
 * Prior-high (前期高点) + 52-week-high (52周高点) analysis for today's strong
 * stocks. Decoupled from useAShareData so the heavy per-stock kline scan never
 * blocks or times out the core market banner. localStorage day-cache + on-demand
 * fetch for today, mirroring useSentiment.
 */
export function useHighs(date: string = getLastTradingDay()): HighsResult {
  const isLatest = date === getLastTradingDay()

  const cachedEntry = getDay(date)
  const cachedData = cachedEntry?.highs as HighsData | undefined
  const [data, setData] = useState<HighsData | null>(cachedData ?? null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const active = useRef<AbortController | null>(null)

  // The per-stock scan is opt-in. Neither a remount nor index refresh starts it.
  useEffect(() => {
    setData((getDay(date)?.highs as HighsData | undefined) ?? null)
    setLoading(false)
    setError(null)
    return () => {
      active.current?.abort()
      active.current = null
    }
  }, [date])

  const refresh = useCallback(async () => {
    if (!isLatest || date !== getLastTradingDay() || active.current) return
    const controller = new AbortController()
    active.current = controller
    setLoading(true)
    setError(null)
    try {
      const res = await fetchWithTimeout('/api/highs', HIGHS_TIMEOUT, { signal: controller.signal })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const result: HighsData = await res.json()
      if (controller.signal.aborted || date !== getLastTradingDay()) return
      setData(result)
      saveDay(date, { highs: result })
    } catch {
      if (!controller.signal.aborted) setError('Failed to fetch highs')
    } finally {
      if (active.current === controller) {
        active.current = null
        setLoading(false)
      }
    }
  }, [date, isLatest])

  return { data, loading, error, refresh }
}

import { useCallback, useRef, useEffect } from 'react'
import { getLastTradingDay } from '../utils/marketHistory'
import { fetchWithTimeout } from '../utils/fetchWithTimeout'
import { useDatedQuotes } from './useDatedQuotes'
import { getCustomStocks } from '../utils/customStocks'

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

export interface MarketData {
  indices: IndexQuote[]
  customStocks: IndexQuote[]
}

export interface MarketResult<T extends MarketData> {
  data: T | null
  loading: boolean
  error: string | null
  lastUpdated: Date | null
  status: 'full' | 'degraded' | 'stale' | 'unavailable'
  refresh: () => void
  refreshCustom: () => void
}

export interface MarketConfig<T extends MarketData> {
  /** Market id; drives the API endpoint, quote endpoint and cache key. */
  market: 'hk' | 'us'
}

function statusOfQuotes(): 'full' {
  return 'full'
}

/** HK and US share the same keyed sessions; custom quotes are live only. */
export function useMarketData<T extends MarketData>(
  config: MarketConfig<T>,
  date: string = getLastTradingDay(),
): MarketResult<T> {
  const { market } = config
  const endpoint = `/api/${market}`
  const custom = useRef<AbortController | null>(null)
  useEffect(() => () => {
    custom.current?.abort()
    custom.current = null
  }, [date, market])

  const fetchCustomStocks = useCallback(async (signal: AbortSignal): Promise<IndexQuote[]> => {
    const codes = getCustomStocks(market)
    if (!codes.length) return []
    const res = await fetchWithTimeout(`${endpoint}/quote?codes=${codes.join(',')}`, 10_000, { signal })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const json = await res.json()
    return json.quotes ?? []
  }, [market, endpoint])

  const load = useCallback(async (signal: AbortSignal): Promise<T> => {
    custom.current?.abort()
    const [res, customStocks] = await Promise.all([
      fetchWithTimeout(endpoint, 10_000, { signal }),
      fetchCustomStocks(signal).catch(() => []),
    ])
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const result = (await res.json()) as T
    return { ...result, customStocks }
  }, [endpoint, fetchCustomStocks])

  const { updateLive, isLatest, ...snapshot } = useDatedQuotes(market, date, load, statusOfQuotes)
  const refreshCustom = useCallback(async () => {
    if (!isLatest || date !== getLastTradingDay() || snapshot.loading) return
    custom.current?.abort()
    const controller = new AbortController()
    custom.current = controller
    try {
      const customStocks = await fetchCustomStocks(controller.signal)
      if (controller.signal.aborted || custom.current !== controller) return
      updateLive(data => ({ ...data, customStocks }))
    } catch {
      // Leave the same session's last-good quotes untouched.
    } finally {
      if (custom.current === controller) custom.current = null
    }
  }, [date, isLatest, snapshot.loading, fetchCustomStocks, updateLive])

  return { ...snapshot, refreshCustom }
}

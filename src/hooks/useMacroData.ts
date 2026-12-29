import { useState, useCallback, useRef, useEffect } from 'react'
import { getLastTradingDay, getDay, saveDay } from '../utils/marketHistory'
import { fetchWithTimeout } from '../utils/fetchWithTimeout'

export interface MacroIndicator {
  id: string
  value: number | null
  previousClose: number | null
  unit: string
  source?: 'twelve-data' | 'exchange-rate-api' | 'unavailable'
  status?: 'full' | 'degraded' | 'stale' | 'unavailable'
  providerAt?: string | null
  receivedAt?: string
  asOf?: string | null
  warnings?: string[]
  missingReasons?: string[]
}

export interface MacroDataResult {
  data: MacroIndicator[]
  loading: boolean
  error: string | null
  lastUpdated: Date | null
  status: 'full' | 'degraded' | 'stale' | 'unavailable'
  refresh: () => void
}

async function fetchFromBackend(): Promise<MacroIndicator[]> {
  const res = await fetchWithTimeout('/api/mcp/macro/indicators')
  if (!res.ok) throw new Error(`Macro API: ${res.status}`)
  return res.json()
}

function responseStatus(data: MacroIndicator[]): MacroDataResult['status'] {
  if (data.length === 0 || data.every((item) => item.status === 'unavailable' || item.value == null)) return 'unavailable'
  if (data.some((item) => item.status && item.status !== 'full')) return 'degraded'
  return 'full'
}

// ── Hook ───────────────────────────────────────────────────────

export function useMacroData(date: string = getLastTradingDay()): MacroDataResult {
  const isLatest = date === getLastTradingDay()

  // Initialize from cache (works for both today and past dates)
  const cachedEntry = getDay(date)
  const cachedData = cachedEntry?.macro as MacroIndicator[] | undefined
  const [data, setData] = useState<MacroIndicator[]>(cachedData ?? [])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [lastUpdated, setLastUpdated] = useState<Date | null>(
    cachedData && cachedData.length > 0 && cachedEntry?.savedAt?.macro != null ? new Date(cachedEntry.savedAt.macro) : null,
  )
  const [status, setStatus] = useState<MacroDataResult['status']>(cachedData?.length ? (isLatest ? 'stale' : responseStatus(cachedData)) : 'unavailable')
  const fetching = useRef(false)
  const latestData = useRef<MacroIndicator[]>(cachedData ?? [])
  const setCurrentData = useCallback((next: MacroIndicator[]) => {
    latestData.current = next
    setData(next)
  }, [])

  // When date changes, load from cache or fetch
  useEffect(() => {
    let cancelled = false

    const entry = getDay(date)
    const cached = entry?.macro as MacroIndicator[] | undefined

    // If cached data exists, use it (for both today and past dates)
    if (cached && cached.length > 0 && !(isLatest && entry?.revalidate?.macro)) {
      setCurrentData(cached)
      setLastUpdated(entry?.savedAt?.macro != null ? new Date(entry.savedAt.macro) : null)
      setError(null)
      setStatus(isLatest ? 'stale' : responseStatus(cached))
      setLoading(false)
      return
    }

    // Past date without cache: no data
    if (!isLatest) {
      setCurrentData([])
      setLastUpdated(null)
      setError('No archived macro data for this date')
      setStatus('unavailable')
      setLoading(false)
      return
    }

    // Today without cache: fetch from backend
    if (fetching.current) return
    fetching.current = true
    setLoading(true)
    ;(async () => {
      try {
        const result = await fetchFromBackend()
        if (cancelled) return
        setCurrentData(result)
        setLastUpdated(new Date())
        const nextStatus = responseStatus(result)
        setStatus(nextStatus)
        setError(nextStatus === 'unavailable' ? 'Macro data unavailable' : null)
        if (result.some((item) => item.value != null)) saveDay(date, { macro: result })
      } catch (e) {
        if (cancelled) return
        setCurrentData(latestData.current)
        setError(e instanceof Error ? e.message : 'Unknown error')
        setStatus(latestData.current.length ? 'stale' : 'unavailable')
      } finally {
        if (!cancelled) {
          setLoading(false)
          fetching.current = false
        }
      }
    })()

    return () => {
      cancelled = true
      fetching.current = false
    }
  }, [date, isLatest, setCurrentData])

  const refresh = useCallback(async () => {
    if (!isLatest || fetching.current) return
    fetching.current = true
    setLoading(true)
    setError(null)
    try {
      // Clear only the macro server cache first
      try { await fetch('/api/refresh?market=macro', { method: 'POST' }) } catch { /* ignore */ }
      const result = await fetchFromBackend()
      setCurrentData(result)
      setLastUpdated(new Date())
      const nextStatus = responseStatus(result)
      setStatus(nextStatus)
      setError(nextStatus === 'unavailable' ? 'Macro data unavailable' : null)
      if (result.some((item) => item.value != null)) saveDay(date, { macro: result })
    } catch (e) {
      setCurrentData(latestData.current)
      setError(e instanceof Error ? e.message : 'Unknown error')
      setStatus(latestData.current.length ? 'stale' : 'unavailable')
    } finally {
      setLoading(false)
      fetching.current = false
    }
  }, [date, isLatest, setCurrentData])

  return { data, loading, error, lastUpdated, status, refresh }
}

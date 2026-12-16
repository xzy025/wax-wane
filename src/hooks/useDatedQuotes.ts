import { useCallback, useEffect, useRef, useState } from 'react'
import { fetchWithTimeout } from '../utils/fetchWithTimeout'
import { getDay, getLastTradingDay, saveDay } from '../utils/marketHistory'

type QuoteMarket = 'ashare' | 'hk' | 'us'
type Status = 'full' | 'degraded' | 'stale' | 'unavailable'
type Quotes = { indices: unknown[]; tradeDate?: string }

interface Snapshot<T> {
  key: string
  data: T | null
  loading: boolean
  error: string | null
  lastUpdated: Date | null
  status: Status
}

function usable<T extends Quotes>(data: T | undefined, date: string): data is T {
  return !!data && Array.isArray(data.indices) && data.indices.length > 0 &&
    (!data.tradeDate || data.tradeDate === date)
}

/**
 * Both the displayed snapshot and the in-flight request belong to one session.
 * The key check protects the render before effect cleanup; the controller check
 * also protects storage when a cancelled transport still finishes parsing JSON.
 */
export function useDatedQuotes<T extends Quotes>(
  market: QuoteMarket,
  date: string,
  fetchQuotes: (signal: AbortSignal) => Promise<T>,
  classify: (data: T, date: string) => Status,
) {
  const isLatest = date === getLastTradingDay()
  const key = `${market}:${date}:${isLatest ? 'live' : 'archive'}`
  const label = market === 'ashare' ? 'A-share' : market.toUpperCase()
  const readSnapshot = useCallback((): Snapshot<T> => {
    const entry = getDay(date)
    const value = entry?.[market] as T | undefined
    const data = usable(value, date) ? value : null
    const savedAt = entry?.savedAt?.[market]
    // Revalidate aged live caches on return, not on every render or rapid remount.
    const revalidate = !!entry?.revalidate?.[market] || savedAt == null || Date.now() - savedAt >= 60_000
    return {
      key, data,
      lastUpdated: data && savedAt != null ? new Date(savedAt) : null,
      status: data ? (isLatest && revalidate ? 'stale' : classify(data, date)) : 'unavailable',
      error: !data && !isLatest ? `No archived ${label} data for this date` : null,
      loading: isLatest && (!data || revalidate),
    }
  }, [market, date, isLatest, key, label, classify])

  const [state, setState] = useState(readSnapshot)
  const active = useRef<AbortController | null>(null)
  const load = useCallback(async (refresh: boolean) => {
    if (!isLatest || active.current || date !== getLastTradingDay()) return
    const controller = new AbortController()
    active.current = controller
    const { signal } = controller
    const current = () => !signal.aborted && active.current === controller
    if (refresh) setState(prev => ({ ...prev, loading: true, error: null }))
    try {
      if (refresh) {
        await fetchWithTimeout(`/api/refresh?market=${market}`, 10_000, { method: 'POST', signal }).catch(() => {})
        if (!current()) return
      }
      const data = await fetchQuotes(signal)
      if (!current()) return
      if (date !== getLastTradingDay() || !usable(data, date)) throw new Error('Unexpected quote session')
      const status = classify(data, date)
      saveDay(date, { [market]: data })
      setState({ key, data, status, lastUpdated: new Date(), loading: false, error: null })
    } catch {
      if (!current()) return
      setState(prev => prev.key !== key ? prev : {
        ...prev, loading: false, error: `Failed to fetch ${label} data`,
        status: prev.data ? 'stale' : 'unavailable',
      })
    } finally {
      if (active.current === controller) active.current = null
    }
  }, [isLatest, date, market, label, fetchQuotes, classify, key])

  useEffect(() => {
    const snapshot = readSnapshot()
    setState(snapshot)
    if (snapshot.loading) void load(false)
    return () => {
      active.current?.abort()
      active.current = null
    }
  }, [readSnapshot, load])

  const refresh = useCallback(() => load(true), [load])
  const updateLive = useCallback((update: (data: T) => T) => {
    if (!isLatest || date !== getLastTradingDay()) return
    // A watchlist edit must not advance the index observation clock.
    setState(prev => prev.key === key && prev.data ? { ...prev, data: update(prev.data) } : prev)
  }, [key, date, isLatest])
  const snapshot = state.key === key ? state : readSnapshot()
  return { ...snapshot, refresh, updateLive, isLatest }
}

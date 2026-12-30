import { useEffect, useRef, useState } from 'react'
import { fetchWithTimeout } from '../utils/fetchWithTimeout'
import { getLastTradingDay, invalidateLiveBanners } from '../utils/marketHistory'

// The global button remounts six live modules. Allow their GETs to settle
// before invalidating all of them again, even if the POST returns immediately.
export function useMarketRefresh(date: string) {
  const [refreshKey, setRefreshKey] = useState(0)
  const [busy, setBusy] = useState(false)
  const lock = useRef(false)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const controller = useRef<AbortController | null>(null)

  useEffect(() => () => {
    controller.current?.abort()
    clearTimeout(timer.current)
  }, [])

  const refresh = async () => {
    if (date !== getLastTradingDay()) {
      setRefreshKey(k => k + 1)
      return
    }
    if (lock.current) return
    lock.current = true
    setBusy(true)
    const request = new AbortController()
    controller.current = request
    await fetchWithTimeout('/api/refresh', 10_000, {
      method: 'POST', signal: request.signal,
    }).catch(() => {})
    if (request.signal.aborted) return
    invalidateLiveBanners(date)
    setRefreshKey(k => k + 1)
    timer.current = setTimeout(() => {
      lock.current = false
      setBusy(false)
    }, 15_000)
  }

  return { refresh, refreshKey, busy: busy && date === getLastTradingDay() }
}

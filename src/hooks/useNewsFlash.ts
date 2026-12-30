import { useCallback, useEffect, useRef, useState } from 'react'
import { fetchWithTimeout } from '../utils/fetchWithTimeout'

/** Mirror of server NewsFlashStock (server/services/newsFlashNormalize.ts). */
export interface NewsFlashStock {
  code: string
  name?: string
}

/** Mirror of server NewsFlashItem. */
export interface NewsFlashItem {
  id: string
  time: string
  title: string
  summary: string
  source: 'eastmoney' | 'sina' | 'cls'
  important: boolean
  stocks: NewsFlashStock[]
  url?: string
}

/** Mirror of server NewsFlashData (server/services/newsFlash.ts)。
 *  cls 在服务端必发;此处可选仅为兼容存量测试 fixture,消费方按 === false 判失联。 */
export interface NewsFlashData {
  asof: string
  items: NewsFlashItem[]
  sources: { eastmoney: boolean; sina: boolean; cls?: boolean }
}

export interface NewsFlashHookResult {
  data: NewsFlashData | null
  loading: boolean
  error: string | null
  lastUpdated: Date | null
  /** 手动重新读取最近一次采集。 */
  refresh: () => Promise<boolean>
}

/** 只读服务端已采集的快照。页面不触发采集或定时轮询。 */
export function useNewsFlash(): NewsFlashHookResult {
  const [data, setData] = useState<NewsFlashData | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null)
  const seq = useRef(0)

  const refresh = useCallback(async (): Promise<boolean> => {
    const request = ++seq.current
    setLoading(true)
    setError(null)
    try {
      const res = await fetchWithTimeout('/api/intel/flash', 15_000)
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const json = (await res.json()) as NewsFlashData & { error?: string }
      if (json.error) throw new Error(json.error)
      if (request !== seq.current) return false
      setData(json)
      const asOf = Date.parse(json.asof)
      setLastUpdated(Number.isFinite(asOf) ? new Date(asOf) : null)
      return true
    } catch {
      if (request === seq.current) setError('flash-load-failed')
      return false
    } finally {
      if (request === seq.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refresh()
    return () => { seq.current++ }
  }, [refresh])

  return { data, loading, error, lastUpdated, refresh }
}

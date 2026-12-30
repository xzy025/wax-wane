import { AsyncLocalStorage } from 'node:async_hooks'
import { todayShanghai } from './time'

// Only fixed labels may enter public diagnostics. No URLs, symbols or query strings.
const labels = new Set(['AShare', 'HotList', 'Highs', 'DailyReview', 'MarketStructure', 'RotationTempo', 'Themes', 'MoneyFlow', 'Screener', 'LimitLadder'])
const origin = new AsyncLocalStorage<string>()
export function withCollector<T>(name: string | undefined, fetcher: () => T): T {
  return name && labels.has(name) ? origin.run(name, fetcher) : fetcher()
}

function label(url: string) {
  const { hostname, pathname } = new URL(url)
  if (hostname === 'np-weblist.eastmoney.com') return 'NewsFlash'
  const moduleName = origin.getStore()
  if (moduleName) return moduleName
  if (pathname.includes('kline')) return 'Kline'
  if (pathname.includes('Topic')) return 'LimitPool'
  if (hostname.startsWith('datacenter')) return 'DataCenter'
  return 'Other'
}

function counters() {
  return { requested: 0, sent: 0, retries: 0, httpErrors: 0, transportErrors: 0, lastSentAt: 0 }
}

export function createCollectionMeter(now: () => number) {
  let date = todayShanghai(now())
  const rows = new Map<string, ReturnType<typeof counters>>()
  function roll() {
    const current = todayShanghai(now())
    if (date !== current) {
      rows.clear()
      date = current
    }
  }
  function row(url: string) {
    roll()
    const key = label(url)
    const value = rows.get(key) ?? counters()
    rows.set(key, value)
    return value
  }
  return {
    requested(url: string) { row(url).requested++ },
    sent(url: string, attempt: number) {
      const value = row(url)
      value.sent++
      if (attempt > 0) value.retries++
      value.lastSentAt = now()
      return value
    },
    snapshot() {
      roll()
      return { date, modules: Object.fromEntries([...rows].map(([key, value]) => [key, { ...value }])) }
    },
  }
}

const STORAGE_KEY = 'market-history'
const MAX_DAYS = 7

interface DayEntry {
  macro?: unknown
  ashare?: unknown
  hk?: unknown
  us?: unknown
  hotlist?: unknown
  sentiment?: unknown
  highs?: unknown
  timestamp: number
  // Legacy day timestamps cannot prove when a particular module was observed.
  savedAt?: Partial<Record<keyof SaveDayOptions, number>>
  revalidate?: Partial<Record<keyof SaveDayOptions, boolean>>
}

type HistoryMap = Record<string, DayEntry>

/** Options for saving a day entry; typed fields avoid `unknown` at the call site. */
export interface SaveDayOptions {
  macro?: unknown
  ashare?: unknown
  hk?: unknown
  us?: unknown
  hotlist?: unknown
  sentiment?: unknown
  highs?: unknown
}

let cachedToday: string | null = null
let cachedTodayTimestamp = 0
let cachedTodayDateStr: string | null = null

export function todayStr(): string {
  const now = Date.now()
  const d = new Date()
  const dateStr = d.toDateString() // e.g. "Wed Jun 04 2025"

  // Cache for 1 minute, but invalidate if the calendar date has changed (midnight crossing)
  if (cachedToday && now - cachedTodayTimestamp < 60_000 && cachedTodayDateStr === dateStr) {
    return cachedToday
  }
  cachedToday = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  cachedTodayTimestamp = now
  cachedTodayDateStr = dateStr
  return cachedToday
}

/**
 * The most recent tradeable day — the date whose data the backend can still
 * fetch live. Before pre-market auction (09:15) it falls back to the previous
 * day, and weekends step back to the nearest weekday. Market hooks use this
 * (not `todayStr`) to decide whether to fetch/revalidate vs. serve cache only.
 */
export function getLastTradingDay(): string {
  const now = new Date()
  const d = new Date(now)

  // Before pre-market auction (09:15), the latest tradeable day is yesterday.
  const hours = now.getHours()
  const minutes = now.getMinutes()
  const isBeforePreMarket = hours < 9 || (hours === 9 && minutes < 15)
  if (isBeforePreMarket) {
    d.setDate(d.getDate() - 1)
  }

  // Skip weekends back to the nearest weekday.
  while (d.getDay() === 0 || d.getDay() === 6) {
    d.setDate(d.getDate() - 1)
  }
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/**
 * The latest session with settled ladder data. The limit-ladder signal is
 * generated after 15:10, so intraday views must keep using the previous
 * session as the signal date.
 */
/** Local Date whose wall clock matches Asia/Shanghai, on any host timezone. */
function shanghaiWallClock(now: Date): Date {
  return new Date(now.getTime() + now.getTimezoneOffset() * 60_000 + 8 * 3_600_000)
}

export function getLastSettledTradingDay(now = new Date()): string {
  // 15:10 is the Shanghai settlement cutoff, not the machine's local clock.
  const d = shanghaiWallClock(now)
  const minutes = d.getHours() * 60 + d.getMinutes()
  if (minutes < 15 * 60 + 10) {
    d.setDate(d.getDate() - 1)
  }

  while (d.getDay() === 0 || d.getDay() === 6) {
    d.setDate(d.getDate() - 1)
  }
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function readHistory(): HistoryMap {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return {}
    return JSON.parse(raw) as HistoryMap
  } catch {
    return {}
  }
}

function writeHistory(map: HistoryMap) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(map))
  } catch {
    // quota exceeded, ignore
  }
}

function pruneOld(map: HistoryMap): HistoryMap {
  const cutoff = new Date()
  cutoff.setDate(cutoff.getDate() - MAX_DAYS)
  const cutoffStr = `${cutoff.getFullYear()}-${String(cutoff.getMonth() + 1).padStart(2, '0')}-${String(cutoff.getDate()).padStart(2, '0')}`
  const result: HistoryMap = {}
  for (const [key, val] of Object.entries(map)) {
    if (key >= cutoffStr) {
      result[key] = val
    }
  }
  return result
}

export function getDay(date: string): DayEntry | null {
  const map = readHistory()
  return map[date] ?? null
}

export function saveDay(date: string, partial: SaveDayOptions) {
  const map = readHistory()
  const timestamp = Date.now()
  const existing = map[date]
  const savedAt = { ...existing?.savedAt }
  const revalidate = { ...existing?.revalidate }
  for (const key of Object.keys(partial) as Array<keyof SaveDayOptions>) {
    savedAt[key] = timestamp
    delete revalidate[key]
  }
  map[date] = { ...existing, ...partial, timestamp, savedAt, revalidate }
  writeHistory(pruneOld(map))
}

export function clearDay(date: string) {
  const map = readHistory()
  delete map[date]
  writeHistory(map)
}

/** Clear all cached market history from localStorage */
export function clearAllDays() {
  try {
    localStorage.removeItem(STORAGE_KEY)
  } catch {
    // ignore
  }
}

/** Match the server's lightweight banner refresh. Preserve last-good values,
 * historical sessions and the expensive, independently refreshed highs scan. */
export function invalidateLiveBanners(date: string) {
  if (date !== getLastTradingDay()) return
  const map = readHistory()
  const entry = map[date]
  if (!entry) return
  entry.revalidate = { ashare: true, hk: true, us: true, hotlist: true, sentiment: true, macro: true }
  writeHistory(map)
}

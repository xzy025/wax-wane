import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Official A-share trading calendar.
 *
 * The daily open/close flag comes from the Shenzhen Stock Exchange month list
 * (`jybz=1` is a trading day). The Shanghai Stock Exchange query is requested
 * on the same refresh and used when it returns explicit dates. A hand-maintained
 * holiday file is not this source. Refresh policy lives in docs/trading-calendar.md.
 */

export const OFFICIAL_CALENDAR_SCHEMA = 'cn-official-trading-calendar-v1'
export const OFFICIAL_CALENDAR_TTL_MS = 12 * 60 * 60 * 1000

const SZSE_MONTH_URL = 'https://www.szse.cn/api/report/exchange/onepersistenthour/monthList'
const SSE_QUERY_URL =
  'https://query.sse.com.cn/commonQuery.do?isPagination=false&sqlId=COMMON_SSE_XXPL_JYJS_JYRL_L'

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36'

export interface ExchangeDay {
  date: string
  open: boolean
}

export interface OfficialCalendarFile {
  schemaVersion: typeof OFFICIAL_CALENDAR_SCHEMA
  source: string
  version: string
  fetchedAt: string
  coverageFrom: string
  coverageTo: string
  /** Every date an exchange explicitly classified, including closed days. */
  knownDates: string[]
  tradingDates: string[]
  sources: string[]
  disagreements: string[]
}

export interface RefreshOfficialCalendarOptions {
  force?: boolean
  now?: Date
  fetchSzseMonth?: (month: string) => Promise<unknown>
  fetchSse?: () => Promise<unknown>
}

let memory: OfficialCalendarFile | null | undefined

function defaultCachePath(): string {
  const here = dirname(fileURLToPath(import.meta.url))
  return resolve(here, '../data/trading-calendar/official.json')
}

export function officialCalendarCachePath(): string {
  const configured = process.env.TRADING_CALENDAR_CACHE_FILE?.trim()
  return configured ? resolve(configured) : defaultCachePath()
}

function isIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  return new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value
}

function weekday(date: string): number {
  return new Date(`${date}T00:00:00Z`).getUTCDay()
}

function assertFlagOrientation(days: ExchangeDay[]): void {
  let weekendOpen = 0
  let weekdayOpen = 0
  for (const day of days) {
    const weekend = weekday(day.date) === 0 || weekday(day.date) === 6
    if (!day.open) continue
    if (weekend) weekendOpen += 1
    else weekdayOpen += 1
  }
  if (weekendOpen > weekdayOpen) throw new Error('交易所日历交易标志疑似反转')
}

export function parseSzseMonthCalendar(payload: unknown): ExchangeDay[] {
  const data = payload && typeof payload === 'object' ? (payload as { data?: unknown }).data : null
  if (!Array.isArray(data) || data.length === 0) throw new Error('深交所日历为空')
  const days: ExchangeDay[] = []
  for (const row of data) {
    if (!row || typeof row !== 'object') continue
    const record = row as { jyrq?: unknown; jybz?: unknown }
    if (!isIsoDate(record.jyrq)) continue
    const open = record.jybz === 1 || record.jybz === '1'
    const closed = record.jybz === 0 || record.jybz === '0'
    if (!open && !closed) continue
    days.push({ date: record.jyrq, open })
  }
  if (days.length === 0) throw new Error('深交所日历无有效日期')
  assertFlagOrientation(days)
  return days
}

function rowDate(row: Record<string, unknown>): string | null {
  const raw = row.TRADE_DATE ?? row.trade_date ?? row.cal_date ?? row.CALENDAR_DATE ?? row.jyrq ?? row.date
  if (typeof raw !== 'string') return null
  const digits = raw.replace(/\D/g, '')
  if (digits.length < 8) return null
  const date = `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)}`
  return isIsoDate(date) ? date : null
}

function rowOpen(row: Record<string, unknown>): boolean | null {
  const flag = row.is_open ?? row.IS_OPEN ?? row.jybz ?? row.open
  if (flag == null) return null
  if (flag === 1 || flag === '1' || flag === true) return true
  if (flag === 0 || flag === '0' || flag === false) return false
  return null
}

function sseRows(payload: unknown): Record<string, unknown>[] {
  if (!payload || typeof payload !== 'object') return []
  const record = payload as { result?: unknown; pageHelp?: { data?: unknown } }
  const rows = Array.isArray(record.result)
    ? record.result
    : Array.isArray(record.pageHelp?.data)
      ? record.pageHelp.data
      : []
  return rows.filter((row): row is Record<string, unknown> => !!row && typeof row === 'object')
}

/** SSE query rows. An empty or unrecognized payload contributes nothing. */
export function parseSseCalendar(payload: unknown): ExchangeDay[] {
  const days: ExchangeDay[] = []
  for (const row of sseRows(payload)) {
    const date = rowDate(row)
    if (!date) continue
    const open = rowOpen(row)
    days.push({ date, open: open == null ? true : open })
  }
  if (days.length === 0) return []
  const explicit = days.some((day) => !day.open)
  if (explicit) assertFlagOrientation(days)
  return days
}

export function monthWindow(now = new Date()): string[] {
  const shanghai = new Date(now.getTime() + 8 * 3_600_000)
  let year = shanghai.getUTCFullYear() - 1
  let month = shanghai.getUTCMonth() + 1
  const months: string[] = []
  for (let i = 0; i < 27; i++) {
    months.push(`${year}-${String(month).padStart(2, '0')}`)
    month += 1
    if (month === 13) {
      month = 1
      year += 1
    }
  }
  return months
}

export function mergeExchangeCalendars(szse: readonly ExchangeDay[], sse: readonly ExchangeDay[]): OfficialCalendarFile {
  const szseMap = new Map(szse.map((day) => [day.date, day.open]))
  const sseExplicit = sse.some((day) => !day.open)
  const sseMap = new Map(sse.map((day) => [day.date, day.open]))
  const disagreements: string[] = []
  const trading = new Set<string>()

  for (const [date, open] of szseMap) {
    const other = sseExplicit ? sseMap.get(date) : undefined
    if (other != null && other !== open) {
      disagreements.push(date)
      continue
    }
    if (open) trading.add(date)
  }

  if (!sseExplicit) {
    for (const day of sse) {
      if (!day.open) continue
      const known = szseMap.get(day.date)
      if (known === false) {
        disagreements.push(day.date)
        continue
      }
      if (known == null) trading.add(day.date)
    }
  } else {
    for (const [date, open] of sseMap) {
      if (szseMap.has(date) || !open) continue
      trading.add(date)
    }
  }

  const known = new Set<string>([...szseMap.keys(), ...sseMap.keys()])
  const span = [...known].sort()
  if (span.length === 0) throw new Error('交易所日历没有覆盖任何日期')
  const sources = [
    ...(szse.length ? ['szse'] : []),
    ...(sse.length ? ['sse'] : []),
  ]
  const fetchedAt = new Date().toISOString()
  return {
    schemaVersion: OFFICIAL_CALENDAR_SCHEMA,
    source: sources.join('+') || 'exchange',
    version: fetchedAt,
    fetchedAt,
    coverageFrom: span[0],
    coverageTo: span[span.length - 1],
    knownDates: span,
    tradingDates: [...trading].sort(),
    sources,
    disagreements: [...new Set(disagreements)].sort(),
  }
}

function validSnapshot(value: unknown): value is OfficialCalendarFile {
  if (!value || typeof value !== 'object') return false
  const record = value as Partial<OfficialCalendarFile>
  return record.schemaVersion === OFFICIAL_CALENDAR_SCHEMA
    && typeof record.source === 'string'
    && record.source.trim().length > 0
    && typeof record.version === 'string'
    && isIsoDate(record.coverageFrom)
    && isIsoDate(record.coverageTo)
    && Array.isArray(record.knownDates)
    && record.knownDates.every(isIsoDate)
    && Array.isArray(record.tradingDates)
    && record.tradingDates.every(isIsoDate)
    && typeof record.fetchedAt === 'string'
}

function readCacheFile(): OfficialCalendarFile | null {
  const path = officialCalendarCachePath()
  if (!existsSync(path)) return null
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
    return validSnapshot(parsed) ? parsed : null
  } catch {
    return null
  }
}

export function officialTradingCalendarSnapshot(): OfficialCalendarFile | null {
  if (memory !== undefined) return memory
  memory = readCacheFile()
  return memory
}

export function setOfficialTradingCalendarForTests(snapshot: OfficialCalendarFile | null | undefined): void {
  memory = snapshot
}

function cacheIsFresh(snapshot: OfficialCalendarFile, now: Date): boolean {
  const fetched = Date.parse(snapshot.fetchedAt)
  if (!Number.isFinite(fetched) || now.getTime() - fetched > OFFICIAL_CALENDAR_TTL_MS) return false
  const shanghai = new Date(now.getTime() + 8 * 3_600_000)
  const horizon = new Date(Date.UTC(shanghai.getUTCFullYear(), shanghai.getUTCMonth(), shanghai.getUTCDate() + 60))
  const horizonDate = horizon.toISOString().slice(0, 10)
  return snapshot.coverageTo >= horizonDate && snapshot.tradingDates.length > 0
}

function writeCache(snapshot: OfficialCalendarFile): void {
  const path = officialCalendarCachePath()
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(snapshot, null, 2)}\n`)
  renameSync(tmp, path)
}

function backfillFailedMonths(
  days: ExchangeDay[],
  cached: OfficialCalendarFile | null,
  failedMonths: readonly string[],
): ExchangeDay[] {
  if (!cached || failedMonths.length === 0) return days
  const failed = new Set(failedMonths)
  const covered = new Set(days.map((day) => day.date.slice(0, 7)))
  const trading = new Set(cached.tradingDates)
  const kept: ExchangeDay[] = []
  for (const date of cached.knownDates) {
    const month = date.slice(0, 7)
    if (!failed.has(month) || covered.has(month)) continue
    kept.push({ date, open: trading.has(date) })
  }
  return kept.length ? [...days, ...kept] : days
}

async function mapPool<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let cursor = 0
  async function worker() {
    while (cursor < items.length) {
      const index = cursor
      cursor += 1
      results[index] = await fn(items[index])
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()))
  return results
}

async function withRetries<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  let last: unknown
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await fn()
    } catch (error) {
      last = error
      if (attempt + 1 < attempts) await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)))
    }
  }
  throw last instanceof Error ? last : new Error('交易所日历请求失败')
}

async function defaultFetchSzseMonth(month: string): Promise<unknown> {
  return withRetries(async () => {
    const response = await fetch(`${SZSE_MONTH_URL}?month=${month}`, {
      headers: {
        'User-Agent': BROWSER_UA,
        Referer: 'https://www.szse.cn/aboutus/calendar/index.html',
        Accept: 'application/json, text/plain, */*',
      },
      signal: AbortSignal.timeout(12_000),
    })
    if (!response.ok) throw new Error(`深交所日历 HTTP ${response.status} ${month}`)
    return response.json()
  })
}

async function defaultFetchSse(): Promise<unknown> {
  const response = await fetch(SSE_QUERY_URL, {
    headers: {
      'User-Agent': BROWSER_UA,
      Referer: 'https://www.sse.com.cn/disclosure/dealinstruc/calendar/',
      Accept: 'application/json, text/plain, */*',
    },
    signal: AbortSignal.timeout(12_000),
  })
  if (!response.ok) throw new Error(`上交所日历 HTTP ${response.status}`)
  return response.json()
}

/**
 * Refresh the official calendar and persist it. A fresh cache is returned
 * without contacting the exchanges unless `force` is set. Failures keep the
 * previous cache and return null when nothing usable is stored.
 */
export async function refreshOfficialTradingCalendar(
  options: RefreshOfficialCalendarOptions = {},
): Promise<OfficialCalendarFile | null> {
  const now = options.now ?? new Date()
  const cached = officialTradingCalendarSnapshot()
  if (!options.force && cached && cacheIsFresh(cached, now)) return cached

  const fetchMonth = options.fetchSzseMonth ?? defaultFetchSzseMonth
  const fetchSse = options.fetchSse ?? defaultFetchSse
  const months = monthWindow(now)
  const failedMonths: string[] = []
  const monthResults = await mapPool(months, 3, async (month) => {
    try {
      return parseSzseMonthCalendar(await fetchMonth(month))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (!message.includes('为空')) {
        failedMonths.push(month)
        console.warn(`[Calendar] 深交所 ${month} 未采用: ${message}`)
      }
      return [] as ExchangeDay[]
    }
  })
  const szse = backfillFailedMonths(monthResults.flat(), cached, failedMonths)
  let sse: ExchangeDay[] = []
  try {
    sse = parseSseCalendar(await fetchSse())
  } catch (error) {
    console.warn(`[Calendar] 上交所日历未采用: ${error instanceof Error ? error.message : error}`)
  }

  const shanghai = new Date(now.getTime() + 8 * 3_600_000)
  const currentMonth = `${shanghai.getUTCFullYear()}-${String(shanghai.getUTCMonth() + 1).padStart(2, '0')}`
  const currentMonthDays = monthResults[months.indexOf(currentMonth)] ?? []
  if (currentMonthDays.length === 0) {
    console.warn(`[Calendar] 官方日历刷新缺少当月 ${currentMonth}，保留已有缓存`)
    return cached
  }

  try {
    const snapshot = mergeExchangeCalendars(szse, sse)
    memory = snapshot
    writeCache(snapshot)
    if (snapshot.disagreements.length) {
      console.warn(`[Calendar] 沪深日历不一致，这些日期按休市处理: ${snapshot.disagreements.join(',')}`)
    }
    return snapshot
  } catch (error) {
    console.warn(`[Calendar] 官方日历未能写入: ${error instanceof Error ? error.message : error}`)
    return cached
  }
}

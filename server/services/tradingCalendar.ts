import { existsSync, readFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { todayShanghai } from '../lib/time'
import { officialTradingCalendarSnapshot, type OfficialCalendarFile } from './exchangeCalendar'

export interface ShanghaiClockAt {
  day: number
  minutes: number
  seconds: number
}

export interface TradingCalendar {
  readonly source: string
  readonly version?: string
  isTradingDay(tradeDate: string): boolean
  /** False where the UI calendar is only a weekday estimate. */
  isKnownDate?(tradeDate: string): boolean
}

let testCalendar: TradingCalendar | null = null

export function shanghaiClockAt(nowMs = Date.now()): ShanghaiClockAt {
  const sh = new Date(nowMs + 8 * 3_600_000)
  return {
    day: sh.getUTCDay(),
    minutes: sh.getUTCHours() * 60 + sh.getUTCMinutes(),
    seconds: sh.getUTCHours() * 3_600 + sh.getUTCMinutes() * 60 + sh.getUTCSeconds(),
  }
}

function configuredHolidaySet(): Set<string> {
  const raw = process.env.A_SHARE_HOLIDAYS ?? process.env.TRADING_HOLIDAYS ?? ''
  return new Set(
    raw
      .split(',')
      .map((date) => date.trim())
      .filter((date) => /^\d{4}-\d{2}-\d{2}$/.test(date)),
  )
}

function calendarFilePath(): string | null {
  const configured = (process.env.TRADING_CALENDAR_FILE || process.env.A_SHARE_TRADING_CALENDAR_FILE || '').trim()
  return configured ? resolve(configured) : null
}

function isValidCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const parsed = new Date(`${value}T00:00:00Z`)
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

interface TradingCalendarFile {
  schemaVersion: 'cn-trading-calendar-v1'
  source: string
  version: string
  tradingDates: string[]
}

function loadConfiguredCalendar(): TradingCalendar | null {
  const path = calendarFilePath()
  if (!path) return null
  if (!existsSync(path)) throw new Error(`交易日历文件不存在: ${path}`)

  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new Error(`交易日历文件无法解析: ${path}`, { cause: error })
  }

  const record = raw && typeof raw === 'object' ? raw as Partial<TradingCalendarFile> : {}
  if (
    record.schemaVersion !== 'cn-trading-calendar-v1' ||
    typeof record.source !== 'string' ||
    !record.source.trim() ||
    typeof record.version !== 'string' ||
    !record.version.trim() ||
    !Array.isArray(record.tradingDates) ||
    record.tradingDates.length === 0 ||
    !record.tradingDates.every(isValidCalendarDate)
  ) {
    throw new Error(`交易日历文件 schema 无效（需要 cn-trading-calendar-v1）: ${path}`)
  }

  const dates = new Set(record.tradingDates)
  if (dates.size !== record.tradingDates.length) throw new Error(`交易日历文件含重复日期: ${path}`)

  const sorted = [...dates].sort()
  return {
    source: `${record.source.trim()}:${basename(path)}`,
    isKnownDate: (date) => date >= sorted[0] && date <= sorted[sorted.length - 1],
    version: record.version.trim(),
    isTradingDay: (tradeDate) => dates.has(tradeDate),
  }
}

function weekdayCalendar(source: string): TradingCalendar {
  const holidays = configuredHolidaySet()
  return {
    source,
    isKnownDate: () => false,
    isTradingDay(tradeDate: string): boolean {
      const day = new Date(tradeDate + 'T00:00:00Z').getUTCDay()
      return day !== 0 && day !== 6 && !holidays.has(tradeDate)
    },
  }
}

function calendarFromOfficial(snapshot: OfficialCalendarFile): TradingCalendar {
  const trading = new Set(snapshot.tradingDates)
  const known = new Set(snapshot.knownDates)
  const weekday = weekdayCalendar(snapshot.source)
  const disputed = new Set(snapshot.disagreements)
  return {
    source: snapshot.source,
    version: snapshot.version,
    isKnownDate: (date) => known.has(date) && !disputed.has(date),
    isTradingDay(tradeDate: string): boolean {
      if (known.has(tradeDate)) return trading.has(tradeDate)
      return weekday.isTradingDay(tradeDate)
    },
  }
}

function defaultCalendar(): TradingCalendar {
  const official = officialTradingCalendarSnapshot()
  if (official) return calendarFromOfficial(official)
  const configured = loadConfiguredCalendar()
  if (configured) return configured
  return weekdayCalendar(configuredHolidaySet().size ? 'env-holidays' : 'weekdays-only')
}

/** Never infer T+1 from the first available K-line, archive or weekday fallback.
 * Every intervening day, including a closure, must be covered by the calendar.
 */
export function nextConfirmedTradingDate(signalDate: string, calendar = activeTradingCalendar()): string | null {
  if (!isValidCalendarDate(signalDate) || calendar.isKnownDate?.(signalDate) === false || !calendar.isTradingDay(signalDate)) return null
  const cursor = new Date(signalDate)
  for (let i = 0; i < 31; i++) {
    cursor.setUTCDate(cursor.getUTCDate() + 1)
    const date = cursor.toISOString().slice(0, 10)
    if (calendar.isKnownDate?.(date) === false) return null
    if (calendar.isTradingDay(date)) return date
  }
  return null
}

/** Six sessions suffice to prove the longest IPO no-limit window is over. */
export function confirmedListingSessions(listing: string, asOf: string, calendar = activeTradingCalendar()): number | null {
  if (!isValidCalendarDate(listing) || !isValidCalendarDate(asOf) || listing > asOf || !calendar.isTradingDay(asOf)) return null
  const cursor = new Date(asOf)
  let count = 0
  for (let i = 0; i < 31; i++) {
    const date = cursor.toISOString().slice(0, 10)
    if (calendar.isKnownDate?.(date) === false) return null
    if (calendar.isTradingDay(date)) count++
    if (date === listing) return calendar.isTradingDay(date) ? count : null
    if (count === 6) return count
    cursor.setUTCDate(cursor.getUTCDate() - 1)
  }
  return null
}

/** Return the configured calendar dates in ascending order, without fetching market data. */
export function listTradingDates(fromDate: string, toDate: string): string[] {
  if (!isValidCalendarDate(fromDate) || !isValidCalendarDate(toDate) || fromDate > toDate) {
    throw new Error('交易日历范围必须是有效的 YYYY-MM-DD，且 from 不得晚于 to')
  }
  const rangeDays = (Date.parse(`${toDate}T00:00:00Z`) - Date.parse(`${fromDate}T00:00:00Z`)) / 86_400_000
  if (rangeDays > 366) throw new Error('交易日历查询范围不能超过366天')
  const dates: string[] = []
  const cursor = new Date(`${fromDate}T00:00:00Z`)
  const end = new Date(`${toDate}T00:00:00Z`).getTime()
  while (cursor.getTime() <= end) {
    const date = cursor.toISOString().slice(0, 10)
    if (isTradingDay(date)) dates.push(date)
    cursor.setUTCDate(cursor.getUTCDate() + 1)
  }
  return dates
}

export function activeTradingCalendar(): TradingCalendar {
  return testCalendar ?? defaultCalendar()
}

export function tradingDateAt(nowMs = Date.now()): string {
  return todayShanghai(nowMs)
}

export function isTradingDay(tradeDate: string): boolean {
  return activeTradingCalendar().isTradingDay(tradeDate)
}

export function isTradingDayAt(nowMs = Date.now()): boolean {
  return isTradingDay(tradingDateAt(nowMs))
}

export function tradingCalendarSource(): string {
  return activeTradingCalendar().source
}

export function tradingCalendarVersion(): string | null {
  return activeTradingCalendar().version ?? null
}

/** Test seam for holiday calendars; production callers should use the configured calendar. */
export function setTradingCalendarForTests(calendar: TradingCalendar | null): void {
  testCalendar = calendar
}

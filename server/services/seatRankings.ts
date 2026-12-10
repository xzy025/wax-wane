import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type {
  SeatFeedback, SeatFeedbackPoint, SeatFeedbackStats, SeatFeedbackSummary,
  SeatRankEntry, SeatRankEvent, SeatRankResponse, SeatRankUniverse, SeatRankWindow,
} from '../../src/types/seatRankings'
import { todayShanghai } from '../lib/time'
import { fetchIndexKline, fetchStockKline, mapLimit } from './ashare'
import { fetchDailySeatAppearances, fetchTradingDates, type DailySeatAppearance } from './moneyflow'
import { fetchSeatRankingPool, readSettledLimitUpRoster } from './seatRankingPool'

interface LimitUpStock {
  code: string
  name: string
  consecutiveDays: number
}

export interface SeatRankingDay {
  version: 1
  date: string
  source: string
  stocks: LimitUpStock[]
  appearances: DailySeatAppearance[]
}

const cacheDir = fileURLToPath(new URL('../../docs/moneyflow/seat-rankings/', import.meta.url))
const refreshDelayMs = 120_000
const publicationMinute = 20 * 60
const queue = new Set<string>()
const running = new Map<string, Promise<void>>()
const failures = new Map<string, { at: number; reason: string }>()
let dailyQuotaBlockedUntil = 0

// Broker's dated relocation and rename notice: https://www.lczq.com/main/a/20250213/45152.html
const verifiedSeatRenames = new Map([
  ['联储证券股份有限公司深圳铜鼓路证券营业部', '联储证券股份有限公司深圳彩田路证券营业部'],
])

function eligibleStock(stock: LimitUpStock, universe: SeatRankUniverse): boolean {
  return universe === 'all' || (universe === 'first' ? stock.consecutiveDays === 1 : stock.consecutiveDays >= 2)
}

export function rankSeatAppearances(days: SeatRankingDay[], universe: SeatRankUniverse, selectedSeat?: string) {
  const seats = new Map<string, SeatRankEntry & { dates: Set<string> }>()
  const events: SeatRankEvent[] = []
  let eligibleBuyStockDays = 0
  for (const day of days) {
    const stocks = new Map(day.stocks.filter((stock) => eligibleStock(stock, universe)).map((stock) => [stock.code, stock]))
    const buyCodes = new Set<string>()
    const perStockSeat = new Map<string, { seat: string; event: SeatRankEvent }>()
    for (const row of day.appearances) {
      const stock = stocks.get(row.code)
      if (!stock) continue
      if (row.side === 'BUY' && row.amount > 0) buyCodes.add(row.code)
      if (/^(机构专用|沪股通专用|深股通专用)/.test(row.seat) || row.amount <= 0) continue

      const seat = verifiedSeatRenames.get(row.seat) ?? row.seat
      const key = `${row.code}\u0000${seat}`
      let record = perStockSeat.get(key)
      if (!record) {
        record = {
          seat,
          event: { date: day.date, code: row.code, stock: stock.name, boards: stock.consecutiveDays, buyAmount: null, sellAmount: null, reasons: [], reportedSeats: [] },
        }
        perStockSeat.set(key, record)
      }
      const field = row.side === 'BUY' ? 'buyAmount' : 'sellAmount'
      record.event[field] = Math.max(record.event[field] ?? 0, row.amount)
      if (!record.event.reasons.includes(row.reason)) record.event.reasons.push(row.reason)
      if (!record.event.reportedSeats.includes(row.seat)) record.event.reportedSeats.push(row.seat)
    }
    eligibleBuyStockDays += buyCodes.size

    for (const { seat, event } of perStockSeat.values()) {
      let entry = seats.get(seat)
      if (!entry) {
        entry = { seat, buyCount: 0, sellCount: 0, activeDays: 0, buyShare: null, dates: new Set<string>() }
        seats.set(seat, entry)
      }
      if (event.buyAmount != null) entry.buyCount++
      if (event.sellAmount != null) entry.sellCount++
      entry.dates.add(day.date)
      if (seat === selectedSeat) events.push(event)
    }
  }
  const entries = [...seats.values()].map(({ dates, ...entry }) => ({
    ...entry,
    activeDays: dates.size,
    buyShare: eligibleBuyStockDays ? entry.buyCount / eligibleBuyStockDays : null,
  })).sort((a, b) => b.buyCount - a.buyCount || b.activeDays - a.activeDays || a.seat.localeCompare(b.seat, 'zh-CN'))
  events.sort((a, b) => b.date.localeCompare(a.date) || a.code.localeCompare(b.code))
  return { eligibleBuyStockDays, entries, events }
}

async function settledTradingDates(settleMinute: number): Promise<string[]> {
  const now = Date.now()
  const today = todayShanghai(now)
  const minutes = Math.floor((now - Date.parse(`${today}T00:00:00+08:00`)) / 60_000)
  const settledDates = (await fetchTradingDates()).filter((date) => date < today || (
    date === today && minutes >= settleMinute
  ))
  if (!settledDates.length) throw new Error('A 股交易日历不可用')
  return settledDates
}

export async function seatRankingDates(asOf?: string): Promise<string[]> {
  const settledDates = await settledTradingDates(publicationMinute)
  return asOf ? settledDates.filter((date) => date <= asOf) : settledDates
}

async function readDay(date: string): Promise<SeatRankingDay | null> {
  try {
    const data = JSON.parse(await readFile(join(cacheDir, `${date}.json`), 'utf8')) as SeatRankingDay
    return data.date === date && data.version === 1 && Array.isArray(data.stocks) && Array.isArray(data.appearances) ? data : null
  } catch {
    return null
  }
}

async function loadRoster(date: string): Promise<{ stocks: LimitUpStock[]; source: string }> {
  const archive = readSettledLimitUpRoster(date)
  if (archive) return archive
  const quotaMessage = 'QuickTiny 当日额度已用完，额度恢复后可继续回补'
  if (Date.now() < dailyQuotaBlockedUntil) throw new Error(quotaMessage)
  const stocks = await fetchSeatRankingPool(date).catch((error: unknown) => {
    if (!(error instanceof Error) || !/今日.*额度.*用完|daily[_ -]?limit/i.test(error.message)) throw error
    dailyQuotaBlockedUntil = Date.parse(`${todayShanghai()}T00:00:00+08:00`) + 86_400_000
    throw new Error(quotaMessage)
  })
  return { stocks, source: 'quicktiny:limit_up_filter' }
}

async function fillDay(date: string): Promise<void> {
  const { stocks, source } = await loadRoster(date)
  if (new Set(stocks.map((row) => row.code)).size !== stocks.length || stocks.some((row) => (
    !/^\d{6}$/.test(row.code) || !row.name || !Number.isInteger(row.consecutiveDays) || row.consecutiveDays < 1
  ))) throw new Error('涨停池股票代码或连续板数未核')

  const [buys, sells] = await Promise.all([fetchDailySeatAppearances(date, 'BUY'), fetchDailySeatAppearances(date, 'SELL')])
  const codes = new Set(stocks.map((row) => row.code))
  const data: SeatRankingDay = {
    version: 1, date, source,
    stocks: stocks.map(({ code, name, consecutiveDays }) => ({ code, name, consecutiveDays })),
    appearances: [...buys, ...sells].filter((row) => codes.has(row.code)),
  }
  await mkdir(cacheDir, { recursive: true })
  const temporary = join(cacheDir, `${date}.${randomUUID()}.tmp`)
  try {
    await writeFile(temporary, JSON.stringify(data), 'utf8')
    await rename(temporary, join(cacheDir, `${date}.json`))
  } finally {
    await rm(temporary, { force: true }).catch(() => {})
  }
}

function drainQueue(): void {
  for (const date of queue) {
    if (running.size >= 3) return
    queue.delete(date)
    const task = (async () => {
      if (!(await readDay(date))) await fillDay(date)
      failures.delete(date)
    })().catch((error: unknown) => {
      failures.set(date, { at: Date.now(), reason: error instanceof Error ? error.message : '取数失败' })
    }).finally(() => {
      running.delete(date)
      drainQueue()
    })
    running.set(date, task)
  }
}

async function readDays(dates: string[]) {
  const loaded = await Promise.all(dates.map(readDay))
  return { loaded, days: loaded.filter((day): day is SeatRankingDay => day !== null) }
}

export async function getSeatRankings(window: SeatRankWindow, universe: SeatRankUniverse, asOf?: string, seat?: string): Promise<SeatRankResponse> {
  const dates = (await seatRankingDates(asOf)).slice(0, window)
  const { loaded, days } = await readDays(dates)
  const pendingDates: string[] = []
  const missingDates: SeatRankResponse['missingDates'] = []
  dates.forEach((date, index) => {
    if (loaded[index]) return
    const failure = failures.get(date)
    if (failure && Date.now() - failure.at < refreshDelayMs) {
      missingDates.push({ date, reason: failure.reason })
    } else {
      if (!running.has(date)) queue.add(date)
      pendingDates.push(date)
    }
  })
  drainQueue()
  return {
    window, universe, dates, coveredDates: days.map((day) => day.date), pendingDates, missingDates,
    sources: [...new Set(days.map((day) => day.source))],
    ...rankSeatAppearances(days, universe, seat),
  }
}

export async function backfillSeatRankings(dates: string[]) {
  for (const date of dates) {
    if (await readDay(date)) continue
    if (!running.has(date)) queue.add(date)
  }
  drainQueue()
  while (dates.some((date) => queue.has(date) || running.has(date))) await Promise.race(running.values())
  return Promise.all(dates.map(async (date) => ({ date, covered: !!(await readDay(date)), reason: failures.get(date)?.reason })))
}

export async function getSeatFeedback(date: string, code: string): Promise<SeatFeedback> {
  const dates = (await settledTradingDates(15 * 60 + 10)).reverse()
  const index = dates.indexOf(date)
  if (index < 0) throw new Error('事件日期不在已结算交易日历内')
  const [nextDate, fifthDate] = [dates[index + 1], dates[index + 5]]
  const prices = nextDate ? await fetchStockKline(code, 101, dates.length - index, { adjustedOnly: true }).catch(() => null) : null
  const bars = new Map(prices?.klines.map((bar) => [bar.date.slice(0, 10), bar]) ?? [])
  const base = bars.get(date)?.close ?? 0
  return {
    next: seatFeedbackPoint(base, nextDate, bars.get(nextDate)),
    fifth: seatFeedbackPoint(base, fifthDate, bars.get(fifthDate)),
  }
}

export function seatFeedbackPoint(base: number, date?: string, bar?: { open: number; close: number; volume: number }): SeatFeedbackPoint {
  if (!date) return { date: null, status: 'pending', closeReturn: null, openReturn: null }
  if (!bar || [base, bar.open, bar.close, bar.volume].some((value) => !Number.isFinite(value) || value <= 0)) {
    return { date, status: 'unavailable', closeReturn: null, openReturn: null }
  }
  return { date, status: 'settled', closeReturn: bar.close / base - 1, openReturn: bar.open / base - 1 }
}

export function summarizeSeatFeedback(points: SeatFeedbackPoint[], excess: Array<number | null>): SeatFeedbackStats {
  const values = excess.filter((value): value is number => value != null && Number.isFinite(value)).sort((a, b) => a - b)
  const middle = Math.floor(values.length / 2)
  const pending = points.filter((point) => point.status === 'pending').length
  return {
    samples: values.length, pending, unavailable: points.length - pending - values.length,
    medianExcess: values.length ? (values[middle] + values[Math.floor((values.length - 1) / 2)]) / 2 : null,
    positiveShare: values.length ? values.filter((value) => value > 0).length / values.length : null,
  }
}

export async function getSeatFeedbackSummary(window: SeatRankWindow, universe: SeatRankUniverse, seat: string, asOf?: string): Promise<SeatFeedbackSummary> {
  const rankingDates = (await seatRankingDates(asOf)).slice(0, window)
  const { days } = await readDays(rankingDates)
  const events = rankSeatAppearances(days, universe, seat).events.filter((event) => event.buyAmount != null)
  const dates = (await settledTradingDates(15 * 60 + 10)).reverse()
  const sessions = new Map(dates.map((date, index) => [date, index]))
  const codes = [...new Set(events.map((event) => event.code))]
  const count = dates.length - (sessions.get(events.at(-1)?.date ?? '') ?? 0)
  const [indexBars, stockBars] = await Promise.all([
    events.length ? fetchIndexKline('1.000300', count).catch(() => []) : [],
    mapLimit(codes, 3, async (code) => {
      const prices = await fetchStockKline(code, 101, count, { adjustedOnly: true }).catch(() => null)
      return [code, new Map(prices?.klines.map((bar) => [bar.date.slice(0, 10), bar]) ?? [])] as const
    }),
  ])
  const benchmark = new Map(indexBars.map((bar) => [bar.date, bar.close]))
  const stocks = new Map(stockBars)

  function summarize(offset: number): SeatFeedbackStats {
    const points = events.map((event) => {
      const bars = stocks.get(event.code)
      const session = sessions.get(event.date)
      if (session === undefined) return seatFeedbackPoint(0, event.date)
      const date = dates[session + offset]
      return seatFeedbackPoint(bars?.get(event.date)?.close ?? 0, date, bars?.get(date))
    })
    const excess = points.map((point, index) => {
      const start = benchmark.get(events[index].date) ?? 0
      const end = point.date ? benchmark.get(point.date) ?? 0 : 0
      return start > 0 && end > 0 && point.closeReturn != null ? point.closeReturn - (end / start - 1) : null
    })
    return summarizeSeatFeedback(points, excess)
  }

  return { coveredDates: days.length, totalBuyEvents: events.length, next: summarize(1), fifth: summarize(5) }
}

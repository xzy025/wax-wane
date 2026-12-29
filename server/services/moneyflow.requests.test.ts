import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  em: vi.fn(),
  exchange: vi.fn(),
  calendar: vi.fn(),
  read: vi.fn(),
  write: vi.fn(),
  load: vi.fn(),
  save: vi.fn(),
}))
vi.mock('./lhbCapture', () => ({ loadLhbCapture: mocks.load, saveLhbCapture: mocks.save }))
vi.mock('../lib/emFetch', () => ({ emFetch: mocks.em }))
vi.mock('./ashare', () => ({ fetchIndexKline: mocks.calendar }))
vi.mock('./exchangeLhb', () => ({ fetchExchangeLhb: mocks.exchange, clearExchangeLhbCache: vi.fn() }))
vi.mock('./emQuotes', () => ({ toSecids: (code: string) => ['1.' + code] }))
vi.mock('fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('fs')>()),
  mkdirSync: vi.fn(),
  readFileSync: mocks.read,
  readdirSync: () => [],
  writeFileSync: mocks.write,
}))

import { buildLhbIndex } from './lhbHistory'
import { clearMoneyFlowCache, fetchDragonTiger, fetchLhbFactorDay, fetchTradingDates, refreshMoneyFlowBoard } from './moneyflow'

const dates = ['2026-12-11', '2026-12-10', '2026-12-09', '2026-12-08', '2026-12-07']
const daily = (date: string, count = 20) =>
  Array.from({ length: count }, (_, n) => ({
    SECURITY_CODE: String(600000 + n),
    TRADE_DATE: date,
    BILLBOARD_BUY_AMT: 30,
    BILLBOARD_SELL_AMT: n,
    BILLBOARD_NET_AMT: 30 - n,
    EXPLANATION: '日换手率',
  }))

const count = (part: string) => mocks.em.mock.calls.filter(([url]) => url.includes(part)).length
function respond(url: string) {
  const date = url.match(/TRADE_DATE='([\d-]+)'/)?.[1] ?? dates[0]
  if (url.includes('DETAILSNEW')) return Response.json({ result: { data: daily(date) } })
  if (url.includes('slist')) return Response.json({ data: { diff: [{ f14: '机器人' }] } })
  return Response.json({ result: { data: [] } })
}

beforeEach(() => {
  clearMoneyFlowCache()
  vi.resetAllMocks()
  mocks.calendar.mockResolvedValue(dates.map((date) => ({ date })))
  mocks.em.mockImplementation(async (url: string) => respond(url))
})
afterEach(() => {
  vi.useRealTimers()
})

it('coalesces cold loads even across refresh; a 5-day board reuses the anchor and never fans out live concepts', async () => {
  const first = fetchDragonTiger(undefined, 5)
  refreshMoneyFlowBoard()
  const second = fetchDragonTiger(undefined, 5)
  expect(second).toBe(first)
  const board = await first
  expect(board.windowDates).toEqual(dates)
  expect(board.buy[0].netAmt).toBe(150)
  expect(count('DETAILSNEW')).toBe(5)
  expect(count('DETAILSBUY')).toBe(5)
  expect(count('DETAILSSELL')).toBe(5)
  expect(count('slist')).toBe(0)
  expect(mocks.exchange).not.toHaveBeenCalled()
  expect(mocks.write).not.toHaveBeenCalled()
})

it('shares main reports, calendars and seats between overlapping windows; snapshot labels do not replace raw data', async () => {
  mocks.read.mockReturnValue(JSON.stringify({
    tradeDate: dates[0],
    buy: [{ code: '600000', netAmt: -10000, concepts: ['机器人'] }],
    sell: [],
  }))
  const [short, long] = await Promise.all([fetchDragonTiger(dates[0], 3), fetchDragonTiger(dates[0], 5)])
  expect(short.buy[0].netAmt).toBe(90)
  expect(long.buy[0].netAmt).toBe(150)
  expect(short.buy[0].concepts).toEqual(['机器人'])
  expect(count('slist')).toBe(0)
  expect(count('DETAILSNEW')).toBe(5)
  expect(count('DETAILSBUY')).toBe(5)
  expect(count('DETAILSSELL')).toBe(5)
  expect(mocks.calendar).toHaveBeenCalledTimes(1)
})

it('uses only the main report on a legal empty day and releases the key for a later retry', async () => {
  mocks.em.mockResolvedValueOnce(Response.json({ result: { data: [] } }))
  expect((await fetchDragonTiger(dates[0])).buy).toEqual([])
  expect(mocks.em).toHaveBeenCalledTimes(1)
  expect(mocks.exchange).not.toHaveBeenCalled()
  expect(mocks.write).not.toHaveBeenCalled()
  expect((await fetchDragonTiger(dates[0])).buy).toHaveLength(20)
})

it('does not pin a rejected request', async () => {
  mocks.em.mockRejectedValue(new Error('offline'))
  mocks.exchange.mockRejectedValue(new Error('offline'))
  await expect(fetchDragonTiger(dates[0])).rejects.toThrow('offline')
  mocks.em.mockImplementation(async (url: string) => respond(url))
  expect((await fetchDragonTiger(dates[0])).buy).toHaveLength(20)
})

it('caps daily enrichment and preserves successful cached tags on manual refresh', async () => {
  const board = await fetchDragonTiger()
  expect(board.buy).toHaveLength(20)
  expect(board.concepts[0].count).toBe(8)
  expect(count('slist')).toBe(8)
  refreshMoneyFlowBoard()
  const updated = await fetchDragonTiger()
  expect(updated.concepts[0].count).toBe(16)
  expect(count('slist')).toBe(16)
})

it('returns the board when optional tags hang, cancels queued work and never fetches remaining codes', async () => {
  vi.useFakeTimers()
  const signals: AbortSignal[] = []
  mocks.em.mockImplementation(async (url: string, init: RequestInit) => {
    if (!url.includes('slist')) return respond(url)
    if (!init.signal) throw new Error('missing abort signal')
    const signal = init.signal
    signals.push(signal)
    return new Promise<Response>((_, reject) =>
      signal.addEventListener('abort', () => reject(new Error('cancelled'))),
    )
  })
  const pending = fetchDragonTiger()
  await vi.advanceTimersByTimeAsync(4_001)
  const board = await pending
  expect(board.buy).toHaveLength(20)
  expect(board.concepts).toEqual([])
  expect(signals).toHaveLength(2)
  expect(signals.every((s) => s.aborted)).toBe(true)
})

it('retains same-day labels across restarts without using stale snapshot amounts', async () => {
  mocks.read.mockReturnValue(JSON.stringify({
    tradeDate: dates[0],
    buy: [{ code: '600000', netAmt: -10000, concepts: ['已有标签'] }],
    sell: [],
  }))
  const board = await fetchDragonTiger()
  expect(board.buy[0]).toMatchObject({ code: '600000', netAmt: 30, concepts: ['已有标签'] })
  expect(count('slist')).toBe(8)
})

it('does not backfill an explicitly requested historical day from current live tags or cache', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-12T10:00:00Z'))
  await fetchDragonTiger()
  expect(count('slist')).toBe(8)
  const board = await fetchDragonTiger(dates[1])
  expect(board.buy).toHaveLength(20)
  expect(board.concepts).toEqual([])
  expect(count('slist')).toBe(8)
})

const mainRow = {
  ...daily(dates[0], 1)[0],
  SECURITY_NAME_ABBR: '浦发银行',
  CLOSE_PRICE: 10,
  CHANGE_RATE: 1,
}
const seatRow = {
  SECURITY_CODE: '600000',
  TRADE_DATE: dates[0],
  OPERATEDEPT_NAME: '机构专用',
  EXPLANATION: '日换手率',
  BUY: 10,
  SELL: 3,
}
function completePage(rows: unknown[]) {
  return Response.json({ success: true, code: 0, result: { count: rows.length, pages: 1, data: rows } })
}
function mockToday(overrides?: (url: string) => Response | undefined) {
  vi.useFakeTimers()
  vi.setSystemTime(new Date(dates[0] + 'T09:00:00Z'))
  mocks.em.mockImplementation(async (url: string) => {
    const injected = overrides?.(url)
    if (injected) return injected
    if (url.includes('DETAILSNEW')) return completePage([mainRow])
    if (url.includes('slist')) return respond(url)
    return completePage([seatRow])
  })
}

it('reuses the three uncached provider reports for scheduling, display and a forced factor build without re-stamping', async () => {
  mockToday()
  const board = await fetchDragonTiger()
  expect(board.quality).toBe('verified')
  expect(mocks.save).toHaveBeenCalledOnce()
  expect(mocks.save.mock.calls[0][0].buy[0]).toMatchObject({ name: '机构专用', amount: 10 })
  vi.advanceTimersByTime(120_000)
  const index = await buildLhbIndex([dates[0], dates[0]], { force: true })
  expect(index.get(dates[0])?.get('600000')).toMatchObject({ net: 30, instNet: 7 })
  expect((await fetchLhbFactorDay(dates[0])).observedAt).toBe(board.observedAt)
  expect(mocks.save).toHaveBeenCalledOnce()
  const reports = mocks.em.mock.calls.filter(([url]) => !url.includes('slist'))
  expect(reports).toHaveLength(3)
  expect(reports.every(([url, init]) => url.startsWith('https://') && init.cache === 'no-store')).toBe(true)
  vi.advanceTimersByTime(181_000)
  await fetchLhbFactorDay(dates[0])
  expect(mocks.save).toHaveBeenCalledTimes(2)
  expect(count('DETAILSNEW')).toBe(2)
})

it('does not timestamp fresh reports with the backfill clock or publish replay evidence', async ({ onTestFinished }) => {
  mockToday()
  vi.setSystemTime(new Date(dates[0] + 'T15:30:00+08:00'))
  vi.stubEnv('WAX_BACKFILL_TARGET', dates[0])
  onTestFinished(() => { vi.unstubAllEnvs() })
  const [board, index] = await Promise.all([fetchDragonTiger(dates[0]), buildLhbIndex([dates[0]])])
  expect(board).toMatchObject({ status: 'provisional', quality: 'partial' })
  expect(board.observedAt).toBeUndefined()
  expect(index.size).toBe(0)
  expect(mocks.save).not.toHaveBeenCalled()
  expect(mocks.write).not.toHaveBeenCalled()
})

it('coalesces concurrent board and factor reads using the same explicit date', async () => {
  mockToday()
  const [board, factor] = await Promise.all([fetchDragonTiger(dates[0]), fetchLhbFactorDay(dates[0])])
  expect(factor.complete).toBe(true)
  expect(board.observedAt).toEqual(factor.observedAt)
  expect(mocks.save).toHaveBeenCalledOnce()
  expect(count('DETAILSNEW')).toBe(1)
  expect(count('DETAILSBUY')).toBe(1)
  expect(count('DETAILSSELL')).toBe(1)
})

it.each([
  ['HTTP failure', () => new Response('down', { status: 503 })],
  ['malformed JSON', () => new Response('invalid')],
  ['empty side', () => completePage([])],
  ['wrong date', () => completePage([{ ...seatRow, TRADE_DATE: dates[1] }])],
  ['wrong stock', () => completePage([{ ...seatRow, SECURITY_CODE: '000062' }])],
  ['nil amount', () => completePage([{ ...seatRow, SELL: null }])],
  ['missing page evidence', () => Response.json({ result: { data: [seatRow] } })],
  ['truncated side', () => Response.json({ result: { pages: 2, count: 3, data: [seatRow] } })],
] as const)('does not publish an authoritative capture or index on %s', async (_name, badPage) => {
  mockToday((url) => url.includes('DETAILSSELL') ? badPage() : undefined)
  const [board, index] = await Promise.all([fetchDragonTiger(dates[0]), buildLhbIndex([dates[0]])])
  expect(board.status).toBe('provisional')
  expect(board.quality).toBe('partial')
  expect(index.has(dates[0])).toBe(false)
  expect(mocks.save).not.toHaveBeenCalled()
  expect(mocks.write).not.toHaveBeenCalled()
})

it('does not archive a non-complete main report, even with both sides present', async () => {
  mockToday((url) => url.includes('DETAILSNEW')
    ? Response.json({ result: { pages: 2, count: 3, data: [mainRow] } }) : undefined)
  const day = await fetchLhbFactorDay(dates[0])
  expect(day.complete).toBe(false)
  expect(mocks.save).not.toHaveBeenCalled()
})

it('uses historical captures, reports missing history and does not start an implicit backfill on upgrade', async () => {
  mockToday()
  await fetchDragonTiger()
  const captured = mocks.save.mock.calls[0][0]
  mocks.load.mockImplementation((date) => date === dates[0] ? captured : null)
  vi.advanceTimersByTime(86_400_000)
  clearMoneyFlowCache()
  mocks.em.mockClear()
  const index = await buildLhbIndex(dates, { force: true })
  expect(index.size).toBe(1)
  expect(index.get(dates[0])?.get('600000')?.instNet).toBe(7)
  const board = await fetchDragonTiger(dates[0])
  expect(board.fromSnapshot).toBe(true)
  expect(board.observedAt).toBe(captured.observedAt)
  expect(mocks.save).toHaveBeenCalledOnce()
  expect(mocks.em).not.toHaveBeenCalled()
})

it('uses archived raw rows for overlapping historical windows instead of the truncated display and shares the calendar', async () => {
  mockToday()
  await fetchDragonTiger()
  const captured = mocks.save.mock.calls[0][0]
  mocks.load.mockImplementation((date) => ({ ...captured, tradeDate: date }))
  vi.advanceTimersByTime(86_400_000)
  clearMoneyFlowCache()
  mocks.em.mockClear()
  const [all, short, long] = await Promise.all([fetchTradingDates(), fetchDragonTiger(dates[1], 3), fetchDragonTiger(dates[0], 5)])
  expect(all).toEqual(dates)
  expect(short.buy[0].netAmt).toBe(90)
  expect(long.buy[0].netAmt).toBe(150)
  expect(long.buy[0].buySeats[0].amount).toBe(50)
  expect(long.quality).toBe('verified')
  expect(mocks.calendar).toHaveBeenCalledOnce()
  expect(mocks.em).not.toHaveBeenCalled()
})

it('surfaces a failed archive write without losing the board or writing a misleading display snapshot', async () => {
  mockToday()
  mocks.save.mockImplementation(() => { throw new Error('disk full') })
  const board = await fetchDragonTiger()
  expect(board).toMatchObject({ archiveError: true, quality: 'partial', status: 'provisional' })
  expect(board.buy).toHaveLength(1)
  const requests = mocks.em.mock.calls.length
  expect((await fetchLhbFactorDay(dates[0])).complete).toBe(false)
  expect((await buildLhbIndex([dates[0]])).size).toBe(0)
  expect(mocks.em).toHaveBeenCalledTimes(requests)
  expect(mocks.write).not.toHaveBeenCalled()
})

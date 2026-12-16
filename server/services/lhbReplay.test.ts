import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { hashPayload } from '../market-data/pointInTime'
import { createLhbCaptureStore, type LhbCapture } from './lhbCapture'
import { buildLhbIndex } from './lhbHistory'
import { InvalidLhbReplayRequest, replayLhbWindow, type LhbReplayRequest } from './lhbReplay'
import type { TradingCalendar } from './tradingCalendar'

const gateway = vi.hoisted(() => vi.fn(() => { throw new Error('offline replay attempted network') }))
vi.mock('../lib/emFetch', () => ({ emFetch: gateway }))
vi.mock('./exchangeLhb', () => ({ fetchExchangeLhb: gateway, clearExchangeLhbCache: vi.fn() }))
vi.mock('./ashare', () => ({ fetchIndexKline: gateway }))

const code = '600000'
const dates = ['2026-03-04', '2026-03-05', '2026-03-06', '2026-03-09', '2026-03-10']
const date = dates[4]
const asOf = date + 'T17:00:00+08:00'
const calendar: TradingCalendar = {
  source: 'test', version: 'v1',
  isKnownDate: (day) => day >= dates[0] && day <= date,
  isTradingDay: (day) => dates.includes(day),
}
let snapshotDir: string
let store: ReturnType<typeof createLhbCaptureStore>

function capture(day = date, clock = '16:50', netAmt = 10, reason = '单日异动'): LhbCapture {
  const common = { code, reason }
  return {
    tradeDate: day, observedAt: day + 'T' + clock + ':00+08:00',
    main: [{ ...common, name: '测试股', close: 10, changePct: 10, buyAmt: 5 + netAmt, sellAmt: 5, netAmt }],
    buy: [{ ...common, name: '机构专用', amount: 5 + netAmt }],
    sell: [{ ...common, name: '机构专用', amount: 5 }],
  }
}

function replay(overrides: Partial<LhbReplayRequest> = {}, cal = calendar) {
  return replayLhbWindow({ date, window: 1, code, asOf, ...overrides }, { snapshotDir, calendar: cal })
}

beforeEach(() => {
  snapshotDir = mkdtempSync(join(tmpdir(), 'wax-lhb-replay-'))
  store = createLhbCaptureStore(join(snapshotDir, 'capture-v3'))
  vi.useFakeTimers()
  vi.setSystemTime(Date.parse(asOf))
  gateway.mockClear()
})
afterEach(() => {
  vi.useRealTimers()
  rmSync(snapshotDir, { force: true, recursive: true })
  expect(gateway).not.toHaveBeenCalled()
})

describe('point-in-time LHB replay', () => {
  it('pins the 16:50 version at 17:00 after an 18:30 correction; hashes the exact selected input and result', async () => {
    store.save(capture())
    const early = replay()
    expect(early).toMatchObject({
      status: 'available', factor: { onDays: 1, netSum: 10, instNetSum: 10 },
      manifest: { days: [{ identity: { source: 'eastmoney', providerAt: null, observedAt: date + 'T08:50:00.000Z' } }] },
    })
    const file = readdirSync(join(snapshotDir, 'capture-v3', date))[0]
    expect(early.manifest.days[0]).toMatchObject({
      identity: { revision: file.slice(0, -5), payloadHash: file.slice(14, -5) },
    })
    const { replayHash, ...result } = JSON.parse(JSON.stringify(early))
    expect(hashPayload(result)).toBe(replayHash)
    store.save(capture(date, '18:30', 90))
    vi.setSystemTime(Date.parse(date + 'T20:00:00+08:00'))
    expect(replay({ asOf: date + 'T09:00Z' })).toEqual(early)
    expect(replay({}, { ...calendar, version: 'refreshed' })).toEqual(early)
    expect(replay({ asOf: date + 'T18:30+08:00' }).factor?.netSum).toBe(90)
    expect(replay({ asOf: date + 'T18:30+08:00' }).replayHash).not.toBe(replayHash)
    const index = await buildLhbIndex([date, date], { asOf, snapshotDir, force: true })
    expect(index.get(date)?.get(code)?.net).toBe(10)
  })

  it('never discloses a future capture or uses legacy / exchange data as a substitute', async () => {
    const absent = replay()
    store.save(capture(date, '18:30'))
    writeFileSync(join(snapshotDir, 'factor-v2-' + date + '.json'), JSON.stringify({ [code]: { net: 123 } }))
    writeFileSync(join(snapshotDir, 'lhb-' + date + '.json'), JSON.stringify({ tradeDate: date, source: 'exchange', buy: [{ code, netAmt: 123 }] }))
    expect(replay()).toEqual(absent)
    expect(absent).toMatchObject({
      status: 'unavailable', factor: null, coverage: { expected: 1, verified: 0, missingDates: [date],
        missingReasons: [date + ':no-verified-capture-as-of'] },
    })
    expect((await buildLhbIndex([date], { asOf, snapshotDir })).size).toBe(0)
  })

  it('distinguishes a verified empty single-day set and a verified absence from a missing day', () => {
    store.save(capture(date, '16:40', 999, '连续三个交易日异常波动'))
    expect(replay()).toMatchObject({ status: 'verified-empty', factor: { onDays: 0, netSum: 0 },
      manifest: { days: [{ status: 'verified-empty' }] } })
    store.save(capture())
    expect(replay({ code: '000001' })).toMatchObject({ status: 'verified-empty', factor: { onDays: 0, netSum: 0 },
      manifest: { days: [{ status: 'verified' }] } })
  })

  it('rejects unmatched seat coverage, even when the payload is intact', () => {
    const row = capture()
    row.sell[0].code = '600001'
    store.save(row)
    expect(replay()).toMatchObject({ status: 'unavailable', factor: null, coverage: { missingReasons: [date + ':incomplete-seats'] } })
  })

  it.each(['hash', 'source'])('does not trust an archive with invalid %s', (field) => {
    store.save(capture())
    const dir = join(snapshotDir, 'capture-v3', date)
    const path = join(dir, readdirSync(dir)[0])
    const saved = JSON.parse(readFileSync(path, 'utf8'))
    if (field === 'hash') saved.capture.main[0].netAmt = 999
    else saved.source = 'unapproved'
    writeFileSync(path, JSON.stringify(saved))
    expect(replay()).toMatchObject({ status: 'unavailable', factor: null })
  })

  it('fails closed after a damaged correction without changing prior replay or display fallback', () => {
    store.save(capture())
    const before = replay()
    store.save(capture(date, '18:30', 90))
    const dir = join(snapshotDir, 'capture-v3', date)
    const latest = readdirSync(dir).sort()[1]
    writeFileSync(join(dir, latest), '{')
    vi.setSystemTime(Date.parse(date + 'T19:00:00+08:00'))
    expect(store.load(date)?.main[0].netAmt).toBe(10)
    expect(replay()).toEqual(before)
    expect(replay({ asOf: date + 'T18:30+08:00' })).toMatchObject({
      status: 'unavailable', factor: null, coverage: { missingDates: [date] },
    })
  })

  it('does not order conflicting observations by their hash when timestamps tie', () => {
    store.save(capture())
    store.save(capture(date, '16:50', 90))
    expect(replay()).toMatchObject({ status: 'unavailable', factor: null })
  })

  it.each([1, 3, 5] as const)('requires the exact %i trading sessions across a weekend', (window) => {
    for (const day of dates) store.save(capture(day))
    expect(replay({ window })).toMatchObject({ status: 'available', factor: { onDays: window, netSum: 10 * window },
      manifest: { windowDates: dates.slice(-window) } })
  })

  it('never slides back to fill a missing day or derives a partial score', () => {
    for (const day of dates.filter((d) => d !== dates[3])) store.save(capture(day))
    expect(replay({ window: 3 })).toMatchObject({ status: 'unavailable', factor: null,
      coverage: { expected: 3, verified: 2, missingDates: [dates[3]] }, manifest: { windowDates: dates.slice(-3) } })
    expect(replay({ window: 3 }, { ...calendar, isKnownDate: (d) => d !== '2026-03-08' }))
      .toMatchObject({ factor: null, coverage: { missingReasons: ['calendar-unconfirmed'] } })
    expect(replay({ date: '2026-03-08' })).toMatchObject({ factor: null, coverage: { missingReasons: ['not-a-trading-day'] } })
  })

  it.each(['', date, '9999-12-31T00:00:00Z', date + 'T17:00:00', date + 'T24:00:00Z', '2026-02-30T17:00Z', date + 'T10:00+17:00', '2026-03-09T15:59Z'])(
    'rejects an invalid or premature cutoff %s', (bad) => {
      expect(() => replay({ asOf: bad })).toThrow(InvalidLhbReplayRequest)
    })

  it('rejects invalid inputs rather than running the default display query', async () => {
    expect(() => replay({ date: '2026-02-30' })).toThrow(InvalidLhbReplayRequest)
    expect(() => replay({ code: 'bad' })).toThrow(InvalidLhbReplayRequest)
    await expect(buildLhbIndex([date], { asOf: undefined, snapshotDir })).rejects.toThrow('asOf')
  })
})

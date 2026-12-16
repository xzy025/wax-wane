import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setOfficialTradingCalendarForTests } from './exchangeCalendar'
import {
  isTradingDay,
  nextConfirmedTradingDate,
  isTradingDayAt,
  listTradingDates,
  setTradingCalendarForTests,
  tradingCalendarSource,
  tradingCalendarVersion,
} from './tradingCalendar'

const tempRoots: string[] = []

beforeEach(() => {
  vi.stubEnv('TRADING_CALENDAR_CACHE_FILE', join(process.cwd(), 'missing-official-calendar.json'))
})

afterEach(() => {
  setTradingCalendarForTests(null)
  setOfficialTradingCalendarForTests(undefined)
  vi.unstubAllEnvs()
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('trading calendar boundary', () => {
  it('supports an injected holiday calendar instead of treating every weekday as open', () => {
    setTradingCalendarForTests({
      source: 'test-calendar',
      isTradingDay: (tradeDate) => tradeDate !== '2026-08-24',
    })

    expect(isTradingDay('2026-08-24')).toBe(false)
    expect(isTradingDayAt(Date.parse('2026-08-24T09:15:00+08:00'))).toBe(false)
    expect(tradingCalendarSource()).toBe('test-calendar')
    expect(isTradingDayAt(Date.parse('2026-08-25T09:15:00+08:00'))).toBe(true)
  })

  it('rejects weekends in the default calendar', () => {
    expect(isTradingDayAt(Date.parse('2026-08-22T09:15:00+08:00'))).toBe(false)
  })

  it('lists a calendar range independently of market-data archive availability', () => {
    setTradingCalendarForTests({
      source: 'test-calendar',
      isTradingDay: (tradeDate) => {
        const day = new Date(`${tradeDate}T00:00:00Z`).getUTCDay()
        return day !== 0 && day !== 6 && tradeDate !== '2026-09-01'
      },
    })
    expect(listTradingDates('2026-08-28', '2026-09-03')).toEqual([
      '2026-08-28',
      '2026-08-31',
      '2026-09-02',
      '2026-09-03',
    ])
  })

  it('uses the official exchange calendar ahead of a hand-maintained file', () => {
    const root = mkdtempSync(join(process.cwd(), 'trading-calendar-test-'))
    tempRoots.push(root)
    const path = join(root, 'calendar.json')
    writeFileSync(path, JSON.stringify({
      schemaVersion: 'cn-trading-calendar-v1',
      source: 'exchange-holiday-plan',
      version: '2026.09.01',
      tradingDates: ['2026-01-01'],
    }))
    vi.stubEnv('TRADING_CALENDAR_FILE', path)
    setOfficialTradingCalendarForTests({
      schemaVersion: 'cn-official-trading-calendar-v1',
      source: 'szse',
      version: '2026-12-01T00:00:00.000Z',
      fetchedAt: '2026-12-01T00:00:00.000Z',
      coverageFrom: '2026-01-01',
      coverageTo: '2026-01-06',
      knownDates: ['2026-01-01', '2026-01-05'],
      tradingDates: ['2026-01-05'],
      sources: ['szse'],
      disagreements: [],
    })

    expect(isTradingDay('2026-01-01')).toBe(false)
    expect(isTradingDay('2026-01-05')).toBe(true)
    expect(tradingCalendarSource()).toBe('szse')
    expect(tradingCalendarVersion()).toBe('2026-12-01T00:00:00.000Z')
  })

  it('does not use fallback weekdays, disputed closures or gaps as proof of adjacency', () => {
    setOfficialTradingCalendarForTests(null)
    vi.stubEnv('TRADING_CALENDAR_FILE', '')
    vi.stubEnv('A_SHARE_TRADING_CALENDAR_FILE', '')
    expect(nextConfirmedTradingDate('2026-09-03')).toBeNull()
    const snapshot = {
      schemaVersion: 'cn-official-trading-calendar-v1' as const,
      source: 'szse', version: 'fixture', fetchedAt: '2026-09-07T00:00:00.000Z',
      coverageFrom: '2026-09-04', coverageTo: '2026-09-07',
      knownDates: ['2026-09-04', '2026-09-05', '2026-09-06', '2026-09-07'],
      tradingDates: ['2026-09-04', '2026-09-07'], sources: ['szse'], disagreements: [],
    }
    setOfficialTradingCalendarForTests(snapshot)
    expect(nextConfirmedTradingDate('2026-09-04')).toBe('2026-09-07')
    expect(nextConfirmedTradingDate('2026-09-05')).toBeNull()
    expect(nextConfirmedTradingDate('2026-09-07')).toBeNull()
    expect(nextConfirmedTradingDate('2026-13-99')).toBeNull()
    setOfficialTradingCalendarForTests({ ...snapshot, disagreements: ['2026-09-05'] })
    expect(nextConfirmedTradingDate('2026-09-04')).toBeNull()
    setOfficialTradingCalendarForTests({ ...snapshot, knownDates: snapshot.knownDates.filter((d) => d !== '2026-09-06') })
    expect(nextConfirmedTradingDate('2026-09-04')).toBeNull()
  })

  it('uses a versioned, audited calendar file when configured', () => {
    const root = mkdtempSync(join(process.cwd(), 'trading-calendar-test-'))
    tempRoots.push(root)
    const path = join(root, 'calendar.json')
    writeFileSync(path, JSON.stringify({
      schemaVersion: 'cn-trading-calendar-v1',
      source: 'exchange-holiday-plan',
      version: '2026.09.01',
      tradingDates: ['2026-08-31', '2026-09-01', '2026-09-02'],
    }))
    vi.stubEnv('TRADING_CALENDAR_FILE', path)

    expect(listTradingDates('2026-08-31', '2026-09-02')).toEqual([
      '2026-08-31',
      '2026-09-01',
      '2026-09-02',
    ])
    expect(isTradingDay('2026-09-05')).toBe(false)
    expect(tradingCalendarSource()).toBe('exchange-holiday-plan:calendar.json')
    expect(tradingCalendarVersion()).toBe('2026.09.01')
  })

  it('fails closed when a configured calendar file is missing or malformed', () => {
    vi.stubEnv('TRADING_CALENDAR_FILE', join(process.cwd(), 'missing-trading-calendar.json'))
    expect(() => isTradingDay('2026-09-01')).toThrow(/交易日历文件不存在/)

    const root = mkdtempSync(join(process.cwd(), 'trading-calendar-test-'))
    tempRoots.push(root)
    const path = join(root, 'bad.json')
    writeFileSync(path, JSON.stringify({ schemaVersion: 'wrong', tradingDates: ['2026-09-01'] }))
    vi.stubEnv('TRADING_CALENDAR_FILE', path)
    expect(() => listTradingDates('2026-09-01', '2026-09-01')).toThrow(/schema 无效/)
  })
})


import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  mergeExchangeCalendars,
  monthWindow,
  parseSseCalendar,
  parseSzseMonthCalendar,
  refreshOfficialTradingCalendar,
  setOfficialTradingCalendarForTests,
} from './exchangeCalendar'

const tempRoots: string[] = []

afterEach(() => {
  setOfficialTradingCalendarForTests(undefined)
  vi.unstubAllEnvs()
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const january = {
  data: [
    { jyrq: '2026-01-01', jybz: '0' },
    { jyrq: '2026-01-02', jybz: '0' },
    { jyrq: '2026-01-03', jybz: '0' },
    { jyrq: '2026-01-04', jybz: '0' },
    { jyrq: '2026-01-05', jybz: '1' },
    { jyrq: '2026-01-06', jybz: '1' },
  ],
}

describe('official exchange calendar', () => {
  it('treats SZSE jybz=1 as a trading day and rejects an inverted flag', () => {
    expect(parseSzseMonthCalendar(january).filter((day) => day.open).map((day) => day.date)).toEqual([
      '2026-01-05',
      '2026-01-06',
    ])
    expect(() => parseSzseMonthCalendar({
      data: [
        { jyrq: '2026-01-03', jybz: '1' },
        { jyrq: '2026-01-04', jybz: '1' },
        { jyrq: '2026-01-05', jybz: '0' },
      ],
    })).toThrow(/反转/)
  })

  it('keeps a date closed when SSE and SZSE disagree', () => {
    const merged = mergeExchangeCalendars(parseSzseMonthCalendar(january), parseSseCalendar({
      result: [
        { TRADE_DATE: '2026-01-01', is_open: '1' },
        { TRADE_DATE: '2026-01-05', is_open: '1' },
        { TRADE_DATE: '2026-01-06', is_open: '0' },
      ],
    }))
    expect(merged.tradingDates).toEqual(['2026-01-05'])
    expect(merged.disagreements).toEqual(['2026-01-01', '2026-01-06'])
    expect(merged.knownDates).toContain('2026-01-02')
    expect(merged.sources).toEqual(['szse', 'sse'])
  })

  it('ignores an empty SSE query and caches a SZSE month without refetching', async () => {
    const root = mkdtempSync(join(process.cwd(), 'official-calendar-'))
    tempRoots.push(root)
    vi.stubEnv('TRADING_CALENDAR_CACHE_FILE', join(root, 'official.json'))
    const fetchSzseMonth = vi.fn(async () => ({
      data: [...january.data, { jyrq: '2026-06-01', jybz: '1' }],
    }))
    const fetchSse = vi.fn(async () => ({ result: null }))
    const now = new Date('2026-01-06T02:00:00.000Z')
    const first = await refreshOfficialTradingCalendar({ force: true, now, fetchSzseMonth, fetchSse })
    expect(first?.tradingDates).toContain('2026-01-05')
    expect(first?.tradingDates).not.toContain('2026-01-01')
    expect(fetchSse).toHaveBeenCalledOnce()

    setOfficialTradingCalendarForTests(undefined)
    const second = await refreshOfficialTradingCalendar({ now, fetchSzseMonth, fetchSse })
    expect(second?.version).toBe(first?.version)
    expect(fetchSzseMonth).toHaveBeenCalledTimes(monthWindow(now).length)
  })

  it('keeps a cached month when a later refresh cannot download it', async () => {
    const root = mkdtempSync(join(process.cwd(), 'official-calendar-'))
    tempRoots.push(root)
    vi.stubEnv('TRADING_CALENDAR_CACHE_FILE', join(root, 'official.json'))
    let dropFebruary = false
    const fetchSzseMonth = vi.fn(async (month: string) => {
      if (dropFebruary && month === '2026-02') throw new Error('reset')
      const data = [...january.data]
      if (!dropFebruary) data.push({ jyrq: '2026-02-16', jybz: '0' }, { jyrq: '2026-02-24', jybz: '1' })
      return { data }
    })
    const now = new Date('2026-01-06T02:00:00.000Z')
    await refreshOfficialTradingCalendar({
      force: true,
      now,
      fetchSzseMonth,
      fetchSse: async () => ({ result: null }),
    })
    dropFebruary = true
    const refreshed = await refreshOfficialTradingCalendar({
      force: true,
      now,
      fetchSzseMonth,
      fetchSse: async () => ({ result: null }),
    })
    expect(refreshed?.tradingDates).toContain('2026-02-24')
    expect(refreshed?.tradingDates).not.toContain('2026-02-16')
    expect(refreshed?.knownDates).toContain('2026-02-16')
  })
})

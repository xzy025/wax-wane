import { afterEach, expect, it, vi } from 'vitest'
import { setTradingCalendarForTests } from './tradingCalendar'

const memory = vi.hoisted(() => ({ writes: [] as string[] }))
vi.mock('fs', async (original) => ({
  ...await original<typeof import('fs')>(),
  existsSync: () => false,
  readFileSync: (path: unknown) => {
    if (String(path).endsWith('settlement-archive-scheduler.json')) return JSON.stringify({
      version: 1, statuses: { '2026-08-31': {
        tradeDate: '2026-08-31', action: 'completed', steps: [], error: null,
        lastAttemptAt: null, nextRetryAt: null,
      } },
    })
    throw new Error('Fixture has no archive')
  },
  mkdirSync: vi.fn(),
  writeFileSync: (_path: unknown, content: string) => memory.writes.push(content),
  renameSync: vi.fn(),
}))

import { getSettledArchiveSchedulerStatus, resetSettledArchiveScheduler, runSettledArchiveSchedulerTick } from './settlementArchive'

afterEach(() => {
  resetSettledArchiveScheduler()
  setTradingCalendarForTests(null)
  memory.writes.length = 0
})

it('does not resurrect a completed settlement without calendar coverage', async () => {
  setTradingCalendarForTests({ source: 'weekday-estimate', isKnownDate: () => false, isTradingDay: () => true })
  await runSettledArchiveSchedulerTick(Date.parse('2026-08-31T23:40:00+08:00'))
  expect(getSettledArchiveSchedulerStatus()).toMatchObject({
    action: 'partial', completionLevel: 'core-incomplete', error: expect.stringContaining('日历'),
  })
  expect(memory.writes).toEqual([])
})

it('revalidates persisted completed state even after the retry deadline', async () => {
  resetSettledArchiveScheduler()
  setTradingCalendarForTests({ source: 'exchange-fixture', isKnownDate: (d) => d === '2026-08-31', isTradingDay: () => true })
  await runSettledArchiveSchedulerTick(Date.parse('2026-08-31T23:40:00+08:00'))
  expect(getSettledArchiveSchedulerStatus()).toMatchObject({
    action: 'partial', completionLevel: 'core-incomplete', terminalReason: 'deadline-exceeded',
  })
  expect(memory.writes.length).toBeGreaterThan(0)
  expect(JSON.parse(memory.writes.at(-1) ?? '{}').statuses['2026-08-31'].action).toBe('partial')
})

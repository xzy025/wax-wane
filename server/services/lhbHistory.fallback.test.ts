import { existsSync, rmSync } from 'fs'
import { join } from 'path'
import { beforeEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ day: vi.fn(), seats: vi.fn() }))
vi.mock('./moneyflow', () => ({
  fetchBillboardDay: (...args: unknown[]) => mocks.day(...args),
  fetchSeatNetByDate: (...args: unknown[]) => mocks.seats(...args),
}))

import { buildLhbIndex } from './lhbHistory'

const snapshot = join(import.meta.dirname, '..', '..', 'docs', 'moneyflow', 'factor-v2-2099-08-08.json')

beforeEach(() => {
  mocks.day.mockReset()
  mocks.seats.mockReset()
  mocks.seats.mockResolvedValue(new Map())
  rmSync(snapshot, { force: true })
})

it('does not persist a factor snapshot built from the exchange fallback', async () => {
  mocks.day.mockResolvedValue({
    source: 'exchange',
    rows: [{ code: '000062', name: '深圳华强', netAmt: 60 }],
  })
  const index = await buildLhbIndex(['2099-08-08'], { concurrency: 1 })
  expect(index.get('2099-08-08')?.get('000062')?.net).toBe(60)
  expect(existsSync(snapshot)).toBe(false)
})

it('still persists a factor snapshot when East Money supplied the day', async () => {
  mocks.day.mockResolvedValue({
    source: 'eastmoney',
    rows: [{ code: '600000', name: '浦发银行', netAmt: 80 }],
  })
  await buildLhbIndex(['2099-08-08'], { concurrency: 1 })
  expect(existsSync(snapshot)).toBe(true)
  rmSync(snapshot, { force: true })
})

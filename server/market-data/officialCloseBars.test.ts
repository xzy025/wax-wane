import { describe, expect, it } from 'vitest'
import { assessOfficialCloseDailyBars } from './officialCloseBars'
import type { Bar } from '../services/taMath'

const bar = (overrides: Partial<Bar> = {}): Bar => ({
  date: '2026-09-08',
  open: 10,
  close: 11,
  high: 12,
  low: 9,
  volume: 1000,
  turnover: 5_000_000,
  adjustment: 'qfq',
  provider: 'eastmoney',
  providerAt: null,
  ...overrides,
})

const observation = {
  receivedAt: '2026-09-08T08:00:00.000Z',
  provider: 'eastmoney',
  adjustment: 'qfq',
}

describe('assessOfficialCloseDailyBars', () => {
  it('accepts a settled qfq series when the provider published no providerAt', () => {
    const result = assessOfficialCloseDailyBars([bar()], observation)
    expect(result.ok).toBe(true)
    expect(result.providerTimePublished).toBe(false)
    expect(result.reasons).toEqual([])
  })

  it('rejects an unfinished session, a raw fallback, and a missing amount', () => {
    const early = assessOfficialCloseDailyBars([bar()], { ...observation, receivedAt: '2026-09-08T06:00:00.000Z' })
    expect(early.ok).toBe(false)
    expect(early.reasons).toContain('日线尚未收盘')

    const raw = assessOfficialCloseDailyBars([bar({ adjustment: 'raw', provider: 'sina', turnover: null })], {
      ...observation,
      provider: 'sina',
      adjustment: 'raw',
    })
    expect(raw.reasons).toEqual(expect.arrayContaining(['复权口径不是前复权', 'K线来源不可审计', 'OHLCV或成交额字段不完整']))
  })

  it('still rejects a providerAt that is later than receipt', () => {
    const result = assessOfficialCloseDailyBars(
      [bar({ providerAt: '2026-09-08T09:00:00.000Z' })],
      observation,
    )
    expect(result.ok).toBe(false)
    expect(result.providerTimeCausal).toBe(false)
  })
})

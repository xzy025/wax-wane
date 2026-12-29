import { describe, expect, it } from 'vitest'
import { changePctReachesUpperLimit, rawLimitFacts } from './limitTags'
import type { Bar } from '../services/taMath'

const raw = (date: string, close: number, overrides: Partial<Bar> = {}): Bar => ({
  date,
  open: close,
  close,
  high: close,
  low: close,
  volume: 1000,
  adjustment: 'raw',
  ...overrides,
})

describe('raw limit facts', () => {
  it('reads limit-up, one-word and streak from raw bars and ignores qfq', () => {
    const bars = [
      raw('2026-09-07', 10),
      raw('2026-09-08', 11),
      raw('2026-09-09', 12.1),
    ]
    expect(rawLimitFacts('600001', bars, 1)).toMatchObject({ usable: true, limitUp: true, oneWordLimitUp: true, streak: 1 })
    expect(rawLimitFacts('600001', bars, 2).limitUp).toBe(true)
    expect(rawLimitFacts('600001', bars, 2).streak).toBe(2)

    const qfq = bars.map((bar) => ({ ...bar, adjustment: 'qfq' as const, close: bar.close * 0.5 }))
    expect(rawLimitFacts('600001', qfq, 2)).toMatchObject({ usable: false, limitUp: false, streak: 0 })
  })

  it('uses the board limit, including ChiNext 20% and a same-day ST name', () => {
    expect(changePctReachesUpperLimit({ code: '600001', asOfDate: '2026-09-08', changePct: 10 })).toBe(true)
    expect(changePctReachesUpperLimit({ code: '600001', asOfDate: '2026-09-08', changePct: 9.5 })).toBe(false)
    expect(changePctReachesUpperLimit({ code: '300001', asOfDate: '2026-09-08', changePct: 20 })).toBe(true)
    expect(changePctReachesUpperLimit({ code: '300001', asOfDate: '2026-09-08', changePct: 9.6 })).toBe(false)
    expect(changePctReachesUpperLimit({
      code: '600001',
      asOfDate: '2026-07-05',
      changePct: 5,
      name: 'ST示例',
      nameObservedOn: '2026-07-05',
    })).toBe(true)
    expect(changePctReachesUpperLimit({
      code: '600001',
      asOfDate: '2026-07-05',
      changePct: 5,
      name: 'ST示例',
      nameObservedOn: '2026-12-02',
    })).toBe(false)
  })
})

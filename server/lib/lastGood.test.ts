import { describe, expect, it } from 'vitest'
import { createLastGood, reuseLastSuccess, staleSourceQuality } from './lastGood'

describe('last successful East Money observation', () => {
  it('keeps the data time when a later fetch fails', () => {
    const slot = createLastGood<Map<string, number>>()
    const data = new Map([['600000', 3]])
    slot.save(data, '2026-12-15T07:00:00.000Z')
    const kept = slot.unavailable('socket hang up')
    expect(kept).toMatchObject({
      dataTime: '2026-12-15T07:00:00.000Z',
      sourceStatus: 'unavailable',
      reason: 'socket hang up',
    })
    expect(kept?.data.get('600000')).toBe(3)
    expect(slot.unavailable('again')?.dataTime).toBe('2026-12-15T07:00:00.000Z')
  })

  it('does not invent a success when nothing has succeeded', () => {
    expect(createLastGood<number>().unavailable('down')).toBeNull()
    expect(reuseLastSuccess(null, null)).toEqual({ value: null, reused: false })
    expect(reuseLastSuccess(null, [1])).toEqual({ value: [1], reused: true })
  })

  it('marks a reused component stale and names the previous receive time', () => {
    const quality = staleSourceQuality('limitUp', 'eastmoney', {
      asOf: '2026-12-15',
      receivedAt: '2026-12-15T07:00:00.000Z',
      providerAt: null,
    }, 'ECONNRESET')
    expect(quality.status).toBe('stale')
    expect(quality.stale).toBe(true)
    expect(quality.receivedAt).toBe('2026-12-15T07:00:00.000Z')
    expect(quality.missingReasons).toContain('source temporarily unavailable')
    expect(quality.warnings[0]).toContain('2026-12-15T07:00:00.000Z')
  })
})

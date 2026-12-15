import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ em: vi.fn() }))
vi.mock('../lib/emFetch', () => ({ emFetch: (...args: unknown[]) => mocks.em(...args) }))
vi.mock('../market-data/liveSourcePolicy', () => ({
  liveQuoteHosts: (hosts: readonly string[]) => hosts.filter((host) => !host.includes('push2delay')),
}))
vi.mock('./emQuotes', () => ({ toSecids: (code: string) => [`1.${code}`] }))

import { clearFundFlowCache, fetchBoardInflow, fetchInflowRankTop, fundFlowAvailability } from './fundFlow'

const ranked = { data: { diff: [{ f12: '600000', f62: 100, f184: 1.2 }] } }
const missingSort = { data: { diff: [{ f12: '600000', f14: '浦发银行' }] } }

beforeEach(() => {
  clearFundFlowCache()
  mocks.em.mockReset()
})

describe('fund flow last good', () => {
  it('does not call the delayed quote host and keeps the last ranking when the source fails', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-15T08:00:00Z'))
    try {
      mocks.em.mockResolvedValueOnce(Response.json(ranked))
      const first = await fetchInflowRankTop(1)
      expect(first.get('600000')).toBe(1)
      expect(String(mocks.em.mock.calls[0][0])).not.toContain('push2delay')
      const live = fundFlowAvailability().inflowRank
      expect(live).toMatchObject({ sourceStatus: 'live', dataTime: '2026-12-15T08:00:00.000Z' })

      vi.setSystemTime(new Date('2026-12-15T08:06:00Z'))
      mocks.em.mockRejectedValue(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }))
      const second = await fetchInflowRankTop(1)
      expect(second.get('600000')).toBe(1)
      expect(fundFlowAvailability().inflowRank).toMatchObject({
        sourceStatus: 'unavailable',
        dataTime: '2026-12-15T08:00:00.000Z',
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not turn a missing sort field into an all-zero board inflow', async () => {
    mocks.em.mockResolvedValue(Response.json(missingSort))
    const board = await fetchBoardInflow(['BK0475'])
    expect([...board.values()]).not.toContain(0)
    expect(board.size).toBe(0)
    expect(String(mocks.em.mock.calls[0][0])).not.toContain('push2delay')
  })
})

import { it, expect, vi, afterEach } from 'vitest'
import { matchedPools } from './relayMatchedPools'
import { fetchTdxPools } from './relayTdxMcp'
import { save } from './relayPools'
vi.mock('./relayTdxMcp', () => ({ hasTdxMcp: () => true, fetchTdxPools: vi.fn() }))
vi.mock('./relayPools', () => ({ save: vi.fn(), cacheDir: () => '/missing-tdx-test/' }))
vi.mock('./relayFiveRaw', () => ({ readFiveRaw: async () => ({ nativePair: false }) }))
afterEach(() => {
  vi.clearAllMocks()
})
const dates = ['2026-12-23', '2026-12-24', '2026-12-25']
const pair = (date: string) => ({
  date,
  up: [{ code: '600001', name: '甲' }],
  broken: [{ code: '000001', name: '乙' }],
  fetched: date,
  observed: 5400,
  roster: 5500,
})
it('prioritizes current dates and isolates a failed historical query', async () => {
  vi.mocked(fetchTdxPools).mockImplementation(async (date) => {
    if (date === dates[1]) throw Error('invalid date')
    return pair(date)
  })
  const scan = vi.fn(async (dates: string[]) => dates.map(pair))
  const { pairs } = await matchedPools('test', dates, dates[0], scan)
  expect(vi.mocked(fetchTdxPools).mock.calls.map(([d]) => d)).toEqual([...dates].reverse())
  expect(pairs.get(dates[0])?.source).toBe('tdx-screener')
  expect(pairs.get(dates[1])?.source).toBe('tdx-bars')
  expect(pairs.get(dates[2])?.source).toBe('tdx-screener')
  expect(save).toHaveBeenCalledTimes(3)
})
it('stops on authorization failure and rejects shifted scans', async () => {
  vi.mocked(fetchTdxPools).mockRejectedValue(Error('通达信 MCP HTTP 401'))
  await expect(
    matchedPools('test', dates, dates[0], async () => dates.map(pair).reverse()),
  ).rejects.toThrow()
  expect(fetchTdxPools).toHaveBeenCalledTimes(1)
  expect(save).not.toHaveBeenCalled()
})

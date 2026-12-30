import { beforeEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  em: vi.fn(),
  proxy: vi.fn(),
  tencent: vi.fn(),
}))
vi.mock('../lib/emFetch', () => ({ emFetch: (...args: unknown[]) => mocks.em(...args) }))
vi.mock('../lib/llm', () => ({ fetchWithProxy: (...args: unknown[]) => mocks.proxy(...args) }))
vi.mock('../market-data/tencentQuote', () => ({
  fetchTencentQuotesBySymbols: (...args: unknown[]) => mocks.tencent(...args),
  fetchTencentQuotesByCodes: (...args: unknown[]) => mocks.tencent(...args),
}))

const hang = () => new Promise(() => {})

beforeEach(() => {
  mocks.em.mockReset()
  mocks.proxy.mockReset()
  mocks.tencent.mockReset()
  mocks.em.mockImplementation(hang)
  mocks.proxy.mockImplementation(hang)
  mocks.tencent.mockResolvedValue([{
    code: '000001',
    name: '上证指数',
    price: 3649.38,
    prevClose: 3674.4,
    open: 3660,
    high: 3680,
    low: 3640,
    volumeLots: 100,
    turnoverYuan: 5_000_000_000,
    changeAmt: -25.02,
    changePct: -0.68,
    pe: null,
    marketCapYuan: null,
    circulatingMarketCapYuan: null,
    tradeDate: '2026-12-01',
    quoteTime: '13:30:00',
  }])
})

it('returns index quotes when breadth, pools, and volume history hang', async () => {
  const { clearAShareCache, fetchAShareData } = await import('./ashare')
  clearAShareCache()
  const data = await fetchAShareData()
  expect(data.indices[0]).toMatchObject({ code: '000001', price: 3649.38, changePct: -0.68, dataAsOf: '2026-12-01', quoteTime: '13:30:00' })
  expect(data.quality.indices).toMatchObject({ status: 'full', asOf: '2026-12-01', providerAt: null })
  expect(data.limitUpCount).toBeNull()
  expect(data.volumeHistory).toBeNull()
  expect(data.quality.volume.status).toBe('unavailable')
  expect(data.quality.breadth.status).toBe('unavailable')
}, 20_000)

it('retains the same-day index timestamp and marks stale on forced refresh failure', async () => {
  mocks.em.mockRejectedValue(Error('offline'))
  mocks.proxy.mockRejectedValue(Error('offline'))
  const { clearAShareCache, fetchAShareData } = await import('./ashare')
  clearAShareCache()
  const first = await fetchAShareData()
  mocks.tencent.mockRejectedValue(Error('offline'))
  clearAShareCache()
  const next = await fetchAShareData()
  expect(next.indices).toEqual(first.indices)
  expect(next.quality.indices).toMatchObject({ status: 'stale', receivedAt: first.quality.indices.receivedAt })
  expect(next.quality.breadth.status).toBe('unavailable')
})

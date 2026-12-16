import { expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ transport: vi.fn(), exchange: vi.fn() }))
vi.mock('../lib/llm', () => ({
  fetchWithProxy: mocks.transport,
}))
vi.mock('./exchangeLhb', () => ({
  fetchExchangeLhb: mocks.exchange,
  clearExchangeLhbCache: vi.fn(),
}))

it('stops East Money traffic across report mirrors and quotes after a 429, while board fallback remains usable', async ({ onTestFinished }) => {
  // The 429 is synthetic: never read or leave a cooldown in the host's real shared gate.
  vi.stubEnv('EM_SHARED_GATE', '0')
  onTestFinished(() => { vi.unstubAllEnvs() })
  mocks.transport.mockImplementation(async () => new Response('limited', {
    status: 429,
    headers: { 'Retry-After': '60' },
  }))
  mocks.exchange.mockResolvedValue({
    tradeDate: '2099-01-06',
    rows: [{ code: '600000', name: '测试', buyAmt: 100, sellAmt: 40, netAmt: 60, reason: '日价格涨幅偏离值达到7%' }],
    buySeatRows: [],
    sellSeatRows: [],
    sseRaw: '',
    szseListed: 0,
    sseListed: 1,
    tlsVerified: true,
    warnings: [],
  })

  const { fetchBillboardDay } = await import('./moneyflow')
  const { emFetch } = await import('../lib/emFetch')
  await expect(fetchBillboardDay('2099-01-06')).resolves.toMatchObject({
    source: 'exchange',
    rows: [{ code: '600000', netAmt: 60 }],
  })
  await expect(emFetch('https://push2.eastmoney.com/api/qt/stock/get')).rejects.toThrow()
  expect(mocks.transport).toHaveBeenCalledTimes(1)
  expect(mocks.exchange).toHaveBeenCalledExactlyOnceWith('2099-01-06')
})

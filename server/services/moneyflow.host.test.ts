import { beforeEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ em: vi.fn() }))
vi.mock('../lib/emFetch', () => ({ emFetch: (...args: unknown[]) => mocks.em(...args) }))

beforeEach(() => {
  vi.resetModules()
  mocks.em.mockReset()
})

const row = {
  SECURITY_CODE: '600000',
  SECURITY_NAME_ABBR: '浦发银行',
  TRADE_DATE: '2026-12-01',
  CLOSE_PRICE: 10,
  CHANGE_RATE: 1.2,
  BILLBOARD_BUY_AMT: 100,
  BILLBOARD_SELL_AMT: 40,
  BILLBOARD_NET_AMT: 60,
  EXPLANATION: '日涨幅偏离值达到7%',
}

it('tries the next East Money host when the first LHB report returns HTTP 500', async () => {
  mocks.em
    .mockResolvedValueOnce(new Response('no', { status: 500 }))
    .mockResolvedValueOnce(new Response(JSON.stringify({ result: { data: [row] } })))
  const { fetchBillboardRows } = await import('./moneyflow')
  const rows = await fetchBillboardRows('2026-12-01')
  expect(rows).toEqual([expect.objectContaining({ code: '600000', name: '浦发银行', netAmt: 60 })])
  expect(String(mocks.em.mock.calls[0][0])).toContain('https://datacenter-web.eastmoney.com/api/data/v1/get')
  expect(String(mocks.em.mock.calls[1][0])).toContain('https://datacenter.eastmoney.com/securities/api/data/v1/get')
  expect(mocks.em).toHaveBeenCalledTimes(2)
})

it('treats an empty report as a real empty board and does not call the next host', async () => {
  mocks.em.mockResolvedValueOnce(new Response(JSON.stringify({ result: { data: [] } })))
  const { fetchBillboardRows } = await import('./moneyflow')
  await expect(fetchBillboardRows('2026-12-01')).resolves.toEqual([])
  expect(mocks.em).toHaveBeenCalledTimes(1)
})

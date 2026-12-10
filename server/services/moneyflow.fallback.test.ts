import { beforeEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ em: vi.fn(), exchange: vi.fn() }))
vi.mock('../lib/emFetch', () => ({ emFetch: (...args: unknown[]) => mocks.em(...args) }))
vi.mock('./exchangeLhb', () => ({
  fetchExchangeLhb: (...args: unknown[]) => mocks.exchange(...args),
  clearExchangeLhbCache: () => {},
}))

beforeEach(() => {
  vi.resetModules()
  mocks.em.mockReset()
  mocks.exchange.mockReset()
})

const exchangeDay = {
  tradeDate: '2099-01-06',
  rows: [{ code: '000062', name: '深圳华强', buyAmt: 100, sellAmt: 40, netAmt: 60, reason: '日价格涨幅偏离值达到7%' }],
  buySeatRows: [{ code: '000062', name: '机构专用', amount: 100, reason: '日价格涨幅偏离值达到7%' }],
  sellSeatRows: [{ code: '000062', name: '东方财富证券股份有限公司拉萨金融城南环路证券营业部', amount: 40, reason: '日价格涨幅偏离值达到7%' }],
  sseRaw: '上交所原文',
  szseListed: 1,
  sseListed: 0,
  tlsVerified: true,
  warnings: [],
}

it('does not call the exchange when an East Money host returns the board', async () => {
  mocks.em.mockResolvedValueOnce(
    new Response(
      JSON.stringify({
        result: {
          data: [
            {
              SECURITY_CODE: '600000',
              SECURITY_NAME_ABBR: '浦发银行',
              TRADE_DATE: '2099-01-06',
              CLOSE_PRICE: 10,
              CHANGE_RATE: 1,
              BILLBOARD_BUY_AMT: 80,
              BILLBOARD_SELL_AMT: 20,
              BILLBOARD_NET_AMT: 60,
              EXPLANATION: '日涨幅偏离值达到7%',
            },
          ],
        },
      }),
    ),
  )
  const { fetchBillboardRows } = await import('./moneyflow')
  await expect(fetchBillboardRows('2099-01-06')).resolves.toEqual([
    expect.objectContaining({ code: '600000', netAmt: 60 }),
  ])
  expect(mocks.exchange).not.toHaveBeenCalled()
})

it('uses exchange seats when every East Money host fails', async () => {
  mocks.em.mockRejectedValue(new Error('EM cooldown'))
  mocks.exchange.mockResolvedValue(exchangeDay)
  const { fetchDragonTiger, clearMoneyFlowCache } = await import('./moneyflow')
  clearMoneyFlowCache()
  const board = await fetchDragonTiger('2099-01-06', 1)
  expect(board.source).toBe('exchange')
  expect(board.buy.map((row) => row.code)).toEqual(['000062'])
  expect(board.buy[0].buySeats.map((seat) => seat.name)).toEqual(['机构专用'])
  expect(board.buy[0].sellSeats[0].name).toContain('拉萨')
  expect(board.buy[0].concepts).toEqual([])
  expect(mocks.exchange).toHaveBeenCalledWith('2099-01-06')
})

it('classifies exchange seats when both East Money seat reports fail', async () => {
  mocks.em.mockResolvedValue(new Response('no', { status: 500 }))
  mocks.exchange.mockResolvedValue(exchangeDay)
  const { fetchSeatNetByDate } = await import('./moneyflow')
  const nets = await fetchSeatNetByDate('2099-01-06')
  expect(nets.get('000062')).toMatchObject({ instBuy: 100, instNet: 100, lhasaSell: 40, lhasaNet: -40, hotNet: 0 })
})

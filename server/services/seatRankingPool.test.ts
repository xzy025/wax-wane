import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Response } from 'node-fetch'
import { fetchWithProxy } from '../lib/llm'
import { fetchSeatRankingPool, rosterFromEvidence } from './seatRankingPool'

vi.mock('../lib/llm', () => ({ fetchWithProxy: vi.fn() }))

const date = '2026-12-09'

function reply(page: number, code: string, actualTradeDate = date, fallbackUsed = false) {
  const document = {
    success: true,
    data: { pagination: { page, pageSize: 1, total: 2, totalPages: 2 }, rows: [{ code, name: '测试', continueNum: page }] },
    meta: { standard: { actualTradeDate, dataFreshness: { fallbackUsed } } },
  }
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: page, result: { content: [{ type: 'text', text: JSON.stringify(document) }] } }))
}

describe('historical seat ranking pool', () => {
  beforeEach(() => { vi.stubEnv('QUICKTINY_API_KEY', 'fixture-key'); vi.mocked(fetchWithProxy).mockReset() })
  afterEach(() => vi.unstubAllEnvs())

  it('does not cache a complete multi-board ladder as the full pool', () => {
    const stock = { code: '000001', name: '样本', consecutiveDays: 2 }
    const archive = { asof: date, ashare: { limitUpCount: 2 },
      kplLadder: { date, complete: true, coverage: 1, source: 'quicktiny', stocks: [stock] } }
    expect(rosterFromEvidence(archive)).toBeNull()
    const limitUpStocks = [stock, { code: '000002', name: '首板', consecutiveDays: 1 }]
    expect(rosterFromEvidence({ ...archive, limitUpStocks: limitUpStocks.map(s => ({ ...s, consecutiveDays: 0 })) })).toBeNull()
    expect(rosterFromEvidence({ ...archive, limitUpStocks })?.stocks).toEqual(limitUpStocks)
  })

  it('requests first boards and retains all dated pages', async () => {
    vi.mocked(fetchWithProxy).mockResolvedValueOnce(reply(1, '000001')).mockResolvedValueOnce(reply(2, 'SZ000002'))
    expect(await fetchSeatRankingPool(date)).toEqual([
      { code: '000001', name: '测试', consecutiveDays: 1 },
      { code: '000002', name: '测试', consecutiveDays: 2 },
    ])
    const query = JSON.parse(vi.mocked(fetchWithProxy).mock.calls[0][1].body)
    expect(query.params.arguments).toMatchObject({ date, page: 1, includeFirstBoard: true, detailLevel: 'raw' })
  })

  it('rejects dates that do not match or fall back to another data slice', async () => {
    vi.mocked(fetchWithProxy).mockResolvedValueOnce(reply(1, '000001')).mockResolvedValueOnce(reply(2, '000002', '2026-12-08'))
    await expect(fetchSeatRankingPool(date)).rejects.toThrow('第 2 页')
    vi.mocked(fetchWithProxy).mockResolvedValueOnce(reply(1, '000001', date, true))
    await expect(fetchSeatRankingPool(date)).rejects.toThrow('第 1 页')
  })
})

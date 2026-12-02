import { beforeEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ em: vi.fn(), proxy: vi.fn() }))
vi.mock('../lib/emFetch', () => ({ emFetch: mocks.em }))
vi.mock('../lib/llm', () => ({ fetchWithProxy: mocks.proxy }))

beforeEach(() => {
  vi.resetModules()
  mocks.em.mockReset()
  mocks.proxy.mockReset()
})

it('prefers East Money amount for an official close and does not invent providerAt', async () => {
  mocks.em.mockResolvedValue(new Response(JSON.stringify({
    data: { name: '平安银行', klines: ['2026-09-08,10,11,12,9,1000,5000000,1,10'] },
  })))
  const { fetchOfficialCloseDailyKline } = await import('./ashare')
  const { assessOfficialCloseDailyBars } = await import('../market-data/officialCloseBars')
  const result = await fetchOfficialCloseDailyKline('000001', 1)
  expect(result.provider).toBe('eastmoney')
  expect(result.providerAt).toBeNull()
  expect(result.seriesObservation?.providerTimePublished).toBe(false)
  expect(result.klines[0]).toMatchObject({ adjustment: 'qfq', turnover: 5_000_000, providerAt: null, settled: true })
  expect(mocks.proxy).not.toHaveBeenCalled()
  expect(assessOfficialCloseDailyBars(result.klines, {
    receivedAt: result.receivedAt ?? '',
    provider: result.provider ?? '',
    adjustment: result.adjustment ?? '',
  })).toMatchObject({ ok: true, providerTimePublished: false })
})

it('keeps a Tencent official-close fallback auditable and amount-incomplete', async () => {
  mocks.em.mockRejectedValue(new Error('offline'))
  mocks.proxy.mockResolvedValue(new Response(JSON.stringify({
    data: { sz000001: { qfqday: [['2026-09-08', '10', '11', '12', '9', '100']] } },
  })))
  const { fetchOfficialCloseDailyKline } = await import('./ashare')
  const { assessOfficialCloseDailyBars } = await import('../market-data/officialCloseBars')
  const result = await fetchOfficialCloseDailyKline('000001', 1)
  expect(result).toMatchObject({ provider: 'tencent', adjustment: 'qfq', providerAt: null })
  expect(result.klines[0]?.turnover).toBeNull()
  const assessment = assessOfficialCloseDailyBars(result.klines, {
    receivedAt: result.receivedAt ?? '',
    provider: result.provider ?? '',
    adjustment: result.adjustment ?? '',
  })
  expect(assessment.ok).toBe(false)
  expect(assessment.reasons).toContain('OHLCV或成交额字段不完整')
})

import { afterEach, describe, expect, it, vi } from 'vitest'
import fetch from 'node-fetch'
import { createEmFetch, EmCooldownError } from './emFetch'

vi.mock('node-fetch', () => ({ default: vi.fn() }))

afterEach(() => {
  vi.unstubAllEnvs()
  vi.clearAllMocks()
})

describe('东财市场代理：调度器是唯一的重试入口', () => {
  it.each([403, 429, 503])('HTTP %d 不直连重发，冷却覆盖其他主机', async (status) => {
    vi.stubEnv('MARKET_DATA_HTTP_PROXY', 'http://127.0.0.1:8080')
    const response = new Response(null, { status, headers: { 'Retry-After': '120' } })
    vi.mocked(fetch).mockResolvedValueOnce(response as unknown as Awaited<ReturnType<typeof fetch>>)
    const { emFetch, debugState } = createEmFetch(
      { retries: 2, cooloffMs: 60000 },
      { now: () => 0 },
    )
    expect(await emFetch('https://push2.eastmoney.com/fixture')).toBe(response)
    expect(debugState().cooldownUntil).toBe(120000)
    await expect(emFetch('https://datacenter-web.eastmoney.com/fixture')).rejects.toBeInstanceOf(
      EmCooldownError,
    )
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(vi.mocked(fetch).mock.calls[0][1]?.agent).toBeDefined()
  })

  it('代理请求异常也不额外直连', async () => {
    vi.stubEnv('MARKET_DATA_HTTP_PROXY', 'http://127.0.0.1:8080')
    vi.mocked(fetch).mockRejectedValueOnce(new Error('transport offline'))
    const { emFetch } = createEmFetch({ retries: 0 })
    await expect(emFetch('https://push2.eastmoney.com/fixture')).rejects.toThrow(
      'transport offline',
    )
    expect(fetch).toHaveBeenCalledTimes(1)
  })
})

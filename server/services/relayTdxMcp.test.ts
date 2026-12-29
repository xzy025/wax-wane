import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fetchTdxPools, hasTdxMcp } from './relayTdxMcp'

const date = '2026-12-08'
const row = (code: string) => ({
  sec_code: code,
  sec_name: '测试',
  发生日期: '2026.12.08',
  连续涨停天数: '3',
})
const properties = {
  message: {},
  pageNo: { type: 'string' },
  pageSize: { type: 'string' },
  rang: {},
}
const page = (code: string, total = 1, pageNo = 1) => ({
  meta: { code: 0, total, pageNo, rang: 'AG', currentPageCount: 1 },
  data: [row(code)],
})
function mockServer(pages: unknown[], props: Record<string, unknown> = properties) {
  const args: Record<string, unknown>[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: URL, options: RequestInit) => {
      const { id, method, params } = JSON.parse(String(options.body))
      if (method === 'initialize')
        return Response.json(
          { id, result: { protocolVersion: '2025-03-26' } },
          { headers: { 'mcp-session-id': 'session' } },
        )
      if (method === 'notifications/initialized') return new Response(null, { status: 202 })
      if (method === 'tools/list')
        return Response.json({
          id,
          result: { tools: [{ name: 'tdx_screener', inputSchema: { properties: props } }] },
        })
      args.push(params.arguments)
      const payload = pages.shift()
      const result =
        args.length === 1
          ? { structuredContent: payload }
          : { content: [{ type: 'text', text: JSON.stringify(payload) }] }
      return new Response(': ping\n\ndata: ' + JSON.stringify({ id, result }) + '\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      })
    }),
  )
  return args
}
beforeEach(() => {
  vi.stubEnv('RELAY_TDX_MCP_URL', '')
  vi.stubEnv('RELAY_TDX_MCP_TOKEN', 'test-only')
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})
describe('通达信同源名单', () => {
  it('checks the full trading date, includes ST/BJ and follows pagination', async () => {
    const args = mockServer([page('600001', 2), page('920001', 2, 2), page('300001')])
    const pools = await fetchTdxPools(date)
    expect(pools.source).toBe('tdx-screener')
    expect(pools.up).toEqual([
      { code: '600001', name: '测试', boards: 3 },
      { code: '920001', name: '测试', boards: 3 },
    ])
    expect(pools.broken).toEqual([{ code: '300001', name: '测试' }])
    expect(args[0]).toEqual({
      message: '2026年12月8日涨停',
      rang: 'AG',
      pageSize: '80',
      pageNo: '1',
    })
    expect(args[1].pageNo).toBe('2')
    expect(args[2].message).toBe('2026年12月8日炸板')
    expect(fetch).toHaveBeenLastCalledWith(
      expect.any(URL),
      expect.objectContaining({
        redirect: 'error',
        headers: expect.objectContaining({
          'Mcp-Session-Id': 'session',
          Authorization: 'Bearer test-only',
        }),
      }),
    )
  })
  it('respects alternate query/limit schema and rejects truncation', async () => {
    const args = mockServer([page('600001', 2)], { query: {}, limit: { type: 'number' } })
    await expect(fetchTdxPools(date)).rejects.toThrow('不支持分页')
    expect(args).toEqual([{ query: '2026年12月8日涨停', limit: 80 }])
  })
  it('rejects a wrong year, duplicate, overlapping or inconsistent pool', async () => {
    for (const pages of [
      [{ ...page('600001'), data: [{ ...row('600001'), 发生日期: '2025.12.08' }] }],
      [page('600001', 2), page('600001', 2, 2)],
      [page('600001'), page('600001')],
      [page('600001', 2), page('600002', 3, 2)],
      [{ ...page('600001'), meta: { ...page('600001').meta, rang: 'HK' } }],
      [{ ...page('600001'), data: [] }],
    ]) {
      mockServer(pages)
      await expect(fetchTdxPools(date)).rejects.toThrow('通达信')
    }
  })
  it('fails closed without credentials and never exposes upstream errors', async () => {
    vi.stubEnv('RELAY_TDX_MCP_TOKEN', '')
    vi.stubGlobal('fetch', vi.fn())
    expect(hasTdxMcp()).toBe(false)
    await expect(fetchTdxPools(date)).rejects.toThrow('未配置')
    vi.stubEnv('RELAY_TDX_MCP_URL', 'http://example.invalid/?token=private')
    await expect(fetchTdxPools(date)).rejects.toThrow('HTTPS')
    expect(fetch).not.toHaveBeenCalled()
    vi.stubEnv('RELAY_TDX_MCP_URL', 'https://example.invalid/?token=private')
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockRejectedValueOnce(Error('private'))
        .mockResolvedValueOnce(new Response('private', { status: 401 })),
    )
    await expect(fetchTdxPools(date)).rejects.not.toThrow('private')
    await expect(fetchTdxPools(date)).rejects.toThrow('HTTP 401')
  })
})

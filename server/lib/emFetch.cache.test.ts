import { withCollector } from './collectionMeter'
import { Readable } from 'node:stream'
import { Response as NodeFetchResponse } from 'node-fetch'
import { describe, expect, it, vi } from 'vitest'
import { createEmFetch, EmCooldownError, withoutEmFetchCache } from './emFetch'

const URL = 'https://push2.eastmoney.com/api/qt/ulist.np/get?secids=1.600000&fields=f2,f12'
const POOL = 'https://push2ex.eastmoney.com/getTopicZTPool?ut=7eea3edcaed734bea9cb3fce871cbecd&dpt=wz.ztzt&date='
const REPORT = 'https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPT_DAILYBILLBOARD_DETAILSNEW&pageNumber=1'
const DATA = { rc: 0, data: { diff: [{ f12: '600000', f2: 10 }] } }

function setup(fetcher: (input: string, init?: RequestInit) => unknown = () => Response.json(DATA)) {
  let now = 1_000
  const transport = vi.fn(async (input: string, init?: RequestInit) => fetcher(input, init) as Response)
  return {
    ...createEmFetch(
      { retries: 0, globalGapMs: 1, quoteGapMs: 1, reportGapMs: 1, cooloffMs: 1_000, cacheTtlMs: 5_000 },
      {
        fetchImpl: transport as unknown as typeof fetch,
        now: () => now,
        random: () => 0,
        sleep: async (ms) => { now += ms },
      },
    ),
    transport,
    advance: (ms: number) => { now += ms },
  }
}

describe('emFetch anonymous public JSON reuse', () => {
  it('coalesces 10 callers and gives each an independently readable body and headers', async () => {
    const { emFetch, transport, debugState } = setup(() =>
      Response.json(DATA, { headers: { 'X-Test': 'preserved', Vary: 'Accept-Language' } }),
    )
    const outputs = await Promise.all(Array.from({ length: 10 }, () => emFetch(URL)))
    expect(transport).toHaveBeenCalledTimes(1)
    expect(outputs[0]).not.toBe(outputs[1])
    outputs[0].headers.set('X-Test', 'modified')
    expect(outputs[1].headers.get('X-Test')).toBe('preserved')
    expect(await Promise.all(outputs.map((r) => r.json()))).toEqual(Array(10).fill(DATA))
    expect((await emFetch(URL)).headers.get('X-Test')).toBe('preserved')
    expect(debugState().cache).toMatchObject({ entries: 1, pending: 0, hits: 1, misses: 1, coalesced: 9 })
  })

  it('does not mix symbols, fields, host, timeout, adjustment, response headers or dates', async () => {
    const { emFetch, transport } = setup((url) => (
      url.startsWith(POOL)
        ? Response.json({ rc: 0, data: { pool: [{ c: '600000' }] } })
        : url.includes('/kline/')
          ? Response.json({ rc: 0, data: { klines: ['2026-12-14,3,4,5,6'] } })
          : Response.json(DATA)
    ))
    const options = [
      [URL, undefined],
      [URL.replace('600000', '600036'), undefined],
      [URL.replace('f2,f12', 'f3,f12'), undefined],
      [URL.replace('push2.', 'push2delay.'), undefined],
      [URL, { timeoutMs: 8_000 }],
      [URL, { headers: { 'Accept-Language': 'zh-CN' } }],
      [URL, { headers: { 'Accept-Language': 'en-US' } }],
      [POOL + '20261214', undefined],
      [POOL + '20261215', undefined],
      ['https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=1.600000&fqt=1', undefined],
      ['https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=1.600000&fqt=0', undefined],
    ] as const
    for (const [url, init] of options) await (await emFetch(url, init)).json()
    for (const [url, init] of options) await (await emFetch(url, init)).json()
    expect(transport).toHaveBeenCalledTimes(options.length)
  })

  it('expires by local TTL or the earlier upstream max-age (including Age)', async () => {
    const first = setup()
    await first.emFetch(URL)
    first.advance(4_999)
    await first.emFetch(URL)
    expect(first.transport).toHaveBeenCalledTimes(1)
    first.advance(1)
    await first.emFetch(URL)
    expect(first.transport).toHaveBeenCalledTimes(2)

    const second = setup(() => Response.json(DATA, { headers: { 'Cache-Control': 'public, max-age=4', Age: '3' } }))
    await second.emFetch(URL)
    second.advance(999)
    await second.emFetch(URL)
    expect(second.transport).toHaveBeenCalledTimes(1)
    second.advance(1)
    await second.emFetch(URL)
    expect(second.transport).toHaveBeenCalledTimes(2)
  })

  it('caches the final East Money JSON after an in-family redirect and ignores an off-site redirect', async () => {
    const redirected = (url: string) => {
      const res = Response.json(DATA, { headers: { 'Cache-Control': 'no-cache' } })
      Object.defineProperty(res, 'redirected', { value: true })
      Object.defineProperty(res, 'url', { value: url })
      return res
    }
    const { emFetch, transport } = setup((input) => {
      const url = String(input)
      const finalUrl = url.includes('f3,f14')
        ? 'https://evil.example/api/qt/ulist.np/get'
        : url.includes('f15')
          ? 'https://push2delay.eastmoney.com/api/qt/ulist.np/get?secids=1.600000'
          : 'https://82.push2.eastmoney.com/api/qt/ulist.np/get?secids=1.600000'
      return redirected(finalUrl)
    })
    await emFetch(URL)
    await emFetch(URL)
    expect(transport).toHaveBeenCalledTimes(1)
    const other = URL.replace('f2,f12', 'f3,f14')
    await emFetch(other)
    await emFetch(other)
    expect(transport).toHaveBeenCalledTimes(3)

    const delayed = URL.replace('f2,f12', 'f15')
    await emFetch(delayed)
    await emFetch(delayed)
    expect(transport).toHaveBeenCalledTimes(5)
  })

  it('keeps a no-cache response for the local TTL even when Expires is already past', async () => {
    const { emFetch, transport, debugState } = setup(() => Response.json(DATA, {
      headers: { 'Cache-Control': 'no-cache', Expires: 'Thu, 01 Jan 1970 00:00:00 GMT' },
    }))
    await emFetch(URL)
    await emFetch(URL)
    expect(transport).toHaveBeenCalledTimes(1)
    expect(debugState().cache.hits).toBe(1)
  })

  it('stores public JSON but does not replay a session cookie', async () => {
    const { emFetch, transport } = setup(() => Response.json(DATA, {
      headers: { 'Set-Cookie': 'JSESSIONID=abc; HttpOnly', 'Cache-Control': 'no-cache' },
    }))
    const first = await emFetch(URL)
    const second = await emFetch(URL)
    expect(transport).toHaveBeenCalledTimes(1)
    expect(first.headers.get('set-cookie')).toBeNull()
    expect(second.headers.get('set-cookie')).toBeNull()
    expect(await second.json()).toEqual(DATA)
  })

  it('caches a datacenter JSON body served as text/plain without a success flag', async () => {
    const payload = { result: { data: [{ SECURITY_CODE: '600000', TRADE_DATE: '2026-12-15' }] } }
    const { emFetch, transport, debugState } = setup(() => new Response(JSON.stringify(payload), {
      headers: { 'Content-Type': 'text/plain;charset=UTF-8', 'Cache-Control': 'no-cache' },
    }))
    expect(await (await emFetch(REPORT)).json()).toEqual(payload)
    expect(await (await emFetch(REPORT)).json()).toEqual(payload)
    expect(transport).toHaveBeenCalledTimes(1)
    expect(debugState().cache.hits).toBe(1)
  })

  it('reuses JSON served as text/plain and responses marked no-cache for the local TTL', async () => {
    const headers = {
      'Content-Type': 'text/plain; charset=UTF-8',
      'Cache-Control': 'no-cache',
      Pragma: 'no-cache',
    }
    const { emFetch, transport, debugState } = setup(() => new Response(JSON.stringify(DATA), { headers }))
    const first = await emFetch(URL)
    const second = await emFetch(URL)
    expect(transport).toHaveBeenCalledTimes(1)
    expect(await first.json()).toEqual(DATA)
    expect(await second.json()).toEqual(DATA)
    expect(debugState().cache).toMatchObject({ entries: 1, hits: 1, misses: 1 })
  })

  it('coalesces identical no-cache text/plain calls into one upstream request', async () => {
    const { emFetch, transport } = setup(
      () => new Response(JSON.stringify(DATA), {
        headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'public, no-cache="X-Test"' },
      }),
    )
    const outputs = await Promise.all(Array.from({ length: 10 }, () => emFetch(URL)))
    expect(transport).toHaveBeenCalledTimes(1)
    expect(await Promise.all(outputs.map((res) => res.json()))).toEqual(Array(10).fill(DATA))
  })

  it.each<Record<string, string>>([
    { 'Cache-Control': 'no-store' },
    { 'Cache-Control': 'private, max-age=60' },
    { 'Cache-Control': 'public, max-age=0' },
    { 'Cache-Control': 'no-cache, max-age=0' },
    { 'WWW-Authenticate': 'Basic' },
    { Vary: '*' },
    { Vary: 'X-Account' },
    { Expires: 'Thu, 01 Jan 1970 00:00:01 GMT' },
  ])('does not reuse responses with unshareable headers %j', async (headers) => {
    const { emFetch, transport, debugState } = setup(() => Response.json(DATA, { headers }))
    await Promise.all([emFetch(URL), emFetch(URL)])
    await emFetch(URL)
    expect(transport).toHaveBeenCalledTimes(3)
    expect(debugState().cache.entries).toBe(0)
  })

  it.each([
    () => new Response('<html>blocked</html>', { headers: { 'Content-Type': 'text/html' } }),
    () => new Response('<html>blocked</html>', { headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'no-cache' } }),
    () => new Response('{"truncated":', { headers: { 'Content-Type': 'text/plain' } }),
    () => Response.json({ rc: -1, data: DATA.data }),
    () => Response.json({ success: false, data: DATA.data }),
    () => Response.json({ data: { diff: [] } }),
    () => Response.json({ data: { diff: [{ f2: '-', f12: null }] } }),
    () => Response.json({ errorCode: 401, data: DATA.data }),
    () => Response.json(DATA, { status: 500 }),
  ])('does not persist malformed, empty, provider-error, HTTP-error or non-JSON responses', async (make) => {
    const { emFetch, transport, debugState } = setup(make)
    for (let i = 0; i < 2; i++) expect(await (await emFetch(URL)).text()).toBe(await make().text())
    expect(transport).toHaveBeenCalledTimes(2)
    expect(debugState().cache.entries).toBe(0)
  })

  it('honors 429 across lanes, never stores it, and retries normally only after cooldown', async () => {
    let version = 0
    const { emFetch, transport, advance, debugState } = setup(() =>
      version++ === 0 ? new Response('limited', { status: 429, headers: { 'Retry-After': '2' } }) : Response.json(DATA),
    )
    const one = emFetch(URL)
    const two = expect(emFetch(URL)).rejects.toBeInstanceOf(EmCooldownError)
    expect((await one).status).toBe(429)
    await two
    await expect(emFetch(REPORT)).rejects.toBeInstanceOf(EmCooldownError)
    expect(transport).toHaveBeenCalledTimes(1)
    expect(debugState().cache.entries).toBe(0)
    advance(2_000)
    expect(await (await emFetch(URL)).json()).toEqual(DATA)
    expect(transport).toHaveBeenCalledTimes(2)
  })

  it('leaves cancellation independent and allows archive/forced captures to bypass', async () => {
    const { emFetch, transport, debugState } = setup()
    const controller = new AbortController()
    const pending = emFetch(URL, { signal: controller.signal })
    const cancelled = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    controller.abort()
    await cancelled
    expect(transport).not.toHaveBeenCalled()

    await emFetch(URL)
    await emFetch(URL, { signal: new AbortController().signal })
    await emFetch(URL, { cache: 'no-store' })
    await withoutEmFetchCache(async () => {
      await Promise.resolve()
      await emFetch(URL)
    })
    await emFetch(URL)
    expect(transport).toHaveBeenCalledTimes(4)
    expect(debugState().cache).toMatchObject({ entries: 1, hits: 1 })
  })

  it('never reuses raw/protected/personalized requests', async () => {
    const { emFetch, transport } = setup()
    const bypasses: [string, RequestInit?][] = [
      [URL, { method: 'POST', body: '{}' }],
      [URL, { headers: { Authorization: 'Bearer fixture' } }],
      [URL, { headers: { Cookie: 'fixture=yes' } }],
      [URL, { headers: { Range: 'bytes=0-999' } }],
      [URL, { headers: { 'If-None-Match': 'example' } }],
      [URL, { headers: { 'Cache-Control': 'no-cache' } }],
      [URL, { headers: { Referer: 'https://quote.eastmoney.com/?private=example' } }],
      [URL, { credentials: 'include' }],
      [URL + '&fields=f14'],
      [URL + '&token=private'],
      [URL + '&ut=private'],
      [URL.replace('https:', 'http:')],
      [URL.replace('push2.eastmoney.com', 'user:pass@push2.eastmoney.com')],
      ['https://pdf.dfcfw.com/pdf/report.pdf'],
      ['https://push2.eastmoney.com/unknown'],
      ['https://push2.eastmoney.com.other.example/api/qt/ulist.np/get'],
    ]
    for (const [url, init] of bypasses) {
      await emFetch(url, init)
      await emFetch(url, init)
    }
    expect(transport).toHaveBeenCalledTimes(bypasses.length * 2)
  })

  it('does not stall a multi-chunk node-fetch stream above 16 KiB or share body state', async () => {
    const data = { ...DATA, padding: '字'.repeat(30_000) }
    const raw = Buffer.from(JSON.stringify(data))
    const chunks: Buffer[] = []
    for (let i = 0; i < raw.length; i += 8_000) chunks.push(raw.subarray(i, i + 8_000))
    const { emFetch, transport } = setup(() => new NodeFetchResponse(Readable.from(chunks), {
      headers: { 'Content-Type': 'application/json' },
      url: URL,
    } as ConstructorParameters<typeof NodeFetchResponse>[1]))
    const [left, right] = await Promise.all([emFetch(URL), emFetch(URL)])
    expect(left.url).toBe(URL)
    expect(await left.json()).toEqual(data)
    expect(await right.json()).toEqual(data)
    expect(transport).toHaveBeenCalledTimes(1)
  })

  it('streams a chunked oversized response in full, without storing or reusing it', async () => {
    const raw = JSON.stringify({ ...DATA, padding: 'x'.repeat(280_000) })
    const chunks = raw.match(/.{1,8000}/gs)?.map((s) => Buffer.from(s)) ?? []
    const { emFetch, transport, debugState } = setup(() => new NodeFetchResponse(Readable.from(chunks), {
      headers: { 'Content-Type': 'application/json' },
    }))
    expect(await (await emFetch(URL)).text()).toBe(raw)
    expect(await (await emFetch(URL)).text()).toBe(raw)
    expect(transport).toHaveBeenCalledTimes(2)
    expect(debugState().cache.entries).toBe(0)
  })

  it('preserves a stream failure for the caller and does not poison later requests', async () => {
    const { emFetch, transport } = setup(() => new NodeFetchResponse(
      Readable.from((async function* () { yield Buffer.from('{'); throw new Error('broken body') })()),
      { headers: { 'Content-Type': 'application/json' } },
    ))
    const res = await emFetch(URL)
    await expect(res.text()).rejects.toThrow('broken body')
    const retry = await emFetch(URL)
    await expect(retry.text()).rejects.toThrow('broken body')
    expect(transport).toHaveBeenCalledTimes(2)
  })

  it('bounds entry count, byte budget, and can disable reuse', async () => {
    const small = setup()
    for (let i = 0; i < 270; i++) await small.emFetch(URL + '&pn=' + i)
    expect(small.debugState().cache.entries).toBe(256)

    const large = setup(() => Response.json({ ...DATA, padding: 'x'.repeat(240_000) }))
    for (let i = 0; i < 80; i++) await large.emFetch(URL + '&pn=' + i)
    expect(large.debugState().cache.bytes).toBeLessThanOrEqual(16 * 1024 * 1024)
    expect(large.debugState().cache.entries).toBeLessThan(80)

    const stub = vi.fn(async () => Response.json(DATA))
    const disabled = createEmFetch({ cacheTtlMs: 0, globalGapMs: 1, quoteGapMs: 0 }, { fetchImpl: stub })
    await Promise.all([disabled.emFetch(URL), disabled.emFetch(URL)])
    expect(stub).toHaveBeenCalledTimes(2)
  })
})

it('counts actual transports separately from callers and resets by Shanghai day', async () => {
  const { emFetch, debugState, advance } = setup()
  await withCollector('AShare', () => Promise.all([emFetch(URL), emFetch(URL)]))
  await withCollector('HotList', () => emFetch(URL))
  const totals = debugState().collection
  expect(totals.modules.AShare).toMatchObject({ requested: 2, sent: 1 })
  expect(totals.modules.HotList).toMatchObject({ requested: 1, sent: 0 })
  expect(JSON.stringify(totals)).not.toContain('600000')
  advance(86400000)
  expect(debugState().collection.modules).toEqual({})
})

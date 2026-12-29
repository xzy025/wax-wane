// In-process memoization of small anonymous EastMoney JSON GETs. The allowlist
// is deliberately separate from (and much narrower than) the throttle's host check.
// East Money often sends Cache-Control: no-cache, follows a redirect onto a
// mirror, and on datacenter-web serves JSON as text/plain with a JSESSIONID.
// Those public bodies are stored for the short local TTL. The stored copy does
// not replay Set-Cookie. no-store, private, off-site redirects, and error or
// empty risk-control bodies are not stored.
import { AsyncLocalStorage } from 'node:async_hooks'

const bypass = new AsyncLocalStorage<true>()

export type EmRequestCache = 'default' | 'force-cache' | 'no-cache' | 'no-store' | 'only-if-cached' | 'reload'
type CacheRequest = RequestInit & { cache?: EmRequestCache }

/** A live/settlement capture that must not inherit somebody else's observation. */
export function withoutEmFetchCache<T>(run: () => T): T {
  return bypass.run(true, run)
}

const MAX_BODY_BYTES = 256 * 1024
const MAX_CACHE_BYTES = 16 * 1024 * 1024
const MAX_ENTRIES = 256
const MAX_PENDING = 256
const MAX_KEY_BYTES = 16 * 1024
const REQUEST_KEYS = new Set(['method', 'headers', 'timeoutMs', 'signal', 'cache', 'credentials'])
const PUBLIC_HEADERS = new Set(['accept', 'accept-language', 'referer', 'user-agent'])
const PUBLIC_REFERERS = new Set(['https://quote.eastmoney.com/', 'https://data.eastmoney.com/'])
const SAFE_VARY = new Set([...PUBLIC_HEADERS, 'accept-encoding'])

type Json = Record<string, unknown>
function record(value: unknown): Json | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : undefined
}
function rows(value: unknown, predicate: (value: unknown) => boolean): boolean {
  return Array.isArray(value) && value.length > 0 && value.every(predicate)
}
const nonemptyRecord = (value: unknown) => Object.keys(record(value) ?? {}).length > 0
const quoteRow = (value: unknown) => {
  const r = record(value)
  return Object.entries(r ?? {}).some(([key, v]) => /^f\d+$/.test(key) && v != null && v !== '' && v !== '-')
}
const seriesRow = (value: unknown) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2})?,/.test(value)

interface Route {
  params: string
  publicUt?: string
  valid(payload: Json): boolean
}
const PUBLIC_FLOW_UT = 'b2884a393a59ad64002292a3e90d46a5'
const QUOTE_LIST: Route = {
  params: 'secid secids fs fields pn pz po np fltt invt fid spt ut',
  publicUt: PUBLIC_FLOW_UT,
  valid: (p) => {
    const diff = record(p.data)?.diff
    return rows(Array.isArray(diff) ? diff : Object.values(record(diff) ?? {}), quoteRow)
  },
}
const QUOTE_ROUTE = new Map<string, Route>([
  ['/api/qt/clist/get', QUOTE_LIST],
  ['/api/qt/ulist.np/get', QUOTE_LIST],
  ['/api/qt/slist/get', QUOTE_LIST],
  ['/api/qt/stock/get', { params: 'secid fields fltt invt', valid: (p) => quoteRow(p.data) }],
  ['/api/qt/stock/kline/get', {
    params: 'secid fields1 fields2 klt fqt beg end lmt',
    valid: (p) => rows(record(p.data)?.klines, seriesRow),
  }],
  ['/api/qt/stock/trends2/get', {
    params: 'secid fields1 fields2 ndays iscr iscca',
    valid: (p) => rows(record(p.data)?.trends, seriesRow),
  }],
])
const DATA_CENTER: Route = {
  params: 'reportName columns source client sortColumns sortTypes pageSize pageNumber filter',
  // Live datacenter-web JSON often omits success and is served as text/plain.
  // An explicit failure or an empty result is not a cacheable success.
  valid: (p) => (p.success === undefined || p.success === true) && rows(record(p.result)?.data, nonemptyRecord),
}
const POOL: Route = {
  params: 'ut dpt date',
  publicUt: '7eea3edcaed734bea9cb3fce871cbecd',
  valid: (p) => rows(record(p.data)?.pool, (v) => /^\d{6}$/.test(String(record(v)?.c ?? ''))),
}

function routeFor(url: URL): Route | undefined {
  const { hostname, pathname } = url
  if (/^(?:\d+\.)?push2(?:delay|his|ex)?\.eastmoney\.com$/.test(hostname)) {
    if (hostname === 'push2ex.eastmoney.com' && /^\/getTopic(?:Z|D)TPool$/.test(pathname)) return POOL
    return QUOTE_ROUTE.get(pathname)
  }
  if ((hostname === 'datacenter-web.eastmoney.com' && pathname === '/api/data/v1/get') ||
      (hostname === 'datacenter.eastmoney.com' && pathname === '/securities/api/data/v1/get')) return DATA_CENTER
  if (hostname === 'np-weblist.eastmoney.com' && pathname === '/comm/web/getFastNewsList') {
    return {
      params: 'client biz fastColumn sortEnd pageSize req_trace',
      valid: (p) => rows(record(p.data)?.fastNewsList, (v) => typeof record(v)?.title === 'string' && !!record(v)?.showTime),
    }
  }
  if (hostname === 'np-anotice-stock.eastmoney.com' && pathname === '/api/security/ann') {
    return {
      params: 'sr page_size page_index ann_type client_source f_node s_node begin_time end_time',
      valid: (p) => rows(record(p.data)?.list, (v) => typeof record(v)?.title === 'string' && !!record(v)?.notice_date),
    }
  }
  if (hostname === 'reportapi.eastmoney.com' && pathname === '/report/list') {
    return {
      params: 'industryCode pageSize industry rating ratingChange beginTime endTime pageNo fields qType orgCode code rcode p pageNum pageNumber',
      valid: (p) => rows(p.data, (v) => typeof record(v)?.infoCode === 'string' && !!record(v)?.title),
    }
  }
}

interface Candidate {
  key: string
  valid(payload: Json): boolean
}
function cacheCandidate(raw: string, init: CacheRequest, timeoutMs: number): Candidate | undefined {
  if (bypass.getStore() ||
      (init.method ?? 'GET').toUpperCase() !== 'GET' ||
      init.signal ||
      (init.cache !== undefined && init.cache !== 'default') ||
      (init.credentials !== undefined && init.credentials !== 'omit') ||
      Object.entries(init).some(([key, value]) => value !== undefined && !REQUEST_KEYS.has(key))) return
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash) return
    const route = routeFor(url)
    if (!route) return
    const known = new Set(route.params.split(' '))
    const seen = new Set<string>()
    for (const [key, value] of url.searchParams) {
      if (!known.has(key) || seen.has(key) || (key === 'ut' && value !== route.publicUt)) return
      seen.add(key)
    }
    const headers = new Headers(init.headers)
    for (const [key, value] of headers.entries()) {
      if (!PUBLIC_HEADERS.has(key) || (key === 'referer' && !PUBLIC_REFERERS.has(value))) return
    }
    // Keep raw query order, encoding, host, timeout, and header values distinct.
    // Do not merge across HTTP/HTTPS, mirror hosts, parameters, or credential scope.
    const key = JSON.stringify([raw, timeoutMs, [...headers.entries()]])
    if (Buffer.byteLength(key) > MAX_KEY_BYTES) return
    return { key, valid: route.valid }
  } catch {
    // Invalid options are passed through so fetch reports its original error.
    return
  }
}

interface Metadata {
  status: number
  statusText: string
  headers: [string, string][]
  url: string
  type: Response['type']
  redirected: boolean
}

interface Snapshot {
  meta: Metadata
  body: Uint8Array<ArrayBuffer>
  expiresAt: number
}

function replay(meta: Metadata, body: Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array>): Response {
  const res = new Response(body, { status: meta.status, statusText: meta.statusText, headers: meta.headers })
  // Preserve fetch metadata normally set by the transport, not Response's ctor.
  Object.defineProperties(res, {
    url: { value: meta.url },
    type: { value: meta.type },
    redirected: { value: meta.redirected },
  })
  return res
}

function expiresAt(res: Response, receivedAt: number, ttlMs: number): number {
  const headers = res.headers
  const age = Number(headers.get('age') ?? 0)
  const dateHeader = headers.get('date')
  const date = dateHeader ? Date.parse(dateHeader) : receivedAt
  if (!Number.isFinite(age) || age < 0 || !Number.isFinite(date)) return receivedAt
  const apparentAge = Math.max(age * 1_000, receivedAt - date)
  let freshness = ttlMs
  let sawNoCache = false
  let sawFreshness = false
  for (const directive of headers.get('cache-control')?.split(',') ?? []) {
    const token = directive.trim()
    // no-store and private must not be kept. no-cache only demands revalidation;
    // the local TTL is that short revalidation window for public anonymous GETs.
    if (/^(?:private|no-store)(?:\s*=|$)/i.test(token)) return receivedAt
    if (/^no-cache(?:\s*=|$)/i.test(token)) {
      sawNoCache = true
      continue
    }
    if (!/^(?:s-maxage|max-age)(?:\s*=|$)/i.test(token)) continue
    const maxAge = /^(?:s-maxage|max-age)\s*=\s*(?:"(\d+)"|(\d+))$/i.exec(token)
    const seconds = maxAge?.[1] ?? maxAge?.[2]
    if (seconds === undefined || !Number.isSafeInteger(Number(seconds) * 1_000)) return receivedAt
    sawFreshness = true
    freshness = Math.min(freshness, Number(seconds) * 1_000 - apparentAge)
  }
  const expires = headers.get('expires')
  // no-cache responses from East Money also send Expires: 0. That is not a
  // shorter lifetime than the local TTL unless max-age says so explicitly.
  if (expires && !(sawNoCache && !sawFreshness)) {
    const deadline = Date.parse(expires)
    if (!Number.isFinite(deadline)) return receivedAt
    freshness = Math.min(freshness, deadline - date - apparentAge)
  }
  return receivedAt + Math.max(0, freshness)
}

function finalUrlAllowed(res: Response): boolean {
  if (!res.redirected) return true
  // push2 often 302s onto a numbered mirror. Cache that final JSON for the
  // request URL. Do not keep a redirect onto push2delay or off East Money.
  try {
    const finalUrl = new URL(res.url)
    const host = finalUrl.hostname
    if (finalUrl.protocol !== 'https:') return false
    if (/push2delay/i.test(host)) return false
    return /(^|\.)eastmoney\.com$/.test(host) || /(^|\.)dfcfw\.com$/.test(host)
  } catch {
    return false
  }
}

function responseMeta(res: Response, receivedAt: number, ttlMs: number): { meta: Metadata; expires: number } | undefined {
  if (res.status !== 200 || !finalUrlAllowed(res) || !res.body || res.bodyUsed) return
  const h = res.headers
  if (!h?.get || !h.entries) return
  const contentType = h.get('content-type') ?? ''
  const jsonType = /^application\/(?:json|[a-z0-9._+-]+\+json)(?:\s*;|$)/i.test(contentType)
    || /^text\/plain(?:\s*;|$)/i.test(contentType)
  if (!jsonType) return
  if (h.has('www-authenticate') || h.has('proxy-authenticate') || h.has('content-range')) return
  const vary = h.get('vary')
  if (vary?.split(',').some((name) => !SAFE_VARY.has(name.trim().toLowerCase()))) return
  const len = h.get('content-length')
  if (len !== null && (!/^\d+$/.test(len) || Number(len) > MAX_BODY_BYTES)) return
  const expires = expiresAt(res, receivedAt, ttlMs)
  if (expires <= receivedAt) return
  return {
    meta: {
      status: res.status,
      statusText: res.statusText,
      // A public report's JSESSIONID is not part of the JSON. Do not replay it.
      headers: [...h.entries()].filter(([name]) => !/^set-cookie2?$/i.test(name)),
      url: res.url,
      type: res.type,
      redirected: res.redirected,
    },
    expires,
  }
}

function replayStream(
  meta: Metadata,
  prefix: Uint8Array[],
  iterator: AsyncIterator<Uint8Array>,
  fault?: { error: unknown },
): Response {
  let index = 0
  return replay(meta, new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (index < prefix.length) return controller.enqueue(prefix[index++])
      if (fault) return controller.error(fault.error)
      try {
        const result = await iterator.next()
        if (result.done) controller.close()
        else controller.enqueue(result.value)
      } catch (error) {
        controller.error(error)
      }
    },
    async cancel() {
      await iterator.return?.()
    },
  }))
}

interface Capture {
  response: Response
  snapshot?: Snapshot
  cacheable?: boolean
}
async function capture(
  res: Response,
  route: Candidate,
  ttlMs: number,
  now: () => number,
): Promise<Capture> {
  const metadata = responseMeta(res, now(), ttlMs)
  // Do not clone node-fetch streams: its two-way tee can block after 16 KiB
  // when one consumer has not received the response. Read once and replay bytes.
  const stream = res.body as AsyncIterable<Uint8Array> | null
  if (!metadata || !stream?.[Symbol.asyncIterator]) return { response: res }
  const { meta, expires } = metadata
  const prefix: Uint8Array[] = []
  const iterator = stream[Symbol.asyncIterator]()
  let length = 0
  try {
    while (true) {
      const entry = await iterator.next()
      if (entry.done) break
      length += entry.value.byteLength
      if (entry.value.byteLength) prefix.push(entry.value)
      // The original complete body (prefix + remaining stream) remains readable.
      if (length > MAX_BODY_BYTES) return { response: replayStream(meta, prefix, iterator) }
    }
  } catch (error) {
    return { response: replayStream(meta, prefix, iterator, { error }) }
  }
  const body = Buffer.concat(prefix, length)
  const snapshot: Snapshot = { meta, body, expiresAt: expires }
  const response = replay(meta, body)
  let cacheable = false
  try {
    const p = record(JSON.parse(new TextDecoder().decode(body)))
    cacheable = !!p &&
      (p.success === undefined || p.success === true) &&
      (p.rc === undefined || p.rc === 0 || p.rc === '0') &&
      (p.code === undefined || p.code === 0 || p.code === '0') &&
      (p.error === undefined || p.error === null || p.error === false || p.error === 0 || p.error === '') &&
      (p.errorCode === undefined || p.errorCode === 0 || p.errorCode === '0') &&
      (p.errno === undefined || p.errno === 0 || p.errno === '0') &&
      (p.errors === undefined || p.errors === null || (Array.isArray(p.errors) && !p.errors.length)) &&
      route.valid(p)
  } catch {
    // Preserve original malformed bytes for caller error/fallback logic.
  }
  return { response, snapshot, cacheable }
}

export function createEmResponseCache(now: () => number) {
  const entries = new Map<string, { snapshot: Snapshot; bytes: number }>()
  const pending = new Map<string, Promise<Capture>>()
  let bytes = 0
  let hits = 0
  let coalesced = 0
  let misses = 0

  function remove(key: string) {
    const entry = entries.get(key)
    if (entry) bytes -= entry.bytes
    entries.delete(key)
  }

  function save(key: string, snapshot: Snapshot) {
    const entryBytes = snapshot.body.byteLength + Buffer.byteLength(key) +
      Buffer.byteLength(JSON.stringify(snapshot.meta))
    if (entryBytes > MAX_CACHE_BYTES) return
    remove(key)
    entries.set(key, { snapshot, bytes: entryBytes })
    bytes += entryBytes
    while (bytes > MAX_CACHE_BYTES || entries.size > MAX_ENTRIES) {
      const oldest = entries.keys().next()
      if (oldest.done) break
      remove(oldest.value)
    }
  }

  async function get(
    url: string,
    init: CacheRequest,
    timeoutMs: number,
    ttlMs: number,
    fetchUncached: (insideThrottle?: (res: Response) => Promise<Response>) => Promise<Response>,
  ): Promise<Response> {
    const candidate = ttlMs > 0 ? cacheCandidate(url, init, timeoutMs) : undefined
    if (!candidate) return fetchUncached()
    const { key } = candidate
    const hit = entries.get(key)
    if (hit && hit.snapshot.expiresAt > now()) {
      hits++
      entries.delete(key)
      entries.set(key, hit)
      return replay(hit.snapshot.meta, hit.snapshot.body)
    }
    remove(key)
    const existing = pending.get(key)
    if (existing) {
      const result = await existing
      if (result.snapshot) {
        coalesced++
        // Other callers may already have consumed a response. Return a new body.
        return replay(result.snapshot.meta, result.snapshot.body)
      }
      // HTTP no-store/private/error, redirect or oversized body: don't reuse it.
      // If the first request saw a 403/429, fetchUncached hits the shared cooldown.
      return fetchUncached()
    }
    misses++
    if (pending.size >= MAX_PENDING) return fetchUncached()
    const loaded = (async (): Promise<Capture> => {
      let result: Capture | undefined
      const response = await fetchUncached(async (res) => {
        result = await capture(res, candidate, ttlMs, now)
        return result.response
      })
      if (result?.cacheable && result.snapshot && result.snapshot.expiresAt > now()) {
        save(key, result.snapshot)
      }
      return result ?? { response }
    })()
    pending.set(key, loaded)
    try {
      return (await loaded).response
    } finally {
      pending.delete(key)
    }
  }

  return { get, debug: () => ({ entries: entries.size, pending: pending.size, bytes, hits, misses, coalesced }) }
}

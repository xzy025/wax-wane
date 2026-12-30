import { createCollectionMeter } from './collectionMeter'
// 东财请求统一入口。行情和报表共用起点间隔、并发上限和全域冷却。
// 保留分类限速、调用方超时/降级语义。等待时间不消耗单次请求的 timeoutMs。
// 默认值是本地保护策略，不是供应商承诺的额度。导出的 emFetch 把起点间隔和冷却
// 写到本机共享文件，服务器与 CLI 共用一个缺口；createEmFetch 默认只在进程内记账。
// 大批量任务仍应错峰，历史数据优先离线复用。非东财请求直通。
// 连续连接重置、断开和超时视作风控，进入冷却后不再重试、也不再换东财镜像。

import { setTimeout as delay } from 'node:timers/promises'
import { fetchWithProxy } from './llm'
import { mergeCollectionAbort } from '../market-data/collection/collectionAbort'
import { createEmResponseCache, type EmRequestCache } from './emResponseCache'
import { createFileEmGate, createMemoryEmGate, type EmSharedGate } from './emSharedGate'
import { recordOutboundRetry, recordProviderOutcome } from '../market-data/collection/outboundHttpMeter'

export { withoutEmFetchCache } from './emResponseCache'

export type EmHostClass = 'quote' | 'report'

/** 按域名分级:quote=push2 行情族(含数字镜像/delay/his/ex),report=其余东财域(数据中心
 *  报表/热榜/快讯/搜索/研报 PDF)。非东财域返回 null(直通不节流)。 */
export function classifyEmHost(url: string): EmHostClass | null {
  let host: string
  try {
    host = new URL(url).hostname
  } catch {
    return null
  }
  const isEm = /(^|\.)eastmoney\.com$/.test(host) || /(^|\.)dfcfw\.com$/.test(host)
  if (!isEm) return null
  return /(^|\.)push2[a-z]*\.eastmoney\.com$/.test(host) ? 'quote' : 'report'
}

export interface EmFetchConfig {
  globalGapMs: number
  globalConc: number
  quoteGapMs: number
  quoteConc: number
  reportGapMs: number
  reportConc: number
  /** 403/429、带 Retry-After 的 503，以及连续重置/断开/超时触发的全域冷却时长。 */
  cooloffMs: number
  /** 窗口内累计这么多次重置、断开或超时后进入冷却。 */
  transportStrikes: number
  /** 传输失败计数的滑动窗口。 */
  transportWindowMs: number
  /** 普通 5xx/网络错误的追加重试次数(仅 GET;403/429、冷却和调用方主动中止永不重试)。 */
  retries: number
  /** 调用方未给 timeoutMs 时的兜底超时(东财域必有超时,直通域不强加)。 */
  defaultTimeoutMs: number
  /** 仅白名单中短时复用的数据;0 同时关闭缓存和请求合并。 */
  cacheTtlMs: number
}

function envNum(name: string, def: number, min = 0): number {
  const raw = process.env[name]?.trim()
  const v = Number(raw)
  return raw && Number.isSafeInteger(v) && v >= min && v <= 2_147_483_647 ? v : def
}

function loadConfig(): EmFetchConfig {
  return {
    globalGapMs: envNum('EM_GLOBAL_GAP_MS', 1_100, 1),
    globalConc: envNum('EM_GLOBAL_CONC', 3, 1),
    quoteGapMs: envNum('EM_QUOTE_GAP_MS', 1_100),
    quoteConc: envNum('EM_QUOTE_CONC', 2, 1),
    reportGapMs: envNum('EM_REPORT_GAP_MS', 1_500),
    reportConc: envNum('EM_REPORT_CONC', 1, 1),
    cooloffMs: envNum('EM_COOLOFF_MS', 60_000, 1),
    transportStrikes: envNum('EM_TRANSPORT_STRIKES', 2, 1),
    transportWindowMs: envNum('EM_TRANSPORT_WINDOW_MS', 30_000, 1),
    retries: envNum('EM_RETRIES', 1),
    defaultTimeoutMs: envNum('EM_TIMEOUT_MS', 10_000, 1), // 0 = 即时中止一切请求,拒收
    cacheTtlMs: Math.min(30_000, envNum('EM_CACHE_TTL_MS', 5_000)),
  }
}

/** 冷却期内的快速失败。调用方按普通 fetch 异常处理即可(全部调用点已有 try/catch 降级)。 */
export class EmCooldownError extends Error {
  constructor(remainMs: number) {
    super(`EM 风控冷却中(剩 ${Math.ceil(remainMs / 1000)}s),快速失败交由调用方降级`)
    this.name = 'EmCooldownError'
  }
}

export interface EmFetchInit extends RequestInit {
  /** 'no-store' 绕过本地响应缓存和同键合并，仍参与限流/冷却。 */
  cache?: EmRequestCache
  /** 单次请求超时,从真正发出请求时起算(非入队时)。需限制含排队和退避的总时长时传 signal。 */
  timeoutMs?: number
}

export interface EmFetchDeps {
  now(): number
  sleep(ms: number, signal?: AbortSignal | null): Promise<void>
  random(): number
  fetchImpl: typeof fetch
  /** 默认进程内账本。导出的 emFetch 改用本机文件，让多个进程共享缺口和冷却。 */
  gate?: EmSharedGate
}

export interface EmHostStats {
  success: number
  disconnect: number
  timeout: number
  http403: number
  http429: number
  http503: number
  other: number
}

const TRANSPORT_RESET = /ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|ECONNABORTED|ENETRESET|EHOSTUNREACH|ENETUNREACH|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|UND_ERR_CLOSED|socket hang up|other side closed|connection reset/i

function errorText(error: unknown): string {
  const parts: string[] = []
  const seen = new Set<unknown>()
  let current: unknown = error
  while (current && typeof current === 'object' && !seen.has(current) && parts.length < 8) {
    seen.add(current)
    const rec = current as { code?: unknown; name?: unknown; message?: unknown; cause?: unknown }
    if (typeof rec.code === 'string') parts.push(rec.code)
    if (typeof rec.name === 'string') parts.push(rec.name)
    if (typeof rec.message === 'string') parts.push(rec.message)
    current = rec.cause
  }
  return parts.join(' ')
}

/** 调用方主动中止不算。超时、重置和连接断开算作风控信号。 */
export function emTransportFailure(error: unknown, callerAborted: boolean): 'disconnect' | 'timeout' | null {
  if (callerAborted) return null
  const text = errorText(error)
  if (/TimeoutError|timed out|aborted due to timeout/i.test(text)) return 'timeout'
  if (TRANSPORT_RESET.test(text)) return 'disconnect'
  return null
}

const RETRY_STATUS = new Set([500, 502, 503, 504])

// Retry-After 可为十进制秒数或 HTTP-date；不把 "1.5" 等宽松日期解析为时间。
function retryAfterMs(raw: string | null | undefined, now: number): number {
  const value = raw?.trim()
  if (!value) return 0
  if (/^\d+$/.test(value)) {
    const ms = Number(value) * 1000
    return Number.isSafeInteger(ms) ? ms : 0
  }
  if (!/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)/i.test(value)) return 0
  const until = Date.parse(value)
  return Number.isFinite(until) ? Math.max(0, until - now) : 0
}

interface Ticket {
  cls: EmHostClass
  grant(): void
  reject(reason: unknown): void
  cleanup(): void
}

interface ClassState {
  nextFreeAt: number
  active: number
}

export function createEmFetch(cfg?: Partial<EmFetchConfig>, deps?: Partial<EmFetchDeps>) {
  const d: Omit<EmFetchDeps, 'fetchImpl'> = {
    now: () => Date.now(),
    sleep: async (ms, signal) => {
      try {
        await delay(ms, undefined, { signal: signal ?? undefined })
      } catch (error) {
        signal?.throwIfAborted() // 保留调用方提供的中止原因
        throw error
      }
    },
    random: () => Math.random(),
    ...deps,
  }
  const send = (url: string, init: RequestInit, attempt?: number) => deps?.fetchImpl
    ? deps.fetchImpl(url, init)
    : fetchWithProxy(url, init, attempt) as unknown as Promise<Response>
  const gate = d.gate ?? createMemoryEmGate()
  // 惰性读 env:lib 模块在 index.ts 的 dotenv.config() 之前求值,模块作用域读 env 会漏 .env
  let config: EmFetchConfig | null = null
  const getConfig = (): EmFetchConfig => (config ??= { ...loadConfig(), ...cfg })

  const state: Record<EmHostClass, ClassState> = {
    quote: { nextFreeAt: 0, active: 0 },
    report: { nextFreeAt: 0, active: 0 },
  }
  let cooldownUntil = 0
  let cooldownEntries = 0
  const transportStrikesAt: number[] = []
  const hosts: Record<string, EmHostStats> = {}
  const cache = createEmResponseCache(d.now)
  const meter = createCollectionMeter(d.now)

  function hostOf(url: string): string {
    try {
      return new URL(url).hostname
    } catch {
      return 'invalid'
    }
  }

  function hostRow(host: string): EmHostStats {
    return (hosts[host] ??= {
      success: 0,
      disconnect: 0,
      timeout: 0,
      http403: 0,
      http429: 0,
      http503: 0,
      other: 0,
    })
  }

  function noteStatus(host: string, status: number): void {
    const row = hostRow(host)
    if (status === 403) row.http403++
    else if (status === 429) row.http429++
    else if (status === 503) row.http503++
    else if (status >= 200 && status < 400) row.success++
    else row.other++
  }

  function counterSummary(): string {
    const stats = cache.debug()
    return `hits=${stats.hits} misses=${stats.misses} coalesced=${stats.coalesced} cooldowns=${cooldownEntries} hosts=${JSON.stringify(hosts)}`
  }

  function syncCooldown(): void {
    const shared = gate.peek().cooldownUntil
    if (shared > cooldownUntil) cooldownUntil = shared
  }

  function checkCooldown(): void {
    syncCooldown()
    const remain = cooldownUntil - d.now()
    if (remain > 0) throw new EmCooldownError(remain)
  }

  function armCooldown(now: number, delay: number, host: string, reason: string): void {
    const fresh = now >= cooldownUntil
    cooldownUntil = Math.max(cooldownUntil, now + delay)
    gate.setCooldown(cooldownUntil)
    if (fresh) {
      cooldownEntries++
      console.warn(`[emFetch] ${reason} (${host})，全域冷却 ${Math.ceil(delay / 1000)}s ${counterSummary()}`)
    }
    rejectQueue(new EmCooldownError(cooldownUntil - now))
  }

  function noteTransportStrike(now: number): boolean {
    const c = getConfig()
    while (transportStrikesAt.length && now - transportStrikesAt[0] > c.transportWindowMs) transportStrikesAt.shift()
    transportStrikesAt.push(now)
    return transportStrikesAt.length >= c.transportStrikes
  }

  const queue: Ticket[] = []
  let nextGlobalAt = 0
  let draining = false

  function rejectQueue(reason: unknown) {
    for (const ticket of queue.splice(0)) {
      ticket.cleanup()
      ticket.reject(reason)
    }
  }

  // 只排一个计时器。按实际唤醒时刻记账，事件循环阻塞后不能补发一批过期预约。
  // 若该类已满则允许另一类先行；同等条件下先进先出。
  async function drain() {
    if (draining) return
    draining = true
    try {
      const c = getConfig()
      while (queue.length && state.quote.active + state.report.active < c.globalConc) {
        checkCooldown()
        let index = -1
        let earliest = Infinity
        const now = d.now()
        for (const [i, ticket] of queue.entries()) {
          const cls = ticket.cls
          const lane = state[cls]
          if (lane.active >= (cls === 'quote' ? c.quoteConc : c.reportConc)) continue
          const at = Math.max(now, nextGlobalAt, lane.nextFreeAt)
          if (at < earliest) {
            index = i
            earliest = at
            if (at === now) break
          }
        }
        if (index === -1) return
        const cls = queue[index].cls
        const gap = cls === 'quote' ? c.quoteGapMs : c.reportGapMs
        if (earliest > now) {
          const jitter = state[cls].nextFreeAt > now ? d.random() * gap * 0.5 : 0
          await d.sleep(Math.min(2_147_483_647, Math.ceil(earliest - now + jitter)))
          continue
        }
        const [ticket] = queue.splice(index, 1)
        ticket.cleanup()
        state[cls].active++
        ticket.grant()
        // 让已获准的请求先发出；等待响应不阻塞下一次调度。
        await Promise.resolve()
      }
    } catch (err) {
      rejectQueue(err)
    } finally {
      draining = false
    }
  }

  function acquire(cls: EmHostClass, signal?: AbortSignal | null): Promise<void> {
    return new Promise<void>((grant, reject) => {
      signal?.throwIfAborted()
      const ticket: Ticket = {
        cls,
        grant,
        reject,
        cleanup: () => signal?.removeEventListener('abort', abort),
      }
      function abort() {
        const i = queue.indexOf(ticket)
        if (i >= 0) queue.splice(i, 1)
        reject(signal?.reason)
      }
      signal?.addEventListener('abort', abort, { once: true })
      queue.push(ticket)
      // 先让调用方订阅 grant；下一轮调度前一定已执行启动记账。
      queueMicrotask(() => void drain())
    })
  }

  function release(cls: EmHostClass) {
    state[cls].active--
    void drain()
  }

  function withTimeout(caller: AbortSignal | null | undefined, timeoutMs: number): AbortSignal {
    const t = AbortSignal.timeout(timeoutMs)
    return caller ? AbortSignal.any([caller, t]) : t
  }

  async function emFetch(url: string, init: EmFetchInit = {}): Promise<Response> {
    const { timeoutMs, signal: callerSignal, ...rest } = init
    const signal = mergeCollectionAbort(callerSignal)
    const cls = classifyEmHost(url)
    if (!cls) {
      // 非东财域直通:不记账、不强加超时(调用方给了 timeoutMs 才补)
      return send(url, {
        ...rest,
        signal: timeoutMs ? withTimeout(signal, timeoutMs) : signal,
      })
    }
    const c = getConfig()
    const actualTimeoutMs = timeoutMs ?? c.defaultTimeoutMs
    meter.requested(url)
    return cache.get(url, { ...rest, signal }, actualTimeoutMs, c.cacheTtlMs, async (capture) => {
      let started = false
      let ok = false
      try {
        const response = await fetchUncached(url, cls, rest, signal, actualTimeoutMs, () => { started = true }, capture)
        ok = response.ok
        return response
      } finally {
        // Local admission failures and cache hits cannot establish a provider outcome.
        if (started) recordProviderOutcome(url, ok)
      }
    })
  }

  async function fetchUncached(
    url: string,
    cls: EmHostClass,
    rest: RequestInit,
    signal: AbortSignal | null | undefined,
    timeoutMs: number,
    markStarted: () => void,
    capture?: (res: Response) => Promise<Response>,
  ): Promise<Response> {
    const c = getConfig()
    const method = (rest.method ?? 'GET').toUpperCase()
    const maxAttempts = method === 'GET' ? 1 + c.retries : 1
    const host = hostOf(url)
    let lastErr: unknown
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (attempt > 0) {
        await d.sleep(600 * 2 ** (attempt - 1) + d.random() * 200, signal) // 0.6s 起指数退避,不占并发槽
      }
      checkCooldown()
      await acquire(cls, signal)
      try {
        checkCooldown() // 排队期间可能已进入冷却
        signal?.throwIfAborted()
        const started = d.now()
        const claimed = gate.claim(started, c.globalGapMs)
        if (claimed.cooldownUntil > started) {
          cooldownUntil = Math.max(cooldownUntil, claimed.cooldownUntil)
          throw new EmCooldownError(cooldownUntil - started)
        }
        if (claimed.start > started) {
          await d.sleep(claimed.start - started, signal)
          signal?.throwIfAborted()
          checkCooldown()
        }
        const sentAt = d.now()
        gate.extend(sentAt + c.globalGapMs)
        // 共享预约不是发包许可：等待预约或文件锁期间，其他进程可能已收到 429。
        checkCooldown()
        signal?.throwIfAborted()
        state[cls].nextFreeAt = sentAt + (cls === 'quote' ? c.quoteGapMs : c.reportGapMs)
        nextGlobalAt = sentAt + c.globalGapMs
        const timedSignal = withTimeout(signal, timeoutMs)
        const sent = meter.sent(url, attempt)
        // fetchWithProxy starts its own send counter at 0, so an outer emFetch retry
        // would otherwise be recorded as a first send and the retry would be lost.
        if (attempt > 0) recordOutboundRetry(url)
        let res: Response
        try {
          markStarted()
          res = await send(url, { ...rest, signal: timedSignal }, attempt)
        } catch (err) {
          sent.transportErrors++
          throw err
        }
        if (res.status >= 400) sent.httpErrors++
        noteStatus(host, res.status)
        const retryAfter = res.headers?.get?.('retry-after')
        if (
          res.status === 403 ||
          res.status === 429 ||
          (res.status === 503 && retryAfter != null)
        ) {
          const now = d.now()
          const delay = Math.max(c.cooloffMs, retryAfterMs(retryAfter, now))
          armCooldown(now, delay, host, `HTTP ${res.status}`)
          return res
        }
        if (RETRY_STATUS.has(res.status) && attempt < maxAttempts - 1) {
          lastErr = new Error(`HTTP ${res.status}`)
          // 原生 fetch 返回 Web Stream，项目使用的 node-fetch 返回 Node Stream。
          const body = res.body as { cancel?(): Promise<void>; destroy?(): void } | null
          if (body?.cancel) void body.cancel().catch(() => {})
          else body?.destroy?.()
          continue
        }
        return capture ? await capture(res) : res
      } catch (e) {
        if (e instanceof EmCooldownError) throw e
        if (signal?.aborted) throw e // 调用方主动中止,不是网络问题
        lastErr = e
        const kind = emTransportFailure(e, !!signal?.aborted)
        if (kind) {
          hostRow(host)[kind]++
          // 连续重置、断开或超时进入冷却，停止本次重试，后续镜像在冷却期直接失败。
          if (noteTransportStrike(d.now())) {
            const now = d.now()
            armCooldown(now, c.cooloffMs, host, '连续连接重置/断开/超时')
            throw new EmCooldownError(cooldownUntil - now)
          }
        }
      } finally {
        release(cls)
      }
    }
    throw lastErr
  }

  /** 探针/调试用只读快照。 */
  function debugState() {
    syncCooldown()
    const shared = gate.peek()
    return {
      cooldownUntil: Math.max(cooldownUntil, shared.cooldownUntil),
      sharedNextAt: shared.nextAt,
      cooldownEntries,
      hosts: Object.fromEntries(Object.entries(hosts).map(([name, row]) => [name, { ...row }])),
      cache: cache.debug(),
      collection: meter.snapshot(),
      quote: { active: state.quote.active, queued: queue.filter((t) => t.cls === 'quote').length },
      report: {
        active: state.report.active,
        queued: queue.filter((t) => t.cls === 'report').length,
      },
    }
  }

  return { emFetch, debugState }
}

// 进程级单例:首次调用才实例化(此时 dotenv 已加载)
let defaultInstance: ReturnType<typeof createEmFetch> | null = null

function productionGate(): EmSharedGate {
  // EM_SHARED_GATE=0 退回进程内账本。默认与本机其他进程共享缺口和冷却。
  if (process.env.EM_SHARED_GATE === '0') return createMemoryEmGate()
  return createFileEmGate()
}

// 健康检查也可能先于首笔行情调用，不能让初始化顺序决定是否共享限流。
function getDefaultInstance() {
  return defaultInstance ??= createEmFetch(undefined, { gate: productionGate() })
}

/** 所有东财 HTTP 调用的统一入口。用法:把 `fetch(url, { headers, signal: AbortSignal.timeout(X) })`
 *  换成 `emFetch(url, { headers, timeoutMs: X })`;其余 RequestInit(method/body/headers)原样透传。 */
export function emFetch(url: string, init?: EmFetchInit): Promise<Response> {
  return getDefaultInstance().emFetch(url, init)
}

/** 单例节流账本快照(探针/诊断)。 */
export function emFetchDebugState() {
  return getDefaultInstance().debugState()
}

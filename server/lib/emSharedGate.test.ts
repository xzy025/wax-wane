import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createEmFetch, emFetch, emFetchDebugState, EmCooldownError } from './emFetch'
import { fetchWithProxy } from './llm'
import { createFileEmGate, createMemoryEmGate } from './emSharedGate'

vi.mock('./llm', () => ({ fetchWithProxy: vi.fn(async () => new Response('{}')) }))

const URL = 'https://push2.eastmoney.com/api/qt/ulist.np/get?secids=1.600000'

describe('shared East Money gate', () => {
  let dir: string
  afterEach(() => {
    vi.unstubAllEnvs()
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  it('keeps the shared gate when /api/health reads diagnostics before the first request', async () => {
    dir = mkdtempSync(join(tmpdir(), 'em-gate-'))
    const file = join(dir, 'gate.json')
    vi.stubEnv('EM_SHARED_GATE', '1')
    vi.stubEnv('EM_SHARED_GATE_PATH', file)
    expect(emFetchDebugState().cooldownUntil).toBe(0)

    const until = Date.now() + 60_000
    createFileEmGate(file).setCooldown(until)
    await expect(emFetch(URL)).rejects.toBeInstanceOf(EmCooldownError)
    expect(fetchWithProxy).not.toHaveBeenCalled()
    expect(emFetchDebugState().cooldownUntil).toBe(until)
  })

  it('does not dispatch a reserved request if a peer receives 429 while it waits', async () => {
    dir = mkdtempSync(join(tmpdir(), 'em-gate-'))
    const file = join(dir, 'gate.json')
    let now = 0
    const options = { globalGapMs: 1_100, cooloffMs: 60_000, cacheTtlMs: 0 }
    let respond!: (response: Response) => void
    const peer = createEmFetch(options, {
      now: () => now,
      gate: createFileEmGate(file),
      fetchImpl: () => new Promise<Response>((resolve) => { respond = resolve }),
    })
    const first = peer.emFetch(URL)
    await new Promise<void>((resolve) => setImmediate(resolve))
    const fetchImpl = vi.fn(async () => new Response('{}'))
    const waiter = createEmFetch(options, {
      now: () => now,
      gate: createFileEmGate(file),
      fetchImpl,
      sleep: async (ms) => {
        respond(new Response(null, { status: 429 }))
        await first
        now += ms
      },
    })
    await expect(waiter.emFetch(URL)).rejects.toBeInstanceOf(EmCooldownError)
    expect(now).toBe(1_100)
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(waiter.debugState().quote).toEqual({ active: 0, queued: 0 })
    expect(waiter.debugState().cooldownUntil).toBe(60_000)
    now = 60_000
    expect((await waiter.emFetch(URL)).ok).toBe(true)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('rechecks cooldown after extending the reservation under the shared lock', async () => {
    const gate = createMemoryEmGate()
    const fetchImpl = vi.fn(async () => new Response('{}'))
    const { emFetch } = createEmFetch({}, {
      now: () => 0,
      gate: { ...gate, extend: () => gate.setCooldown(60_000) },
      fetchImpl,
    })
    await expect(emFetch(URL)).rejects.toBeInstanceOf(EmCooldownError)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('aborts a long reservation immediately without consuming a transport strike', async () => {
    const gate = createMemoryEmGate()
    gate.claim(0, 60_000)
    const ac = new AbortController()
    const fetchImpl = vi.fn(async () => new Response('{}'))
    const { emFetch, debugState } = createEmFetch({ transportStrikes: 1 }, {
      now: () => 0,
      gate,
      fetchImpl,
    })
    const pending = emFetch(URL, { signal: ac.signal })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(debugState().quote.active).toBe(1)
    ac.abort()
    await expect(pending).rejects.toBe(ac.signal.reason)
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(debugState().quote).toEqual({ active: 0, queued: 0 })
    expect(debugState().cooldownEntries).toBe(0)
  })

  it('checks caller cancellation again after a shared reservation wait', async () => {
    dir = mkdtempSync(join(tmpdir(), 'em-gate-'))
    const gate = createFileEmGate(join(dir, 'gate.json'))
    gate.claim(0, 1_100)
    const ac = new AbortController()
    const reason = new Error('caller stopped')
    const fetchImpl = vi.fn(async () => new Response('{}'))
    const { emFetch, debugState } = createEmFetch({ retries: 2 }, {
      gate,
      now: () => 0,
      fetchImpl,
      sleep: async () => ac.abort(reason),
    })
    await expect(emFetch(URL, { signal: ac.signal })).rejects.toBe(reason)
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(debugState().quote).toEqual({ active: 0, queued: 0 })
    expect(debugState().hosts).toEqual({})
  })

  it('spaces two schedulers and shares a cooldown', async () => {
    dir = mkdtempSync(join(tmpdir(), 'em-gate-'))
    const gate = createFileEmGate(join(dir, 'gate.json'))
    const starts: number[] = []
    const fetchImpl = (async () => {
      starts.push(Date.now())
      return new Response('{}', { status: 200 })
    }) as typeof fetch
    const options = {
      globalGapMs: 180,
      quoteGapMs: 0,
      reportGapMs: 0,
      retries: 0,
      cacheTtlMs: 0,
      globalConc: 4,
      quoteConc: 4,
    }
    const a = createEmFetch(options, { gate, fetchImpl })
    const b = createEmFetch(options, { gate, fetchImpl })
    await Promise.all([a.emFetch(URL), b.emFetch(URL)])
    expect(starts).toHaveLength(2)
    expect(Math.abs(starts[1] - starts[0])).toBeGreaterThanOrEqual(150)

    const limited = new Response(null, { status: 429, headers: { 'Retry-After': '30' } })
    const cooling = createEmFetch(
      { ...options, cooloffMs: 30_000 },
      { gate, fetchImpl: (async () => limited) as typeof fetch },
    )
    expect((await cooling.emFetch(URL)).status).toBe(429)
    await expect(b.emFetch(URL)).rejects.toThrow(/冷却/)
    expect(gate.peek().cooldownUntil).toBeGreaterThan(Date.now())
  })
})
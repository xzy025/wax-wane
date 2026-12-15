import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createEmFetch } from './emFetch'
import { createFileEmGate } from './emSharedGate'

const URL = 'https://push2.eastmoney.com/api/qt/ulist.np/get?secids=1.600000'

describe('shared East Money gate', () => {
  let dir: string
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true })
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
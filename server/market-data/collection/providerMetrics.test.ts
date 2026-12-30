import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createEmFetch } from '../../lib/emFetch'
import { collectMarketCenterDataset } from './collector'
import { buildMarketHealthReport } from './health'
import { resetMarketCenterHealthStore } from './healthStore'
import { resetMarketCenterStore } from './store'
import { runWithTransportBatch, snapshotCurrentBatch } from './outboundHttpMeter'

const { nodeFetch } = vi.hoisted(() => ({ nodeFetch: vi.fn() }))
vi.mock('node-fetch', () => ({ default: nodeFetch }))
// Isolate the unrelated Dragon Tiger service. Exercise both ranking adapters,
// the production transports, scheduler collector, on-disk store and health API.
vi.mock('../../services/moneyflow', () => ({
  fetchDragonTiger: async () => { throw new Error('no dragon tiger list') },
}))

function hotListHealth() {
  const row = buildMarketHealthReport().datasets.find(item => item.dataset === 'hotlist')
  if (!row) throw new Error('Missing hot list health record')
  return row.health
}

describe('market data transport accounting', () => {
  let root: string
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-provider-health-'))
    vi.stubEnv('MARKET_CENTER_MODE', 'local')
    vi.stubEnv('MARKET_CENTER_ROOT', root)
    vi.stubEnv('EM_SHARED_GATE', '0')
    vi.stubEnv('EM_GLOBAL_GAP_MS', '1')
    vi.stubEnv('EM_REPORT_GAP_MS', '1')
    vi.stubEnv('MARKET_DATA_HTTP_PROXY', '')
    vi.stubEnv('SOCKS_PROXY', '')
    resetMarketCenterStore(root)
    resetMarketCenterHealthStore(root)
    nodeFetch.mockReset()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('counts a recovered East Money GET once through the production proxy path', async () => {
    nodeFetch.mockResolvedValueOnce(new Response('retry', { status: 502 }))
      .mockResolvedValueOnce(new Response('{}'))
    const client = createEmFetch(
      { retries: 1, cacheTtlMs: 0, quoteGapMs: 0, globalGapMs: 0 },
      { sleep: async () => {} },
    )
    const batch = await runWithTransportBatch('ashare', async () => {
      const res = await client.emFetch('https://push2.eastmoney.com/api/qt/stock/get')
      expect(res.status).toBe(200)
      return snapshotCurrentBatch()
    })
    expect(nodeFetch).toHaveBeenCalledTimes(2)
    const expected = { requested: 1, sent: 2, retries: 1 }
    expect(batch).toMatchObject(expected)
    expect(batch?.providers.eastmoney).toMatchObject({ ...expected, errors: 0, completed: 1 })
  })

  it.each([true, false])('attributes provider failures independently when THS success is %s', async (thsOk) => {
    nodeFetch.mockResolvedValueOnce(new Response('failure', { status: 500 }))
    const thsFetch = vi.fn(async () => {
      if (!thsOk) throw new Error('network unavailable')
      return new Response(JSON.stringify({ data: { stock_list: [] } }))
    })
    vi.stubGlobal('fetch', thsFetch)
    const result = await collectMarketCenterDataset('hotlist')
    expect(result.ok).toBe(thsOk)
    expect(nodeFetch).toHaveBeenCalledTimes(1)
    expect(thsFetch).toHaveBeenCalledTimes(1)
    const health = hotListHealth()
    expect(health.errors).toBe(thsOk ? 0 : 1)
    expect(health.providers.eastmoney).toMatchObject({ requested: 1, sent: 1, retries: 0, errors: 1 })
    expect(health.providers.ths).toMatchObject({ requested: 1, sent: 1, retries: 0, errors: thsOk ? 0 : 1 })
  })
  it('attributes invalid ranking payloads even when HTTP succeeds', async () => {
    nodeFetch.mockResolvedValueOnce(new Response('{}'))
    vi.stubGlobal('fetch', async () => new Response('{}'))
    const result = await collectMarketCenterDataset('hotlist')
    expect(result.ok).toBe(false)
    const health = hotListHealth()
    expect(health.providers.eastmoney.errors).toBe(1)
    expect(health.providers.ths.errors).toBe(1)
  })

  it('does not blame a provider whose request is still pending at the batch deadline', async () => {
    nodeFetch.mockResolvedValueOnce(new Response('failure', { status: 500 }))
    vi.stubGlobal('fetch', () => new Promise<Response>(() => {}))
    const result = await collectMarketCenterDataset('hotlist', { deadlineMs: 250 })
    expect(result).toMatchObject({ ok: false, kind: 'timeout' })
    const health = hotListHealth()
    expect(health.providers.ths.errors).toBe('unmonitored')
  })
})

import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import express from 'express'
import { expect, it, vi } from 'vitest'
import { createComponentQuality } from '../dataQuality'
import mcp from '../../routes/mcp'
import { fetchAShareData, fetchAShareDataForCalculation } from '../../services/ashare'
import { resetMarketCenterHealthStore } from './healthStore'
import { publishAShareSnapshot } from './publisher'
import { emptyAShareWaiting } from './reader'
import { resetMarketCenterStore } from './store'

it('local MCP tools exclude unverified fields while display reads retain historical references', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-tools-'))
  const server = express().use(mcp).listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing port')
    const read = async (route: string) => {
      const res = await fetch('http://127.0.0.1:' + address.port + '/api/mcp/ashare/' + route)
      expect(res.status).toBe(200)
      return res.json()
    }
    vi.stubEnv('MARKET_CENTER_MODE', 'local')
    vi.stubEnv('MARKET_CENTER_ROOT', root)
    resetMarketCenterStore(root)
    resetMarketCenterHealthStore(root)
    const tradeDate = '2026-12-30'
    const receivedAt = '2026-12-30T02:05:00.000Z'
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(receivedAt))
    const q = (key: string, at = receivedAt) => createComponentQuality(key, {
      source: 'test', status: 'full', asOf: tradeDate, receivedAt: at,
    })
    const old = '2026-12-30T02:00:00.000Z'
    const data = emptyAShareWaiting()
    data.indices = [{
      code: '000001', name: 'index', dataAsOf: tradeDate, price: 10, changePct: 0, changeAmt: 0,
      volume: 1, turnover: 100, high: 10, low: 10, open: 10, prevClose: 10,
    }]
    data.indices.push({ ...data.indices[0], code: '399001' })
    data.advance = 0
    data.decline = 2
    data.flat = 3
    data.limitUpCount = 1
    data.limitUpStocks = []
    data.totalTurnover = 200
    data.quality.indices = q('indices')
    data.quality.breadth = q('breadth')
    data.quality.limitUp = q('limitUp', old)
    data.quality.totalTurnover = q('totalTurnover', old)
    publishAShareSnapshot(data, Date.now())

    expect(await fetchAShareData()).toMatchObject({ totalTurnover: 200, limitUpCount: 1 })
    expect((await fetchAShareDataForCalculation()).totalTurnover).toBeNull()
    expect(await read('breadth')).toMatchObject({ advance: 0, decline: 2, limitUpCount: null })
    expect(await read('limit-pool')).toMatchObject({ count: null, stocks: null })
    expect(await read('indices')).toHaveLength(2)

    // Legacy writers could incorrectly label a mixed-date sum as current.
    data.quality.totalTurnover = q('totalTurnover')
    data.indices[1].dataAsOf = '2026-12-29'
    publishAShareSnapshot(data, Date.now())
    expect((await fetchAShareDataForCalculation()).totalTurnover).toBeNull()
    data.indices[1].dataAsOf = tradeDate
    publishAShareSnapshot(data, Date.now())
    expect((await fetchAShareDataForCalculation()).totalTurnover).toBe(200)
    now.mockReturnValue(Date.parse(receivedAt) + 300_000)
    expect(await read('indices')).toEqual([])
    expect(await read('breadth')).toMatchObject({ advance: null, decline: null })
  } finally {
    server.close()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

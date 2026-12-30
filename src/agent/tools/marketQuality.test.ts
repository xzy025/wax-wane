import { afterEach, expect, it, vi } from 'vitest'
import { analyzeWithTheory } from './analyzeWithTheory'
import { screenStocks } from './screenStocks'
import type { AppState } from '../store'

const state = {} as AppState

function mockMarket(count: number | null, stocks: { consecutiveDays: number }[] | null) {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.endsWith('breadth')) return Response.json({ limitUpCount: count, limitDownCount: 0 })
    if (url.endsWith('indices')) return Response.json([])
    return Response.json({ count, stocks })
  }))
}

afterEach(() => { vi.unstubAllGlobals() })

it('missing observations cannot produce a market phase or trading advice', async () => {
  mockMarket(null, null)
  expect(await analyzeWithTheory.execute({ analysisType: 'ashareBoard' }, state)).toMatchObject({
    ashareBoard: { sentimentPhase: 'unknown', boardHeight: null, limitUpCount: null, strategies: [] },
  })
  expect(await screenStocks.execute({}, state)).toMatchObject({
    marketSummary: {
      sentiment: 'unknown', indices: { sse: { price: null } },
      breadth: { limitUpCount: null, limitDownCount: 0, advance: null },
    },
    advice: expect.stringContaining('暂不提供操作建议'),
  })
})

it('a confirmed empty pool retains zero and can be evaluated', async () => {
  mockMarket(0, [])
  expect(await analyzeWithTheory.execute({ analysisType: 'ashareBoard' }, state)).toMatchObject({
    ashareBoard: { sentimentPhase: 'icePoint', boardHeight: 0, limitUpCount: 0 },
  })
})

it('a missing promotion rate cannot trigger a retreat signal', async () => {
  mockMarket(1, [{ consecutiveDays: 5 }])
  expect(await analyzeWithTheory.execute({ analysisType: 'ashareBoard' }, state)).toMatchObject({
    ashareBoard: { sentimentPhase: 'unknown', promotionRate: null, strategies: [] },
  })
})

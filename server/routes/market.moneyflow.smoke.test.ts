// HTTP smoke: real Express router + service + raw archive, no server bootstrap, DB or scheduler.
import express from 'express'
import { once } from 'node:events'
import { mkdtempSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'

const mock = vi.hoisted(() => ({
  root: '',
  upstream: vi.fn(),
  exchange: vi.fn(),
  calendar: vi.fn(),
}))

vi.mock('../lib/emFetch', () => ({ emFetch: mock.upstream }))
vi.mock('../services/exchangeLhb', () => ({ fetchExchangeLhb: mock.exchange, clearExchangeLhbCache: vi.fn() }))
vi.mock('../services/emQuotes', () => ({ toSecids: vi.fn() }))
vi.mock('../services/lhbCapture', async (original) => {
  const real = await original<typeof import('../services/lhbCapture')>()
  return {
    ...real,
    loadLhbCapture: (date: string, asOf?: string) => real.createLhbCaptureStore(mock.root).load(date, asOf),
    saveLhbCapture: (input: import('../services/lhbCapture').LhbCapture) =>
      real.createLhbCaptureStore(mock.root).save(input),
  }
})
// The v3 store uses the temporary root. Never read an existing working-copy display snapshot.
vi.mock('fs', async (original) => {
  const actual = await original<typeof import('fs')>()
  function isolate(file: unknown) {
    if (String(file).replaceAll('\\', '/').includes('/docs/moneyflow/')) throw new Error('Display I/O disabled')
  }
  return {
    ...actual,
    readFileSync(file: string, encoding: BufferEncoding) {
      isolate(file)
      return actual.readFileSync(file, encoding)
    },
    writeFileSync(file: string, data: string, opts?: import('fs').WriteFileOptions) {
      isolate(file)
      return actual.writeFileSync(file, data, opts)
    },
  }
})

// Keep unrelated market modules and private strategy infrastructure out of this smoke process.
vi.mock('../services/ashare', () => ({ fetchAShareData: vi.fn(), clearAShareCache: vi.fn(), fetchHighs: vi.fn(), clearHighsCache: vi.fn(), fetchIndexKline: mock.calendar }))
vi.mock('../services/hk', () => ({ fetchHKData: vi.fn(), clearHKCache: vi.fn(), fetchHKStockQuotes: vi.fn() }))
vi.mock('../services/us', () => ({ fetchUSData: vi.fn(), clearUSCache: vi.fn(), fetchUSStockQuotes: vi.fn() }))
vi.mock('../services/hotlist', () => ({ fetchHotList: vi.fn(), clearHotListCache: vi.fn() }))
vi.mock('../services/kaipanla', () => ({ fetchSentiment: vi.fn(), clearSentimentCache: vi.fn() }))
vi.mock('../services/macro', () => ({ clearMacroCache: vi.fn() }))
vi.mock('../services/themes', () => ({ clearThemesCache: vi.fn() }))
vi.mock('../services/marketStructure', () => ({ clearMarketStructureCache: vi.fn() }))
vi.mock('../services/dailyReview', () => ({ clearDailyReviewCache: vi.fn() }))
vi.mock('../services/orgSurveyBoard', () => ({ clearOrgSurveyBoardCache: vi.fn() }))
vi.mock('../services/rotation', () => ({ clearRotationCache: vi.fn() }))
vi.mock('../services/rotationTempo', () => ({ clearRotationTempoCache: vi.fn() }))
vi.mock('../services/newsFlash', () => ({ clearNewsFlashCache: vi.fn() }))
vi.mock('../services/research', () => ({ clearResearchCache: vi.fn() }))
vi.mock('../services/feishuSync', () => ({ resetFeishuCooldown: vi.fn() }))
vi.mock('../services/reportPull', () => ({ resetReportPullCooldown: vi.fn() }))
vi.mock('../services/holdingsTA', () => ({ clearHoldingsTACache: vi.fn() }))
vi.mock('../services/limitLadder', () => ({ clearLimitLadderCache: vi.fn() }))
vi.mock('../strategy/loader', () => ({ getStrategy: vi.fn() }))

import market from './market'
import { clearMoneyFlowCache } from '../services/moneyflow'
import { buildLhbIndex } from '../services/lhbHistory'
import { setTradingCalendarForTests } from '../services/tradingCalendar'

it('serves and replays a fully offline 3-day board through HTTP without duplicate provider calls', async () => {
  mock.root = mkdtempSync(join(tmpdir(), 'wax-http-lhb-'))
  const dates = ['2025-01-08', '2025-01-07', '2025-01-06']
  mock.calendar.mockResolvedValue(dates.map((date) => ({ date })))
  mock.upstream.mockImplementation(async (url: string) => {
    const query = new URL(url).searchParams
    const date = query.get('filter')?.match(/TRADE_DATE='([0-9-]+)'/)?.[1]
    if (!date || !dates.includes(date)) throw new Error('Unexpected provider request')
    const fields = { TRADE_DATE: date, SECURITY_CODE: '600000', EXPLANATION: '日换手率' }
    const row = query.get('reportName') === 'RPT_DAILYBILLBOARD_DETAILSNEW'
      ? { ...fields, SECURITY_NAME_ABBR: '样本', CHANGE_RATE: 1, CLOSE_PRICE: 10, BILLBOARD_BUY_AMT: 100, BILLBOARD_SELL_AMT: 40, BILLBOARD_NET_AMT: 60 }
      : { ...fields, OPERATEDEPT_NAME: '机构专用', BUY: 10, SELL: 5 }
    return Response.json({ success: true, code: 0, result: { count: 1, pages: 1, data: [row] } })
  })
  const app = express()
  app.use(market)
  const server = app.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('Missing local listener')
    const base = 'http://127.0.0.1:' + addr.port
    const board = base + '/api/moneyflow?date=' + dates[0] + '&window=3'
    expect((await fetch(base + '/api/moneyflow?date=bad')).status).toBe(400)
    expect(mock.upstream).not.toHaveBeenCalled()
    const responses = await Promise.all(Array.from({ length: 4 }, () => fetch(board)))
    for (const res of responses) {
      expect(res.status).toBe(200)
      expect(await res.json()).toMatchObject({ window: 3, quality: 'verified', windowDates: dates, buy: [{ netAmt: 180 }] })
    }
    expect(mock.upstream).toHaveBeenCalledTimes(9)
    expect(mock.calendar).toHaveBeenCalledOnce()
    for (const date of dates) expect(readdirSync(join(mock.root, date))).toHaveLength(1)
    // A warm display cache and a later historical backfill must never leak into a strict replay.
    setTradingCalendarForTests({ source: 'test', isKnownDate: () => true, isTradingDay: (day) => dates.includes(day) })
    const replay = base + '/api/moneyflow/replay?date=' + dates[0] + '&window=3&code=600000'
    const cutoff = '&asOf=' + encodeURIComponent(dates[0] + 'T17:00:00+08:00')
    expect((await fetch(replay)).status).toBe(400)
    expect((await fetch(board + cutoff)).status).toBe(400)
    expect((await fetch(replay + cutoff + '&source=other')).status).toBe(400)
    expect((await fetch(replay + cutoff + '&window=1')).status).toBe(400)
    expect(await (await fetch(replay + cutoff)).json()).toMatchObject({ status: 'unavailable', factor: null,
      coverage: { expected: 3, verified: 0, missingDates: [...dates].reverse() } })
    expect(await (await fetch(replay + '&asOf=' + new Date().toISOString())).json()).toMatchObject({
      status: 'available', factor: { netSum: 180, instNetSum: 15, onDays: 3 },
      manifest: { windowDates: [...dates].reverse() },
    })
    expect(mock.calendar).toHaveBeenCalledOnce()
    expect(mock.upstream).toHaveBeenCalledTimes(9)
    expect((await fetch(base + '/api/refresh?market=moneyflow', { method: 'POST' })).status).toBe(200)
    clearMoneyFlowCache()
    mock.upstream.mockRejectedValue(new Error('No provider access on replay'))
    expect(await (await fetch(board)).json()).toMatchObject({ fromSnapshot: true, quality: 'verified' })
    expect(await (await fetch(base + '/api/moneyflow?date=' + dates[0])).json()).toMatchObject({ fromSnapshot: true, buy: [{ netAmt: 60 }] })
    const index = await buildLhbIndex(dates)
    expect(index.get(dates[0])?.get('600000')).toMatchObject({ net: 60, instNet: 5 })
    expect(mock.upstream).toHaveBeenCalledTimes(9)
    expect(mock.exchange).not.toHaveBeenCalled()
  } finally {
    setTradingCalendarForTests(null)
    server.closeAllConnections()
    server.close()
    clearMoneyFlowCache()
    rmSync(mock.root, { recursive: true, force: true })
  }
})

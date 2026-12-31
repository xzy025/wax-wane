import { test, expect, vi, beforeEach, afterEach } from 'vitest'
import { utimes, mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { cacheDir } from './relayPools'
import { loadAuction, deliveryFile } from './auctionResearch'
import { runAuctionResearchTick } from './auctionResearchPush'
import { readCapture } from './relayCapture'
vi.mock('./relayCapture', () => ({ readCapture: vi.fn(async () => []) }))
const date = '2026-12-28'
const now = Date.parse(date + 'T09:27:00+08:00')
let root: string
async function file(phase: string, value: unknown) {
  await writeFile(join(root, date, phase + '.json'), JSON.stringify(value))
}
function final(total = 100) {
  return {
    version: 1,
    date,
    phase: '0925',
    scope: total === 100 ? 'top100' : 'sample',
    source: 'workbuddy-tdx-mcp',
    capturedAt: date + 'T09:25:26+08:00',
    pageSize: total,
    total,
    pages: [
      {
        page: 1,
        rows: Array.from({ length: total }, (_, i) => ({
          code: String(600000 + i),
          name: '示例' + i,
          openDate: date,
          open: 10,
          '竞价量<br>2026.12.280#': i + 1,
          '开盘金额<br>2026.12.280#': (i + 1) * 1000,
        })).reverse(),
      },
    ],
  }
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'ww-auction-'))
  await mkdir(join(root, date))
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(now)
  vi.stubEnv('AUCTION_RESEARCH_ROOT', root)
  vi.stubEnv('RELAY_HISTORY_ROOT', root)
  vi.stubEnv('AUCTION_RESEARCH_PUSH_ENABLED', 'true')
  vi.stubEnv('SERVERCHAN_SEND_KEY', 'test')
})
afterEach(async () => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
  await rm(cacheDir(root), { recursive: true, force: true })
})
test('validation directory stays independent and never shows pending or sent receipts', async () => {
  await file('0925', final(2))
  const replay = join(root, 'history')
  await mkdir(join(replay, date), { recursive: true })
  await writeFile(join(replay, date, '0925.json'), JSON.stringify(final()))
  vi.stubEnv('AUCTION_REPLAY_ROOT', replay)
  expect(await loadAuction(date, true)).toMatchObject({ total: 100, delivery: 'disabled' })
  expect((await loadAuction(date)).total).toBe(2)
  const sender = { configured: true, send: vi.fn() }
  await runAuctionResearchTick(now, sender)
  expect(sender.send).not.toHaveBeenCalled()
})
test('quotes and raw ranking are joined only in replay and corrupt ranks stay isolated', async () => {
  const replay = join(root, 'history')
  await mkdir(join(replay, date), { recursive: true })
  vi.stubEnv('AUCTION_REPLAY_ROOT', replay)
  vi.stubEnv('AUCTION_CHECK_ROOT', root)
  const stages = Object.fromEntries(
    [15, 20, 25].map((m) => {
      const clock = date + 'T09:' + m + ':30+08:00'
      return [
        '09' + m,
        [
          {
            code: '600000',
            name: '示例0',
            market: '09:' + m + ':15',
            offsetSeconds: 15,
            requestDelayMs: 15000,
            requestTime: clock,
            responseTime: clock,
            amountCheck: 'exact',
            openAmo: '1000',
            amount: '1000',
            volume: '1',
            open: '10',
            virtualPrice: '10',
            matchedLots: '1',
            secondLevel: { BuyV: '3' },
          },
        ],
      ]
    }),
  )
  await writeFile(
    join(replay, date, 'quotes-audit.json'),
    JSON.stringify({ version: 1, date, source: 'workbuddy-tdx-mcp/tdx_quotes', stages }),
  )
  const raw = {
    meta: {
      rang: 'AG',
      query: '2026年12月28日集合竞价金额排行',
      pageNo: 1,
      code: 0,
      total: 100,
      currentPageCount: 100,
    },
    data: Array.from({ length: 100 }, (_, i) => ({
      sec_code: String(600000 + i),
      sec_name: '示例' + i,
      '开盘金额<br>2026.12.280#': 1000 - i,
    })),
  }
  const publish = async () => {
    await file('0925-top100-raw', raw)
    await utimes(join(root, date, '0925-top100-raw.json'), new Date(now), new Date(now))
  }
  await publish()
  const result = await loadAuction(date, true)
  expect(result.delivery).toBe('disabled')
  expect(result.samples?.[0]).toMatchObject({ rank: 1, rankAmount: 1000 })
  expect(result.rows[0].price0915).toBeNull()
  expect(result.preview).toContain('金额一致 1 家')
  expect((await loadAuction(date)).samples).toBeUndefined()
  expect((await loadAuction(date)).total).toBe(0)
  const afternoon = new Date(date + 'T15:30:00+08:00')
  vi.setSystemTime(afternoon)
  await utimes(join(root, date, '0925-top100-raw.json'), afternoon, afternoon)
  expect((await loadAuction(date, true)).warnings.join('')).not.toContain('开盘后采集')
  expect(result.summary.join('')).toContain('09:15 MCP 首 10 秒覆盖 0/1')
  const compare = async (time: string, price: number, code = '600000') => {
    await writeFile(
      join(replay, date, '0915.json'),
      JSON.stringify({
        version: 1,
        source: 'tdxaidata',
        date,
        mode: 'replay',
        phase: '0915',
        requested: 1,
        capturedAt: date + 'T09:27:00+08:00',
        rows: [{ code, time, price, volume: 1, leaveQty: 0 }],
      }),
    )
    return loadAuction(date, true)
  }
  expect((await compare('091501', 12)).summary.join('')).toContain('错时 1 家')
  Object.assign(stages['0915'][0], { market: '09:15:01', offsetSeconds: 1 })
  await writeFile(
    join(replay, date, 'quotes-audit.json'),
    JSON.stringify({ version: 1, date, source: 'workbuddy-tdx-mcp/tdx_quotes', stages }),
  )
  expect((await compare('091501', 10)).summary.join('')).toContain('同秒同价 1 家')
  expect((await compare('091501', 12)).warnings.join('')).toContain('同秒虚拟价不一致：600000')
  expect((await compare('091501', 10, '000001')).summary.join('')).toContain('未覆盖 1 家')
  raw.data.reverse()
  await publish()
  const invalid = await loadAuction(date, true)
  expect(invalid.rows).toHaveLength(0)
  expect(invalid.samples?.[0].rank).toBeNull()
  expect(invalid.stages[2].status).toBe('invalid')
})
test('joins only corresponding windows and previous session, no fallback to pre-lock quote', async () => {
  await file('0925', final(1))
  const stage = {
    version: 1,
    date,
    source: 'tdxaidata',
    requested: 2,
    capturedAt: date + 'T09:25:00+08:00',
    mode: 'replay',
    rows: [{ code: '600000', time: '091502', price: 3.5, volume: 10, leaveQty: -1 }],
  }
  await file('0915', { ...stage, phase: '0915' })
  await file('0920', { ...stage, phase: '0920', rows: [{ ...stage.rows[0], time: '091959' }] })
  vi.mocked(readCapture).mockResolvedValueOnce([
    {
      day: { date: '2026-12-25', up: 1, broken: 0, high: 3, consecutive: 1, brokenRate: 0 },
      pool: {
        date: '2026-12-25',
        source: 'tdx-bars',
        up: [{ code: '600000', boards: 3 }],
        broken: [],
      },
    },
  ] as unknown as Awaited<ReturnType<typeof readCapture>>)
  const data = await loadAuction()
  expect(data.stages.map((s) => s.status)).toEqual(['partial', 'invalid', 'imported'])
  expect(data.rows[0]).toMatchObject({ price0915: 3.5, price0920: null, boards: 3 })
  expect(data.preview).toContain('2026-12-25')
  expect(data.delivery).toBe('disabled')
})
test('discloses same-day replay and missing windows, expires pending status', async () => {
  await file('0915', {
    version: 1,
    date,
    source: 'tdxaidata',
    phase: '0915',
    requested: 1,
    mode: 'replay',
    capturedAt: date + 'T09:25:01+08:00',
    rows: [{ code: '600000', time: '091502', price: 10, volume: 5, leaveQty: 3 }],
  })
  expect((await loadAuction()).summary.join('')).toContain('600000 10.00')
  await file('0925', final())
  const data = await loadAuction()
  expect(data.preview).toContain('09:15 历史回放')
  expect(data.preview).toContain('09:20 未采集')
  vi.setSystemTime(now + 180000)
  expect((await loadAuction()).delivery).toBe('disabled')
})
test('does not send samples, incomplete or invalid files or historical reports', async () => {
  const sender = { configured: true, send: vi.fn() }
  await file('0925', final(2))
  await runAuctionResearchTick(now, sender)
  const broken = final()
  broken.pages[0].rows.pop()
  await file('0925', broken)
  expect((await loadAuction()).rows).toHaveLength(0)
  await runAuctionResearchTick(now, sender)
  await file('0925', final())
  vi.setSystemTime(now + 86400000)
  await runAuctionResearchTick(now + 86400000, sender)
  vi.setSystemTime(now)
  await runAuctionResearchTick(now + 180000, sender)
  expect(sender.send).not.toHaveBeenCalled()
})
test('holds a ready ranking until 09:27 and merges the latest snapshot into one message', async () => {
  const sender = { configured: true, send: vi.fn(async () => ({ ok: true })) }
  await file('0925', final())
  vi.setSystemTime(now - 1000)
  await runAuctionResearchTick(now - 1000, sender)
  expect(sender.send).not.toHaveBeenCalled()
  await file('0920', {
    version: 1,
    date,
    source: 'tdxaidata',
    phase: '0920',
    requested: 1,
    mode: 'replay',
    capturedAt: date + 'T09:26:00+08:00',
    rows: [{ code: '600000', time: '092002', price: 10, volume: 5, leaveQty: 3 }],
  })
  vi.setSystemTime(now)
  await runAuctionResearchTick(now, sender)
  expect(sender.send).toHaveBeenCalledTimes(1)
  expect(sender.send).toHaveBeenCalledWith(
    expect.objectContaining({
      body: expect.stringContaining('09:20 历史回放'),
    }),
  )
})
test('allows a late ranking until 09:29:59', async () => {
  const sender = { configured: true, send: vi.fn(async () => ({ ok: true })) }
  await runAuctionResearchTick(now, sender)
  expect(sender.send).not.toHaveBeenCalled()
  await file('0925', final())
  vi.setSystemTime(now + 179000)
  await runAuctionResearchTick(now + 179000, sender)
  expect(sender.send).toHaveBeenCalledTimes(1)
})
test('sends the preview once under concurrent ticks and restart', async () => {
  await file('0925', final())
  const sender = { configured: true, send: vi.fn(async () => ({ ok: true })) }
  const data = await loadAuction()
  await Promise.all([runAuctionResearchTick(now, sender), runAuctionResearchTick(now, sender)])
  await runAuctionResearchTick(now, sender)
  expect(sender.send).toHaveBeenCalledTimes(1)
  expect(sender.send).toHaveBeenCalledWith(expect.objectContaining({ body: data.preview }))
  expect((await loadAuction()).delivery).toBe('sent')
  vi.setSystemTime(now + 86400000)
  expect(await loadAuction(date)).toMatchObject({ delivery: 'sent', preview: data.preview })
})
test('does not retry ambiguous outcomes or persist transport errors', async () => {
  await file('0925', final())
  const sender = {
    configured: true,
    send: vi.fn(async () => {
      throw Error('secret-error')
    }),
  }
  await runAuctionResearchTick(now, sender)
  await runAuctionResearchTick(now, sender)
  expect(sender.send).toHaveBeenCalledTimes(1)
  expect(await readFile(deliveryFile(root, date), 'utf8')).not.toContain('secret-error')
  expect((await loadAuction()).delivery).toBe('unknown')
})

function watchlist() {
  return {
    version: 1,
    date,
    source: 'workbuddy-tdx-mcp/tdx_quotes',
    capturedAt: date + 'T09:26:55+08:00',
    requested: ['600099', '600000', '000001', '300750', '600002', '600003'],
    rows: [
      { code: '600000', HQDate: 20261228, ProInfo: { OpenAmo: '1,001.00' } },
      { code: '600099', HQDate: '20261228', ProInfo: { OpenAmo: 100000 } },
      { code: '300750', HQDate: 20261227, ProInfo: { OpenAmo: 77 } },
      { code: '000001', HQDate: 20261228, ProInfo: { OpenAmo: 2 } },
      { code: '600002', HQDate: 20261228, ProInfo: { OpenAmo: 0 } },
    ],
  }
}

test('watchlist survives absent and all-zero rankings without creating a delivery', async () => {
  await file('quotes-0925', watchlist())
  expect((await loadAuction()).watchlist?.rows[0]).toMatchObject({
    status: 'unverified',
    amount: 100000,
  })
  const bad = final()
  await file('0925', {
    ...bad,
    pages: [
      {
        page: 1,
        rows: bad.pages[0].rows.map(({ code, name }) => ({
          code,
          name,
          '开盘金额<br>2026.12.280#': 0,
        })),
      },
    ],
  })
  const report = await loadAuction()
  expect(report.stages[2].status).toBe('invalid')
  expect(report).toMatchObject({ delivery: 'disabled', preview: '', rows: [], amount: 0 })
  expect(report.watchlist?.rows.map((r) => r.status)).toEqual([
    'unverified',
    'unverified',
    'unverified',
    'wrongDate',
    'unavailable',
    'unavailable',
  ])
  expect(report.watchlist?.rows.slice(3).map((r) => r.amount)).toEqual([null, null, null])
  const sender = { configured: true, send: vi.fn() }
  await runAuctionResearchTick(now, sender)
  expect(sender.send).not.toHaveBeenCalled()
})

test('compares by code only for rankings and isolates the phone preview', async () => {
  await file('0925', final())
  const before = await loadAuction()
  await file('quotes-0925', watchlist())
  const report = await loadAuction()
  expect(report.preview).toBe(before.preview)
  expect(report.watchlist?.rows.slice(0, 3)).toMatchObject([
    { status: 'match', rank: 1, rankAmount: 100000 },
    { status: 'different', rank: 100, rankAmount: 1000, amount: 1001 },
    { status: 'uncovered', rank: null, rankAmount: null },
  ])
  await file('0925', final(2))
  expect((await loadAuction()).watchlist?.rows[1].status).toBe('unverified')
})

test('quarantines malformed watchlists without affecting the ranking or preview', async () => {
  await file('0925', final())
  const before = await loadAuction()
  const w = watchlist()
  for (const patch of [
    { source: 'other' },
    { unexpected: 'extra' },
    { rows: [{ code: '600000', ProInfo: { other: 1 } }] },
    { date: '2026-12-27' },
    { requested: ['600000', '600000'], rows: [] },
    { rows: [w.rows[0], w.rows[0]] },
    { rows: [{ code: '600888' }] },
    ...['09:24:59', '09:27:01', '09:30:00'].map((t) => ({ capturedAt: date + 'T' + t + '+08:00' })),
  ]) {
    await file('quotes-0925', { ...w, ...patch })
    const report = await loadAuction()
    expect(report.watchlist).toBeUndefined()
    expect(report.warnings.join('')).toContain('观察池')
    expect(report.preview).toBe(before.preview)
    expect(report.delivery).toBe('pending')
  }
})

test('late rankings are marked as retrospective and the watchlist window ends at 09:30', async () => {
  vi.setSystemTime(Date.parse(date + 'T15:15:00+08:00'))
  await file('0925', { ...final(), capturedAt: date + 'T15:10:00+08:00' })
  await file('quotes-0925', { ...watchlist(), capturedAt: date + 'T09:30:00+08:00' })
  const report = await loadAuction()
  expect(report.watchlist).toBeUndefined()
  expect(report.warnings.join('')).toContain('开盘后采集')
  expect(report.delivery).toBe('disabled')
})

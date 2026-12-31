import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTradingCalendarForTests } from './tradingCalendar'
import { generateAuctionPlan, loadCurrentPlan, planWindow, runAuctionPlanTick } from './auctionPlan'
import { readCapture } from './relayCapture'
vi.mock('./relayCapture', () => ({ readCapture: vi.fn() }))
const signalDate = '2026-12-25',
  targetDate = '2026-12-28'
const at = (day: string, t: string) => Date.parse(day + 'T' + t + ':00+08:00')
const close = at(signalDate, '15:30'),
  freeze = at(targetDate, '09:15')
let root: string
function record(date: string, previousDate: string, boards: number) {
  const captured = new Date(at(date, '15:30')).toISOString()
  return {
    captured,
    previousDate,
    day: {
      date,
      poolSource: 'tdx-bars' as const,
      up: 1,
      broken: 0,
      first: boards === 1 ? 1 : 0,
      consecutive: boards === 1 ? 0 : 1,
      high: boards,
      emotion: null,
      brokenRate: 0,
      promotion: 50,
      oneToTwo: null,
      twoToThree: null,
      turnover: 100,
      proxyPct: 1,
      equal: 1,
      method: 'e' as const,
      advancers: 3,
      decliners: 1,
    },
    pool: {
      date,
      observed: 5200,
      roster: 5300,
      source: 'tdx-bars' as const,
      up: [{ code: '600000', name: '样本', boards }],
      broken: [],
      fetched: captured,
    },
    tradedTop: [],
    returns: {},
    bjUp: null,
    bjBroken: null,
  }
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'auc-plan-'))
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(close)
  vi.stubEnv('AUCTION_RESEARCH_ROOT', root)
  vi.stubEnv('RELAY_HISTORY_ROOT', root)
  setTradingCalendarForTests({
    source: 'test',
    isKnownDate: () => true,
    isTradingDay: (d) => ['2026-12-23', '2026-12-24', signalDate, targetDate].includes(d),
  })
  vi.mocked(readCapture).mockResolvedValue([
    record('2026-12-24', '2026-12-23', 1),
    record(signalDate, '2026-12-24', 2),
  ])
})
afterEach(async () => {
  setTradingCalendarForTests(null)
  vi.unstubAllEnvs()
  vi.useRealTimers()
  await rm(root, { recursive: true, force: true })
})
it('creates a Friday plan, merges dated extras and freezes before opening', async () => {
  expect(planWindow(close - 1)?.targetDate).toBe(signalDate)
  await runAuctionPlanTick(close)
  const initial = await loadCurrentPlan()
  expect(initial.plan).toMatchObject({
    signalDate,
    targetDate,
    rows: [{ code: '600000', boards: 2 }],
  })
  expect(initial.plan?.sentiment?.phase).toBe('方向不明')
  const folder = join(root, 'plans')
  const path = join(folder, targetDate + '.json')
  await writeFile(
    join(folder, targetDate + '.extras.json'),
    JSON.stringify({ targetDate, rows: [{ code: '000001', name: '另一个', reason: '自选' }] }),
  )
  vi.setSystemTime(freeze - 60000)
  await generateAuctionPlan(Date.now())
  const saved = await readFile(path, 'utf8')
  expect(JSON.parse(saved).rows).toHaveLength(2)
  vi.setSystemTime(freeze)
  expect(await generateAuctionPlan(Date.now())).toBeUndefined()
  expect((await loadCurrentPlan()).plan?.rows).toHaveLength(2)
  expect(await readFile(path, 'utf8')).toBe(saved)
  await writeFile(
    path,
    JSON.stringify({ ...initial.plan, generatedAt: new Date(freeze).toISOString() }),
  )
  expect((await loadCurrentPlan()).plan).toBeUndefined()
})
it('does not roll forward on an estimated holiday or fill a missed plan after cutoff', async () => {
  expect((await loadCurrentPlan(freeze)).planWarning).toContain('停止补录')
  setTradingCalendarForTests({
    source: 'estimate',
    isKnownDate: (d) => d !== '2026-12-26',
    isTradingDay: () => true,
  })
  expect(planWindow(close)).toBeNull()
  expect(await generateAuctionPlan(close)).toBeUndefined()
})
it('rejects stale or future captures and conflicting dated extras', async () => {
  for (const time of [close - 1, close + 1]) {
    vi.mocked(readCapture).mockResolvedValueOnce([
      { ...record(signalDate, '2026-12-24', 2), captured: new Date(time).toISOString() },
    ])
    await expect(generateAuctionPlan(close)).rejects.toThrow('五数')
  }
  vi.mocked(readCapture).mockResolvedValueOnce([record('2026-12-24', '2026-12-23', 1)])
  await expect(generateAuctionPlan(close)).rejects.toThrow('五数')
  await writeFile(
    join(root, 'plans', targetDate + '.extras.json'),
    JSON.stringify({ targetDate: signalDate, rows: [] }),
  )
  await expect(generateAuctionPlan(close)).rejects.toThrow('补充名单')
  expect((await loadCurrentPlan()).plan).toBeUndefined()
})

it('will not bridge a missing session to reconstruct streaks or sentiment', async () => {
  vi.mocked(readCapture).mockResolvedValueOnce([
    record('2026-12-23', '2026-12-22', 1),
    record(signalDate, '2026-12-23', 2),
  ])
  const plan = await generateAuctionPlan(close)
  expect(plan?.sentiment?.phase).toBe('暂不判定')
  expect(plan?.warnings.join('')).toContain('未判断断板')
})

it('excludes partial or intraday prior pools from both sentiment and board reconstruction', async () => {
  for (const patch of [{ observed: 1 }, { fetched: '2026-12-24T14:59:00+08:00' }]) {
    const prev = record('2026-12-24', '2026-12-23', 1)
    Object.assign(prev.pool, patch)
    const current = record(signalDate, '2026-12-24', 2)
    Reflect.deleteProperty(current.pool.up[0], 'boards')
    vi.mocked(readCapture).mockResolvedValueOnce([prev, current])
    const plan = await generateAuctionPlan(close)
    expect(plan?.rows[0].boards).toBeNull()
    expect(plan?.sentiment?.phase).toBe('暂不判定')
  }
})

it('marks a retained plan after refresh failure and clears the warning after recovery', async () => {
  const plan = await generateAuctionPlan(close)
  vi.mocked(readCapture).mockRejectedValueOnce(Error('broken file'))
  await expect(generateAuctionPlan(close)).rejects.toThrow()
  const stale = await loadCurrentPlan()
  expect(stale.plan).toEqual(plan)
  expect(stale.planWarning).toContain('上次成功')
  await generateAuctionPlan(close)
  expect((await loadCurrentPlan()).planWarning).toBeUndefined()
})

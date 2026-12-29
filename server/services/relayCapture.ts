import { execFile } from 'node:child_process'
import { mkdir, readFile, open, unlink, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { todayShanghai } from '../lib/time'
import { shanghaiClockAt } from './tradingCalendar'
import { cacheDir, save, type Member, type Pools } from './relayPools'
import { matchedPools } from './relayMatchedPools'
import { computeRelayFive } from './relayFiveMetrics'
import type { RelayTrendDay as Day } from '../../shared/relayFive'
import type { FiveStock } from './relayFiveRaw'

interface Bar extends Pick<Day, 'date' | 'turnover' | 'proxyPct' | 'advancers' | 'decliners'> {
  ranged?: string[]
  bjUp?: Member[] | null
  bjBroken?: Member[] | null
  returns: Record<string, number>
}
function bars<T = Bar>(codes: string[], marketDates?: string[]): Promise<T[]> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.env.RELAY_PYTHON || 'python',
      ['-B', fileURLToPath(new URL('../scripts/relayBars.py', import.meta.url))],
      {
        timeout: marketDates ? 900000 : 300000,
        windowsHide: true,
        maxBuffer: 32000000,
        encoding: 'utf8',
      },
      (err, out) => {
        if (err) return reject(Error('五数通达信日线采集失败，请检查 Python、eltdx 和连接。'))
        try {
          resolve(JSON.parse(out).days)
        } catch {
          reject(Error('五数日线格式异常'))
        }
      },
    )
    child.stdin?.on('error', reject)
    child.stdin?.end(JSON.stringify({ codes, marketDates }))
  })
}

export function calculateDays(series: Bar[], pools: Map<string, Pools>) {
  let last: FiveStock[] | null = null,
    previousDate: string | null = null
  let lastBj = false
  return series.map(
    ({ date, turnover, proxyPct, advancers, decliners, bjUp, bjBroken, returns, ranged }) => {
      const pool = pools.get(date)
      const bj = !!pool?.source || (Array.isArray(bjUp) && Array.isArray(bjBroken))
      const before = new Map(last?.map((s) => [s.code, s]))
      function member({ code, name, boards: reported }: Member): FiveStock {
        const old = before.get(code)
        const north = /^(?:[48]|92)/.test(code)
        const boards =
          !last || (north && !lastBj)
            ? null
            : old
              ? old.boards == null
                ? null
                : old.boards + 1
              : 1
        return {
          code,
          name,
          boards: reported ?? boards,
          strict: !north && !/^S?\*?ST/i.test(name.normalize('NFKC').replace(/\s/g, '')),
        }
      }
      const up = pool ? (pool.source ? pool.up : [...pool.up, ...(bjUp ?? [])]).map(member) : null
      const broken = pool
        ? (pool.source ? pool.broken : [...pool.broken, ...(bjBroken ?? [])]).map(member)
        : null
      const result = computeRelayFive({ up, broken, previous: last, returns }, null, previousDate)
      function metric(id: string, strict = false) {
        const row = result.rows.find((r) => r.id === id)
        if (!row) throw Error('缺少五数计算项 ' + id)
        return strict ? row.strict : row.raw
      }
      const consecutive = bj ? metric('consecutive') : null
      const promotion = metric('promotion', true)
      const day: Day = {
        date,
        poolSource: pool?.source,
        turnover,
        proxyPct,
        advancers,
        decliners,
        up: bj && up ? up.length : null,
        broken: bj && broken ? broken.length : null,
        first: up && consecutive !== null ? up.length - consecutive : null,
        consecutive,
        high: bj ? metric('high') : null,
        emotion: null,
        brokenRate: bj ? metric('brokenRate') : null,
        equal: lastBj ? metric('equal') : null,
        promotion,
        oneToTwo: metric('oneToTwo', true),
        twoToThree: metric('twoToThree', true),
        method: promotion === null ? null : 'e',
      }
      const tradedTop =
        up?.filter((s) => s.boards === day.high && ranged?.includes(s.code)).map((s) => s.code) ??
        []
      if (tradedTop.length) day.emotion = day.high
      const evidence = {
        day,
        pool,
        previousDate,
        tradedTop,
        bjUp,
        bjBroken,
        returns: Object.fromEntries(
          (last ?? [])
            .filter((s) => Number.isFinite(returns[s.code]))
            .map((s) => [s.code, returns[s.code]]),
        ),
      }
      last = up
      lastBj = bj
      previousDate = date
      return evidence
    },
  )
}
type Capture = ReturnType<typeof calculateDays>[number] & { captured: string }
export async function readCapture(root: string): Promise<Capture[]> {
  try {
    const data = JSON.parse(await readFile(join(cacheDir(root), 'trend.json'), 'utf8'))
    if (!Array.isArray(data)) throw Error('五数缓存不是数组')
    let prior = ''
    for (const { day: d, captured } of data) {
      if (
        !/^\d{4}-\d\d-\d\d$/.test(d.date) ||
        new Date(d.date).toISOString().slice(0, 10) !== d.date ||
        d.date <= prior ||
        !Number.isFinite(Date.parse(captured))
      )
        throw Error('五数缓存日期异常')
      prior = d.date
      for (const field of [
        'up',
        'broken',
        'first',
        'consecutive',
        'high',
        'emotion',
        'advancers',
        'decliners',
        'turnover',
      ]) {
        if (d[field] !== null && (!Number.isSafeInteger(d[field]) || d[field] < 0))
          throw Error('五数缓存计数异常')
      }
      for (const value of [d.brokenRate, d.promotion, d.oneToTwo, d.twoToThree]) {
        if (value !== null && (!Number.isFinite(value) || value < 0 || value > 100))
          throw Error('五数缓存比例异常')
      }
      if (
        [d.equal, d.proxyPct].some((v) => v !== null && !Number.isFinite(v)) ||
        ![null, 'e'].includes(d.method) ||
        (d.first !== null && d.first + d.consecutive !== d.up)
      )
        throw Error('五数缓存数据异常')
    }
    return data
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw e
  }
}
export function cutoff(now: number) {
  const today = todayShanghai(now)
  return shanghaiClockAt(now).seconds >= 15 * 3600 + 30 * 60 ? today : todayShanghai(now - 86400000)
}
export async function collectRelay(root: string, start: string, now = Date.now()) {
  const dir = cacheDir(root)
  await mkdir(dir, { recursive: true })
  const path = join(dir, 'capture.lock')
  const state = await stat(path).catch(() => null)
  if (state && Date.now() - state.mtimeMs > 3 * 3600_000) await unlink(path)
  const lock = await open(path, 'wx')
  try {
    return await captureLocked(root, start, now)
  } finally {
    await lock.close()
    await unlink(path)
  }
}

// A streak spanning the initial warm-up also affects yesterday's promotion cohorts.
export function needsEarlierSession(dates: string[], pools: Map<string, Pools>) {
  let unknown = new Set(pools.get(dates[0])?.up.filter(s => !s.boards).map(s => s.code))
  for (const date of dates.slice(1)) {
    if (!unknown.size) return false
    unknown = new Set(pools.get(date)?.up.filter(s => !s.boards && unknown.has(s.code)).map(s => s.code))
  }
  return unknown.size > 0
}

async function captureLocked(root: string, start: string, now: number) {
  const existing = await readCapture(root)
  const end = cutoff(now)
  const sessions = (await bars([])).filter((b) => b.date <= end)
  const known = new Set(sessions.map((b) => b.date))
  if (
    existing.some(
      (r) => r.day.date >= sessions[0]?.date && r.day.date <= end && !known.has(r.day.date),
    )
  )
    throw Error('采集日线缺少已知交易日')
  const first = sessions.findIndex((b) => b.date >= start)
  if (first < 0) throw Error('尚未取得待补交易日的收盘日线')
  let offset = Math.max(0, first - 12)
  let series = sessions.slice(offset)
  const { pairs: pools, warnings } = await matchedPools(
    root,
    series.map((s) => s.date),
    start,
    (dates) => bars<Pools>([], dates),
  )
  while (offset && needsEarlierSession(sessions.slice(offset, first).map(b => b.date), pools)) {
    const next = Math.max(0, offset - 12)
    const prior = await matchedPools(root, sessions.slice(next, offset).map(b => b.date), start,
      dates => bars<Pools>([], [...dates, ...series.map(b => b.date)]).then(rows => rows.slice(0, dates.length)))
    for (const [date, pool] of prior.pairs) pools.set(date, pool)
    offset = next
    series = sessions.slice(offset)
  }
  const failures: string[] = []
  const codes = [
    ...new Set(
      series
        .slice(Math.max(0, series.findIndex((b) => b.date >= start) - 1))
        .flatMap(({ date, bjUp }) =>
          [...(pools.get(date)?.up ?? []), ...(bjUp ?? [])].map((s) => s.code),
        ),
    ),
  ]
  const prices = await bars(codes)
  const prior = new Map(existing.map((r) => [r.day.date, r]))
  const byDate = new Map(prices.map((b) => [b.date, b]))
  for (const bar of series) {
    const saved = prior.get(bar.date)
    bar.returns = { ...saved?.returns, ...byDate.get(bar.date)?.returns }
    bar.proxyPct ??= saved?.day.proxyPct ?? null
    bar.advancers ??= saved?.day.advancers ?? null
    bar.decliners ??= saved?.day.decliners ?? null
    bar.ranged = byDate.get(bar.date)?.ranged
  }
  const records = new Map(existing.map((r) => [r.day.date, r]))
  const captured = new Date(now).toISOString()
  for (const item of calculateDays(series, pools)) {
    const d = item.day
    if (d.date < start) continue
    const old = prior.get(d.date)
    if (old?.day.poolSource === 'tdx-screener' && d.poolSource !== 'tdx-screener')
      throw Error(d.date + ' 不允许原始名单降级')
    if (
      old?.day.emotion != null &&
      old.day.high === d.high &&
      d.emotion === null &&
      old.tradedTop?.length &&
      old.tradedTop.some((code) => item.pool?.up.some((s) => s.code === code)) &&
      JSON.stringify(old.pool?.up) === JSON.stringify(item.pool?.up)
    ) {
      item.tradedTop = old.tradedTop
      d.emotion = old.day.emotion
    }
    if (d.high == null || d.brokenRate == null || d.proxyPct == null || d.promotion == null)
      failures.push(d.date + ' 核心项缺失')
    records.set(d.date, { ...item, captured })
  }
  const all = [...records.values()].sort((a, b) => a.day.date.localeCompare(b.day.date))
  await save(root, 'trend.json', all)
  return {
    through: all.at(-1)?.day.date,
    count: all.length,
    failures,
    warnings,
    screened: all.filter((r) => r.day.poolSource === 'tdx-screener').length,
    reconstructed: all.filter((r) => r.day.poolSource === 'tdx-bars').length,
  }
}

import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { AuctionPlan, CandidateExtra } from '../../shared/auctionPlan'
import { todayShanghai } from '../lib/time'
import { auctionRoot } from './auctionResearch'
import { buildExpectation } from './auctionExpectation'
import { buildCandidates, checkedPool } from './auctionCandidates'
import { readCapture } from './relayCapture'
import { activeTradingCalendar, nextConfirmedTradingDate } from './tradingCalendar'

const stamp = (date: string, time: string) => Date.parse(date + 'T' + time + ':00+08:00')

// Do not roll a Friday plan into an estimated Monday when a holiday is unconfirmed.
export function planWindow(now: number) {
  const calendar = activeTradingCalendar()
  const today = todayShanghai(now)
  for (let i = 0; i <= 31; i++) {
    const signalDate = todayShanghai(now - i * 86400000)
    const close = stamp(signalDate, '15:30')
    if (now < close) continue
    if (calendar.isKnownDate?.(signalDate) === false) return null
    if (!calendar.isTradingDay(signalDate)) continue
    const targetDate = nextConfirmedTradingDate(signalDate, calendar)
    if (!targetDate || targetDate < today) return null
    return { signalDate, targetDate, close, freeze: stamp(targetDate, '09:15') }
  }
  return null
}

async function readLocal(path: string) {
  try {
    const stat = await lstat(path)
    if (!stat.isFile() || stat.size > 512 * 1024) throw Error('观察池文件异常')
    return JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, '')) as unknown
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw e
  }
}

function extrasFor(doc: unknown, date: string): CandidateExtra[] {
  if (doc === undefined) return []
  const x = doc as { targetDate: string; rows: CandidateExtra[] }
  if (
    !x ||
    x.targetDate !== date ||
    !Array.isArray(x.rows) ||
    x.rows.length > 500 ||
    x.rows.some(
      (r) =>
        !r ||
        typeof r.code !== 'string' ||
        !/^(?:[03648]\d{5}|92\d{4})$/.test(r.code) ||
        typeof r.name !== 'string' ||
        !r.name.trim() ||
        r.name.length > 30 ||
        !['自选', '消息', '板块核心', '大幅回撤'].includes(r.reason),
    )
  )
    throw Error('观察池补充名单无效')
  return x.rows
}

export async function generateAuctionPlan(now: number) {
  const root = auctionRoot()
  const historyRoot = process.env.RELAY_HISTORY_ROOT?.trim()
  if (!root || !historyRoot) return
  const window = planWindow(now)
  if (!window || now >= window.freeze) return
  const folder = join(root, 'plans')
  await mkdir(folder, { recursive: true })
  if (!(await lstat(folder)).isDirectory()) throw Error('观察池目录异常')
  const marker = join(folder, window.targetDate + '.failed')
  try {
    const result = await buildPlan(historyRoot, folder, now, window)
    if (result)
      await unlink(marker).catch((e) => {
        if (e.code !== 'ENOENT') throw e
      })
    return result
  } catch (e) {
    await writeFile(marker, 'update failed', { flag: 'wx' }).catch((err) => {
      if (err.code !== 'EEXIST') throw err
    })
    throw e
  }
}

async function buildPlan(
  historyRoot: string,
  folder: string,
  now: number,
  window: NonNullable<ReturnType<typeof planWindow>>,
) {
  const { signalDate, targetDate, close, freeze } = window
  const history = await readCapture(historyRoot)
  const last = history.at(-1)
  if (
    !last ||
    last.day.date !== signalDate ||
    Date.parse(last.captured) < close ||
    Date.parse(last.captured) > now ||
    history.some(
      (r) => Date.parse(r.captured) > now || (r.pool && Date.parse(r.pool.fetched) > now),
    ) ||
    !last.pool ||
    Date.parse(last.pool.fetched) < stamp(signalDate, '15:00')
  )
    throw Error('等待对应收盘日五数采集')
  const extras = extrasFor(await readLocal(join(folder, targetDate + '.extras.json')), targetDate)
  // Only use a contiguous, calendar-confirmed suffix. Missing sessions can hide a broken streak.
  const calendar = activeTradingCalendar()
  let start = history.length - 1
  while (start > 0 && start > history.length - 90) {
    const prev = history[start - 1].day.date
    if (
      history[start].previousDate !== prev ||
      nextConfirmedTradingDate(prev, calendar) !== history[start].day.date
    )
      break
    try {
      checkedPool(history[start - 1])
    } catch {
      break
    }
    start--
  }
  const chain = history.slice(start)
  const candidates = buildCandidates(chain, extras)
  const sentiment = buildExpectation(last.day, chain.at(-2)?.day)
  if (!candidates.rows.length) throw Error('未取得有效观察名单')
  const plan: AuctionPlan = {
    signalDate,
    targetDate,
    generatedAt: new Date(now).toISOString(),
    ...candidates,
    sentiment,
  }
  const path = join(folder, targetDate + '.json')
  const prior = (await readLocal(path)) as AuctionPlan | undefined
  if (
    prior &&
    Date.parse(prior.generatedAt) >= close &&
    Date.parse(prior.generatedAt) <= now &&
    JSON.stringify({ ...prior, generatedAt: plan.generatedAt }) === JSON.stringify(plan)
  )
    return prior
  const tmp = join(folder, randomUUID() + '.tmp')
  await writeFile(tmp, JSON.stringify(plan), { flag: 'wx' })
  try {
    if (Date.now() >= freeze) return
    await rename(tmp, path)
  } finally {
    await unlink(tmp).catch(() => {})
  }
  return plan
}

let nextCheck = 0
export async function runAuctionPlanTick(now: number) {
  if (!auctionRoot() || !process.env.RELAY_HISTORY_ROOT || now < nextCheck) return
  nextCheck = now + 60_000
  await generateAuctionPlan(now)
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string')
}

export async function loadCurrentPlan(
  now = Date.now(),
): Promise<{ plan?: AuctionPlan; planWarning?: string }> {
  const root = auctionRoot()
  if (!root || !process.env.RELAY_HISTORY_ROOT?.trim()) return {}
  try {
    const window = planWindow(now)
    if (!window) return { planWarning: '交易日历未确认，暂不生成观察池。' }
    const { targetDate, signalDate, close, freeze } = window
    const plan = (await readLocal(join(root, 'plans', targetDate + '.json'))) as
      | AuctionPlan
      | undefined
    if (plan === undefined)
      return {
        planWarning:
          targetDate +
          (now < freeze
            ? ' 观察池待生成，请检查收盘五数和补充名单。'
            : ' 盘前未生成观察池，已停止补录。'),
      }
    const time = Date.parse(plan.generatedAt)
    if (
      plan.targetDate !== targetDate ||
      plan.signalDate !== signalDate ||
      !Number.isFinite(time) ||
      time < close ||
      time > now ||
      time >= freeze ||
      !Array.isArray(plan.rows) ||
      !plan.rows.length ||
      plan.rows.length > 100 ||
      !strings(plan.warnings) ||
      !Number.isSafeInteger(plan.omitted) ||
      plan.omitted < 0 ||
      (plan.sentiment !== undefined &&
        (!plan.sentiment ||
          typeof plan.sentiment.phase !== 'string' ||
          typeof plan.sentiment.expectation !== 'string' ||
          !strings(plan.sentiment.evidence) ||
          !strings(plan.sentiment.checks))) ||
      new Set(plan.rows.map((r) => r.code)).size !== plan.rows.length ||
      plan.rows.some(
        (r) =>
          typeof r.code !== 'string' ||
          !/^(?:[03648]\d{5}|92\d{4})$/.test(r.code) ||
          (r.boards !== null && (!Number.isSafeInteger(r.boards) || r.boards < 1)) ||
          typeof r.name !== 'string' ||
          !strings(r.reasons) ||
          !r.reasons.length ||
          ![1, 2, 3].includes(r.priority),
      )
    )
      throw Error()
    const failed = await lstat(join(root, 'plans', targetDate + '.failed')).catch((e) => {
      if (e.code !== 'ENOENT') throw e
      return null
    })
    return failed
      ? { plan, planWarning: '最近一次生成失败，当前展示上次成功的观察池，请核实五数和补充名单。' }
      : { plan }
  } catch {
    return { planWarning: '观察池文件或日历异常，已隔离。' }
  }
}

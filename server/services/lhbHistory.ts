// 龙虎榜历史因子层 —— 把「龙虎榜净买入(尤其机构专用席位、多日连续买入)」做成可注入选股评分、
// 可历史回测的因子。索引 = 交易日 → 个股 → 当日龙虎榜信号;因子 = 在信号日前 K 个交易日窗口内的聚合。
//
// 取数:复用 moneyflow 的日采集包；展示和因子不重复存同一份源数据。
// 关联 [[screener-feature]] [[board-sectors-feature]]。纯聚合(lhbFactorFor)无网络,可单测。
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { todayShanghai } from '../lib/time'
import { createLhbCaptureStore, isLhbTradeDate, lhbCaptureIdentity, loadLhbCapture, parseLhbInstant } from './lhbCapture'
import { fetchLhbFactorDay, lhbFactorDayFromCapture } from './moneyflow'

const r2 = (n: number) => Math.round(n * 100) / 100
const clamp01 = (n: number) => Math.max(0, Math.min(1, n))

/** 某交易日某股的龙虎榜信号(已按个股聚合)。金额单位:元。 */
export interface LhbDay {
  net: number // 全口径龙虎榜净买入(买-卖)
  instBuyAmt?: number
  instSellAmt?: number
  instNet: number // 机构专用席位净买入(无机构=0)
  instBuy: boolean // 当日机构净买入 > 0
  hotBuyAmt?: number
  hotSellAmt?: number
  hotNet: number // 知名游资席位净买入(无游资=0)
  hotBuy: boolean // 当日游资净买入 > 0
  lhasaBuyAmt?: number
  lhasaSellAmt?: number
  lhasaNet?: number // 拉萨系净买入，正值作为散户集中买入风险
  /** verified 缺省。legacy/exchange 来自旧快照或交易所备胎，不是 capture-v3。 */
  quality?: 'verified' | 'legacy' | 'exchange'
  /** 这些字段没有完整性证据，聚合时不计入机构/游资天数。 */
  incomplete?: Array<'inst' | 'hot' | 'lhasa'>
}

/** date(YYYY-MM-DD) → code → LhbDay。 */
export type LhbIndex = Map<string, Map<string, LhbDay>>

/** 信号日前 K 日窗口内某股的龙虎榜因子聚合。 */
export interface LhbFactor {
  onDays: number // 窗口内上榜天数
  netSum: number // 窗口内全口径净买入和
  instDays: number // 窗口内机构净买入天数
  instNetSum: number // 窗口内机构净买入和
  hotDays: number // 窗口内游资净买入天数
  hotNetSum: number // 窗口内游资净买入和
  score01: number // 0..1 加分(机构多日 > 机构单日 > 全口径净买 > 无)
}

export const EMPTY_LHB_FACTOR: LhbFactor = { onDays: 0, netSum: 0, instDays: 0, instNetSum: 0, hotDays: 0, hotNetSum: 0, score01: 0 }

interface BuildLhbIndexOptions {
  /** Supplying a decision time always selects the offline capture-v3 path, even for today. */
  asOf?: string
  institutional?: boolean
  concurrency?: number
  /** @deprecated Kept for callers; factor calculation may not bypass the shared capture. */
  force?: boolean
  onProgress?: (done: number, total: number) => void
  /** 测试注入。默认读 docs/moneyflow 下已有的 factor-v2 与 lhb 日快照，不联网。 */
  snapshotDir?: string
}

const DEFAULT_SNAPSHOT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'docs', 'moneyflow')
const INCOMPLETE_SEATS: Array<'inst' | 'hot' | 'lhasa'> = ['inst', 'hot', 'lhasa']

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function legacyRow(value: unknown): LhbDay | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const row = value as Record<string, unknown>
  const net = finite(row.net)
  if (net == null) return null
  const num = (key: string) => finite(row[key]) ?? 0
  const instNet = num('instNet')
  const hotNet = num('hotNet')
  return {
    net,
    instBuyAmt: num('instBuyAmt'),
    instSellAmt: num('instSellAmt'),
    instNet,
    instBuy: row.instBuy === true || instNet > 0,
    hotBuyAmt: num('hotBuyAmt'),
    hotSellAmt: num('hotSellAmt'),
    hotNet,
    hotBuy: row.hotBuy === true || hotNet > 0,
    lhasaBuyAmt: num('lhasaBuyAmt'),
    lhasaSellAmt: num('lhasaSellAmt'),
    lhasaNet: num('lhasaNet'),
    quality: 'legacy',
    incomplete: [...INCOMPLETE_SEATS],
  }
}

function mapFromEntries(entries: Array<[string, LhbDay]>): Map<string, LhbDay> | null {
  if (!entries.length) return null
  return new Map(entries)
}

/** 旧 factor-v2 是按股聚合的净额。席位完整性无法复核，席位字段标为不完整。 */
function fromFactorSnapshot(raw: unknown): Map<string, LhbDay> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const entries: Array<[string, LhbDay]> = []
  for (const [code, value] of Object.entries(raw)) {
    if (!/^\d{6}$/.test(code)) continue
    const row = legacyRow(value)
    if (row) entries.push([code, row])
  }
  return mapFromEntries(entries)
}

function stockRows(value: unknown): Array<{ code: string; netAmt: number }> {
  if (!Array.isArray(value)) return []
  const rows: Array<{ code: string; netAmt: number }> = []
  for (const item of value) {
    if (!item || typeof item !== 'object') continue
    const row = item as { code?: unknown; netAmt?: unknown }
    if (typeof row.code !== 'string' || !/^\d{6}$/.test(row.code)) continue
    const netAmt = finite(row.netAmt)
    if (netAmt == null) continue
    rows.push({ code: row.code, netAmt })
  }
  return rows
}

/**
 * 已落盘的展示快照或交易所备胎。空榜不当成已验证的空日。
 * 买卖席位若只是展示用 topN，不能当成完整分类，席位字段标为不完整。
 */
function fromDailySnapshot(raw: unknown, date: string): Map<string, LhbDay> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as { tradeDate?: unknown; source?: unknown; buy?: unknown; sell?: unknown }
  if (rec.tradeDate !== date) return null
  const quality = rec.source === 'exchange' ? 'exchange' : 'legacy'
  const entries: Array<[string, LhbDay]> = []
  const seen = new Set<string>()
  for (const row of [...stockRows(rec.buy), ...stockRows(rec.sell)]) {
    if (seen.has(row.code)) continue
    seen.add(row.code)
    entries.push([row.code, {
      net: row.netAmt,
      instNet: 0,
      instBuy: false,
      hotNet: 0,
      hotBuy: false,
      quality,
      incomplete: [...INCOMPLETE_SEATS],
    }])
  }
  return mapFromEntries(entries)
}

/**
 * capture-v3 缺失时，只读本机已有的 factor-v2 或 lhb 日快照。
 * 不访问东财，也不为了补历史去打交易所。
 */
export function loadRecoveredLhbDay(date: string, snapshotDir = DEFAULT_SNAPSHOT_DIR): Map<string, LhbDay> | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null
  return fromFactorSnapshot(readJson(join(snapshotDir, `factor-v2-${date}.json`)))
    ?? fromDailySnapshot(readJson(join(snapshotDir, `lhb-${date}.json`)), date)
}

export type LhbReplayDay =
  | { date: string; status: 'verified' | 'verified-empty'; identity: ReturnType<typeof lhbCaptureIdentity> }
  | { date: string; status: 'unavailable'; reason: 'no-verified-capture-as-of' | 'invalid-observation' | 'incomplete-seats' }

/** No live call, display cache, legacy fallback or runtime clock in this path.
 * The manifest and index derive from the same read, even during a concurrent correction. */
export function buildLhbIndexAsOf(
  dates: string[], asOf: string,
  opts: Pick<BuildLhbIndexOptions, 'snapshotDir' | 'onProgress'> = {},
) {
  const cutoff = parseLhbInstant(asOf)
  if (!Number.isFinite(cutoff)) throw new Error('Invalid LHB asOf')
  const unique = [...new Set(dates)]
  if (unique.some((date) => !isLhbTradeDate(date) || date > todayShanghai(cutoff))) throw new Error('Invalid LHB replay date')
  const read = opts.snapshotDir ? createLhbCaptureStore(join(opts.snapshotDir, 'capture-v3')).load : loadLhbCapture
  const index: LhbIndex = new Map()
  const days: LhbReplayDay[] = []
  for (const date of unique) {
    const capture = read(date, asOf)
    if (!capture) {
      // Do not even disclose that a later revision exists.
      days.push({ date, status: 'unavailable', reason: 'no-verified-capture-as-of' })
    } else {
      const observed = parseLhbInstant(capture.observedAt)
      if (capture.tradeDate !== date || !Number.isFinite(observed) ||
          observed < Date.parse(date + 'T15:00:00+08:00') || observed > cutoff) {
        days.push({ date, status: 'unavailable', reason: 'invalid-observation' })
      } else {
        const day = lhbFactorDayFromCapture(capture)
        if (!day.complete) {
          days.push({ date, status: 'unavailable', reason: 'incomplete-seats' })
        } else {
          const rows = rowsFromDay(day, true)
          index.set(date, rows)
          days.push({ date, status: rows.size ? 'verified' : 'verified-empty', identity: lhbCaptureIdentity(capture) })
        }
      }
    }
    opts.onProgress?.(days.length, unique.length)
  }
  return { index, days }
}

/** 受限并发 map(保序)。 */
async function mapLimit<T, R>(items: T[], limit: number, fn: (x: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i], i)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return out
}

/**
 * 扫描一组交易日,构建 龙虎榜索引(date → code → LhbDay)。
 * institutional=false 仅派生全口径净买，复用同一份已验证采集。
 * 缺日不插入索引；只有已验证空榜才有一个空 Map。
 * capture-v3 没有的日期，改读已有 factor-v2 或 lhb 日快照，席位标为不完整。
 * 这里不发起补拉。
 */
export async function buildLhbIndex(
  dates: string[],
  opts: BuildLhbIndexOptions = {},
): Promise<LhbIndex> {
  if ('asOf' in opts) {
    if (opts.institutional === false) throw new Error('LHB replay requires full seat coverage')
    return buildLhbIndexAsOf(dates, opts.asOf ?? '', opts).index
  }
  const institutional = opts.institutional !== false
  const concurrency = opts.concurrency ?? 4
  const index: LhbIndex = new Map()
  let done = 0
  const uniqueDates = [...new Set(dates)]
  await mapLimit(uniqueDates, concurrency, async (date) => {
    try {
      const day = await fetchLhbFactorDay(date)
      if (day.source === 'eastmoney' && day.complete) {
        index.set(date, rowsFromDay(day, institutional))
        return
      }
      // 交易所备胎有行才收录，空响应不是已验证空榜。席位覆盖与东财主表不是同一口径。
      if (day.source === 'exchange' && day.rows.length) {
        const rows = rowsFromDay(day, institutional)
        for (const row of rows.values()) {
          row.quality = 'exchange'
          row.incomplete = [...INCOMPLETE_SEATS]
        }
        index.set(date, rows)
      }
    } catch {
      const recovered = loadRecoveredLhbDay(date, opts.snapshotDir)
      if (recovered) index.set(date, recovered)
    } finally {
      done++
      opts.onProgress?.(done, uniqueDates.length)
    }
  })
  return index
}

function rowsFromDay(
  day: { rows: Array<{ code: string; netAmt: number }>; seats: Map<string, { instBuy?: number; instSell?: number; instNet?: number; hotBuy?: number; hotSell?: number; hotNet?: number; lhasaBuy?: number; lhasaSell?: number; lhasaNet?: number }> },
  institutional: boolean,
): Map<string, LhbDay> {
  const m = new Map<string, LhbDay>()
  for (const r of day.rows) {
    const s = institutional ? day.seats.get(r.code) : undefined
    const instNet = s?.instNet ?? 0
    const hotNet = s?.hotNet ?? 0
    m.set(r.code, {
      net: r.netAmt,
      instBuyAmt: s?.instBuy ?? 0,
      instSellAmt: s?.instSell ?? 0,
      instNet,
      instBuy: instNet > 0,
      hotBuyAmt: s?.hotBuy ?? 0,
      hotSellAmt: s?.hotSell ?? 0,
      hotNet,
      hotBuy: hotNet > 0,
      lhasaBuyAmt: s?.lhasaBuy ?? 0,
      lhasaSellAmt: s?.lhasaSell ?? 0,
      lhasaNet: s?.lhasaNet ?? 0,
    })
  }
  return m
}

/** Callers can reject partial windows instead of treating a missing day as no signal. */
export function lhbMissingDates(index: LhbIndex, windowDates: string[]): string[] {
  return [...new Set(windowDates)].filter((date) => !index.has(date))
}

/** Dates present only through an incomplete legacy or exchange recovery. */
export function lhbIncompleteDates(index: LhbIndex, windowDates: string[]): string[] {
  return [...new Set(windowDates)].filter((date) => {
    const day = index.get(date)
    if (!day) return false
    for (const row of day.values()) {
      if (row.incomplete?.length || (row.quality != null && row.quality !== 'verified')) return true
    }
    return false
  })
}

/**
 * 在给定窗口交易日内聚合某股的龙虎榜因子。windowDates 应为信号日(含)及其前若干交易日。
 * 兼容旧聚合会跳过缺日；严格回放请使用 replayLhbWindow，不要直接给缺日索引打分。
 * score01(用于加分,单调):机构多日净买 > 机构单日净买 > 仅全口径净买>0 > 无榜。
 */
export function lhbFactorFor(code: string, windowDates: string[], index: LhbIndex): LhbFactor {
  let onDays = 0
  let netSum = 0
  let instDays = 0
  let instNetSum = 0
  let hotDays = 0
  let hotNetSum = 0
  for (const d of windowDates) {
    const day = index.get(d)?.get(code)
    if (!day) continue
    onDays++
    netSum += day.net
    if (!day.incomplete?.includes('inst') && day.instBuy) {
      instDays++
      instNetSum += day.instNet
    }
    if (!day.incomplete?.includes('hot') && day.hotBuy) {
      hotDays++
      hotNetSum += day.hotNet
    }
  }
  // 量级归一:1e7(千万)→0,~3e8(3亿)→1。
  const mag = (v: number) => clamp01(Math.log10(Math.max(v, 1) / 1e7) / 1.5)
  let score01 = 0
  if (instDays >= 2)
    score01 = 0.8 + 0.2 * mag(instNetSum) // 机构多日埋伏:最强 0.8~1.0
  else if (instDays === 1)
    score01 = 0.5 + 0.3 * mag(instNetSum) // 机构单日:0.5~0.8
  else if (onDays > 0 && netSum > 0)
    score01 = 0.2 + 0.2 * mag(netSum) // 仅全口径净买:0.2~0.4
  return {
    onDays,
    netSum: r2(netSum),
    instDays,
    instNetSum: r2(instNetSum),
    hotDays,
    hotNetSum: r2(hotNetSum),
    score01: r2(clamp01(score01)),
  }
}

// ── 磁盘缓存(序列化用;实际 fs 由回测脚本负责,服务层只做 Map↔JSON) ───────────
type LhbIndexJSON = Record<string, Record<string, LhbDay>>

export function serializeLhbIndex(index: LhbIndex): LhbIndexJSON {
  const obj: LhbIndexJSON = {}
  for (const [date, m] of index) {
    const inner: Record<string, LhbDay> = {}
    for (const [code, day] of m) inner[code] = day
    obj[date] = inner
  }
  return obj
}

export function deserializeLhbIndex(obj: LhbIndexJSON): LhbIndex {
  const index: LhbIndex = new Map()
  for (const date of Object.keys(obj)) {
    const inner = new Map<string, LhbDay>()
    for (const code of Object.keys(obj[date])) inner.set(code, obj[date][code])
    index.set(date, inner)
  }
  return index
}

// 龙虎榜（Dragon-Tiger Board）—— 仿 连板天梯 设计。支持 当日(window=1) / 3日 / 5日 三种周期。
//   当日全部数据 = 3 类东财请求：
//     1) 主报表 RPT_DAILYBILLBOARD_DETAILSNEW（按日期取，按个股聚合）→ 净买入/成交额/上榜原因
//     2) 营业部明细 RPT_BILLBOARD_DAILYDETAILS{BUY,SELL}（各一次取全市场当日 ~510 行）→ 主要买/卖营业部
//     3) 逐股 push2 slist/get（spt=3，个股所属板块）→ 概念标签（限时、限量补齐；多日榜只读缓存）
//   3日/5日：取「截至所选日期的最近 N 个交易日」各日主报表，按个股累计净额 + 上榜天数 + 营业部（跨窗口同营业部累加金额取 top N）。
//   结果组织为「主力在买什么(净流入) / 机游共振 / 主力在卖什么(净流出)」卡片 + 4 个汇总 + 概念计数。
//   按 交易日×窗口 缓存：历史日期不可变长缓存，当日短缓存。概念另按 code 缓存（跨日期/窗口复用）。
import { EM_HEADERS } from '../lib/emHeaders'
import { emFetch } from '../lib/emFetch'
import { toSecids } from './emQuotes'
import { classifySeat, type SeatClass } from '../config/hotMoneySeats'
import { fetchIndexKline } from './ashare'
import { clearExchangeLhbCache, fetchExchangeLhb, type ExchangeLhbDay } from './exchangeLhb'
import { todayShanghai } from '../lib/time'
import { loadLhbCapture, saveLhbCapture, type LhbCapture } from './lhbCapture'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'

const TOP_SEATS = 3 // 每只票主要买/卖营业部保留前 N
const MAX_CONCEPTS = 3 // 每只票概念标签保留前 N
const CONCEPT_CONCURRENCY = 2
const CONCEPT_MAX_MISSES = 8 // 单次日榜最多为 8 只股票补标签，不随上榜数量放大
const CONCEPT_BUDGET_MS = 4_000 // 仅约束可选标签，主榜、席位的超时独立

// ── 数据结构 ─────────────────────────────────────────────

/** 营业部一行：名称 + 当日买入或卖出金额（元）。 */
export interface Seat {
  name: string
  amount: number
}

/** 龙虎榜个股一行（已按个股聚合 + 营业部 + 概念）。金额单位：元。 */
export interface LhbStock {
  code: string
  name: string
  close: number
  changePct: number
  netAmt: number // 龙虎榜净买入额（买-卖）
  buyAmt: number
  sellAmt: number
  dealAmt: number // 龙虎榜成交额（买+卖）= 参考站「成交金额」
  days: number // 上榜天数（当日=1；窗口=窗口内上榜次数）
  reason: string // 上榜原因（多条用「;」连接）
  concepts: string[] // 概念标签（过滤后 ≤ MAX_CONCEPTS）
  buySeats: Seat[] // 主要买入营业部（按买入额降序 top N）
  sellSeats: Seat[] // 主要卖出营业部（按卖出额降序 top N）
}

export interface DragonTigerSummary {
  inflowCount: number // 净流入股票数
  outflowCount: number // 净流出股票数
  totalInflow: number // 总净流入额（元）
  totalOutflow: number // 总净流出额（元，正数）
}

export interface ConceptTally {
  name: string
  count: number
}

export interface DragonTigerResult {
  tradeDate: string // YYYY-MM-DD
  window: 1 | 3 | 5
  windowDates: string[] // 实际参与聚合的交易日，便于核验窗口没有被静默缩短
  buy: LhbStock[] // 净流入（netAmt>0），按净额降序
  sell: LhbStock[] // 净流出（netAmt<0），按净额升序（最负在前）
  resonance?: ResonanceStock[] // 机游共振：机构与游资都净买入，按 机构买入+游资买入 降序
  summary: DragonTigerSummary
  concepts: ConceptTally[] // 概念 → 出现次数，供筛选 chips（按次数降序）
  lastUpdated: string
  status: 'provisional' | 'complete'
  fromSnapshot?: boolean
  /** 组件齐备不代表已结算；降级/旧展示数据不能用作回测输入。 */
  quality?: 'verified' | 'partial' | 'legacy'
  observedAt?: string
  archiveError?: boolean
  /** 仅交易所备胎写入。东财主源成功时不带此字段，响应形状与原来一致。 */
  source?: 'exchange'
}

/** 主报表聚合前的单行（个股可多次上榜，对应多条原因）。 */
interface RawLhbRow {
  code: string
  name: string
  close: number
  changePct: number
  buyAmt: number
  sellAmt: number
  netAmt: number
  reason: string
}

// ── 纯函数（便于单测）─────────────────────────────────────

/** 聚合后的个股核心字段（不含 days/concepts/seats，由各 build 路径补全）。 */
type LhbCore = Omit<LhbStock, 'days' | 'concepts' | 'buySeats' | 'sellSeats'>
/** 带 days 的聚合个股（窗口聚合产物）。 */
type LhbWithDays = Omit<LhbStock, 'concepts' | 'buySeats' | 'sellSeats'>

/**
 * 把同股多条上榜记录归一为一行。
 * 同一股票可能因涨幅、换手、连续三日偏离等多个原因重复披露同一组席位，
 * 这些金额不是可相加的独立成交。保留成交额最大的一条作为资金口径，原因合并展示。
 */
export function dedupeLhbByCode(rows: RawLhbRow[]): LhbCore[] {
  const byCode = new Map<string, LhbCore>()
  for (const r of rows) {
    const cur = byCode.get(r.code)
    if (!cur) {
      byCode.set(r.code, {
        code: r.code,
        name: r.name,
        close: r.close,
        changePct: r.changePct,
        buyAmt: r.buyAmt,
        sellAmt: r.sellAmt,
        netAmt: r.netAmt,
        dealAmt: r.buyAmt + r.sellAmt,
        reason: r.reason || '',
      })
    } else {
      if (r.buyAmt + r.sellAmt > cur.dealAmt) {
        cur.name = r.name
        cur.close = r.close
        cur.changePct = r.changePct
        cur.buyAmt = r.buyAmt
        cur.sellAmt = r.sellAmt
        cur.netAmt = r.netAmt
        cur.dealAmt = r.buyAmt + r.sellAmt
      }
      const reasons = new Set(cur.reason.split('; ').filter(Boolean))
      if (r.reason) reasons.add(r.reason)
      cur.reason = [...reasons].join('; ')
    }
  }
  return [...byCode.values()].sort((a, b) => b.netAmt - a.netAmt)
}

/** 从上榜原因识别官方统计周期；长窗因子只累计单日披露，避免把三日累计额再次叠加。 */
export function disclosureCycleDays(reason: string): number {
  if (/连续\s*(?:三个|3个).*交易日|连续\s*3\s*个.*交易日/i.test(reason)) return 3
  if (/连续\s*(?:三十个|30个).*交易日|连续\s*30\s*个.*交易日/i.test(reason)) return 30
  // 深交所多日累计披露写「异常期间」，不写「连续三个交易日」。
  if (/异常期间/.test(reason)) return 3
  return 1
}

/** 同一交易日同股同席位可能因多个上榜原因重复出现；只保留金额最大的一条。 */
export function dedupeSeatRows<T extends { code: string; name: string; amount: number }>(rows: T[]): T[] {
  const unique = new Map<string, T>()
  for (const r of rows) {
    if (!r.code || !r.name) continue
    const key = `${r.code}\u0000${r.name}`
    const prev = unique.get(key)
    if (!prev || r.amount > prev.amount) unique.set(key, r)
  }
  return [...unique.values()]
}

/**
 * 多日龙虎榜累计（3日/5日榜）。`days` 按交易日降序传入（最近在前），每日已按个股聚合。
 * 按个股累加 net/buy/sell（dealAmt=Σ买+卖）、计上榜天数；close/changePct/reason 取最近一日。按净额降序。
 */
export function aggregateWindow(days: Array<{ date: string; rows: LhbCore[] }>): LhbWithDays[] {
  const byCode = new Map<string, LhbWithDays>()
  for (const day of days) {
    // days 降序 → 首次见到即最近一日，记 close/changePct/reason。
    for (const r of day.rows) {
      const cur = byCode.get(r.code)
      if (!cur) {
        byCode.set(r.code, {
          code: r.code,
          name: r.name,
          close: r.close,
          changePct: r.changePct,
          buyAmt: r.buyAmt,
          sellAmt: r.sellAmt,
          netAmt: r.netAmt,
          dealAmt: r.buyAmt + r.sellAmt,
          days: 1,
          reason: r.reason || '',
        })
      } else {
        cur.buyAmt += r.buyAmt
        cur.sellAmt += r.sellAmt
        cur.netAmt += r.netAmt
        cur.dealAmt = cur.buyAmt + cur.sellAmt
        cur.days += 1
        if (r.reason && !cur.reason.includes(r.reason)) cur.reason = [cur.reason, r.reason].filter(Boolean).join('; ')
      }
    }
  }
  return [...byCode.values()].sort((a, b) => b.netAmt - a.netAmt)
}

/** 营业部明细原始行 → Map<code, Seat[]>（同营业部累加金额，按金额降序取 top N）。 */
export function groupSeatsByCode(
  rows: Array<{ code: string; name: string; amount: number }>,
  topN = TOP_SEATS,
): Map<string, Seat[]> {
  const byCode = new Map<string, Map<string, number>>()
  for (const r of rows) {
    if (!r.code || !r.name) continue
    let seats = byCode.get(r.code)
    if (!seats) {
      seats = new Map()
      byCode.set(r.code, seats)
    }
    seats.set(r.name, (seats.get(r.name) ?? 0) + r.amount)
  }
  const out = new Map<string, Seat[]>()
  for (const [code, seats] of byCode) {
    out.set(
      code,
      [...seats.entries()]
        .map(([name, amount]) => ({ name, amount }))
        .sort((a, b) => b.amount - a.amount)
        .slice(0, topN),
    )
  }
  return out
}

// 东财个股所属板块里混入大量 资金属性/风格/盘口统计/财报 板，非真正「概念」。命中任一子串即剔除。
// 板块轮动(rotation.ts)复用此表过滤"非真实行业/概念"的板块宇宙。
export const CONCEPT_BLOCKLIST = [
  // 资金/制度属性
  '融资融券',
  '转融券',
  '沪股通',
  '深股通',
  '标准普尔',
  'MSCI',
  '富时',
  '机构重仓',
  '基金重仓',
  '社保重仓',
  'QFII',
  '券商',
  '转债标的',
  '含H股',
  '含B股',
  'AB股',
  '注册制',
  '专精特新', // 政策资质而非行业概念（可按需移出）
  // 指数成分伪概念(HS300_/上证50_/深成500/中证500 等指数会员板块,非可交易题材;
  // 2026-07-10 节奏表实测 HS300_/深成500 混进活跃行后补)
  'HS300',
  '上证50',
  '上证180',
  '上证380',
  '深成500',
  '中证500',
  '深证100',
  '央视50',
  // 风格/规模/价位
  '题材股',
  '风格',
  '大盘',
  '中盘',
  '小盘',
  '成长',
  '价值',
  '次新股',
  '百元股',
  '高价股',
  '低价股',
  // 盘口/统计（多以「昨日…」「趋势…」开头，及涨跌停/振幅/换手类）
  '昨日',
  '趋势',
  '涨停',
  '跌停',
  '连板',
  '多板',
  '振幅',
  '换手',
  '一字',
  '盘中',
  '早盘',
  '尾盘',
  '活跃',
  '人气',
  '热股',
  '创新高',
  '历史新高',
  '近期新高',
  '百日新高',
  '破发',
  'ST',
  // 财报/事件
  '年报',
  '中报',
  '季报',
  '业绩',
  '预盈预增',
  '预亏',
  '调研',
  '送转',
  '增持',
  '回购',
  '解禁',
  '股权激励',
]

/** 个股所属板块名列表 → 概念标签（过滤通用/风格/盘口板，保留前 N）。slist 按当日表现排序，过滤后取前列。 */
export function pickConcepts(boardNames: string[], max = MAX_CONCEPTS): string[] {
  const out: string[] = []
  for (const raw of boardNames) {
    // 归一化：去尾「概念」便于与同名行业板去重（如「小金属概念」→「小金属」）。
    const name = raw.trim().replace(/概念$/, '')
    if (!name) continue
    if (name.endsWith('板块')) continue // 地域板（广东板块/上海板块…）非概念
    if (CONCEPT_BLOCKLIST.some((b) => name.includes(b))) continue
    if (out.includes(name)) continue
    out.push(name)
    if (out.length >= max) break
  }
  return out
}

/** 4 个汇总指标（按净额正负分流入/流出）。 */
export function computeSummary(stocks: Pick<LhbStock, 'netAmt'>[]): DragonTigerSummary {
  let inflowCount = 0
  let outflowCount = 0
  let totalInflow = 0
  let totalOutflow = 0
  for (const s of stocks) {
    if (s.netAmt > 0) {
      inflowCount += 1
      totalInflow += s.netAmt
    } else if (s.netAmt < 0) {
      outflowCount += 1
      totalOutflow += -s.netAmt
    }
  }
  return { inflowCount, outflowCount, totalInflow, totalOutflow }
}

/** 全部个股概念 → 出现次数榜（降序）。 */
export function tallyConcepts(stocks: Pick<LhbStock, 'concepts'>[]): ConceptTally[] {
  const counts = new Map<string, number>()
  for (const s of stocks) {
    for (const c of s.concepts) counts.set(c, (counts.get(c) ?? 0) + 1)
  }
  return [...counts.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count)
}

// ── 机游共振 ─────────────────────────────────────────────
// 口径与 fetchSeatNetByDate（机构/游资因子）一致：只用单日披露席位，按 classifySeat 分类，
// 'inst' = 机构专用，'hot' = 知名游资；拉萨系（散户集中席位）、北向、普通营业部均不计。
// 与因子路径不同：展示列在截 top3 之前对全量席位按日去重，避免同一原因重复披露被加两次。

export interface SeatClassRow {
  code: string
  name: string
  amount: number
  reason?: string
}

/** 个股的机构/游资席位买卖与净额（元）。 */
export interface SeatClassNet {
  instBuy: number
  instSell: number
  instNet: number
  hotBuy: number
  hotSell: number
  hotNet: number
}

/** 机游共振个股：龙虎榜个股 + 机构/游资席位金额；resonanceBuyAmt = instBuy + hotBuy（排序键）。 */
export interface ResonanceStock extends LhbStock, SeatClassNet {
  resonanceBuyAmt: number
}

/**
 * 按日席位行（买/卖）→ 每只股票的机构/游资席位金额。逐日先 dedupeSeatRows（同股同席位多原因只留最大），
 * 只计单日披露（disclosureCycleDays === 1），再跨日累加。
 */
export function sumSeatClassNets(
  days: Array<{ buy: SeatClassRow[]; sell: SeatClassRow[] }>,
): Map<string, SeatClassNet> {
  const out = new Map<string, SeatClassNet>()
  const get = (code: string): SeatClassNet => {
    let cur = out.get(code)
    if (!cur) {
      cur = { instBuy: 0, instSell: 0, instNet: 0, hotBuy: 0, hotSell: 0, hotNet: 0 }
      out.set(code, cur)
    }
    return cur
  }
  for (const day of days) {
    for (const [side, rows] of [['buy', day.buy], ['sell', day.sell]] as const) {
      for (const r of dedupeSeatRows(rows)) {
        if (!r.code || disclosureCycleDays(r.reason ?? '') !== 1) continue
        const cls = classifySeat(r.name)
        if (cls !== 'inst' && cls !== 'hot') continue
        const cur = get(r.code)
        const amt = Number(r.amount) || 0
        if (cls === 'inst') {
          if (side === 'buy') cur.instBuy += amt
          else cur.instSell += amt
        } else if (side === 'buy') cur.hotBuy += amt
        else cur.hotSell += amt
      }
    }
  }
  for (const cur of out.values()) {
    cur.instNet = cur.instBuy - cur.instSell
    cur.hotNet = cur.hotBuy - cur.hotSell
  }
  return out
}

/** 机游共振：机构净买入 > 0 且 游资净买入 > 0；按 机构买入 + 游资买入 降序。 */
export function pickResonance<T extends { code: string }>(
  stocks: T[],
  nets: Map<string, SeatClassNet>,
): Array<T & SeatClassNet & { resonanceBuyAmt: number }> {
  const out: Array<T & SeatClassNet & { resonanceBuyAmt: number }> = []
  for (const s of stocks) {
    const n = nets.get(s.code)
    if (!n || !(n.instNet > 0 && n.hotNet > 0)) continue
    out.push({ ...s, ...n, resonanceBuyAmt: n.instBuy + n.hotBuy })
  }
  return out.sort((a, b) => b.resonanceBuyAmt - a.resonanceBuyAmt)
}

function resonanceFromSeatDays<T extends { code: string }>(
  stocks: T[],
  days: Array<{ buy: SeatClassRow[]; sell: SeatClassRow[] }>,
) {
  return pickResonance(stocks, sumSeatClassNets(days))
}

// ── 并发工具 ─────────────────────────────────────────────

/** 受限并发 map：最多 limit 个 fn 同时在飞，保序返回。 */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  async function worker() {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i], i)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return out
}

// 相同业务请求只共享解析后的数据（不要复用只能读一次的 Response）。
// 不缓存失败；刷新清除已完成的结果，但不拆散仍在执行中的请求。
function singleFlight<Args extends unknown[], R>(
  keyOf: (...args: Args) => string,
  fetcher: (...args: Args) => Promise<R>,
): (...args: Args) => Promise<R> {
  const pending = new Map<string, Promise<R>>()
  return (...args: Args) => {
    const key = keyOf(...args)
    const current = pending.get(key)
    if (current) return current
    const task = fetcher(...args).finally(() => pending.delete(key))
    pending.set(key, task)
    return task
  }
}

// ── 上游抓取 ─────────────────────────────────────────────

/** 仅使用 HTTPS；明文响应不可作为历史归档输入。 */
const LHB_MAIN_BASES = [
  'https://datacenter-web.eastmoney.com/api/data/v1/get',
  'https://datacenter.eastmoney.com/securities/api/data/v1/get',
] as const

/** 东财龙虎榜主报表 URL。一个主机 HTTP 500 时换已在仓库里使用的另一个主机。 */
export function lhbMainReportUrls(date?: string): string[] {
  const cols =
    'SECURITY_CODE,SECURITY_NAME_ABBR,TRADE_DATE,CLOSE_PRICE,CHANGE_RATE,BILLBOARD_BUY_AMT,BILLBOARD_SELL_AMT,BILLBOARD_NET_AMT,EXPLANATION'
  const filter = date ? `&filter=(TRADE_DATE='${date}')` : ''
  const query =
    `sortColumns=TRADE_DATE,BILLBOARD_NET_AMT&sortTypes=-1,-1&pageSize=1000&pageNumber=1` +
    `&reportName=RPT_DAILYBILLBOARD_DETAILSNEW&columns=${cols}&source=WEB&client=WEB${filter}`
  return LHB_MAIN_BASES.map((base) => `${base}?${query}`)
}

function parseMainReport(date: string | undefined, data: Array<Record<string, unknown>>): { tradeDate: string; rows: RawLhbRow[] } {
  if (!data.length) return { tradeDate: date ?? shanghaiDateStr(), rows: [] }
  // 缺省时只保留最近交易日（响应已按日期降序，首行即最近日）。
  const tradeDate = String(data[0].TRADE_DATE).slice(0, 10)
  const dayData = date ? data : data.filter((d) => String(d.TRADE_DATE).slice(0, 10) === tradeDate)
  const rows: RawLhbRow[] = dayData.map((d) => ({
    code: String(d.SECURITY_CODE ?? ''),
    name: String(d.SECURITY_NAME_ABBR ?? ''),
    close: Number(d.CLOSE_PRICE) || 0,
    changePct: Number(d.CHANGE_RATE) || 0,
    buyAmt: Number(d.BILLBOARD_BUY_AMT) || 0,
    sellAmt: Number(d.BILLBOARD_SELL_AMT) || 0,
    netAmt: Number(d.BILLBOARD_NET_AMT) || 0,
    reason: String(d.EXPLANATION ?? ''),
  }))
  return { tradeDate, rows }
}

function seatReportUrl(date: string, side: 'BUY' | 'SELL', page: number, size: number): string {
  const report = side === 'BUY' ? 'RPT_BILLBOARD_DAILYDETAILSBUY' : 'RPT_BILLBOARD_DAILYDETAILSSELL'
  const query = new URLSearchParams({
    reportName: report, columns: `TRADE_DATE,SECURITY_CODE,OPERATEDEPT_NAME,EXPLANATION,${side}`,
    source: 'WEB', client: 'WEB', pageNumber: String(page), pageSize: String(size),
    filter: `(TRADE_DATE='${date}')`,
  })
  return `https://datacenter-web.eastmoney.com/api/data/v1/get?${query}`
}

export interface DailySeatAppearance {
  code: string
  seat: string
  side: 'BUY' | 'SELL'
  amount: number
  reason: string
}

export function isSingleDaySeatDisclosure(reason: string): boolean {
  return Boolean(reason.trim()) && !/累计|异常波动|连续\s*[一二三四五六七八九十百零两\d]+\s*(?:个\s*)?(?:交易)?日/.test(reason)
}

/** Full, dated disclosure rows. Fail closed on a partial page or unknown window. */
export async function fetchDailySeatAppearances(date: string, side: 'BUY' | 'SELL'): Promise<DailySeatAppearance[]> {
  const rows: DailySeatAppearance[] = []
  const pageSize = 500
  let total: number | undefined
  let pages = 1
  for (let page = 1; page <= pages; page++) {
    const url = `${seatReportUrl(date, side, page, pageSize)}&sortColumns=SECURITY_CODE,OPERATEDEPT_NAME,EXPLANATION,${side}&sortTypes=1,1,1,-1`
    const response = await emFetch(url, { headers: EM_HEADERS, timeoutMs: 8000 })
    if (!response.ok) throw new Error(`龙虎榜 ${side} 第 ${page} 页 HTTP ${response.status}`)
    const json = await response.json() as {
      success?: boolean
      result?: { count: number; pages: number; data: Record<string, unknown>[] | null }
    }
    const result = json.result
    if (json.success !== true || !result || !Number.isInteger(result.pages) || !Number.isInteger(result.count)
      || result.count < 0 || result.pages !== Math.ceil(result.count / pageSize) || result.pages > 30
      || (total !== undefined && total !== result.count)) {
      throw new Error(`龙虎榜 ${side} 分页总数未核`)
    }
    total = result.count
    pages = result.pages
    const data = result.data ?? []
    if (!Array.isArray(data) || data.length !== Math.min(pageSize, total - (page - 1) * pageSize)) {
      throw new Error(`龙虎榜 ${side} 第 ${page} 页不完整`)
    }
    for (const raw of data) {
      const code = String(raw.SECURITY_CODE ?? '')
      const seat = String(raw.OPERATEDEPT_NAME ?? '').normalize('NFKC').replace(/\s+/g, '')
      const reason = String(raw.EXPLANATION ?? '').normalize('NFKC').trim()
      const value = raw[side]
      const amount = typeof value === 'number' || (typeof value === 'string' && value.trim()) ? Number(value) : NaN
      if (String(raw.TRADE_DATE ?? '').slice(0, 10) !== date || !/^\d{6}$/.test(code)
        || !seat || !reason || !Number.isFinite(amount) || amount < 0) {
        throw new Error(`龙虎榜 ${side} 明细日期、席位或金额未核`)
      }
      if (isSingleDaySeatDisclosure(reason)) rows.push({ code, seat, side, amount, reason })
    }
  }
  return rows
}

interface SeatAmountRow {
  code: string
  name: string
  amount: number
  reason: string
}

interface MainReport {
  tradeDate: string
  rows: RawLhbRow[]
  source: 'eastmoney' | 'exchange'
  buySeatRows: SeatAmountRow[]
  sellSeatRows: SeatAmountRow[]
  sseRaw: string
  mainVerified?: boolean
  observedAt?: string // 仅校验成功且齐备的三份组件拥有观测时间
  fromArchive?: boolean
  archiveError?: boolean
}

interface EmPage {
  success?: boolean
  code?: number | string
  result?: { data?: Record<string, unknown>[]; count?: number | string; pages?: number | string }
}

function numeric(value: unknown): boolean {
  return (typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')) && Number.isFinite(Number(value))
}

function pageComplete(page: EmPage, size: number): boolean {
  const { data, count, pages } = page.result ?? {}
  if (!Array.isArray(data)) return false
  // 无总数/页数证明的响应可供 UI 展示，但不能判为完整历史。
  if (count == null && pages == null) return false
  return data.length <= size && (count == null || Number(count) === data.length) &&
    (pages == null || Number(pages) === 1)
}

function usableRows(page: EmPage): Record<string, unknown>[] {
  const rows = page?.result?.data
  if (page?.success === false || (page?.code != null && Number(page.code) !== 0) || !Array.isArray(rows)) {
    throw new Error('Invalid EastMoney LHB payload')
  }
  if (!rows.length && Number(page.result?.count) > 0) throw new Error('Missing EastMoney LHB rows')
  return rows
}

function validText(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0
}

function validCode(row: Record<string, unknown>): boolean {
  return /^\d{6}$/.test(String(row.SECURITY_CODE ?? ''))
}

/** 东财龙虎榜主报表：给定日期取当日全部；缺省取最近交易日（响应里 max TRADE_DATE）。 */
async function fetchEastMoneyMain(date?: string) {
  let lastErr: unknown
  for (const url of lhbMainReportUrls(date)) {
    try {
      const res = await emFetch(url, { headers: EM_HEADERS, timeoutMs: 8000, cache: 'no-store' })
      if (!res.ok) {
        lastErr = new Error(`EastMoney LHB HTTP ${res.status}`)
        continue
      }
      const json = (await res.json()) as EmPage
      const data = usableRows(json)
      const parsed = parseMainReport(date, data)
      const day = parsed.tradeDate
      const times = data.map((d) => String(d.TRADE_DATE ?? '').slice(0, 10))
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || (date && times.some((d) => d !== date))) {
        throw new Error('Unexpected EastMoney LHB trade date')
      }
      // 最新榜按日期倒序，只有已看到更早一天，或整页完整，才能证明第一日未被截断。
      const crossed = !date && times.some((d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && d < day) &&
        times.every((d, i) => i === 0 || d <= times[i - 1])
      const mainVerified = (crossed || pageComplete(json, 1000)) && data.every((r, i) =>
        times[i] !== day || (validCode(r) && validText(r.SECURITY_NAME_ABBR) && validText(r.EXPLANATION) &&
          numeric(r.CLOSE_PRICE) && numeric(r.CHANGE_RATE) && numeric(r.BILLBOARD_NET_AMT) &&
          numeric(r.BILLBOARD_BUY_AMT) && Number(r.BILLBOARD_BUY_AMT) >= 0 &&
          numeric(r.BILLBOARD_SELL_AMT) && Number(r.BILLBOARD_SELL_AMT) >= 0))
      return { ...parsed, mainVerified }
    } catch (err) {
      lastErr = err
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('EastMoney LHB unreachable')
}

function emptySeatReport(report: { tradeDate: string; rows: RawLhbRow[] }): MainReport {
  return { ...report, source: 'eastmoney', buySeatRows: [], sellSeatRows: [], sseRaw: '' }
}

function fromExchangeDay(day: ExchangeLhbDay): MainReport {
  return {
    tradeDate: day.tradeDate,
    source: 'exchange',
    sseRaw: day.sseRaw,
    buySeatRows: day.buySeatRows,
    sellSeatRows: day.sellSeatRows,
    rows: day.rows.map((row) => ({
      code: row.code,
      name: row.name,
      close: 0,
      changePct: 0,
      buyAmt: row.buyAmt,
      sellAmt: row.sellAmt,
      netAmt: row.netAmt,
      reason: row.reason,
    })),
  }
}

function calendarDatesEnding(anchor: string, count: number): string[] {
  const [year, month, day] = anchor.split('-').map(Number)
  const dates: string[] = []
  for (let i = 0; i < count; i++) dates.push(new Date(Date.UTC(year, month - 1, day - i)).toISOString().slice(0, 10))
  return dates
}

/**
 * 主源成功（含合法空榜）直接返回。东财 HTTPS 主机都失败时才问沪深交易所。
 * 未指定日期时从上海今日往回找有榜的交易日；指定日期则只查那一天。
 */
const fetchMainReport = singleFlight((date?: string) => date ?? 'latest', loadMainReport)

// 缓存已校验的原始组件而非 top3 展示列表。上限防止多年回填撑大进程内存。
const recentDays = new Map<string, { day: MainReport; expires: number }>()
function rememberDay(key: string, day: MainReport) {
  recentDays.delete(key)
  if (recentDays.size >= 32) recentDays.delete(recentDays.keys().next().value ?? '')
  recentDays.set(key, { day, expires: Date.parse(day.observedAt ?? '') + LATEST_TTL })
}

function archivedDay(date: string): MainReport | null {
  const saved = date < shanghaiDateStr() ? loadLhbCapture(date) : null
  return saved?.tradeDate === date ? reportFromCapture(saved) : null
}

function reportFromCapture(saved: LhbCapture): MainReport {
  return {
    tradeDate: saved.tradeDate, rows: saved.main, source: 'eastmoney', buySeatRows: saved.buy, sellSeatRows: saved.sell,
    sseRaw: '', mainVerified: true, observedAt: saved.observedAt, fromArchive: true,
  }
}

async function loadMainReport(date?: string): Promise<MainReport> {
  const hit = recentDays.get(date ?? 'latest')
  if (hit && hit.expires > Date.now()) return hit.day
  if (date) {
    const saved = archivedDay(date)
    if (saved) return saved
  }
  try {
    return emptySeatReport(await fetchEastMoneyMain(date))
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.warn('[DragonTiger] 东财主源失败，改用交易所官方:', message)
    const dates = date ? [date] : calendarDatesEnding(todayShanghai(), 6)
    let emptyHit: ExchangeLhbDay | null = null
    for (const tradeDate of dates) {
      try {
        const day = await fetchExchangeLhb(tradeDate)
        if (day.tradeDate !== tradeDate) continue
        if (day.warnings.length) console.warn('[DragonTiger] 交易所备胎:', day.warnings.join(' | '))
        if (day.rows.length) {
          console.warn(
            `[DragonTiger] 交易所备胎 ${day.tradeDate}: 深市列表 ${day.szseListed} 沪市席位块 ${day.sseListed} tlsVerified=${day.tlsVerified}`,
          )
          return fromExchangeDay(day)
        }
        emptyHit = day
        if (date) break
      } catch (exchangeErr) {
        console.warn('[DragonTiger] 交易所备胎失败:', exchangeErr instanceof Error ? exchangeErr.message : exchangeErr)
      }
    }
    if (emptyHit) return fromExchangeDay(emptyHit)
    throw err instanceof Error ? err : new Error('EastMoney LHB unreachable')
  }
}

// 只获取一次未截断、未合并的席位行，展示与回测各自选择口径。
const fetchSeatRows = singleFlight((date: string, side: 'BUY' | 'SELL') => date + ':' + side, loadSeatRows)

async function loadSeatRows(date: string, side: 'BUY' | 'SELL'): Promise<{ rows: SeatAmountRow[]; verified: boolean }> {
  try {
    const url =
      'https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPT_BILLBOARD_DAILYDETAILS' + side +
      '&columns=TRADE_DATE,SECURITY_CODE,OPERATEDEPT_NAME,EXPLANATION,' + side +
      "&source=WEB&client=WEB&pageNumber=1&pageSize=2000&filter=(TRADE_DATE='" + date + "')"
    const res = await emFetch(url, { headers: EM_HEADERS, timeoutMs: 8000, cache: 'no-store' })
    if (!res.ok) throw new Error('HTTP ' + res.status)
    const json = (await res.json()) as EmPage
    const data = usableRows(json)
    const rows: SeatAmountRow[] = []
    for (const row of data) {
      if (String(row.TRADE_DATE ?? '').slice(0, 10) !== date || !validCode(row) ||
          !validText(row.OPERATEDEPT_NAME) || !numeric(row[side]) || Number(row[side]) < 0 ||
          !validText(row.EXPLANATION)) throw new Error('Invalid EastMoney seat row')
      rows.push({
        code: String(row.SECURITY_CODE), name: String(row.OPERATEDEPT_NAME),
        amount: Number(row[side]), reason: String(row.EXPLANATION),
      })
    }
    return { rows, verified: pageComplete(json, 2000) && rows.length > 0 }
  } catch (err) {
    console.warn('[DragonTiger] ' + side + ' seat fetch failed:', err instanceof Error ? err.message : err)
    return { rows: [], verified: false }
  }
}

function coversMain(main: RawLhbRow[], seats: SeatAmountRow[]): boolean {
  const key = (r: { code: string; reason: string }) => r.code + ':' + disclosureCycleDays(r.reason)
  const expected = new Set(main.map(key))
  const actual = new Set(seats.map(key))
  return expected.size === actual.size && [...expected].every((code) => actual.has(code))
}

const completeDay = singleFlight((main: MainReport) => main.tradeDate + ':' + main.source, async (main) => {
  if (main.observedAt || main.source !== 'eastmoney' || !main.rows.length) return main
  const date = main.tradeDate
  const [buy, sell] = await Promise.all([fetchSeatRows(date, 'BUY'), fetchSeatRows(date, 'SELL')])
  const day: MainReport = { ...main, buySeatRows: buy.rows, sellSeatRows: sell.rows }
  // backfillDay may replace Date with the target day's 15:30 wall clock.
  // Such a fetch may be displayed, but cannot establish a historical observation.
  if (process.env.WAX_BACKFILL_TARGET || !main.mainVerified || !buy.verified || !sell.verified ||
      !coversMain(main.rows, buy.rows) || !coversMain(main.rows, sell.rows)) return day
  day.observedAt = new Date().toISOString()
  const capture: LhbCapture = {
    tradeDate: date, observedAt: day.observedAt, main: day.rows, buy: buy.rows, sell: sell.rows,
  }
  try {
    saveLhbCapture(capture)
  } catch (err) {
    day.archiveError = true
    console.warn('[DragonTiger] capture write failed:', err instanceof Error ? err.message : err)
  }
  rememberDay(date, day)
  return day
})

const fetchFullDay = singleFlight((date?: string) => date ?? 'latest', async (date?: string) => {
  const main = await fetchMainReport(date)
  if (main.observedAt) return main
  const day = await completeDay(main)
  if (!date && day.observedAt) rememberDay('latest', day)
  return day
})

function displaySeats(day: MainReport, side: 'BUY' | 'SELL') {
  const rows = side === 'BUY' ? day.buySeatRows : day.sellSeatRows
  return day.source === 'exchange' ? rows : dedupeSeatRows(rows)
}

/** 单只个股的概念标签：push2 slist 取所属板块（data.diff 为对象非数组），过滤后取前 N。 */
async function fetchConcepts(code: string, signal: AbortSignal): Promise<string[]> {
  try {
    const secid = toSecids(code)[0]
    if (!secid) return []
    const url =
      `https://push2.eastmoney.com/api/qt/slist/get?spt=3&fltt=2&invt=2&fid=f3&po=1&pn=1&pz=100` +
      `&secid=${secid}&fields=f12,f14`
    const res = await emFetch(url, { headers: EM_HEADERS, timeoutMs: 6000, signal })
    if (!res.ok) return []
    const json = (await res.json()) as any
    const diff = json.data?.diff
    const arr: any[] = diff ? (Array.isArray(diff) ? diff : Object.values(diff)) : []
    return pickConcepts(arr.map((d) => String(d.f14 ?? '')))
  } catch {
    return []
  }
}

// 概念按 code 缓存（成员相对稳定）：跨日期/窗口复用，避免重复 slist 抓取。
interface ConceptEntry {
  concepts: string[]
  expires: number
}
const conceptCache = new Map<string, ConceptEntry>()
const CONCEPT_TTL = 12 * 3600_000

function cachedConcepts(code: string): string[] {
  const hit = conceptCache.get(code)
  return hit && hit.expires > Date.now() ? hit.concepts : []
}

// 交易日历缓存（统一读取沪深 300，upto 在本地过滤）：供 N 日窗口取数 + 前端日历屏蔽非交易日。
interface DatesEntry {
  dates: string[]
  expires: number
}
const datesCache = new Map<string, DatesEntry>()
const DATES_TTL = 30 * 60_000

/**
 * 最近交易日（降序）。用沪深300日线作为交易日历。
 * 旧实现从前 800 条龙虎榜明细 distinct 日期，每日几十至数百行，只能得到约 4~8 个交易日，
 * 使长窗口被静默截短。
 */
export async function fetchTradingDates(upto?: string): Promise<string[]> {
  const dates = await fetchAllTradingDates()
  return dates.filter((d) => !upto || d <= upto)
}

const fetchAllTradingDates = singleFlight(() => 'latest', loadTradingDates)

async function loadTradingDates(): Promise<string[]> {
  const key = 'latest'
  const hit = datesCache.get(key)
  if (hit && hit.expires > Date.now()) return hit.dates
  try {
    const bars = await fetchIndexKline('1.000300', 320)
    const dates = [...new Set(bars.map((b) => b.date).filter(Boolean))].sort().reverse()
    // 空日历=上游异常(龙虎榜交易日不可能为空),不缓存,下次调用重试。
    if (dates.length > 0) datesCache.set(key, { dates, expires: Date.now() + DATES_TTL })
    return dates
  } catch (err) {
    console.warn('[DragonTiger] trading-dates fetch failed:', err instanceof Error ? err.message : err)
    return []
  }
}

// ── 历史因子取数(供选股加分 + 回测，按日抓取，零展示逻辑) ────────────────

/** 某交易日龙虎榜「按个股聚合的净买入」精简行(无营业部/概念)。回测/因子用。 */
export async function fetchBillboardDay(date: string): Promise<{
  rows: Array<{ code: string; name: string; netAmt: number }>
  source: 'eastmoney' | 'exchange'
}> {
  return billboardDay(await fetchMainReport(date))
}

function billboardDay(main: MainReport) {
  const rows = dedupeLhbByCode(main.rows.filter((r) => disclosureCycleDays(r.reason) === 1)).map((s) => ({
    code: s.code,
    name: s.name,
    netAmt: s.netAmt,
  }))
  return { rows, source: main.source }
}

export async function fetchBillboardRows(date: string): Promise<Array<{ code: string; name: string; netAmt: number }>> {
  return (await fetchBillboardDay(date)).rows
}

function blankSeatNet(): SeatNet {
  return { instBuy: 0, instSell: 0, instNet: 0, hotBuy: 0, hotSell: 0, hotNet: 0, lhasaBuy: 0, lhasaSell: 0, lhasaNet: 0 }
}

function addClassifiedSeat(out: Map<string, SeatNet>, code: string, cls: SeatClass, side: 'BUY' | 'SELL', amt: number): void {
  if (cls !== 'inst' && cls !== 'hot' && cls !== 'lhasa') return
  const cur = out.get(code) ?? blankSeatNet()
  if (cls === 'inst') {
    if (side === 'BUY') cur.instBuy += amt
    else cur.instSell += amt
    cur.instNet = cur.instBuy - cur.instSell
  } else if (cls === 'hot') {
    if (side === 'BUY') cur.hotBuy += amt
    else cur.hotSell += amt
    cur.hotNet = cur.hotBuy - cur.hotSell
  } else {
    if (side === 'BUY') cur.lhasaBuy += amt
    else cur.lhasaSell += amt
    cur.lhasaNet = cur.lhasaBuy - cur.lhasaSell
  }
  out.set(code, cur)
}

function seatNetFromDay(day: MainReport): Map<string, SeatNet> {
  const out = new Map<string, SeatNet>()
  const sides: Array<{ rows: SeatAmountRow[]; side: 'BUY' | 'SELL' }> = [
    { rows: day.buySeatRows, side: 'BUY' },
    { rows: day.sellSeatRows, side: 'SELL' },
  ]
  for (const { rows, side } of sides) {
    for (const row of rows) {
      if (disclosureCycleDays(row.reason) !== 1) continue
      addClassifiedSeat(out, row.code, classifySeat(row.name), side, row.amount)
    }
  }
  return out
}

/** 某交易日各类席位(机构专用 / 游资)的按个股净买入(买-卖)。
 *  注意:不能复用展示榜(它按金额截 top3,机构/游资席位可能被截掉)——这里在截断前
 *  直接对每行席位按 classifySeat 分类(沪深股通=北向不计),按 code 汇总 机构 + 游资 两类。 */
export interface SeatNet {
  instBuy: number
  instSell: number
  instNet: number
  hotBuy: number
  hotSell: number
  hotNet: number
  lhasaBuy: number
  lhasaSell: number
  lhasaNet: number
}

/** Pure projection shared by online display/scoring and immutable, offline replay.
 * Recheck code × disclosure cycle for both sides before deriving a single zero. */
function factorDay(day: MainReport, date: string) {
  const complete = day.source === 'eastmoney' && day.tradeDate === date && !!day.observedAt && !day.archiveError &&
    coversMain(day.rows, day.buySeatRows) && coversMain(day.rows, day.sellSeatRows)
  return {
    ...billboardDay(day),
    seats: complete || day.source === 'exchange' ? seatNetFromDay(day) : new Map<string, SeatNet>(),
    complete,
    observedAt: day.observedAt,
  }
}

export function lhbFactorDayFromCapture(capture: LhbCapture) {
  return factorDay(reportFromCapture(capture), capture.tradeDate)
}

export async function fetchLhbFactorDay(date: string) {
  // 缺失旧包不触发批量联网，更不能将回填时间伪装为历史发布时间。
  const day = date === shanghaiDateStr() ? await fetchFullDay(date) : archivedDay(date)
  if (!day) throw new Error('No verified LHB capture for ' + date)
  return factorDay(day, date)
}

export async function fetchSeatNetByDate(date: string): Promise<Map<string, SeatNet>> {
  const day = await fetchFullDay(date)
  return day.observedAt || day.source === 'exchange' ? seatNetFromDay(day) : new Map()
}

/** 兼容旧接口:仅机构专用净买(内部走 fetchSeatNetByDate)。 */
export async function fetchInstitutionalNetByDate(
  date: string,
): Promise<Map<string, { instBuy: number; instSell: number; instNet: number }>> {
  const full = await fetchSeatNetByDate(date)
  const out = new Map<string, { instBuy: number; instSell: number; instNet: number }>()
  for (const [code, s] of full) out.set(code, { instBuy: s.instBuy, instSell: s.instSell, instNet: s.instNet })
  return out
}

// ── 主流程 ───────────────────────────────────────────────

const WINDOW_TOP_N = 50 // 3日/5日榜每侧展示上限（汇总仍用全量）
const __dirname = dirname(fileURLToPath(import.meta.url))
const SNAPSHOT_DIR = join(__dirname, '..', '..', 'docs', 'moneyflow')
const SNAPSHOT_RE = /^lhb-(\d{4}-\d{2}-\d{2})\.json$/

function isDragonTigerResult(v: unknown): v is DragonTigerResult {
  if (typeof v !== 'object' || v === null) return false
  const r = v as Record<string, unknown>
  return typeof r.tradeDate === 'string' && Array.isArray(r.buy) && Array.isArray(r.sell)
}

function loadDailySnapshot(date: string): DragonTigerResult | null {
  try {
    const raw = JSON.parse(readFileSync(join(SNAPSHOT_DIR, `lhb-${date}.json`), 'utf8'))
    if (!isDragonTigerResult(raw) || raw.tradeDate !== date) return null
    return {
      ...raw,
      window: 1,
      windowDates: [date],
      quality: raw.quality ?? 'legacy',
      status: raw.quality === 'verified' ? raw.status : 'provisional',
      fromSnapshot: true,
    }
  } catch {
    return null
  }
}

function loadLatestDailySnapshot(): DragonTigerResult | null {
  try {
    let latest = ''
    for (const filename of readdirSync(SNAPSHOT_DIR)) {
      const m = SNAPSHOT_RE.exec(filename)
      if (m && m[1] > latest) latest = m[1]
    }
    return latest ? loadDailySnapshot(latest) : null
  } catch {
    return null
  }
}

function writeDailySnapshot(result: DragonTigerResult): void {
  if (result.window !== 1 || result.buy.length + result.sell.length === 0) return
  try {
    mkdirSync(SNAPSHOT_DIR, { recursive: true })
    const previous = loadDailySnapshot(result.tradeDate)
    if (previous && result.tradeDate < shanghaiDateStr()) return
    // 已归档的东财快照不被备胎覆盖。备胎只在没有主源快照时落盘，下次请求仍会先重试东财。
    if (previous && previous.source !== 'exchange' && result.source === 'exchange') return
    const fingerprint = (r: DragonTigerResult) =>
      [...r.buy, ...r.sell]
        .map((x) => `${x.code}:${Math.round(x.buyAmt)}:${Math.round(x.sellAmt)}`)
        .sort()
        .join('|')
    if (
      result.source !== 'exchange' &&
      (result.tradeDate < shanghaiDateStr() || (previous && fingerprint(previous) === fingerprint(result)))
    ) {
      result.status = 'complete'
    }
    const clean = { ...result, fromSnapshot: undefined }
    writeFileSync(join(SNAPSHOT_DIR, `lhb-${result.tradeDate}.json`), JSON.stringify(clean, null, 2))
  } catch (err) {
    console.warn('[DragonTiger] snapshot write failed:', err instanceof Error ? err.message : err)
  }
}

/** 只复用对应交易日的展示标签；不从展示快照推断金额或完整席位。 */
function snapshotConcepts(dates: string[]): Map<string, string[]> {
  const tags = new Map<string, string[]>()
  for (const date of dates) {
    const saved = loadDailySnapshot(date)
    if (!saved || saved.tradeDate !== date || saved.source === 'exchange') continue
    for (const row of [...saved.buy, ...saved.sell]) {
      if (!row?.code || tags.has(row.code) || !Array.isArray(row.concepts)) continue
      const names = row.concepts.filter((name) => typeof name === 'string' && name.length > 0)
      if (names.length) tags.set(row.code, names.slice(0, MAX_CONCEPTS))
    }
  }
  return tags
}

/** 日榜先为绝对净额大的股票补标签；不让一批逐股请求拖垮整张榜。
 *  到期后即使请求还在队列也先返回已有标签；后续 worker 不再发起新请求。
 *  只将非空结果写进短期标签缓存。标签不参与金额、席位、因子与归档判定。 */
async function attachConcepts(stocks: LhbCore[], tradeDate: string, allowLive: boolean) {
  const saved = snapshotConcepts([tradeDate])
  const labels = (code: string) => saved.get(code) ?? (allowLive ? cachedConcepts(code) : [])
  const targets = stocks
    .filter((s) => allowLive && !labels(s.code).length)
    .sort((a, b) => Math.abs(b.netAmt) - Math.abs(a.netAmt))
    .slice(0, CONCEPT_MAX_MISSES)
  if (targets.length) {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const expired = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        controller.abort()
        resolve()
      }, CONCEPT_BUDGET_MS)
    })
    try {
      const work = mapLimit(targets, CONCEPT_CONCURRENCY, async ({ code }) => {
        if (controller.signal.aborted || cachedConcepts(code).length) return
        const concepts = await fetchConcepts(code, controller.signal)
        if (!controller.signal.aborted && concepts.length) {
          conceptCache.set(code, { concepts, expires: Date.now() + CONCEPT_TTL })
        }
      })
      await Promise.race([work, expired])
    } finally {
      clearTimeout(timer)
    }
  }
  return stocks.map((s) => ({ ...s, concepts: labels(s.code) }))
}

function writeSseRaw(date: string, raw: string): void {
  if (!raw || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return
  try {
    mkdirSync(SNAPSHOT_DIR, { recursive: true })
    writeFileSync(join(SNAPSHOT_DIR, `lhb-sse-${date}.txt`), raw)
  } catch (err) {
    console.warn('[DragonTiger] SSE raw write failed:', err instanceof Error ? err.message : err)
  }
}

/** 当日榜（window=1）：含主要买/卖营业部 + 概念。东财成功时席位和概念仍走原请求。 */
async function buildSingleDay(date?: string): Promise<DragonTigerResult> {
  // 新原始归档优先；旧展示快照可以回看，但不提供可回测因子。
  const archived = date ? archivedDay(date) : null
  if (!archived && date && date < shanghaiDateStr()) {
    const saved = loadDailySnapshot(date)
    if (saved && saved.source !== 'exchange') return withSingleDayResonance(saved)
  }
  const main = archived ?? await fetchFullDay(date)
  const tradeDate = main.tradeDate
  const aggregated = dedupeLhbByCode(main.rows)
  // 主源合法空榜不需要再取两侧席位；交易所空榜仍由原有分支处理。
  if (main.source === 'eastmoney' && !aggregated.length) return emptyResult(tradeDate)

  const buySeats = groupSeatsByCode(displaySeats(main, 'BUY'))
  const sellSeats = groupSeatsByCode(displaySeats(main, 'SELL'))
  const withConcepts = main.source === 'exchange'
    ? aggregated.map((s) => ({ ...s, concepts: [] as string[] }))
    : await attachConcepts(aggregated, tradeDate, !date || tradeDate === shanghaiDateStr())

  const stocks: LhbStock[] = withConcepts.map((s) => ({
    ...s,
    days: 1,
    buySeats: buySeats.get(s.code) ?? [],
    sellSeats: sellSeats.get(s.code) ?? [],
  }))

  const result = assemble(tradeDate, [tradeDate], 1, stocks, stocks)
  result.resonance = singleDayResonance(stocks, main)
  if (main.archiveError) result.archiveError = true
  result.quality = main.observedAt && !main.archiveError ? 'verified' : 'partial'
  if (main.observedAt) result.observedAt = result.lastUpdated = main.observedAt
  if (result.quality === 'partial') result.status = 'provisional'
  if (main.fromArchive) {
    result.fromSnapshot = true
    return result
  }
  if (main.source === 'exchange') {
    result.source = 'exchange'
    result.status = 'provisional'
    writeSseRaw(tradeDate, main.sseRaw)
  }
  if (!main.archiveError && (main.observedAt || main.source === 'exchange')) writeDailySnapshot(result)
  return result
}

/** N 日窗口榜（window=3/5）：累计净额 + 上榜天数 + 概念 + 营业部（窗口累计）。 */
async function buildWindow(date: string | undefined, window: number): Promise<DragonTigerResult> {
  const latest = date ? undefined : await fetchFullDay()
  const anchor = date ?? latest?.tradeDate ?? shanghaiDateStr()
  const dates = (await fetchTradingDates(anchor)).slice(0, window)
  if (dates.length === 0) return { ...emptyResult(anchor), window: window as 3 | 5, quality: 'partial' }

  const perDay = await Promise.all(dates.map((d) => latest?.tradeDate === d ? latest : fetchFullDay(d)))
  const aggregated = aggregateWindow(perDay.map((p) => ({ date: p.tradeDate, rows: dedupeLhbByCode(p.rows) })))

  // 汇总用全量；展示每侧截 top N（5 日 unique 可能数百只）。
  const buyAll = aggregated.filter((s) => s.netAmt > 0)
  const sellAll = aggregated.filter((s) => s.netAmt < 0).sort((a, b) => a.netAmt - b.netAmt)
  const display = [...buyAll.slice(0, WINDOW_TOP_N), ...sellAll.slice(0, WINDOW_TOP_N)]
  const displayCodes = new Set(display.map((s) => s.code))

  // 营业部窗口累计:东财日走原明细；备胎日用交易所席位，不再打已经失败的东财。
  const buyRowsDays = perDay.map((day) => displaySeats(day, 'BUY'))
  const sellRowsDays = perDay.map((day) => displaySeats(day, 'SELL'))
  // 3/5 日切换不再触发多达 100 个逐股请求。日榜快照只用于可选展示标签，
  // 不能用其 top3 席位和非零净额行代替原始数据；仅复用窗口内、同日的东财标签。
  const tags = snapshotConcepts(perDay.filter((day) => day.source === 'eastmoney').map((day) => day.tradeDate))
  const useCache = !date && perDay.some((day) => day.source === 'eastmoney')
  const withConcepts = display.map((s) => ({
    ...s,
    concepts: tags.get(s.code) ?? (useCache ? cachedConcepts(s.code) : []),
  }))
  const buySeatMap = groupSeatsByCode(buyRowsDays.flat().filter((r) => displayCodes.has(r.code)))
  const sellSeatMap = groupSeatsByCode(sellRowsDays.flat().filter((r) => displayCodes.has(r.code)))

  const stocks: LhbStock[] = withConcepts.map((s) => ({
    ...s,
    buySeats: buySeatMap.get(s.code) ?? [],
    sellSeats: sellSeatMap.get(s.code) ?? [],
  }))
  const result = assemble(dates[0], dates, window as 3 | 5, stocks, aggregated)
  result.resonance = windowResonance(aggregated, perDay, tags, useCache)
  if (perDay.some((day) => day.archiveError)) result.archiveError = true
  result.quality = !result.archiveError && perDay.length === window && (!latest || latest.tradeDate === dates[0]) &&
    perDay.every((day) => day.observedAt) ? 'verified' : 'partial'
  if (result.quality === 'partial') result.status = 'provisional'
  if (perDay.every((day) => day.fromArchive)) result.fromSnapshot = true
  if (perDay.some((day) => day.source === 'exchange')) {
    result.source = 'exchange'
    result.status = 'provisional'
  }
  return result
}

/** 把个股拆 买/卖 两列、算汇总与概念 chips。`summaryFrom` 用全量聚合（不受展示截断影响）。 */
function assemble(
  tradeDate: string,
  windowDates: string[],
  window: 1 | 3 | 5,
  display: LhbStock[],
  summaryFrom: Pick<LhbStock, 'netAmt'>[],
): DragonTigerResult {
  const buy = display.filter((s) => s.netAmt > 0).sort((a, b) => b.netAmt - a.netAmt)
  const sell = display.filter((s) => s.netAmt < 0).sort((a, b) => a.netAmt - b.netAmt)
  return {
    tradeDate,
    window,
    windowDates,
    buy,
    sell,
    summary: computeSummary(summaryFrom),
    concepts: tallyConcepts(display),
    lastUpdated: new Date().toISOString(),
    status: tradeDate < shanghaiDateStr() ? 'complete' : 'provisional',
  }
}

function emptyResult(tradeDate: string): DragonTigerResult {
  return {
    tradeDate,
    window: 1,
    windowDates: [],
    buy: [],
    sell: [],
    resonance: [],
    summary: { inflowCount: 0, outflowCount: 0, totalInflow: 0, totalOutflow: 0 },
    concepts: [],
    lastUpdated: new Date().toISOString(),
    status: 'provisional',
  }
}

/** 当日榜机游共振：用截 top3 之前的全量席位，在全部上榜个股里筛选。失败只让该列为空。 */
function singleDayResonance(stocks: LhbStock[], day: MainReport): ResonanceStock[] {
  try {
    return resonanceFromSeatDays(stocks, [{ buy: day.buySeatRows, sell: day.sellSeatRows }])
  } catch (err) {
    console.warn('[DragonTiger] resonance failed:', err instanceof Error ? err.message : err)
    return []
  }
}

/** 旧展示快照没有机游共振列时，读取时按全量席位补算，不改写快照文件，也不把补算写成新归档。 */
async function withSingleDayResonance(saved: DragonTigerResult): Promise<DragonTigerResult> {
  if (Array.isArray(saved.resonance)) return saved
  try {
    const archived = archivedDay(saved.tradeDate)
    const pool = [...saved.buy, ...saved.sell]
    if (archived) {
      return { ...saved, resonance: singleDayResonance(pool, archived) }
    }
    const [buy, sell] = await Promise.all([
      fetchSeatRows(saved.tradeDate, 'BUY'),
      fetchSeatRows(saved.tradeDate, 'SELL'),
    ])
    return {
      ...saved,
      resonance: resonanceFromSeatDays(pool, [{ buy: buy.rows, sell: sell.rows }]),
    }
  } catch (err) {
    console.warn('[DragonTiger] snapshot resonance failed:', err instanceof Error ? err.message : err)
    return { ...saved, resonance: [] }
  }
}

/** 3日/5日榜机游共振：窗口内各日全量席位逐日去重后累加；候选为窗口内全部上榜个股（不受每侧 top N 截断）。 */
function windowResonance(
  aggregated: LhbWithDays[],
  perDay: MainReport[],
  tags: Map<string, string[]>,
  useCache: boolean,
): ResonanceStock[] {
  try {
    const picked = resonanceFromSeatDays(
      aggregated,
      perDay.map((day) => ({ buy: day.buySeatRows, sell: day.sellSeatRows })),
    )
    if (picked.length === 0) return []
    const codes = new Set(picked.map((s) => s.code))
    const buySeatMap = groupSeatsByCode(perDay.flatMap((day) => displaySeats(day, 'BUY')).filter((r) => codes.has(r.code)))
    const sellSeatMap = groupSeatsByCode(perDay.flatMap((day) => displaySeats(day, 'SELL')).filter((r) => codes.has(r.code)))
    return picked.map((s) => ({
      ...s,
      concepts: tags.get(s.code) ?? (useCache ? cachedConcepts(s.code) : []),
      buySeats: buySeatMap.get(s.code) ?? [],
      sellSeats: sellSeatMap.get(s.code) ?? [],
    }))
  } catch (err) {
    console.warn('[DragonTiger] window resonance failed:', err instanceof Error ? err.message : err)
    return []
  }
}

function buildDragonTiger(date: string | undefined, window: number): Promise<DragonTigerResult> {
  return window > 1 ? buildWindow(date, window) : buildSingleDay(date)
}

/** 上海时区当天 YYYY-MM-DD（UTC+8 固定偏移）。 */
function shanghaiDateStr(): string {
  const sh = new Date(Date.now() + 8 * 3600_000)
  return sh.toISOString().slice(0, 10)
}

// ── 按交易日缓存 ─────────────────────────────────────────
// 'latest'（缺省日期）短缓存（榜单当日仍可能滚动/补录）；显式历史日期不可变，长缓存。

interface CacheEntry {
  data: DragonTigerResult
  expires: number
}
const cache = new Map<string, CacheEntry>()
const LATEST_TTL = 5 * 60_000
const HISTORICAL_TTL = 24 * 3600_000

/** GET /api/moneyflow?date=&window= —— 按 日期×窗口 缓存读取。 */
export function fetchDragonTiger(date?: string, window = 1): Promise<DragonTigerResult> {
  return loadBoard(date, window === 3 || window === 5 ? window : 1)
}

const loadBoard = singleFlight((date: string | undefined, win: number) => (date ?? 'latest') + ':' + win, loadBoardOnce)

async function loadBoardOnce(date: string | undefined, win: number): Promise<DragonTigerResult> {
  const key = (date ?? 'latest') + ':' + win
  const hit = cache.get(key)
  if (hit && hit.expires > Date.now()) return hit.data
  let data: DragonTigerResult
  try {
    data = await buildDragonTiger(date, win)
  } catch (err) {
    const fallback = win === 1 ? (date ? loadDailySnapshot(date) : loadLatestDailySnapshot()) : null
    if (!fallback) throw err
    data = await withSingleDayResonance(fallback)
  }
  // 当日（缺省或解析出的交易日==今日）短缓存，历史长缓存。
  // 空榜不缓存:buildWindow 在交易日历取数失败时返回 emptyResult,若按历史
  // 长缓存(24h)存下,这个日期×窗口的榜单会整天空白;交易日真实榜单不会为空。
  if (data.buy.length + data.sell.length > 0) {
    // 备胎结果短缓存，东财恢复后下一次刷新就能回到主源。
    const ttl = data.quality === 'partial' ? 30_000 :
      data.source === 'exchange' || !date || data.tradeDate === shanghaiDateStr() ? LATEST_TTL : HISTORICAL_TTL
    cache.set(key, { data, expires: Date.now() + ttl })
  }
  return data
}

/** 手动刷新和盘后轮询只重取榜单；不击穿独立 TTL 的标签、交易日历和交易所备源。 */
export function refreshMoneyFlowBoard(): void {
  const today = shanghaiDateStr()
  for (const [key, entry] of cache) {
    if (key.startsWith('latest:') || entry.data.tradeDate >= today ||
        entry.data.quality !== 'verified' || entry.expires <= Date.now()) cache.delete(key)
  }
  recentDays.delete('latest')
  recentDays.delete(shanghaiDateStr())
}

export function clearMoneyFlowCache(): void {
  refreshMoneyFlowBoard()
  cache.clear()
  recentDays.clear()
  conceptCache.clear()
  datesCache.clear()
  clearExchangeLhbCache()
}

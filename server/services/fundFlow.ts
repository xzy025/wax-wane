// 主力净流入 / 成交量排名(实盘 live)。来源:东财资金流 clist(fid=f62 主力净流入排名)+ ulist 批量取个股。
// ⚠ 主力净流入(f62)东财不给免费历史 → 本因子**无法回测**(数据墙,同连板VWAP/连板分歧),仅作实盘展示/加成。
//   图里「净买入=主动性买入(买1/买2 档主动成交)」= f62 主力净流入;「净流入排名∩成交量排名 top200」= 资金共振。
//   主力净流入「值」按候选代码用 ulist 批量取(每只都有);「净流入排名/资金共振」取 f62 榜 top200;
//   成交量(成交额)排名由选股 prefilter 全市场 f6 免费算(见 screener.ts),不在本模块。
//   env 门控:FUNDRES_FUNDFLOW=0 关闭主力净流入取数(成交量排名不受影响,仍展示)。
import { EM_HEADERS } from '../lib/emHeaders'
import { emFetch } from '../lib/emFetch'
import { createLastGood, type LastGoodSlot } from '../lib/lastGood'
import { liveQuoteHosts } from '../market-data/liveSourcePolicy'
import { CLIST_FS } from '../config/market'
import { toSecids } from './emQuotes'

// 资金流是东财独有字段。盘中 liveQuoteHosts 会去掉 push2delay（约 15 分钟延迟）；收盘后仍可作镜像。fid=f62/ulist 须带 ut token。
const FF_HOSTS = ['push2delay.eastmoney.com', 'push2.eastmoney.com', '82.push2.eastmoney.com']
const FF_UT = 'b2884a393a59ad64002292a3e90d46a5'
const FF_PZ = 100 // EM 每页上限
const ULIST_CHUNK = 100 // ulist 单次 secids 上限(保守)

/** 资金流信息(实盘加成,无回测背书)。netInflow 单位:元。 */
export interface FundFlowInfo {
  netInflow?: number // 主力净流入额(f62,元;买1/买2 档主动成交净额) —— ulist 取;门控关/失败时缺
  netInflowPct?: number // 主力净流入占比(f184,%)
  turnoverRank?: number // 成交量(成交额)排名 —— 由 screener prefilter 全市场算后写入
  inflowRank?: number // 主力净流入排名(仅 top-N 内,否则缺)
  resonance: boolean // 净流入∩成交量 双 top200(图里「资金共振」)
}

const finite = (v: unknown): number | undefined => {
  const n = typeof v === 'string' ? parseFloat(v) : (v as number)
  return Number.isFinite(n) ? n : undefined
}
const num = (v: unknown): number => finite(v) ?? 0

/** env 门控:默认开;FUNDRES_FUNDFLOW=0 关闭(主力净流入为未回测的实盘探索因子)。 */
export function isFundFlowEnabled(): boolean {
  return process.env.FUNDRES_FUNDFLOW !== '0'
}

/** 取一页资金流排名(按 fid 降序)。镜像轮换 + 重试一次。fields 默认净流入排名用的三字段,
 *  成交额排名(fetchTurnoverRankTop)传更全的字段以一次取够展示用的名称/现价/涨幅。 */
async function fetchRankPage(
  fid: string,
  pn: number,
  attempt = 0,
  fields = 'f12,f62,f184',
): Promise<Record<string, unknown>[]> {
  const hosts = liveQuoteHosts(FF_HOSTS)
  for (let i = 0; i < hosts.length; i++) {
    const host = hosts[(pn + i) % hosts.length]
    const url =
      `https://${host}/api/qt/clist/get?pn=${pn}&pz=${FF_PZ}&po=1&np=1&fltt=2&invt=2&ut=${FF_UT}&fid=${fid}` +
      `&fs=${encodeURIComponent(CLIST_FS)}&fields=${fields}`
    try {
      const res = await emFetch(url, { headers: EM_HEADERS, timeoutMs: 8000 })
      if (!res.ok) throw new Error(`fundflow HTTP ${res.status}`)
      const json = (await res.json()) as any
      const rows = (json?.data?.diff ?? []) as Record<string, unknown>[]
      // 东财风控偶尔返回只有代码/名称、排序字段全缺的“软成功”。这种响应不能
      // 按数组位置伪造成排名，继续换镜像；截图中的全0榜即源于旧逻辑吞掉缺失值。
      if (rows.length > 0 && !rows.some((row) => finite(row[fid]) != null)) {
        throw new Error(`fundflow 缺失排序字段 ${fid}`)
      }
      return rows
    } catch {
      /* 试下一个镜像 */
    }
  }
  if (attempt < 1) {
    await new Promise((r) => setTimeout(r, 600))
    return fetchRankPage(fid, pn, attempt + 1, fields)
  }
  throw new Error('fundflow 全部镜像均失败')
}

// 主力净流入排名 top-N 按 topN 短缓存(盘中滚动,5 分钟)。
interface RankEntry {
  data: Map<string, number>
  expires: number
}
const rankCache = new Map<string, RankEntry>()
const TTL = 5 * 60_000

/** 主力净流入排名 top-N:code → 排名(1-based)。供资金共振判定 + 净流入排名展示。门控关 → 空 Map。失败时沿用上次成功，没有上次成功则抛出。 */
export async function fetchInflowRankTop(topN = 200): Promise<Map<string, number>> {
  if (!isFundFlowEnabled()) return new Map()
  const key = String(topN)
  const hit = rankCache.get(key)
  if (hit && hit.expires > Date.now()) return hit.data
  const out = new Map<string, number>()
  try {
    const pages = Math.ceil(topN / FF_PZ)
    for (let pn = 1; pn <= pages; pn++) {
      const rows = await fetchRankPage('f62', pn)
      if (rows.length === 0) break
      for (const row of rows) {
        const code = String(row.f12 ?? '')
        const inflow = finite(row.f62)
        if (!code || inflow == null || inflow <= 0) continue
        out.set(code, out.size + 1)
        if (out.size >= topN) break
      }
      if (out.size >= topN) break
      if (pn < pages) await new Promise((r) => setTimeout(r, 120))
    }
    if (out.size > 0) inflowGood.save(out)
    rankCache.set(key, { data: out, expires: Date.now() + TTL })
    return out
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    const kept = inflowGood.unavailable(reason)
    if (kept) {
      console.warn(`[FundFlow] 主力净流入排名失败，沿用 ${kept.dataTime} 的成功结果:`, reason)
      return kept.data
    }
    console.warn('[FundFlow] 主力净流入排名取数失败:', reason)
    throw err instanceof Error ? err : new Error(reason)
  }
}

/** 按候选代码批量取主力净流入「值」(f62/f184)。ulist 一次多只,分块。失败/门控关 → 空 Map。 */
export interface StockFundFlow {
  netInflow: number
  netInflowPct: number
  name?: string
  price?: number
  changePct?: number
  amount?: number
  marketCap?: number
  superLargeNet?: number
  largeNet?: number
  mediumNet?: number
  smallNet?: number
}

export async function fetchFundFlowForCodes(codes: string[]): Promise<Map<string, StockFundFlow>> {
  const out = new Map<string, StockFundFlow>()
  if (!isFundFlowEnabled() || codes.length === 0) return out
  const secidByCode = new Map<string, string>()
  for (const c of codes) {
    const sid = toSecids(c)[0]
    if (sid) secidByCode.set(c, sid)
  }
  const secids = [...secidByCode.values()]
  for (let i = 0; i < secids.length; i += ULIST_CHUNK) {
    const chunk = secids.slice(i, i + ULIST_CHUNK)
    let ok = false
    const hosts = liveQuoteHosts(FF_HOSTS)
    for (let h = 0; h < hosts.length && !ok; h++) {
      const url =
        `https://${hosts[h]}/api/qt/ulist.np/get?secids=${chunk.join(',')}` +
        `&fields=f12,f14,f2,f3,f6,f20,f62,f184,f66,f72,f78,f84&fltt=2&invt=2&ut=${FF_UT}`
      try {
        const res = await emFetch(url, { headers: EM_HEADERS, timeoutMs: 8000 })
        if (!res.ok) throw new Error(`ulist HTTP ${res.status}`)
        const json = (await res.json()) as any
        const diff = (json?.data?.diff ?? []) as Record<string, unknown>[]
        for (const d of diff) {
          const code = String(d.f12 ?? '')
          const netInflow = finite(d.f62)
          const netInflowPct = finite(d.f184)
          if (!code || netInflow == null || netInflowPct == null) continue
          out.set(code, {
            netInflow,
            netInflowPct,
            name: String(d.f14 ?? ''),
            price: finite(d.f2),
            changePct: finite(d.f3),
            amount: finite(d.f6),
            marketCap: finite(d.f20),
            superLargeNet: finite(d.f66),
            largeNet: finite(d.f72),
            mediumNet: finite(d.f78),
            smallNet: finite(d.f84),
          })
        }
        ok = true
      } catch {
        /* 试下一个镜像 */
      }
    }
    if (!ok) console.warn('[FundFlow] ulist 分块取数失败(忽略该块)')
  }
  return out
}

export interface TurnoverRankEntry {
  rank: number // 成交额排名,1-based
  name: string
  price: number
  changePct: number
  amount: number // 成交额(元,f6)
  marketCap: number // 总市值(元,f20)
  netInflow: number // 主力净流入额(元,f62)
  netInflowPct: number // 主力净流入占比(%,f184)
  superLargeNet?: number
  largeNet?: number
  mediumNet?: number
  smallNet?: number
}

const turnoverCache = new Map<string, { data: Map<string, TurnoverRankEntry>; expires: number }>()

/** 成交额排名 top-N(含名称/现价/涨幅/主力净流入),一次 clist 调用(fid=f6 降序,多字段)取完,
 *  免走 prefilter 全市场翻页。资金共振榜专用;不影响 fetchInflowRankTop/enrichFundFlow。 */
export async function fetchTurnoverRankTop(topN = 200): Promise<Map<string, TurnoverRankEntry>> {
  const key = String(topN)
  const hit = turnoverCache.get(key)
  if (hit && hit.expires > Date.now()) return hit.data
  const out = new Map<string, TurnoverRankEntry>()
  try {
    const pages = Math.ceil(topN / FF_PZ)
    for (let pn = 1; pn <= pages; pn++) {
      const rows = await fetchRankPage('f6', pn, 0, 'f12,f14,f2,f3,f6,f20,f62,f184,f66,f72,f78,f84')
      if (rows.length === 0) break
      for (const row of rows) {
        const code = String(row.f12 ?? '')
        const price = finite(row.f2)
        const amount = finite(row.f6)
        const marketCap = finite(row.f20)
        const netInflow = finite(row.f62)
        const netInflowPct = finite(row.f184)
        if (!code || price == null || price <= 0 || amount == null || amount <= 0 || marketCap == null || marketCap <= 0 || netInflow == null || netInflowPct == null) continue
        out.set(code, {
          rank: out.size + 1,
          name: String(row.f14 ?? ''),
          price,
          changePct: num(row.f3),
          amount,
          marketCap,
          netInflow,
          netInflowPct,
          superLargeNet: finite(row.f66),
          largeNet: finite(row.f72),
          mediumNet: finite(row.f78),
          smallNet: finite(row.f84),
        })
        if (out.size >= topN) break
      }
      if (out.size >= topN) break
      if (pn < pages) await new Promise((r) => setTimeout(r, 120))
    }
    if (out.size > 0) turnoverGood.save(out)
    turnoverCache.set(key, { data: out, expires: Date.now() + TTL })
    return out
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    const kept = turnoverGood.unavailable(reason)
    if (kept) {
      console.warn(`[FundFlow] 成交额排名失败，沿用 ${kept.dataTime} 的成功结果:`, reason)
      return kept.data
    }
    console.warn('[FundFlow] 成交额排名取数失败:', reason)
    throw err instanceof Error ? err : new Error(reason)
  }
}

export type FundBoardCategory = 'industry' | 'concept'
export interface BoardFundFlowEntry {
  code: string
  name: string
  category: FundBoardCategory
  netInflow: number
  netInflowPct: number
  superLargeNet?: number
  largeNet?: number
  mediumNet?: number
  smallNet?: number
}

const boardRankCache = new Map<string, { data: BoardFundFlowEntry[]; expires: number }>()

/** 当日板块资金全截面。返回全体有效板块，调用方在完整截面上算百分位后再取Top。 */
export async function fetchBoardFundFlow(category: FundBoardCategory): Promise<BoardFundFlowEntry[]> {
  if (!isFundFlowEnabled()) return []
  const hit = boardRankCache.get(category)
  if (hit && hit.expires > Date.now()) return hit.data
  const fs = category === 'industry' ? 'm:90+t:2' : 'm:90+t:3'
  const out: BoardFundFlowEntry[] = []
  const hosts = liveQuoteHosts(FF_HOSTS)
  let failed = false
  for (let pn = 1; pn <= 6; pn++) {
    let page: Record<string, unknown>[] = []
    let responded = false
    for (let h = 0; h < hosts.length; h++) {
      const url = `https://${hosts[h]}/api/qt/clist/get?pn=${pn}&pz=${FF_PZ}&po=1&np=1&fltt=2&invt=2&ut=${FF_UT}&fid=f62&fs=${encodeURIComponent(fs)}&fields=f12,f14,f62,f184,f66,f72,f78,f84`
      try {
        const res = await emFetch(url, { headers: EM_HEADERS, timeoutMs: 8000 })
        if (!res.ok) continue
        responded = true
        const json = (await res.json()) as any
        const rows = (json?.data?.diff ?? []) as Record<string, unknown>[]
        if (rows.length && rows.some((r) => finite(r.f62) != null && finite(r.f184) != null)) {
          page = rows
          break
        }
        if (rows.length === 0) break
      } catch { /* 换镜像 */ }
    }
    if (!responded) {
      failed = true
      break
    }
    if (!page.length) break
    for (const row of page) {
      const code = String(row.f12 ?? '')
      const name = String(row.f14 ?? '')
      const netInflow = finite(row.f62)
      const netInflowPct = finite(row.f184)
      if (!code || !name || netInflow == null || netInflowPct == null) continue
      out.push({ code, name, category, netInflow, netInflowPct, superLargeNet: finite(row.f66), largeNet: finite(row.f72), mediumNet: finite(row.f78), smallNet: finite(row.f84) })
    }
    if (page.length < FF_PZ) break
  }
  if (!failed && out.length) {
    boardFundGood[category].save(out)
    boardRankCache.set(category, { data: out, expires: Date.now() + TTL })
    return out
  }
  const reason = `[FundFlow] ${category} 板块资金取数失败`
  const kept = boardFundGood[category].unavailable(reason)
  if (kept) {
    console.warn(`${reason}，沿用 ${kept.dataTime} 的成功结果`)
    return kept.data
  }
  throw new Error(reason)
}

// 板块级主力净流入(节奏表「资金回流」注记用),5 分钟缓存(整表一份,key 固定)。
const boardInflowCache = { data: new Map<string, number>(), expires: 0 }

/** 板块主力净流入(f62,元):ulist secids=90.BKxxxx 分块批量。失败/门控关 → 空 Map。
 *  同 f62 个股口径:东财无免费历史 → 仅实时注记,不可回测(数据墙,见文件头注释)。 */
export async function fetchBoardInflow(bkCodes: string[]): Promise<Map<string, number>> {
  if (!isFundFlowEnabled() || bkCodes.length === 0) return new Map()
  if (boardInflowCache.expires > Date.now()) return boardInflowCache.data
  const out = new Map<string, number>()
  const secids = bkCodes.map((c) => `90.${c}`)
  const hosts = liveQuoteHosts(FF_HOSTS)
  let failed = false
  for (let i = 0; i < secids.length; i += ULIST_CHUNK) {
    const chunk = secids.slice(i, i + ULIST_CHUNK)
    let ok = false
    for (let h = 0; h < hosts.length && !ok; h++) {
      const url =
        `https://${hosts[h]}/api/qt/ulist.np/get?secids=${chunk.join(',')}` +
        `&fields=f12,f62&fltt=2&invt=2&ut=${FF_UT}`
      try {
        const res = await emFetch(url, { headers: EM_HEADERS, timeoutMs: 8000 })
        if (!res.ok) throw new Error(`ulist HTTP ${res.status}`)
        const json = (await res.json()) as any
        const diff = (json?.data?.diff ?? []) as Record<string, unknown>[]
        let wrote = false
        for (const d of diff) {
          const code = String(d.f12 ?? '')
          const inflow = finite(d.f62)
          // 缺失的排序字段不能写成 0，否则失败会变成一张全 0 榜。
          if (!code || inflow == null) continue
          out.set(code, inflow)
          wrote = true
        }
        if (wrote) ok = true
      } catch {
        /* 试下一个镜像 */
      }
    }
    if (!ok) {
      failed = true
      console.warn('[FundFlow] 板块净流入分块取数失败')
    }
  }
  if (!failed && out.size > 0) {
    boardInflowGood.save(out)
    boardInflowCache.data = out
    boardInflowCache.expires = Date.now() + TTL
    return out
  }
  const kept = boardInflowGood.unavailable('板块净流入取数失败')
  if (kept) {
    console.warn(`[FundFlow] 板块净流入失败，沿用 ${kept.dataTime} 的成功结果`)
    return kept.data
  }
  return out
}

const inflowGood = createLastGood<Map<string, number>>()
const turnoverGood = createLastGood<Map<string, TurnoverRankEntry>>()
const boardFundGood = {
  industry: createLastGood<BoardFundFlowEntry[]>(),
  concept: createLastGood<BoardFundFlowEntry[]>(),
}
const boardInflowGood = createLastGood<Map<string, number>>()

export interface FundFlowAvailability {
  dataTime: string | null
  sourceStatus: 'live' | 'unavailable' | 'none'
  reason?: string
}

function availabilityOf<T>(slot: LastGoodSlot<T>): FundFlowAvailability {
  const current = slot.current()
  if (!current) return { dataTime: null, sourceStatus: 'none' }
  return { dataTime: current.dataTime, sourceStatus: current.sourceStatus, reason: current.reason }
}

/** 资金流上次成功的时间和来源状态。失败时榜单沿用上次结果，而不是变成空榜或全 0。 */
export function fundFlowAvailability(): {
  inflowRank: FundFlowAvailability
  turnoverRank: FundFlowAvailability
  industryFund: FundFlowAvailability
  conceptFund: FundFlowAvailability
  boardInflow: FundFlowAvailability
} {
  return {
    inflowRank: availabilityOf(inflowGood),
    turnoverRank: availabilityOf(turnoverGood),
    industryFund: availabilityOf(boardFundGood.industry),
    conceptFund: availabilityOf(boardFundGood.concept),
    boardInflow: availabilityOf(boardInflowGood),
  }
}

export function clearFundFlowCache(): void {
  rankCache.clear()
  turnoverCache.clear()
  boardRankCache.clear()
  boardInflowCache.data = new Map()
  boardInflowCache.expires = 0
  inflowGood.clear()
  turnoverGood.clear()
  boardFundGood.industry.clear()
  boardFundGood.concept.clear()
  boardInflowGood.clear()
}

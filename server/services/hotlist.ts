// Hot Stock Rankings
// Sources: 东方财富 + 同花顺 + 龙虎榜 + 淘股吧

import { todayShanghai } from '../lib/time'
import { EM_HEADERS } from '../lib/emHeaders'
import { emFetch } from '../lib/emFetch'
import { withDeadline } from '../lib/deadline'
import { createMarketCache, sessionTtl } from '../lib/cache'
import { createComponentQuality, type DataComponentQuality } from '../market-data/dataQuality'
import { staleSourceQuality } from '../lib/lastGood'
import { fetchThsWebHotList } from '../market-data/providers/ths/web'
import { fetchTencentQuotesByCodes } from '../market-data/tencentQuote'
import { fetchDragonTiger as fetchCanonicalDragonTiger } from './moneyflow'
import { recordProviderPayloadError } from '../market-data/collection/outboundHttpMeter'
import { getMarketCenterMode } from '../market-data/collection/mode'
import { readLatestHotList } from '../market-data/collection/reader'
import { gateHotListForConsumers } from '../market-data/collection/strategyGate'
import { shadowPublishDataset } from '../market-data/collection/publisher'

export interface HotStock {
  rank: number
  code: string
  name: string
  changePct: number | null
  tags: string[]
  popularityTag?: string
}

export interface DragonTigerStock {
  code: string
  name: string
  changePct: number
  reason: string
  buyAmt: number
  sellAmt: number
  netAmt: number
  explain: string
}

export interface HotListData {
  eastmoney: HotStock[]
  ths: HotStock[]
  dragonTiger: DragonTigerStock[]
  sourceStatus: {
    eastmoney: DataComponentQuality
    ths: DataComponentQuality
    dragonTiger: DataComponentQuality
  }
}

const hotListCache = createMarketCache<HotListData>({
  splitAtClose: true,
  name: 'HotList',
  ttl: sessionTtl(60_000, 30 * 60_000),
  fetcher: fetchHotListFresh,
  onStale: (value, err) => {
    const reason = err instanceof Error ? err.message : String(err)
    return {
      ...value,
      sourceStatus: {
        eastmoney: staleSourceQuality('eastmoney', 'eastmoney', value.sourceStatus.eastmoney, reason),
        ths: staleSourceQuality('ths', value.sourceStatus.ths.source, value.sourceStatus.ths, reason),
        dragonTiger: staleSourceQuality('dragonTiger', 'dragon-tiger', value.sourceStatus.dragonTiger, reason),
      },
    }
  },
})

export function clearHotListCache() {
  hotListCache.expire()
}

// ── 东方财富 热搜榜 ─────────────────────────────────────

export interface HotNameQuote {
  code: string
  name: string
  changePct: number
}

/** Fill codes-only rows from a quote source. Existing names and changes stay. */
export function mergeHotNames(stocks: HotStock[], quotes: HotNameQuote[]): HotStock[] {
  const byCode = new Map(quotes.filter((quote) => quote.code).map((quote) => [quote.code, quote]))
  return stocks.map((stock) => {
    const quote = byCode.get(stock.code)
    if (!quote) return stock
    const missingName = !stock.name || stock.name === stock.code
    return {
      ...stock,
      name: missingName && quote.name ? quote.name : stock.name,
      changePct: stock.changePct == null ? quote.changePct : stock.changePct,
    }
  })
}

type HotDetails = Record<string, { f12: string; f14?: string; f3?: number; f124?: number }>

interface EastMoneyHotResult {
  stocks: HotStock[]
  detail: 'eastmoney' | 'tencent' | 'missing'
  usedTencent: boolean
}

export async function fetchEastMoneyHot(): Promise<EastMoneyHotResult> {
  const url = 'https://emappdata.eastmoney.com/stockrank/getAllCurrentList'
  let validatingRanking = false
  try {
    const res = await emFetch(url, {
      method: 'POST',
      headers: { ...EM_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({ appId: 'appId01', globalId: '786e4c21-70dc-435a-93bb-38', pageNo: 1, pageSize: 10 }),
      timeoutMs: 5000,
    })
    if (!res.ok) {
      console.warn('[HotList] EastMoney step1 (getAllCurrentList) HTTP', res.status)
      throw new Error(`EastMoney HTTP ${res.status}`)
    }
    validatingRanking = true
    const json = await res.json() as { data?: Array<{ sc?: string }> }
    if (!json.data?.length) {
      console.warn('[HotList] EastMoney step1 returned no data')
      throw new Error('EastMoney payload contained no ranking data')
    }

    // Preserve original ranks. One Tencent batch, then only missing EM details.
    const target = todayShanghai()
    const secids = new Map<string, string>()
    let stocks: HotStock[] = json.data.map((d: { sc?: string }, i: number) => {
      const match = /^(sh|sz|bj)(\d{6})$/i.exec(d.sc ?? '')
      if (!match || secids.has(match[2])) throw new Error('Invalid or duplicate hot ranking')
      const code = match[2]
      secids.set(code, (match[1].toLowerCase() === 'sh' ? '1.' : '0.') + code)
      return { rank: i + 1, code, name: code, changePct: null, tags: [] }
    })
    validatingRanking = false
    try {
      const quotes = await withDeadline(fetchTencentQuotesByCodes([...secids.keys()]), 3500, 'hot quotes')
      stocks = mergeHotNames(stocks, quotes.filter(q =>
        q.tradeDate === target && q.price > 0 && q.prevClose > 0 && Number.isFinite(q.changePct),
      ))
    } catch {
      // The original ranking remains usable.
    }
    const missing = (row: HotStock) => !row.name || row.name === row.code || row.changePct == null
    const gaps = stocks.filter(missing)
    if (!gaps.length) return { stocks, detail: 'tencent', usedTencent: true }
    const usedTencent = stocks.some(row => row.changePct != null)
    const details = await withDeadline(
      fetchEastMoneyDetail(gaps.map(row => secids.get(row.code)).join(',')), 3500, 'hot detail',
    ).catch(() => ({} as HotDetails))
    stocks = stocks.map(row => {
      const d = details[row.code]
      if (!d) return row
      const at = d.f124
      const current = typeof at === 'number' && at > 0 && at * 1000 <= Date.now() &&
        todayShanghai(at * 1000) === target
      return {
        ...row,
        name: row.name === row.code && typeof d.f14 === 'string' && d.f14.trim() ? d.f14 : row.name,
        changePct: row.changePct ?? (current && typeof d.f3 === 'number' && Number.isFinite(d.f3) ? d.f3 : null),
      }
    })
    return { stocks, detail: stocks.some(missing) ? 'missing' : usedTencent ? 'tencent' : 'eastmoney', usedTencent }
  } catch (err) {
    if (validatingRanking) recordProviderPayloadError(url)
    console.warn('[HotList] EastMoney hot search failed:', err instanceof Error ? err.message : err)
    throw err
  }
}

async function fetchEastMoneyDetail(secids: string): Promise<HotDetails> {
  const url = 'https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&secids=' + secids + '&fields=f2,f3,f12,f14,f124'
  const res = await emFetch(url, { headers: EM_HEADERS, timeoutMs: 3000, signal: AbortSignal.timeout(3500) })
  if (!res.ok) return {}
  const payload = await res.json() as { data?: { diff?: Array<{ f12: string }> } }
  return Object.fromEntries((payload.data?.diff ?? []).map(d => [d.f12, d]))
}

// ── 同花顺 热榜 ─────────────────────────────────────────

// ── 龙虎榜 ─────────────────────────────────────────────

async function fetchDragonTiger(): Promise<DragonTigerStock[]> {
  try {
    const result = await fetchCanonicalDragonTiger(undefined, 1)
    return [...result.buy.slice(0, 5), ...result.sell.slice(0, 5)].map((d) => ({
      code: d.code,
      name: d.name,
      changePct: d.changePct,
      reason: d.reason,
      buyAmt: d.buyAmt,
      sellAmt: d.sellAmt,
      netAmt: d.netAmt,
      explain: '',
    }))
  } catch (err) {
    console.warn('[HotList] 龙虎榜失败:', err instanceof Error ? err.message : err)
    throw err
  }
}

// ── Main export ─────────────────────────────────────────

export async function collectHotListDataFresh(options?: { signal?: AbortSignal }): Promise<HotListData> {
  options?.signal?.throwIfAborted()
  return fetchHotListFresh()
}

export async function fetchHotList(): Promise<HotListData> {
  const mode = getMarketCenterMode()
  if (mode === 'local') {
    return gateHotListForConsumers(readLatestHotList({ allowEmpty: true }))
  }
  const collectionStartedMs = Date.now()
  const data = await hotListCache.get()
  if (mode === 'shadow') {
    try {
      shadowPublishDataset('hotlist', data, {
        collectionStartedMs,
        publishMs: Date.now(),
      })
    } catch (err) {
      console.warn('[MarketCenter] shadow publish hotlist failed:', err instanceof Error ? err.message : err)
    }
  }
  return data
}

async function fetchHotListFresh(): Promise<HotListData> {
  console.log('[HotList] Fetching hot stock rankings...')
  const previous = hotListCache.peek()

  const [eastmoney, ths, dragonTiger] = await Promise.allSettled([
    fetchEastMoneyHot(),
    fetchThsWebHotList(),
    fetchDragonTiger(),
  ])

  const receivedAt = new Date().toISOString()
  const asOf = todayShanghai()
  const failure = (result: PromiseSettledResult<unknown>, fallback: string) =>
    result.status === 'rejected'
      ? result.reason instanceof Error ? result.reason.message : String(result.reason)
      : fallback
  const emFailed = eastmoney.status === 'rejected'
  const dtFailed = dragonTiger.status === 'rejected'
  const keepEm = emFailed && (previous?.eastmoney.length ?? 0) > 0
  const keepDt = dtFailed && (previous?.dragonTiger.length ?? 0) > 0
  const emDetail = eastmoney.status === 'fulfilled' ? eastmoney.value.detail : null
  const emNameWarning = emDetail === 'missing' ? '部分热榜行情明细缺失' : ''
  const sourceStatus = {
    eastmoney: keepEm
      ? staleSourceQuality('eastmoney', 'eastmoney', previous?.sourceStatus.eastmoney, failure(eastmoney, 'EastMoney unavailable'))
      : eastmoney.status === 'fulfilled'
      ? createComponentQuality('eastmoney', {
        source: eastmoney.value.usedTencent ? 'eastmoney+tencent' : 'eastmoney',
        status: emDetail === 'missing' ? 'degraded' : 'full',
        asOf,
        receivedAt,
        ...(emNameWarning ? { warnings: [emNameWarning], missingReasons: [emNameWarning] } : {}),
      })
      : createComponentQuality('eastmoney', {
        source: 'eastmoney', status: 'unavailable', asOf, receivedAt,
        warnings: [failure(eastmoney, 'EastMoney unavailable')],
        missingReasons: [failure(eastmoney, 'EastMoney unavailable')],
      }),
    ths: ths.status === 'fulfilled'
      ? createComponentQuality('ths', {
        source: ths.value.source,
        status: ths.value.status,
        providerAt: ths.value.providerAt,
        receivedAt: ths.value.receivedAt,
        asOf: null,
        ...(ths.value.status === 'empty' ? { warnings: ['THS returned a confirmed empty hourly hot list'] } : {}),
      })
      : createComponentQuality('ths', {
        source: 'ths', status: 'unavailable', asOf, receivedAt,
        warnings: [failure(ths, 'THS unavailable')],
        missingReasons: [failure(ths, 'THS unavailable')],
      }),
    dragonTiger: keepDt
      ? staleSourceQuality('dragonTiger', 'dragon-tiger', previous?.sourceStatus.dragonTiger, failure(dragonTiger, 'Dragon tiger unavailable'))
      : dragonTiger.status === 'fulfilled'
      ? createComponentQuality('dragonTiger', { source: 'dragon-tiger', status: 'full', asOf, receivedAt })
      : createComponentQuality('dragonTiger', {
        source: 'dragon-tiger', status: 'unavailable', asOf, receivedAt,
        warnings: [failure(dragonTiger, 'Dragon tiger unavailable')],
        missingReasons: [failure(dragonTiger, 'Dragon tiger unavailable')],
      }),
  }
  const emData = keepEm && previous ? previous.eastmoney : eastmoney.status === 'fulfilled' ? eastmoney.value.stocks : []
  const thsData: HotStock[] = ths.status === 'fulfilled' ? ths.value.data : []
  const dtData = keepDt && previous ? previous.dragonTiger : dragonTiger.status === 'fulfilled' ? dragonTiger.value : []

  // All three failed (as distinct from three observed empty lists): retain the
  // cache's last-good response rather than replacing it with an empty success.
  if (eastmoney.status === 'rejected' && ths.status === 'rejected' && dragonTiger.status === 'rejected') {
    throw new Error('HotList: all upstream sources unavailable')
  }

  return { eastmoney: emData, ths: thsData, dragonTiger: dtData, sourceStatus }
}

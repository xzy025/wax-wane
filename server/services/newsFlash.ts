// Only the scheduled collector performs network IO. Every API and strategy reads local batches.
import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { todayShanghai } from '../lib/time'
import { isTradingDay, shanghaiClockAt } from './tradingCalendar'
import { emFetch } from '../lib/emFetch'
import {
  buildClsUrl,
  mergeFlashItems,
  normalizeCls,
  normalizeEastmoney,
  normalizeSina,
  type NewsFlashItem,
} from './newsFlashNormalize'

export type { NewsFlashItem, NewsFlashStock } from './newsFlashNormalize'

const EM_URL =
  'https://np-weblist.eastmoney.com/comm/web/getFastNewsList?client=web&biz=web_724&fastColumn=102&sortEnd=&pageSize=50&req_trace=1'
const SINA_URL =
  'https://zhibo.sina.com.cn/api/zhibo/feed?page=1&page_size=50&zhibo_id=152&tag_id=0'
const CLS_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  Referer: 'https://www.cls.cn/',
}
const FETCH_TIMEOUT_MS = 10_000

export interface NewsFlashData {
  /** 最近成功采集时间(ISO)，没有本地数据时为空字符串。 */
  asof: string
  stale?: boolean
  warnings?: string[]
  /** 时间倒序，普通快讯 ≤80 条，隔夜窗口 ≤500 条。 */
  items: NewsFlashItem[]
  /** 本轮各源是否成功(单源失联的降级可见性)。 */
  sources: { eastmoney: boolean; sina: boolean; cls: boolean }
}

export interface NewsFlashWindowData extends NewsFlashData {
  windowStart: string
  windowEnd: string
  sourceCoverage: {
    fetched: string[]
    succeeded: string[]
    warnings: string[]
  }
}

// emFetch 只对东财域(np-weblist)节流,cls/新浪非东财域直通不记账,超时语义不变。
async function fetchJson(url: string, headers?: Record<string, string>): Promise<unknown> {
  const res = await emFetch(url, { headers, timeoutMs: FETCH_TIMEOUT_MS })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

async function collectBatch(): Promise<NewsFlashData> {
  const [em, cls, sina] = await Promise.allSettled([
    fetchJson(EM_URL),
    fetchJson(buildClsUrl(100), CLS_HEADERS),
    fetchJson(SINA_URL),
  ])
  const now = Date.now()
  const validTime = (item: NewsFlashItem) => {
    const time = Date.parse(item.time)
    return time <= now && time >= now - 24 * 3600000
  }
  const emItems = em.status === 'fulfilled' ? normalizeEastmoney(em.value).filter(validTime) : []
  const clsItems = cls.status === 'fulfilled' ? normalizeCls(cls.value).filter(validTime) : []
  const sinaItems = sina.status === 'fulfilled' ? normalizeSina(sina.value).filter(validTime) : []
  // "请求 200 但结构变了解析出 0 条"同样按失联算,别让接口改版伪装成"今天没新闻"。
  const sources = {
    eastmoney: emItems.length > 0,
    sina: sinaItems.length > 0,
    cls: clsItems.length > 0,
  }
  if (!sources.eastmoney && !sources.sina && !sources.cls) {
    throw new Error('[NewsFlash] 东财+财联社+新浪三源全部失败,保留既有缓存')
  }
  return {
    asof: new Date(now).toISOString(),
    // 东财第一(要闻标记+secid 口径),财联社第二(带股票名),新浪殿后
    items: mergeFlashItems([emItems, clsItems, sinaItems], 200),
    sources,
  }
}

const slots = [480, 530, 550, 930] // Shanghai 08:00, 08:50, 09:10, 15:30
const localRoot = () =>
  process.env.NEWS_FLASH_ROOT?.trim() ||
  fileURLToPath(new URL('../data/news-flash/', import.meta.url))
const batchFile = /^flash-(\d{4}-\d{2}-\d{2})-(\d{4})\.(json|lock|tmp)$/
const slotKey = (date: string, minute: number) => `flash-${date}-${String(minute).padStart(4, '0')}`

let lastClaimedPath: string | undefined

// A process restart may still claim the current five-minute slot, never earlier slots.
// The exclusive marker survives errors too: no 5-second retry storms on a source outage.
export async function runNewsFlashTick(now: number): Promise<void> {
  const minute = shanghaiClockAt(now).minutes
  const slot = slots.find((value) => minute >= value && minute < value + 5)
  const date = todayShanghai(now)
  if (slot === undefined || !isTradingDay(date)) return
  const root = localRoot()
  const path = join(root, slotKey(date, slot))
  if (path === lastClaimedPath) return
  await mkdir(root, { recursive: true })
  try {
    await writeFile(path + '.lock', '', { flag: 'wx' })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    lastClaimedPath = path
    return
  }
  lastClaimedPath = path
  const batch = await collectBatch()
  await writeFile(path + '.tmp', JSON.stringify(batch))
  await rename(path + '.tmp', path + '.json')
  const cutoff = todayShanghai(now - 14 * 86400000)
  for (const name of await readdir(root)) {
    const match = batchFile.exec(name)
    if (match && match[1] < cutoff) await unlink(join(root, name)).catch(() => {})
  }
}

const unavailable = { eastmoney: false, cls: false, sina: false }
const providers = Object.keys(unavailable) as NewsFlashItem['source'][]

// Batches are immutable. Only include batches actually observed before the cutoff,
// so an afternoon update to a morning story cannot leak into the auction replay.
async function readBatches(start: number, end: number, limit: number): Promise<NewsFlashData> {
  const root = localRoot()
  const warnings: string[] = []
  const first = todayShanghai(start)
  const last = todayShanghai(end)
  const names = await readdir(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') warnings.push('快讯归档目录不可读')
    return [] as string[]
  })
  const batches: NewsFlashData[] = []
  for (const name of names.sort().reverse()) {
    const match = batchFile.exec(name)
    if (!match || match[3] !== 'json' || match[1] < first || match[1] > last) continue
    try {
      const batch: NewsFlashData = JSON.parse(await readFile(join(root, name), 'utf8'))
      const at = Date.parse(batch.asof)
      if (
        !Number.isFinite(at) ||
        !Array.isArray(batch.items) ||
        !providers.every((source) => typeof batch.sources[source] === 'boolean')
      )
        throw Error()
      if (at < start || at > end) continue
      batch.items = batch.items.filter(
        (item) =>
          typeof item.title === 'string' &&
          Array.isArray(item.stocks) &&
          Date.parse(item.time) >= start &&
          Date.parse(item.time) <= at,
      )
      batches.push(batch)
    } catch {
      warnings.push('跳过损坏的快讯归档 ' + name)
    }
  }
  const latest = batches[0]
  const expected = slots.filter((slot) => slot <= shanghaiClockAt(end).minutes).at(-1)
  const stale =
    !latest ||
    expected === undefined ||
    !isTradingDay(last) ||
    todayShanghai(Date.parse(latest.asof)) !== last ||
    shanghaiClockAt(Date.parse(latest.asof)).minutes < expected
  if (!latest) warnings.push('没有可用的本地快讯批次')
  else if (stale) warnings.push('快讯已过期，最近计划时段缺失')
  if (latest) {
    const missing = providers.filter((source) => !latest.sources[source])
    if (missing.length) warnings.push('最近批次缺失来源：' + missing.join('、'))
  }
  const ids = new Set<string>()
  const items = mergeFlashItems(
    batches.map((batch) =>
      batch.items.filter(({ id }) => {
        if (ids.has(id)) return false
        ids.add(id)
        return true
      }),
    ),
    limit,
  )
  return {
    asof: latest?.asof ?? '',
    items: stale ? [] : items,
    sources: stale ? { ...unavailable } : latest.sources,
    stale,
    warnings,
  }
}

export async function fetchNewsFlash(cutoff = Date.now()): Promise<NewsFlashData> {
  if (!Number.isFinite(cutoff)) throw Error('无效快讯截止时间')
  const now = Math.min(cutoff, Date.now())
  return readBatches(now - 24 * 3600000, now, 80)
}

export async function fetchNewsFlashWindow(
  windowStart: string,
  windowEnd: string,
  _pages = 4,
): Promise<NewsFlashWindowData> {
  const start = Date.parse(windowStart)
  const end = Math.min(Date.parse(windowEnd), Date.now())
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start)
    throw Error('无效快讯时间窗口')
  const data = await readBatches(start, end, 500)
  const warnings = [
    ...(data.warnings ?? []),
    '快讯仅按计划采集各源首页，窗口可能截断或存在跨日缺口',
  ]
  return {
    ...data,
    windowStart,
    windowEnd,
    sourceCoverage: {
      fetched: data.asof ? [...providers] : [],
      succeeded: providers.filter((source) => data.sources[source]),
      warnings,
    },
  }
}

// Kept for old clients. Refreshing a page must never invalidate the scheduled archive.
export function clearNewsFlashCache(): void {
  // Local batches are read from disk on every request.
}

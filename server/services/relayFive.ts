import { activeTradingCalendar, shanghaiClockAt } from './tradingCalendar'
import { todayShanghai } from '../lib/time'
import { readFiveRaw, readLocalFile } from './relayFiveRaw'
import { readCapture } from './relayCapture'
import { computeRelayFive, type FiveReference } from './relayFiveMetrics'
import type { RelayFive, RelayTrendDay } from '../../shared/relayFive'

const dailyFile = '连板接力_五数_日线数据.csv'
const schema =
  '日期,涨停家数_原①,连板家数_原①,首板家数_原①,炸板家数_原①,最高板,情绪高度,两市成交额_亿元,昨涨停今表现_880863_%,成分上涨_家,成分下跌_家,台账实测等权_%,总晋级率_严②_%,一进二_严②_%,二进三_严②_%,晋级率取法'

function dailyLines(text: string) {
  const [header, ...lines] = text.trim().split(/\r?\n/)
  if (header !== schema) throw Error()
  return lines
}

// The trend and the single-day comparison must use the same definitions.
function parseDay(line: string): RelayTrendDay {
  const cells = line.split(',')
  const date = cells[0]
  if (
    cells.length !== 16 ||
    !['', 'c', 'e'].includes(cells[15]) ||
    !/^\d{4}-\d\d-\d\d$/.test(date) ||
    !Number.isFinite(Date.parse(date)) ||
    new Date(date).toISOString().slice(0, 10) !== date
  )
    throw Error()
  function val(i: number) {
    if (cells[i] === '') return null
    const n = Number(cells[i])
    if (!/^[+-]?\d+(\.\d+)?$/.test(cells[i]) || !Number.isFinite(n)) throw Error()
    if ((i <= 6 || i === 9 || i === 10) && (!Number.isSafeInteger(n) || n < 0)) throw Error()
    if (i === 7 && n < 0) throw Error()
    if (i >= 12 && (n < 0 || n > 100)) throw Error()
    return n
  }
  const up = val(1),
    consecutive = val(2),
    first = val(3),
    broken = val(4),
    high = val(5)
  if (up != null && consecutive != null && first != null && up !== consecutive + first)
    throw Error()
  return {
    date,
    up,
    first,
    broken,
    high,
    consecutive,
    emotion: val(6),
    turnover: val(7),
    advancers: val(9),
    decliners: val(10),
    brokenRate:
      up != null && broken != null && up + broken > 0
        ? Math.round((1000 * broken) / (up + broken)) / 10
        : null,
    proxyPct: val(8),
    equal: val(11),
    promotion: val(12),
    oneToTwo: val(13),
    twoToThree: val(14),
    method: cells[15] === 'e' ? 'e' : cells[15] === 'c' ? 'c' : null,
  }
}

export function dailyReference(text: string, date: string): FiveReference | null {
  const rows = dailyLines(text).filter((line) => line.startsWith(date + ','))
  if (rows.length > 1) throw Error()
  return rows.length ? parseDay(rows[0]) : null
}

export async function readRelayArchive(root: string, now = Date.now()) {
  const { text, source } = await readLocalFile(root, 'data', dailyFile)
  const today = todayShanghai(now)
  const closed = shanghaiClockAt(now).seconds >= 15 * 3600
  const seen = new Set<string>()
  const days: RelayTrendDay[] = []
  for (const line of dailyLines(text)) {
    const day = parseDay(line)
    if (seen.has(day.date)) throw Error()
    seen.add(day.date)
    if (day.date < today || (day.date === today && closed)) days.push(day)
  }
  days.sort((a, b) => a.date.localeCompare(b.date))
  return { days, source }
}

export function mergeCapture(
  original: RelayTrendDay | undefined,
  day: RelayTrendDay,
  captured: string,
): RelayTrendDay {
  const labels = {
    up: '涨停',
    broken: '炸板',
    consecutive: '连板',
    high: '最高板',
    proxyPct: '880863',
    turnover: '成交额',
  }
  const notes: string[] = []
  const row = { ...(original ?? day) }
  if (original) {
    row.poolSource = 'archive'
    for (const key of Object.keys(labels) as (keyof typeof labels)[]) {
      if (original[key] != null && day[key] != null && original[key] !== day[key])
        notes.push(labels[key] + ' ' + original[key] + '（补采 ' + day[key] + '）')
    }
    if (notes.length) notes.unshift('跨源差异，保留档案')
    if (row.equal == null && day.equal != null) {
      row.equal = day.equal
      notes.push('等权为补采名单测算')
    }
    if (
      row.promotion == null &&
      row.oneToTwo == null &&
      row.twoToThree == null &&
      day.method === 'e'
    ) {
      row.promotion = day.promotion
      row.oneToTwo = day.oneToTwo
      row.twoToThree = day.twoToThree
      row.method = 'e'
      notes.push('晋级按补采名单逐股计算')
    }
  } else {
    if (day.poolSource === 'tdx-screener') notes.push('通达信选股 · 涨停和炸板逐票名单')
    else if (day.poolSource === 'tdx-bars') notes.push('通达信全市场日线复算 · 非选股器原值')
    else {
      row.poolSource = 'legacy'
      row.broken = null
      row.brokenRate = null
      notes.push('旧版混合来源 · 炸板率待同源补采')
    }
    if (day.up == null) notes.push('名单不全')
    if (day.equal == null) notes.push('等权样本不全')
    if (day.emotion == null) notes.push('情绪高度待核')
  }
  if (notes.length) row.audit = notes.join(' · ') + ' · ' + captured.slice(0, 10) + ' 采集（UTC）'
  return row
}

export async function readRelayTrend(root: string, now = Date.now()) {
  const archive = await readRelayArchive(root, now)
  const records = new Map(archive.days.map((d) => [d.date, d]))
  const today = todayShanghai(now)
  try {
    const extra = await readCapture(root)
    for (const { day, captured } of extra) {
      if (day.date > today || (day.date === today && shanghaiClockAt(now).seconds < 55800)) continue
      records.set(day.date, mergeCapture(records.get(day.date), day, captured))
    }
    if (extra.length)
      return {
        days: [...records.values()].sort((a, b) => a.date.localeCompare(b.date)),
        source: archive.source + ' · 本地补采 ' + extra[extra.length - 1].captured,
      }
  } catch {
    return { ...archive, source: archive.source + ' · 补采缓存异常，仅显示原档案' }
  }
  return archive
}

function previousSession(date: string, warnings: string[]) {
  const calendar = activeTradingCalendar()
  if (!calendar.isTradingDay(date)) return null
  const day = new Date(date + 'T00:00:00Z')
  for (let i = 0; i < 31; i++) {
    day.setUTCDate(day.getUTCDate() - 1)
    const previous = day.toISOString().slice(0, 10)
    if (calendar.isTradingDay(previous)) {
      if (calendar.source === 'weekdays-only') warnings.push('前日按工作日估算，节假日未核实。')
      return previous
    }
  }
  return null
}

export async function buildRelayFive(root: string, date: string, report = ''): Promise<RelayFive> {
  const warnings: string[] = []
  let previousDate: string | null = null
  try {
    previousDate = previousSession(date, warnings)
  } catch {
    warnings.push('交易日历不可用。')
  }
  const input = await readFiveRaw(root, date, previousDate, report)
  let reference: FiveReference | null = null
  try {
    const csv = await readLocalFile(root, 'data', dailyFile)
    input.sources.push(csv.source)
    reference = dailyReference(csv.text, date)
    if (!reference) warnings.push('日线参考表无当日记录。')
  } catch {
    warnings.push('日线参考表缺失或未通过格式、唯一性及家数闭合校验。')
  }
  const result = computeRelayFive(input, reference, previousDate)
  result.sources = input.sources
  result.warnings.push(...warnings, ...input.warnings)
  return result
}

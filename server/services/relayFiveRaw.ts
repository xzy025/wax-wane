import { createHash } from 'node:crypto'
import { lstat, readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'

export interface FiveStock {
  code: string
  name: string
  boards: number | null
  strict: boolean
}
type Row = Record<string, unknown>
type Pool = { stocks: FiveStock[]; rows: Row[]; fetched: string | null; native: boolean; capturedAt: string | null }
function object(value: unknown): value is Row {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
function number(value: unknown) {
  if (typeof value === 'string' && /^[-+]?\d+(\.\d+)?$/.test(value.trim())) value = Number(value)
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function stock(row: Row): FiveStock {
  const code = row.sec_code ?? row.code
  const name = row.sec_name ?? row.name
  if (
    typeof code !== 'string' ||
    !/^(?:[03648]\d{5}|92\d{4})$/.test(code) ||
    typeof name !== 'string' ||
    !name.trim()
  )
    throw Error()
  const boards = number(row['连续涨停天数'] ?? row.board ?? row.board_level)
  return {
    code,
    name,
    boards: boards != null && Number.isSafeInteger(boards) && boards > 0 ? boards : null,
    strict:
      !/^(?:[48]|92)/.test(code) &&
      !/^(?:S?\*?ST)/i.test(name.normalize('NFKC').replace(/\s/g, '')),
  }
}

export async function readLocalFile(root: string, folder: string, file: string) {
  const dir = join(root, folder)
  if (!(await lstat(dir)).isDirectory()) throw Error()
  const path = join(dir, file)
  const stat = await lstat(path)
  if (!stat.isFile() || stat.size > 5 * 1024 * 1024) throw Error()
  const raw = await readFile(path)
  return {
    text: raw.toString('utf8').replace(/^\uFEFF/, ''),
    source: file + ' · SHA256 ' + createHash('sha256').update(raw).digest('hex'),
  }
}

function pool(
  doc: unknown,
  kind: 'zt' | 'zb',
  date: string,
  count: number,
  warnings: string[],
  cited: boolean,
): Pool {
  if (!object(doc)) throw Error()
  const rows = doc.data ?? doc.rows ?? doc[kind]
  if (
    !Array.isArray(rows) ||
    rows.length !== count ||
    (doc.count !== undefined && doc.count !== count)
  )
    throw Error()
  if (doc.date !== undefined && doc.date !== date) throw Error()
  if (!count && (doc.date !== date || !object(doc.meta) || doc.meta.total !== 0)) throw Error()
  if (doc.data !== undefined || doc.meta !== undefined) {
    const meta = doc.meta
    if (
      !object(meta) ||
      meta.code !== 0 ||
      meta.total !== count ||
      meta.pageNo !== 1 ||
      meta.currentPageCount !== count
    )
      throw Error()
  }
  if (doc[kind === 'zt' ? 'zb' : 'zt'] !== undefined) throw Error()
  const subject = kind === 'zt' ? '涨停' : '炸板'
  if (object(doc.params) && !String(doc.params.message).includes(subject)) throw Error()
  const stocks = rows.map((r: unknown) => {
    if (!object(r)) throw Error()
    const day = r['发生日期'] ?? r.date
    if (day !== undefined && String(day).replaceAll('.', '-') !== date) throw Error()
    if (
      !doc.date &&
      !day &&
      !(cited && kind === 'zb' && typeof doc.source === 'string' && doc.source.includes('炸板'))
    )
      throw Error()
    return stock(r)
  })
  if (!doc.date && !rows.every((r) => r.date || r['发生日期'])) {
    warnings.push(date + ' 炸板名单无内嵌日期，按当日复盘明确引用关联，时点未独立核实。')
  }
  if (new Set(stocks.map((s) => s.code)).size !== count) throw Error()
  if (!doc.meta)
    warnings.push(
      date + ' ' + (kind === 'zt' ? '涨停' : '炸板') + '为本地整理名单，缺上游分页元数据。',
    )
  const fetched =
    doc.probe === 'tdx_screener' &&
    typeof doc.note === 'string' &&
    /chg[／/]now_price\s*为查询日/.test(doc.note) &&
    typeof doc.data_point === 'string' &&
    doc.data_point.includes('盘后') &&
    typeof doc.fetched_at === 'string' &&
    doc.data_point.startsWith(doc.fetched_at.slice(0, 10)) &&
    /^\d{4}-\d\d-\d\dT(?:1[5-9]|2[0-3]):\d\d:\d\d(?:\.\d+)?\+08:00$/.test(doc.fetched_at) &&
    Number.isFinite(Date.parse(doc.fetched_at))
      ? doc.fetched_at.slice(0, 10)
      : null
  return {
    stocks,
    rows,
    fetched,
    capturedAt: typeof doc.fetched_at === 'string' &&
      /(?:Z|[+-]\d\d:\d\d)$/.test(doc.fetched_at) &&
      Date.parse(doc.fetched_at) >= Date.parse(date + 'T15:00:00+08:00') &&
      Date.parse(doc.fetched_at) <= Date.now() ? doc.fetched_at : null,
    native:
      doc.probe === 'tdx_screener' &&
      object(doc.meta) &&
      doc.meta.rang === 'AG' &&
      object(doc.params) &&
      String(doc.params.message).includes(subject) &&
      rows.every((r) => String(r['发生日期']).replaceAll('.', '-') === date),
  }
}

export async function readFiveRaw(
  root: string,
  date: string,
  previousDate: string | null,
  report: string,
) {
  const warnings: string[] = [],
    sources: string[] = []
  const returns: Record<string, number> = {}
  let files: string[] = []
  try {
    const dir = join(root, 'raw')
    if ((await lstat(dir)).isDirectory()) files = await readdir(dir)
  } catch {
    warnings.push('未取得 raw 逐股归档目录。')
  }
  async function read(kind: 'zt' | 'zb', day: string) {
    const prefix = 'screener_' + kind + '_' + day.replaceAll('-', '') + '_'
    const names = files.filter(
      (n) => n.startsWith(prefix) && /^\d+\.json$/.test(n.slice(prefix.length)),
    )
    if (!names.length) return null
    try {
      if (names.length !== 1) throw Error()
      const f = await readLocalFile(root, 'raw', names[0])
      sources.push(f.source)
      return pool(
        JSON.parse(f.text),
        kind,
        day,
        Number.parseInt(names[0].slice(prefix.length), 10),
        warnings,
        day === date && report.includes(names[0]),
      )
    } catch {
      warnings.push(
        day + ' ' + (kind === 'zt' ? '涨停' : '炸板') + '归档无法唯一核实日期、数量或逐股明细。',
      )
      return null
    }
  }
  const [current, failed, last] = await Promise.all([
    read('zt', date),
    read('zb', date),
    previousDate ? read('zt', previousDate) : null,
  ])
  // Historical screener rows can carry quotes for the query day, not the event day.
  last?.rows.forEach((row, i) => {
    const field = 'chg_' + date.replaceAll('-', '')
    const explicit = number(row[field])
    if (field in row && explicit === null) return
    const sameSession = last.fetched === date ? number(row.chg) : null
    if (explicit !== null && sameSession !== null && explicit !== sameSession) return
    const change = explicit ?? sameSession
    if (change !== null && change >= -100) returns[last.stocks[i].code] = change
  })
  const fallback = 'five_' + date.replaceAll('-', '') + '.json'
  let strictOnly: { up: FiveStock[]; broken: FiveStock[] } | undefined
  if (files.includes(fallback) && !current && !failed) {
    try {
      const f = await readLocalFile(root, 'raw', fallback)
      sources.push(f.source)
      const doc = JSON.parse(f.text)
      const rows: unknown[] = doc.raw_rows
      if (
        doc.date !== date.replaceAll('-', '') ||
        !Array.isArray(rows) ||
        !rows.length ||
        doc.raw_row_count !== rows.length
      )
        throw Error()
      const up: FiveStock[] = [],
        broken: FiveStock[] = []
      const seen = new Set<string>()
      for (const row of rows) {
        if (
          !object(row) ||
          row.trading_date_value !== doc.date ||
          ![1, 3].includes(Number(row.limit_type))
        )
          throw Error()
        const item = stock(row)
        if (seen.has(item.code)) throw Error()
        seen.add(item.code)
        if (item.strict) (Number(row.limit_type) === 1 ? up : broken).push(item)
      }
      if (up.length !== doc.kouB?.up || broken.length !== doc.kouB?.zb) throw Error()
      strictOnly = { up, broken }
      warnings.push('补数源缺 ST，只用于严②当日统计。')
    } catch {
      warnings.push('严格口径补数文件未通过校验。')
    }
  }
  return {
    up: current?.stocks ?? null,
    nativeCapturedAt: current?.native && failed?.native && current.capturedAt && failed.capturedAt
      ? new Date(Math.max(Date.parse(current.capturedAt), Date.parse(failed.capturedAt))).toISOString()
      : null,
    broken: failed?.stocks ?? null,
    previous: last?.stocks ?? null,
    strictOnly,
    returns,
    sources: sources.sort(),
    warnings: warnings.sort(),
  }
}

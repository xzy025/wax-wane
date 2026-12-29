import { mkdir, readFile, writeFile, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

export type Member = { code: string; name: string; boards?: number }
export type Pools = {
  date: string
  up: Member[]
  broken: Member[]
  fetched: string
  source?: 'tdx-bars' | 'tdx-screener'
  observed?: number
  roster?: number
}
export function cacheDir(root: string) {
  return join(
    fileURLToPath(new URL('../data/relay/', import.meta.url)),
    createHash('sha256').update(root).digest('hex').slice(0, 20),
  )
}
export async function save(root: string, file: string, data: unknown) {
  const dir = cacheDir(root)
  await mkdir(dir, { recursive: true })
  const tmp = join(dir, randomUUID() + '.tmp')
  await writeFile(tmp, JSON.stringify(data))
  await rename(tmp, join(dir, file))
}
export async function fetchPool(
  date: string,
  kind: 'limit_up_pool' | 'open_limit_pool',
  request = fetch,
) {
  const members = new Map<string, Member>()
  let total = 0
  for (let page = 1; page <= 30; page++) {
    const query = new URLSearchParams({
      date: date.replaceAll('-', ''),
      page: String(page),
      limit: '200',
      filter: 'HS,GEM2STAR,ST',
      order_field: '330324',
      order_type: '0',
      field: 'code,name,first_limit_up_time,last_limit_up_time,high_days',
    })
    const res = await request('https://data.10jqka.com.cn/dataapi/limit_up/' + kind + '?' + query, {
      signal: AbortSignal.timeout(9000),
    })
    if (!res.ok) throw Error('HTTP ' + res.status)
    const doc = (await res.json()) as {
      status_code: number
      data: {
        page: { total: number; page: number }
        info: (Member & { first_limit_up_time: string; last_limit_up_time: string })[]
      }
    }
    const meta = doc.data?.page,
      rows = doc.data?.info
    if (
      doc.status_code !== 0 ||
      meta?.page !== page ||
      !Number.isSafeInteger(meta.total) ||
      meta.total < 1 ||
      !Array.isArray(rows) ||
      rows.length !== Math.min(200, meta.total - members.size) ||
      (page > 1 && total !== meta.total)
    )
      throw Error('分页或总数不完整')
    total = meta.total
    for (const row of rows) {
      if (
        !/^[036]\d{5}$/.test(row.code) ||
        typeof row.code !== 'string' ||
        !row.name?.trim() ||
        members.has(row.code)
      )
        throw Error('代码异常或重复')
      for (const time of [row.first_limit_up_time, row.last_limit_up_time]) {
        if (new Date(Number(time) * 1000 + 28800000).toISOString().slice(0, 10) !== date)
          throw Error('交易日不符')
      }
      members.set(row.code, { code: row.code, name: row.name })
    }
    if (members.size === total) return [...members.values()]
  }
  throw Error('分页超限')
}
export async function loadPools(root: string, date: string, refresh = false): Promise<Pools> {
  const file = date + '.json'
  if (!refresh)
    try {
      const cached: Pools = JSON.parse(await readFile(join(cacheDir(root), file), 'utf8'))
      const rows = [...cached.up, ...cached.broken]
      if (
        cached.date === date &&
        cached.up.length &&
        cached.broken.length &&
        rows.every((r) => /^[036]\d{5}$/.test(r.code) && r.name.trim()) &&
        new Set(rows.map((r) => r.code)).size === rows.length
      )
        return cached
    } catch {
      /* fetch again when absent or unreadable */
    }
  for (let attempt = 0; ; attempt++) {
    try {
      const up = await fetchPool(date, 'limit_up_pool')
      const broken = await fetchPool(date, 'open_limit_pool')
      const codes = new Set(up.map((r) => r.code))
      if (broken.some((r) => codes.has(r.code))) throw Error('涨停和炸板交叉')
      const result = { date, up, broken, fetched: new Date().toISOString() }
      await save(root, file, result)
      return result
    } catch (e) {
      if (attempt) throw e
      await delay(700)
    }
  }
}

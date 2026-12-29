import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { cacheDir, save, type Pools } from './relayPools'
import { readFiveRaw } from './relayFiveRaw'
import { fetchTdxPools, hasTdxMcp } from './relayTdxMcp'

export function validatePair(pair: Pools, date: string) {
  if (
    pair.date !== date ||
    !['tdx-screener', 'tdx-bars'].includes(pair.source ?? '') ||
    !Array.isArray(pair.up) ||
    !Array.isArray(pair.broken) ||
    !pair.up.length ||
    !Number.isFinite(Date.parse(pair.fetched))
  )
    throw Error('通达信名单不完整')
  const seen = new Set<string>()
  for (const r of [...pair.up, ...pair.broken]) {
    if (
      typeof r.code !== 'string' ||
      !/^(?:[03648]\d{5}|92\d{4})$/.test(r.code) ||
      !r.name.trim() ||
      seen.has(r.code) ||
      (r.boards != null && (!Number.isSafeInteger(r.boards) || r.boards < 1))
    )
      throw Error('通达信名单交叉或字段异常')
    seen.add(r.code)
  }
  if (
    pair.source === 'tdx-bars' &&
    (!Number.isSafeInteger(pair.observed) ||
      !Number.isSafeInteger(pair.roster) ||
      (pair.roster ?? 0) < 4800 ||
      Number(pair.observed) < Number(pair.roster) * 0.95 ||
      Number(pair.observed) > Number(pair.roster))
  )
    throw Error('全市场扫描覆盖异常')
  return pair
}

async function local(root: string, date: string): Promise<Pools | null> {
  const raw = await readFiveRaw(root, date, null, '')
  if (!raw.nativeCapturedAt || !raw.up || !raw.broken) return null
  const up = raw.up.map(({ code, name, boards }) => ({ code, name, boards: boards ?? undefined }))
  const broken = raw.broken.map(({ code, name }) => ({ code, name }))
  return validatePair(
    { date, up, broken, source: 'tdx-screener', fetched: raw.nativeCapturedAt },
    date,
  )
}

export async function matchedPools(
  root: string,
  dates: string[],
  nativeStart: string,
  scan: (dates: string[]) => Promise<Pools[]>,
) {
  const pairs = new Map<string, Pools>()
  const pending: string[] = []
  let online = hasTdxMcp()
  const warnings: string[] = []
  // A historical query outside the provider's retention window must never block today.
  for (const date of [...dates].reverse()) {
    const file = 'tdx-' + date + '.json'
    let pair = await local(root, date)
    if (!pair) {
      try {
        pair = validatePair(JSON.parse(await readFile(join(cacheDir(root), file), 'utf8')), date)
      } catch {
        /* no validated pair cached */
      }
    }
    if (online && date >= nativeStart && pair?.source !== 'tdx-screener') {
      try {
        pair = validatePair({ ...(await fetchTdxPools(date)), source: 'tdx-screener' }, date)
      } catch (error) {
        if (
          error instanceof Error &&
          /MCP HTTP (401|403|429|5\d\d)|连接超时|未发现通达信/.test(error.message)
        )
          online = false
        warnings.push(date + ' 通达信选股接口不可用，改用同源日线复算')
      }
    }
    if (pair) {
      if (pair.source === 'tdx-screener') await save(root, file, pair)
      pairs.set(date, pair)
    } else pending.unshift(date)
  }
  if (pending.length) {
    // Fetch an unbroken window, even when an older date alone needs repair.
    const missing = dates.slice(dates.indexOf(pending[0]))
    const rows = await scan(missing)
    if (rows.length !== missing.length) throw Error('通达信扫描日期不完整')
    for (const [i, row] of rows.entries()) {
      const pair = validatePair(
        { ...row, source: 'tdx-bars', fetched: new Date().toISOString() },
        missing[i],
      )
      if (pairs.has(pair.date)) continue
      await save(root, 'tdx-' + pair.date + '.json', pair)
      pairs.set(pair.date, pair)
    }
  }
  return { pairs, warnings }
}

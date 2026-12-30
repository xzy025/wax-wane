import type { AuctionReading, AuctionSample, Final } from '../../shared/auctionResearch'

import { parseFinal } from './auctionImport'
type Dict = Record<string, unknown>
function object(x: unknown): Dict {
  if (!x || typeof x !== 'object' || Array.isArray(x)) throw Error('无效快照')
  return x as Dict
}
function decimal(x: unknown) {
  if (typeof x !== 'string' || !/^\d{1,14}(?:\.\d{1,8})?$/.test(x)) throw Error('字段缺失')
  return Number(x)
}
function instant(x: unknown) {
  if (
    typeof x !== 'string' ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(x) ||
    !Number.isFinite(Date.parse(x))
  )
    throw Error('无效采集时间')
  return Date.parse(x)
}
function reading(row: Dict, date: string, phase: string): AuctionReading {
  const time = row.market
  if (typeof time !== 'string' || !/^09:[0-5]\d:[0-5]\d$/.test(time)) throw Error()
  const start = Date.parse(date + 'T09:' + phase.slice(-2) + ':00+08:00')
  const stamp = Date.parse(date + 'T' + time + '+08:00')
  const req = instant(row.requestTime),
    res = instant(row.responseTime)
  const offset = (stamp - start) / 1000
  if (
    req < start ||
    res < req ||
    res >= start + 300000 ||
    res > Date.now() ||
    offset < 0 ||
    stamp > res ||
    row.offsetSeconds !== offset
  )
    throw Error()
  const final = phase === '0925'
  const price = decimal(final ? row.open : row.virtualPrice),
    lots = decimal(final ? row.volume : row.matchedLots)
  const amount = decimal(row.openAmo)
  const expected = Math.round(price * 100) * Math.round(lots * 100)
  if (
    !price ||
    !lots ||
    !amount ||
    !Number.isSafeInteger(expected) ||
    Math.abs(price * 100 - Math.round(price * 100)) > 1e-6 ||
    Math.abs(lots * 100 - Math.round(lots * 100)) > 1e-6 ||
    (final && decimal(row.amount) !== amount)
  )
    throw Error()
  const delta = Number((amount - expected / 100).toFixed(8))
  const f = Math.fround
  if (
    delta === 0
      ? row.amountCheck !== 'exact'
      : row.amountCheck !== 'float32_candidate' ||
        Math.abs(f(f(f(price) * f(lots)) * 100) - amount) > 0.00050001
  )
    throw Error()
  const second = final ? {} : object(row.secondLevel)
  const delay = row.requestDelayMs
  if (
    typeof delay !== 'number' ||
    !Number.isSafeInteger(delay) ||
    delay < -60000 ||
    delay >= 300000
  )
    throw Error()
  return {
    time,
    price,
    lots,
    amount,
    delta,
    offset,
    delay,
    buy: second.BuyV === undefined ? null : decimal(second.BuyV),
    sell: second.SellV === undefined ? null : decimal(second.SellV),
  }
}

export function parseSnapshots(raw: unknown, date: string, ranking?: Final): AuctionSample[] {
  const doc = object(raw)
  if (
    doc.version !== 1 ||
    doc.date !== date ||
    doc.source !== 'workbuddy-tdx-mcp/tdx_quotes' ||
    (ranking && ranking.date !== date)
  )
    throw Error()
  const stages = object(doc.stages)
  const maps = ['0915', '0920', '0925'].map((phase) => {
    const rows = stages[phase]
    if (!Array.isArray(rows) || !rows.length || rows.length > 100) throw Error()
    const map = new Map<string, { name: string; quote: AuctionReading }>()
    for (const r of rows) {
      const x = object(r)
      if (
        typeof x.code !== 'string' ||
        !/^[036]\d{5}$/.test(x.code) ||
        map.has(x.code) ||
        typeof x.name !== 'string' ||
        !/^[\p{Script=Han}A-Za-z0-9 *.-]{1,30}$/u.test(x.name)
      )
        throw Error()
      map.set(x.code, { name: x.name, quote: reading(x, date, phase) })
    }
    return map
  })
  if (maps.some((m) => m.size !== maps[0].size)) throw Error()
  return [...maps[2]].map(([code, { name, quote: final }]) => {
    const a = maps[0].get(code),
      b = maps[1].get(code)
    if (!a || !b || a.name !== name || b.name !== name) throw Error()
    const index =
      ranking && ranking.scope !== 'sample' ? ranking.rows.findIndex((r) => r.code === code) : -1
    return {
      code,
      name,
      early: a.quote,
      locked: b.quote,
      final,
      rank: index < 0 ? null : index + 1,
      rankAmount: index < 0 ? null : (ranking?.rows[index].amount ?? null),
    }
  })
}

/** Read-only first page. Never infer query time from the quote clock or publish this as a live file. */
export function parseRawRanking(raw: unknown, date: string, modified: string) {
  const input = object(raw),
    meta = object(input.meta),
    data = input.data
  const prefix =
    date.slice(0, 4) + '年' + Number(date.slice(5, 7)) + '月' + Number(date.slice(-2)) + '日'
  if (
    meta.code !== 0 ||
    meta.rang !== 'AG' ||
    meta.pageNo !== 1 ||
    meta.currentPageCount !== 100 ||
    typeof meta.total !== 'number' ||
    !Number.isSafeInteger(meta.total) ||
    meta.total < 100 ||
    typeof meta.query !== 'string' ||
    !meta.query.startsWith(prefix) ||
    !meta.query.includes('竞价金额') ||
    !/排行|从大到小|降序/.test(meta.query) ||
    !Array.isArray(data) ||
    data.length !== 100
  )
    throw Error()
  const suffix = '<br>' + date.replaceAll('-', '.') + '0#'
  const amount = '开盘金额' + suffix,
    price = '开盘价' + suffix,
    volume = '竞价量' + suffix
  const rows = data.map((r) => {
    const line = object(r)
    if (Object.keys(line).some((k) => k.startsWith('开盘金额') && k !== amount)) throw Error()
    const complete = line[price] != null && line[volume] != null
    return {
      code: line.sec_code,
      name: line.sec_name,
      [amount]: line[amount],
      ...(complete ? { open: line[price], openDate: date, [volume]: line[volume] } : {}),
    }
  })
  const ranking = parseFinal(
    {
      version: 1,
      date,
      source: 'workbuddy-tdx-mcp',
      scope: 'top100',
      total: 100,
      phase: '0925',
      pageSize: 100,
      capturedAt: modified,
      pages: [{ page: 1, rows }],
    },
    date,
  )
  const amounts = new Map(ranking.rows.map((r) => [r.code, r.amount]))
  if (rows.some((r, i) => amounts.get(String(r.code)) !== ranking.rows[i].amount)) throw Error()
  return ranking
}

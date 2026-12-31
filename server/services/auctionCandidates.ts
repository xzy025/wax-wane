import type { CandidateExtra, CandidateRow } from '../../shared/auctionPlan'
import type { readCapture } from './relayCapture'
import { validatePair } from './relayMatchedPools'
import type { Member } from './relayPools'

type History = Awaited<ReturnType<typeof readCapture>>
const extraReasons = ['自选', '消息', '板块核心', '大幅回撤']

function validateMember(member: Member) {
  if (
    typeof member.code !== 'string' ||
    !/^(?:[03648]\d{5}|92\d{4})$/.test(member.code) ||
    typeof member.name !== 'string' ||
    !/^[\p{Script=Han}a-zA-Z0-9* .-]{1,30}$/u.test(member.name.normalize('NFKC').trim())
  )
    throw Error('观察池代码或名称异常')
}

export function checkedPool(item: History[number]) {
  const { day, pool } = item
  if (
    !pool ||
    !/^\d{4}-\d\d-\d\d$/.test(day.date) ||
    !Number.isFinite(Date.parse(day.date)) ||
    new Date(day.date).toISOString().slice(0, 10) !== day.date ||
    day.poolSource !== pool.source ||
    !Number.isFinite(Date.parse(item.captured)) ||
    Date.parse(item.captured) < Date.parse(day.date + 'T15:30:00+08:00') ||
    Date.parse(pool.fetched) < Date.parse(day.date + 'T15:00:00+08:00') ||
    day.up !== pool.up?.length ||
    day.broken !== pool.broken?.length
  )
    throw Error('观察池的同源涨停与炸板名单不完整')
  validatePair(pool, day.date)
  for (const member of [...pool.up, ...pool.broken]) validateMember(member)
  return pool
}

export function buildCandidates(history: History, extras: CandidateExtra[] = []) {
  const signal = history.at(-1)
  if (!signal) throw Error('缺少观察池信号日')
  const current = checkedPool(signal)
  const warnings = new Set<string>()
  const rows = new Map<string, CandidateRow>()

  // Walk only the contiguous suffix. A missing day cannot establish a first board.
  const chain = [current]
  for (let i = history.length - 2; i >= 0; i--) {
    const prior = history[i]
    if (history[i + 1].previousDate !== prior.day.date || prior.day.date >= history[i + 1].day.date)
      break
    try {
      chain.push(checkedPool(prior))
    } catch {
      break
    }
  }
  const up = chain.map((pool) => new Map(pool.up.map((stock) => [stock.code, stock])))
  function streak(code: string, start: number) {
    for (let i = start; i < up.length; i++) {
      const stock = up[i].get(code)
      if (!stock) return i - start
      if (stock.boards != null) return stock.boards + (i - start)
    }
    warnings.add('前序涨停名单不完整，部分板数或断板无法确认。')
    return null
  }

  function include(
    stock: Member,
    priority: CandidateRow['priority'],
    reason: string,
    boards: number | null = null,
  ) {
    const existing = rows.get(stock.code)
    if (existing) {
      if (!existing.reasons.includes(reason)) existing.reasons.push(reason)
      if (priority < existing.priority) existing.priority = priority
    } else {
      rows.set(stock.code, {
        code: stock.code,
        name: stock.name.normalize('NFKC').trim(),
        priority,
        boards,
        reasons: [reason],
      })
    }
  }

  const winners = current.up.map((stock) => ({ stock, boards: streak(stock.code, 0) }))
  const complete = winners.every(({ boards }) => boards !== null)
  const high = complete ? Math.max(...winners.map(({ boards }) => boards ?? 0)) : null
  if (high !== null && signal.day.high != null && high !== signal.day.high)
    throw Error('观察池最高板与信号日统计不符')
  for (const { stock, boards } of winners) {
    if (boards === null) include(stock, 3, '昨日涨停（板数待核）')
    else if (boards === 1) include(stock, 3, '昨日首板', boards)
    else {
      include(stock, 1, '昨日连板', boards)
      if (boards === high) include(stock, 1, '昨日最高板', boards)
    }
  }
  for (const stock of current.broken) include(stock, 2, '昨日炸板')
  if (!chain[1]) warnings.add('缺少相邻前一交易日名单，未判断断板。')
  for (const stock of chain[1]?.up ?? []) {
    if (up[0].has(stock.code) || (streak(stock.code, 1) ?? 0) < 2) continue
    // Absence alone could reflect suspension. Require a traded bar or a failed limit.
    if (!rows.has(stock.code) && !Number.isFinite(signal.returns?.[stock.code])) {
      warnings.add('部分前日连板股缺少当日交易证据，未判断断板。')
      continue
    }
    include(stock, 1, '昨日断板')
  }

  for (const stock of extras) {
    validateMember(stock)
    if (!extraReasons.includes(stock.reason)) throw Error('未知观察池补充来源')
  }
  for (const stock of [...extras].sort(
    (a, b) =>
      extraReasons.indexOf(a.reason) - extraReasons.indexOf(b.reason) ||
      a.name.localeCompare(b.name, 'zh-CN'),
  ))
    include(stock, 2, stock.reason)

  const sorted = [...rows.values()].sort(
    (a, b) =>
      a.priority - b.priority ||
      (b.boards ?? 0) - (a.boards ?? 0) ||
      b.reasons.length - a.reasons.length ||
      a.code.localeCompare(b.code),
  )
  return {
    rows: sorted.slice(0, 100),
    omitted: Math.max(0, sorted.length - 100),
    warnings: [...warnings],
  }
}

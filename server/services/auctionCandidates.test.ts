import { expect, it } from 'vitest'
import type { CandidateExtra } from '../../shared/auctionPlan'
import { buildCandidates } from './auctionCandidates'
import { calculateDays } from './relayCapture'
import type { Member, Pools } from './relayPools'

function stock(code: string, boards?: number): Member {
  return { code, name: '样本' + code, boards }
}
function session(date: string, up: Member[], broken: Member[] = []): Pools {
  return { date, up, broken, fetched: date + 'T15:35:00+08:00', source: 'tdx-screener' }
}
function series(...pools: Pools[]) {
  return calculateDays(
    pools.map(({ date }) => ({
      date,
      turnover: null,
      proxyPct: null,
      advancers: null,
      decliners: null,
      returns: {},
    })),
    new Map(pools.map((p) => [p.date, p])),
  ).map((row, i) => ({ ...row, pool: pools[i], captured: pools[i].fetched }))
}
const day1 = '2026-12-24',
  day2 = '2026-12-25',
  day3 = '2026-12-28'
it('reconstructs consecutive boards, merges repeated reasons and distinguishes missing from failed', () => {
  const history = series(
    session(day1, [stock('600020', 1)]),
    session(day2, [
      stock('600020'),
      stock('600001'),
      stock('600002', 2),
      stock('600003', 3),
      stock('600004', 2),
    ]),
    session(
      day3,
      [stock('600020'), stock('600001'), stock('600005')],
      [stock('600002'), stock('600006')],
    ),
  )
  history[2].returns = { '600003': -1.3 }
  const extras: CandidateExtra[] = [
    { ...stock('600001'), name: '旧名', reason: '消息' },
    { ...stock('600001'), reason: '自选' },
    { ...stock('600001'), reason: '消息' },
    { ...stock('600006'), reason: '大幅回撤' },
    { ...stock('000001'), reason: '板块核心' },
  ]
  const before = structuredClone(history)
  const result = buildCandidates(history, extras)
  expect(history).toEqual(before)
  expect(result).toEqual(buildCandidates(history, [...extras].reverse()))
  expect(result.rows).toMatchObject([
    { code: '600020', priority: 1, boards: 3, reasons: ['昨日连板', '昨日最高板'] },
    {
      code: '600001',
      priority: 1,
      boards: 2,
      name: '样本600001',
      reasons: ['昨日连板', '自选', '消息'],
    },
    { code: '600002', priority: 1, boards: null, reasons: ['昨日炸板', '昨日断板'] },
    { code: '600003', priority: 1, boards: null, reasons: ['昨日断板'] },
    { code: '600006', priority: 2, boards: null, reasons: ['昨日炸板', '大幅回撤'] },
    { code: '000001', priority: 2, boards: null, reasons: ['板块核心'] },
    { code: '600005', priority: 3, boards: 1, reasons: ['昨日首板'] },
  ])
  expect(result.warnings.join()).toContain('交易证据')
})
it('does not bridge a missing day or infer a highest board from partial evidence', () => {
  const history = series(
    session(day1, [stock('600001', 2)]),
    session(day3, [stock('600002'), stock('000001', 2)]),
  )
  history[1].previousDate = day2
  const result = buildCandidates(history)
  expect(result.rows).toMatchObject([
    { code: '000001', boards: 2, reasons: ['昨日连板'] },
    { code: '600002', boards: null },
  ])
  expect(result.warnings.join()).toContain('未判断断板')
  history[1].previousDate = day1
  history[0].pool.source = 'tdx-bars'
  expect(buildCandidates(history).rows[1].boards).toBeNull()
})
it('fails closed for inconsistent signal-day lists even with valid extras', () => {
  for (const patch of [
    { source: 'tdx-bars' as const },
    { date: day2 },
    { up: [] },
    { up: [stock('600001'), stock('600001')] },
    { up: [stock('600001'), stock('600003')] },
    { up: [stock('600001'), stock('100000')] },
    { up: [stock('600001'), { code: '000002', name: '<img>' }] },
  ]) {
    const history = series(
      session(day3, [stock('600001', 2), stock('600002', 1)], [stock('600003')]),
    )
    Object.assign(history[0].pool, patch)
    expect(() => buildCandidates(history, [{ ...stock('000001'), reason: '自选' }])).toThrow()
  }
  const valid = series(session(day3, [stock('600001', 2)]))
  expect(() => buildCandidates(valid, [{ ...stock('0001'), reason: '自选' }])).toThrow()
  expect(() => buildCandidates([])).toThrow()
})
it('caps after deduplication with deterministic priority and stable code ordering', () => {
  const pool = session(
    day3,
    Array.from({ length: 110 }, (_, i) => stock(String(600000 + i), i === 109 ? 2 : 1)),
  )
  const extras: CandidateExtra[] = [{ ...stock('600108'), reason: '自选' }]
  const result = buildCandidates(series(pool), extras)
  expect(result.rows).toHaveLength(100)
  expect(result.omitted).toBe(10)
  expect(result.rows.slice(0, 3).map((row) => row.code)).toEqual(['600109', '600108', '600000'])
  expect(result).toEqual(buildCandidates(series({ ...pool, up: [...pool.up].reverse() }), extras))
})

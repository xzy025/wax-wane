import { expect, test } from 'vitest'
import type { RelayTrendDay } from '../../shared/relayFive'
import { buildExpectation } from './auctionExpectation'

const base: RelayTrendDay = {
  date: '2026-12-28',
  poolSource: 'tdx-bars',
  method: 'e',
  high: 3,
  consecutive: 10,
  promotion: 12,
  brokenRate: 20,
  equal: -0.4,
  first: null,
  up: null,
  broken: null,
  turnover: null,
  emotion: null,
  proxyPct: null,
  oneToTwo: null,
  twoToThree: null,
  advancers: null,
  decliners: null,
}
const today = { ...base, date: '2026-12-29' }

test('retains dated observations and counts falling broken rate as improvement', () => {
  const result = buildExpectation({ ...today, high: 4, equal: 0, brokenRate: 0 }, base)
  expect(result.phase).toBe('情绪转强')
  expect(result.evidence).toContain('2026-12-28 → 2026-12-29 · tdx-bars')
  expect(result.evidence).toContain('昨涨停今表现（等权） -0.4% → 0%')
  expect(result.evidence).toContain('炸板率 20% → 0%')
  expect(result.checks).toHaveLength(2)
  expect(result.expectation).toContain('假设')
})

test('requires at least three aligned moves and no opposing evidence', () => {
  const declines = { ...today, promotion: 0, brokenRate: 25 }
  expect(buildExpectation(declines, base).phase).toBe('方向不明')
  expect(buildExpectation(today, base).phase).toBe('方向不明')
  const weak = { ...declines, consecutive: 9 }
  expect(buildExpectation(weak, base).phase).toBe('情绪转弱')
  expect(buildExpectation({ ...weak, high: 4 }, base).phase).toBe('指标分化')
})

test('rejects missing or noncomparable sessions and mixed calculation methods', () => {
  for (const previous of [
    undefined,
    today,
    { ...base, date: '2026-12-30' },
    { ...base, method: 'c' as const },
    { ...base, poolSource: 'tdx-screener' as const },
    { ...base, poolSource: undefined },
  ]) {
    expect(buildExpectation(today, previous)).toMatchObject({ phase: '暂不判定', checks: [] })
  }
  expect(
    buildExpectation({ ...today, poolSource: 'legacy' }, { ...base, poolSource: 'legacy' }).phase,
  ).toBe('暂不判定')
})

test('never substitutes proxy values for absent or invalid observations on either day', () => {
  for (const patch of [
    { high: null },
    { consecutive: -1 },
    { promotion: 101 },
    { brokenRate: NaN },
    { equal: null, proxyPct: 2 },
  ]) {
    expect(buildExpectation({ ...today, ...patch }, base).phase).toBe('暂不判定')
    expect(buildExpectation(today, { ...base, ...patch }).phase).toBe('暂不判定')
  }
})

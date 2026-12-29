import type { RelayFive, RelayFiveRow } from '../../shared/relayFive'
import type { FiveStock } from './relayFiveRaw'

type Pool = FiveStock[] | null
export interface FiveInputs {
  up: Pool
  broken: Pool
  previous: Pool
  returns: Record<string, number>
  strictOnly?: { up: FiveStock[]; broken: FiveStock[] }
}
export interface FiveReference {
  high: number | null
  consecutive: number | null
  promotion: number | null
  brokenRate: number | null
  equal: number | null
  oneToTwo: number | null
  twoToThree: number | null
  proxyPct: number | null
  method: RelayFive['method']
}

function ratio(n: number, d: number) {
  return d
    ? { value: Math.round((n * 1000) / d) / 10, fraction: n + '/' + d }
    : { value: null, fraction: null }
}

function calculate({ up, broken, previous, returns }: FiveInputs, strict: boolean) {
  const filter = (pool: Pool) => pool && (strict ? pool.filter((s) => s.strict) : pool)
  const current = filter(up)
  const last = filter(previous)
  const failed = filter(broken)
  const known = (pool: Pool) =>
    pool?.every((s) => Number.isSafeInteger(s.boards) && Number(s.boards) > 0)
  const today = new Map(current?.map((s) => [s.code, s.boards]))
  const high =
    current && known(current)
      ? current.reduce((max, s) => Math.max(max, Number(s.boards)), 0)
      : null
  const consecutive =
    current && known(current) ? current.filter((s) => Number(s.boards) > 1).length : null
  function advance(from?: number) {
    if (!current || !last || (from && !known(last))) return ratio(0, 0)
    const cohort = from ? last.filter((s) => s.boards === from) : last
    const hits = cohort.filter((s) => today.has(s.code))
    // A resumed stock that was absent from the previous pool is never a promotion.
    if (from && hits.some((s) => today.get(s.code) !== from + 1)) return ratio(0, 0)
    return ratio(hits.length, cohort.length)
  }
  const changes = last?.map((stock) => returns[stock.code]) ?? []
  const covered = changes.filter(Number.isFinite)
  // The screener reports percentage points. Sum integer millionths to avoid
  // rounding halfway values such as (1.00 + 1.01) / 2 down to 1.00.
  const total = covered.reduce((sum, n) => sum + Math.round(n * 1e6), 0)
  const equal =
    changes.length && covered.length === changes.length && Number.isSafeInteger(total)
      ? (Math.sign(total) * Math.round(Math.abs(total) / (covered.length * 10000))) / 100
      : null
  return {
    high: { value: high, fraction: null },
    consecutive: { value: consecutive, fraction: null },
    promotion: advance(),
    brokenRate:
      current && failed ? ratio(failed.length, current.length + failed.length) : ratio(0, 0),
    equal: {
      value: equal,
      fraction: changes.length ? covered.length + '/' + changes.length : null,
    },
    oneToTwo: advance(1),
    twoToThree: advance(2),
  }
}

export function computeRelayFive(
  inputs: FiveInputs,
  reference: FiveReference | null,
  previousDate: string | null,
): RelayFive {
  const warnings: string[] = []
  function unique(pool: Pool, label: string) {
    if (pool && new Set(pool.map((s) => s.code)).size !== pool.length) {
      warnings.push(label + '存在重复代码，已停用该名单。')
      return null
    }
    return pool
  }
  let up = unique(inputs.up, '涨停名单')
  let broken = unique(inputs.broken, '炸板名单')
  const previous = previousDate ? unique(inputs.previous, '前日涨停名单') : null
  const codes = new Set(up?.map((s) => s.code))
  if (broken?.some((s) => codes.has(s.code))) {
    warnings.push('涨停与炸板名单交叉，当日名单暂停使用。')
    up = broken = null
  }
  if (!up) warnings.push('缺原①完整涨停名单。')
  if (!broken) warnings.push('缺原①完整炸板名单。')
  if (!previous) warnings.push('缺上个交易日完整涨停名单。')
  const checked = { ...inputs, up, broken, previous }
  const raw = calculate(checked, false)
  const strict = calculate({ ...checked, ...inputs.strictOnly }, true)
  if (up && raw.high.value == null)
    warnings.push('板数不全，最高板、连板数或分档晋级率可能不可算。')
  if (previous?.length && raw.equal.value == null)
    warnings.push('昨涨停股当日涨跌幅覆盖 ' + raw.equal.fraction + '，不以部分样本计算原①等权。')
  if (reference?.method === 'c') warnings.push('台账晋级率为分档换算 c，不与逐票交集判定一致性。')
  const rows: RelayFiveRow[] = []
  function add(id: keyof typeof raw, label: string, unit: string, scope: RelayFiveRow['scope']) {
    const ref = reference?.[id] ?? null
    const result =
      scope === 'raw'
        ? raw[id].value
        : scope === 'strict' && reference?.method === 'e'
          ? strict[id].value
          : null
    rows.push({
      id,
      label,
      unit,
      scope,
      reference: ref,
      raw: raw[id].value,
      strict: strict[id].value,
      rawFraction: raw[id].fraction,
      strictFraction: strict[id].fraction,
      comparison:
        ref == null || result == null ? 'unavailable' : result === ref ? 'match' : 'different',
    })
  }
  add('high', '最高板', '板', 'raw')
  add('consecutive', '连板家数', '家', 'raw')
  add('promotion', '晋级率', '%', 'strict')
  add('brokenRate', '炸板率', '%', 'raw')
  add('equal', '昨涨停今表现（等权）', '%', 'unknown')
  add('oneToTwo', '一进二', '%', 'strict')
  add('twoToThree', '二进三', '%', 'strict')
  return {
    rows,
    previousDate,
    proxyPct: reference?.proxyPct ?? null,
    method: reference?.method ?? null,
    sources: [],
    warnings,
  }
}

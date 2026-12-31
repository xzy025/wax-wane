import type { AuctionPlan } from '../../shared/auctionPlan'
import type { RelayTrendDay } from '../../shared/relayFive'

type Sentiment = NonNullable<AuctionPlan['sentiment']>

const metrics = [
  ['high', '最高板', '板'],
  ['consecutive', '连板家数', '家'],
  ['promotion', '晋级率（严格口径）', '%'],
  ['brokenRate', '炸板率', '%'],
  ['equal', '昨涨停今表现（等权）', '%'],
] as const

function unavailable(reason: string): Sentiment {
  return {
    phase: '暂不判定',
    expectation: '缺少可比证据，暂不生成次日假设。',
    evidence: [reason],
    checks: [],
  }
}

// Calendar adjacency is checked by the caller before the two sessions are compared.
export function buildExpectation(
  current: RelayTrendDay,
  previous: RelayTrendDay | undefined,
): Sentiment {
  if (!previous || previous.date >= current.date) return unavailable('缺少有效的前一交易日。')
  const source = current.poolSource
  if ((source !== 'tdx-bars' && source !== 'tdx-screener') || source !== previous.poolSource)
    return unavailable('两日名单来源不同或未核实。')
  if (current.method !== 'e' || previous.method !== 'e')
    return unavailable('两日晋级率须采用逐票交集。')

  const evidence = [previous.date + ' → ' + current.date + ' · ' + source]
  let improving = 0
  let worsening = 0
  for (const [key, label, unit] of metrics) {
    const before = previous[key]
    const after = current[key]
    for (const day of [previous, current]) {
      const n = day[key]
      if (
        n === null ||
        !Number.isFinite(n) ||
        (unit !== '%' && (!Number.isSafeInteger(n) || n < 0)) ||
        ((key === 'promotion' || key === 'brokenRate') && (n < 0 || n > 100))
      )
        return unavailable(day.date + ' ' + label + '缺失或异常。')
    }
    const change = (Number(after) - Number(before)) * (key === 'brokenRate' ? -1 : 1)
    if (change > 0) improving++
    if (change < 0) worsening++
    evidence.push(label + ' ' + before + unit + ' → ' + after + unit)
  }

  // Descriptive research rule, not calibrated against future returns.
  const stronger = improving >= 3 && !worsening
  const weaker = worsening >= 3 && !improving
  evidence.push(
    '改善 ' + improving + ' 项，走弱 ' + worsening + ' 项。至少三项同向且无反向变化才判定方向。',
  )
  return {
    phase: stronger
      ? '情绪转强'
      : weaker
        ? '情绪转弱'
        : improving && worsening
          ? '指标分化'
          : '方向不明',
    expectation: stronger
      ? '若次日连板股竞价高开家数多于低开家数，则支持情绪继续转强的假设。'
      : weaker
        ? '若次日连板股竞价低开家数多于高开家数，则支持弱势延续的假设。'
        : '研究假设待定，观察次日竞价是否形成一致方向。',
    evidence,
    checks: [
      '核对当日连板股次日竞价价与前收盘价，名单为空或价格缺失时不验证。',
      '单独核对最高板次日竞价表现，记录与连板股整体方向是否一致。',
    ],
  }
}

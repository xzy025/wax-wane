import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from 'fs'
import { basename, dirname, join } from 'path'
import { readFrozenLadderSignal, type LadderSignalPin } from './ladderSignal'
import { activeTradingCalendar, nextConfirmedTradingDate, type TradingCalendar } from './tradingCalendar'

type JsonRecord = Record<string, unknown>

export interface PromotionRow {
  code: string
  name: string
  population: 'formal' | 'wait-open'
  promotionLane: string
  fromBoards: number
  resultStatus: 'promoted' | 'failed' | 'unresolved'
  promoted: boolean | null
  candidateRank: number | null
  promotionScore?: number | null
  marketCycle?: string | null
  sizeBucket?: string | null
  heightTier?: string | null
  repairState?: string | null
  tradable?: boolean | null
  /** Diagnostic mark only; never an executable trade result. */
  nextDayOpenToCloseMark?: number | null
  markPositive?: boolean | null
  realizedNetReturnPct?: number | null
  /** @deprecated use nextDayOpenToCloseMark. */
  openToClosePct?: number | null
  mfePct?: number | null
  maePct?: number | null
}

export interface PromotionInput extends Partial<LadderSignalPin> {
  signalDate: string
  tradeDate: string
  ruleVersion: string
  sourcePath: string
  rows: PromotionRow[]
}

export interface PromotionMetric {
  total: number
  valid: number
  promoted: number
  failed: number
  unresolved: number
  promotionRate: number | null
  coverage: number
  ci95Low: number | null
  ci95High: number | null
}

export interface PromotionGroup extends PromotionMetric {
  key: string
  label: string
}

export interface TradeMetric {
  observations: number
  tradable: number
  wins: number
  losses: number
  winRate: number | null
  markPositiveRate: number | null
  averageOpenToClosePct: number | null
  averageNextDayOpenToCloseMark: number | null
  realizedNetReturnPct: number | null
  averageMfePct: number | null
  averageMaePct: number | null
}

interface CalibrationSample {
  ruleVersion: string
  signalDays: number
  validFormalCandidates: number
  formalCandidates: number
  coverage: number
  ready: boolean
}

export interface PromotionReview {
  generatedAt: string
  ruleVersions: string[]
  latestSignalDate: string | null
  latestTradeDate: string | null
  sample: {
    signalDays: number
    formalCandidates: number
    validFormalCandidates: number
    unresolvedFormalCandidates: number
  }
  overall: PromotionMetric
  waitOpen: PromotionMetric
  trade: TradeMetric
  byLane: Array<PromotionGroup & { fromBoards: number }>
  byScoreBucket: PromotionGroup[]
  byMarketCycle: PromotionGroup[]
  byHeightTier: PromotionGroup[]
  bySizeBucket: PromotionGroup[]
  calibration: {
    status: 'early' | 'developing' | 'calibration-ready'
    ready: boolean
    ruleVersion: string | null
    byRuleVersion: CalibrationSample[]
    minimumCoverage: number
    minimumSignalDays: number
    minimumFormalCandidates: number
    note: string
  }
  recommendations: string[]
  sources: Array<{
    signalDate: string
    tradeDate: string
    ruleVersion: string
    sourcePath: string
    signalRevision?: number
    signalHash?: string
    formalCandidates: number
    formalPromotionRate: number | null
  }>
}

export interface PromotionReviewPaths {
  jsonPath: string
  markdownPath: string
}

const r2 = (value: number) => Math.round(value * 100) / 100

function asRecord(value: unknown): JsonRecord | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : null
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function safeDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value)
}

function versionRank(value: string): number {
  const match = value.match(/v(\d+)/i)
  return match ? Number(match[1]) : 0
}

function newerInput(next: PromotionInput, current: PromotionInput): boolean {
  const nextRank = versionRank(next.ruleVersion)
  const currentRank = versionRank(current.ruleVersion)
  if (nextRank !== currentRank) return nextRank > currentRank
  return next.sourcePath > current.sourcePath
}

function normalizeRow(value: unknown): PromotionRow | null {
  const row = asRecord(value)
  if (!row) return null
  const status = row.resultStatus === 'promoted' && row.promoted === true ? 'promoted'
    : row.resultStatus === 'failed' && row.promoted === false ? 'failed' : 'unresolved'
  const fromBoards = asNumber(row.fromBoards)
  if (!asString(row.code) || fromBoards == null) return null
  if (row.population !== 'formal' && row.population !== 'wait-open') return null
  const population = row.population
  const candidateRank = asNumber(row.candidateRank)
  return {
    code: asString(row.code),
    name: asString(row.name, asString(row.code)),
    population,
    promotionLane: asString(row.promotionLane, `${fromBoards}进${fromBoards + 1}`),
    fromBoards,
    resultStatus: status,
    promoted: status === 'promoted' ? true : status === 'failed' ? false : null,
    candidateRank,
    promotionScore: asNumber(row.promotionScore),
    marketCycle: asString(row.marketCycle) || null,
    sizeBucket: asString(row.sizeBucket) || null,
    heightTier: asString(row.heightTier) || null,
    repairState: asString(row.repairState) || null,
    tradable: typeof row.tradable === 'boolean' ? row.tradable : null,
    nextDayOpenToCloseMark: asNumber(row.nextDayOpenToCloseMark) ?? asNumber(row.openToClosePct),
    markPositive: typeof row.markPositive === 'boolean'
      ? row.markPositive
      : asNumber(row.nextDayOpenToCloseMark) != null || asNumber(row.openToClosePct) != null
        ? (asNumber(row.nextDayOpenToCloseMark) ?? asNumber(row.openToClosePct) ?? 0) > 0
        : null,
    realizedNetReturnPct: asNumber(row.realizedNetReturnPct),
    openToClosePct: asNumber(row.openToClosePct),
    mfePct: asNumber(row.mfePct),
    maePct: asNumber(row.maePct),
  }
}

function collectFiles(root: string, predicate: (name: string) => boolean): string[] {
  if (!existsSync(root)) return []
  const out: string[] = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name)
    if (entry.isDirectory()) out.push(...collectFiles(path, predicate))
    else if (entry.isFile() && predicate(entry.name)) out.push(path)
  }
  return out
}

function readJson(path: string): JsonRecord | null {
  try {
    return asRecord(JSON.parse(readFileSync(path, 'utf8')))
  } catch {
    return null
  }
}

function unresolved(row: PromotionRow): PromotionRow {
  return {
    ...row, resultStatus: 'unresolved', promoted: null, tradable: null, realizedNetReturnPct: null,
    nextDayOpenToCloseMark: null, openToClosePct: null, markPositive: null, mfePct: null, maePct: null,
  }
}

function toPromotionInput(path: string, calendar: TradingCalendar): PromotionInput | null {
  const value = readJson(path)
  if (!value || !Array.isArray(value.rows)) return null
  const signalDate = asString(value.signalDate)
  const tradeDate = asString(value.tradeDate)
  const ruleVersion = asString(value.ruleVersion, 'unknown')
  if (!safeDate(signalDate) || !safeDate(tradeDate)) return null
  const ref = {
    signalDate, tradeDate, ruleVersion, signalRevision: asNumber(value.signalRevision) ?? undefined,
    signalHash: asString(value.signalHash),
  }
  const frozen = basename(path) === `outcome-${ruleVersion}.json`
    ? readFrozenLadderSignal(dirname(path), ref, 'verify', calendar) : null
  const rows = value.rows.map(normalizeRow).filter((row): row is PromotionRow => !!row)
  const input = { signalDate, tradeDate, ruleVersion, sourcePath: path }
  // Legacy/mismatched signals remain visible as unresolved. Never reconstruct
  // scores from a newer version, latest revision, or an unpinned analysis.
  if (!frozen) return { ...input, rows: rows.map(unresolved) }
  const { analysis, signalHash, signalRevision } = frozen
  const stocks = new Map(analysis.stocks.map((stock) => [stock.code, stock]))
  const formal = analysis.nextDayCandidates ?? analysis.stocks.filter((stock) => stock.state === 'candidate')
  const expected = new Set(formal.map((stock) => stock.code))
  const checked = rows.map((row) => {
    const stock = stocks.get(row.code)
    const score = asNumber(stock?.promotionScore) ?? asNumber(stock?.score)
    if (!stock || stock.consecutiveDays !== row.fromBoards || expected.has(row.code) !== (row.population === 'formal') ||
        score == null || (row.promotionScore != null && row.promotionScore !== score)) {
      return unresolved({ ...row, promotionScore: null })
    }
    return { ...row, promotionScore: score }
  })
  // Missing outcome rows cannot silently shrink the coverage denominator.
  const observed = new Set(rows.filter((row) => row.population === 'formal').map((row) => row.code))
  for (const stock of formal) {
    if (!observed.has(stock.code)) checked.push({
      code: stock.code, name: stock.name, fromBoards: stock.consecutiveDays,
      promotionLane: stock.promotionLane ?? `${stock.consecutiveDays}进${stock.consecutiveDays + 1}`,
      promotionScore: stock.promotionScore ?? stock.score, candidateRank: stock.candidateRank ?? null,
      population: 'formal', resultStatus: 'unresolved', promoted: null,
    })
  }
  return { ...input, signalHash, signalRevision, rows: checked }
}

export function loadPromotionInputs(ladderRoot: string): PromotionInput[] {
  const files = collectFiles(ladderRoot, (name) => /^outcome-limit-ladder-v\d+\.json$/i.test(name))
  const calendar = activeTradingCalendar()
  return files.sort().map((path) => toPromotionInput(path, calendar))
    .filter((input): input is PromotionInput => !!input)
}

// Treat a day, version, population and symbol as one observation. Repeated files
// do not add evidence; conflicting labels or pins are not resolved by file order.
function uniqueInputs(inputs: PromotionInput[]): PromotionInput[] {
  const calendar = activeTradingCalendar()
  const groups = new Map<string, { input: PromotionInput; rows: Map<string, PromotionRow>; conflict: boolean }>()
  for (const input of inputs) {
    const key = `${input.signalDate}:${input.ruleVersion}`
    const group = groups.get(key) ?? { input, rows: new Map<string, PromotionRow>(), conflict: false }
    group.conflict ||= input.tradeDate !== group.input.tradeDate || input.signalHash !== group.input.signalHash ||
      input.signalRevision !== group.input.signalRevision || nextConfirmedTradingDate(input.signalDate, calendar) !== input.tradeDate
    for (const row of input.rows) {
      const id = `${row.population}:${row.code}`
      const prior = group.rows.get(id)
      const consistent = (row.resultStatus === 'promoted' && row.promoted === true) ||
        (row.resultStatus === 'failed' && row.promoted === false)
      const valid = consistent && /^\d{6}$/.test(row.code) && Number.isSafeInteger(row.fromBoards) && row.fromBoards > 0
      const duplicate = prior && (prior.resultStatus !== row.resultStatus || prior.promotionScore !== row.promotionScore || prior.fromBoards !== row.fromBoards)
      group.rows.set(id, !valid || duplicate ? unresolved(row) : row)
    }
    groups.set(key, group)
  }
  return [...groups.values()].map(({ input, rows, conflict }) => ({
    ...input, rows: conflict ? [...rows.values()].map(unresolved) : [...rows.values()],
  })).sort((a, b) => a.signalDate.localeCompare(b.signalDate))
}

const minimumSignalDays = 120
const minimumFormalCandidates = 300
// Conservative research-only gate. Test the unrounded fraction, not the UI text.
const minimumCoverage = 95

function calibrationFor(inputs: PromotionInput[]): PromotionReview['calibration'] {
  const versions = [...new Set(inputs.map((input) => input.ruleVersion))].sort((a, b) => versionRank(b) - versionRank(a))
  const byRuleVersion = versions.map((ruleVersion): CalibrationSample => {
    const samples = inputs.filter((input) => input.ruleVersion === ruleVersion)
    let signalDays = 0
    let valid = 0
    let total = 0
    for (const input of samples) {
      const formal = input.rows.filter((row) => row.population === 'formal')
      const resolved = formal.filter((row) => row.resultStatus !== 'unresolved' && Number.isFinite(row.promotionScore))
      if (resolved.length) signalDays++
      total += formal.length
      valid += resolved.length
    }
    return {
      ruleVersion, signalDays, validFormalCandidates: valid, formalCandidates: total,
      coverage: total ? r2(100 * valid / total) : 0,
      ready: /^limit-ladder-v[1-9]\d*$/.test(ruleVersion) && signalDays >= minimumSignalDays &&
        valid >= minimumFormalCandidates && valid * 100 >= minimumCoverage * total,
    }
  })
  const latest = byRuleVersion[0]
  const ready = latest?.ready ?? false
  const status = ready ? 'calibration-ready'
    : latest && latest.signalDays >= 20 && latest.validFormalCandidates >= 50 ? 'developing' : 'early'
  const summary = latest ? `${latest.ruleVersion}：${latest.signalDays} 个有效信号日、${latest.validFormalCandidates}/${latest.formalCandidates} 个有效正式候选，覆盖率 ${latest.coverage}%。` : ''
  return {
    ruleVersion: latest?.ruleVersion ?? null, byRuleVersion, ready, status,
    minimumSignalDays, minimumFormalCandidates, minimumCoverage,
    note: summary + (ready ? '仅允许受控研究，仍需保留留出期。'
      : '未达到同一版本 120 个有效信号日、300 个有效正式候选和 95% 覆盖率的研究门槛，只做描述性复盘。'),
  }
}

function wilsonInterval(promoted: number, valid: number): [number | null, number | null] {
  if (valid <= 0) return [null, null]
  const z = 1.96
  const p = promoted / valid
  const denominator = 1 + (z * z) / valid
  const center = (p + (z * z) / (2 * valid)) / denominator
  const margin =
    (z / denominator) * Math.sqrt((p * (1 - p)) / valid + (z * z) / (4 * valid * valid))
  return [r2(Math.max(0, center - margin) * 100), r2(Math.min(1, center + margin) * 100)]
}

function metric(rows: PromotionRow[]): PromotionMetric {
  const validRows = rows.filter((row) => row.resultStatus !== 'unresolved')
  const promoted = validRows.filter((row) => row.resultStatus === 'promoted').length
  const [ci95Low, ci95High] = wilsonInterval(promoted, validRows.length)
  return {
    total: rows.length,
    valid: validRows.length,
    promoted,
    failed: validRows.length - promoted,
    unresolved: rows.length - validRows.length,
    promotionRate: validRows.length ? r2((promoted / validRows.length) * 100) : null,
    coverage: rows.length ? r2((validRows.length / rows.length) * 100) : 0,
    ci95Low,
    ci95High,
  }
}

function groupMetric(key: string, label: string, rows: PromotionRow[]): PromotionGroup {
  return { key, label, ...metric(rows) }
}

function groupsBy(
  rows: PromotionRow[],
  selector: (row: PromotionRow) => string | null | undefined,
): PromotionGroup[] {
  const grouped = new Map<string, PromotionRow[]>()
  for (const row of rows) {
    const key = selector(row) ?? 'unknown'
    grouped.set(key, [...(grouped.get(key) ?? []), row])
  }
  return [...grouped.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, values]) => groupMetric(key, key, values))
}

function scoreBucket(score: number | null | undefined): string {
  if (score == null) return 'unknown'
  if (score < 65) return '<65'
  if (score < 75) return '65-74'
  if (score < 85) return '75-84'
  return '85+'
}

function average(values: Array<number | null>): number | null {
  const valid = values.filter((value): value is number => value != null && Number.isFinite(value))
  return valid.length ? r2(valid.reduce((sum, value) => sum + value, 0) / valid.length) : null
}

function tradeMetric(rows: PromotionRow[]): TradeMetric {
  const tradableRows = rows.filter((row) => row.tradable === true)
  const observations = tradableRows.filter((row) => row.nextDayOpenToCloseMark != null || row.openToClosePct != null)
  const markValues = observations.map((row) => row.nextDayOpenToCloseMark ?? row.openToClosePct ?? null)
  const wins = observations.filter((row) => row.markPositive ?? ((row.nextDayOpenToCloseMark ?? row.openToClosePct ?? 0) > 0)).length
  const netValues = tradableRows.map((row) => row.realizedNetReturnPct ?? null)
    .filter((value): value is number => value != null && Number.isFinite(value))
  return {
    observations: observations.length,
    tradable: tradableRows.length,
    wins,
    losses: observations.length - wins,
    winRate: observations.length ? r2((wins / observations.length) * 100) : null,
    markPositiveRate: observations.length ? r2((wins / observations.length) * 100) : null,
    averageOpenToClosePct: average(markValues),
    averageNextDayOpenToCloseMark: average(markValues),
    realizedNetReturnPct: netValues.length ? average(netValues) : null,
    averageMfePct: average(tradableRows.map((row) => row.mfePct ?? null)),
    averageMaePct: average(tradableRows.map((row) => row.maePct ?? null)),
  }
}


function buildRecommendations(
  overall: PromotionMetric,
  byLane: Array<PromotionGroup & { fromBoards: number }>,
  byScoreBucket: PromotionGroup[],
  calibration: PromotionReview['calibration'],
  trade: TradeMetric,
): string[] {
  const recommendations: string[] = []
  if (!calibration.ready || calibration.byRuleVersion.length !== 1) {
    return [calibration.note, '跨版本汇总只用于描述；不得混合样本调整权重或门槛。']
  }
  const laneReady = byLane.filter((group) => group.valid >= 5 && group.promotionRate != null)
  if (laneReady.length >= 2) {
    const best = [...laneReady].sort((a, b) => (b.promotionRate ?? 0) - (a.promotionRate ?? 0))[0]
    const worst = [...laneReady].sort((a, b) => (a.promotionRate ?? 0) - (b.promotionRate ?? 0))[0]
    recommendations.push(`分层复核：${best.label}当前晋级率${best.promotionRate}%；${worst.label}当前晋级率${worst.promotionRate}%，优先检查其环境闸门和候选阈值。`)
  } else {
    recommendations.push('各晋级层有效样本尚不足5个，暂不据此调整1进2、2进3等层级权重。')
  }
  const scoreReady = byScoreBucket.filter((group) => group.valid >= 5 && group.promotionRate != null)
  if (scoreReady.length >= 2 && overall.promotionRate != null) {
    const best = [...scoreReady].sort((a, b) => (b.promotionRate ?? 0) - (a.promotionRate ?? 0))[0]
    const worst = [...scoreReady].sort((a, b) => (a.promotionRate ?? 0) - (b.promotionRate ?? 0))[0]
    recommendations.push(`分数校准：比较${best.label}与${worst.label}相对总体${overall.promotionRate}%，达到足够样本后再调整 promotionScore 门槛。`)
  } else {
    recommendations.push('分数段样本仍不足，先积累同一规则版本的正式候选结果，再做分数校准。')
  }
  if (trade.observations === 0) {
    recommendations.push('当前没有次日开收标记收益观测，暂不能计算标记正收益率。')
  } else {
    recommendations.push(`次日开收标记正收益率${trade.markPositiveRate}%，样本${trade.observations}；该指标不是可实现交易胜率。`)
  }
  return recommendations
}

export function buildPromotionReview(rawInputs: PromotionInput[]): PromotionReview {
  const distinct = uniqueInputs(rawInputs)
  const calibration = calibrationFor(distinct)
  const selected = new Map<string, PromotionInput>()
  for (const input of distinct) {
    const current = selected.get(input.signalDate)
    if (!current || newerInput(input, current)) selected.set(input.signalDate, input)
  }
  const inputs = [...selected.values()]
  const formalRows = inputs.flatMap((input) => input.rows.filter((row) => row.population === 'formal'))
  const waitOpenRows = inputs.flatMap((input) => input.rows.filter((row) => row.population === 'wait-open'))
  const byLane = [...new Set(formalRows.map((row) => row.fromBoards))]
    .sort((a, b) => a - b)
    .map((fromBoards) => ({
      fromBoards,
      ...groupMetric(`${fromBoards}进${fromBoards + 1}`, `${fromBoards}进${fromBoards + 1}`, formalRows.filter((row) => row.fromBoards === fromBoards)),
    }))
  const byScoreBucket = groupsBy(formalRows, (row) => scoreBucket(row.promotionScore))
  const byMarketCycle = groupsBy(formalRows, (row) => row.marketCycle)
  const byHeightTier = groupsBy(formalRows, (row) => row.heightTier)
  const bySizeBucket = groupsBy(formalRows, (row) => row.sizeBucket)
  const overall = metric(formalRows)
  const trade = tradeMetric(formalRows)
  return {
    generatedAt: new Date().toISOString(),
    ruleVersions: calibration.byRuleVersion.map((sample) => sample.ruleVersion),
    latestSignalDate: inputs.at(-1)?.signalDate ?? null,
    latestTradeDate: inputs.at(-1)?.tradeDate ?? null,
    sample: {
      signalDays: inputs.length,
      formalCandidates: formalRows.length,
      validFormalCandidates: overall.valid,
      unresolvedFormalCandidates: overall.unresolved,
    },
    overall,
    waitOpen: metric(waitOpenRows),
    trade,
    byLane,
    byScoreBucket,
    byMarketCycle,
    byHeightTier,
    bySizeBucket,
    calibration,
    recommendations: buildRecommendations(overall, byLane, byScoreBucket, calibration, trade),
    sources: inputs.map((input) => ({
      signalDate: input.signalDate,
      tradeDate: input.tradeDate,
      ruleVersion: input.ruleVersion,
      sourcePath: input.sourcePath,
      signalRevision: input.signalRevision,
      signalHash: input.signalHash,
      formalCandidates: input.rows.filter((row) => row.population === 'formal').length,
      formalPromotionRate: metric(input.rows.filter((row) => row.population === 'formal')).promotionRate,
    })),
  }
}

function pct(value: number | null): string {
  return value == null ? '--' : `${value.toFixed(2)}%`
}

function renderMetricRow(label: string, value: PromotionMetric): string {
  return `| ${label} | ${value.total} | ${value.valid} | ${value.promoted} | ${value.failed} | ${value.unresolved} | ${pct(value.promotionRate)} | ${pct(value.coverage)} | ${pct(value.ci95Low)}–${pct(value.ci95High)} |`
}

export function renderPromotionReviewMarkdown(review: PromotionReview): string {
  const laneRows = review.byLane
    .map((group) => renderMetricRow(group.label, group))
    .join('\n')
  const scoreRows = review.byScoreBucket
    .map((group) => renderMetricRow(group.label, group))
    .join('\n')
  return `# 连板天梯候选晋级统计与复盘

> 更新：${review.generatedAt}；规则版本：${review.ruleVersions.join('、') || '--'}

## 一、总体结果

- 样本：${review.sample.signalDays} 个信号日，正式候选 ${review.sample.formalCandidates} 个。
- 正式候选晋级率：${pct(review.overall.promotionRate)}；有效覆盖率：${pct(review.overall.coverage)}；95% Wilson 区间：${pct(review.overall.ci95Low)}–${pct(review.overall.ci95High)}。
- 等待开板观察单单独统计：${pct(review.waitOpen.promotionRate)}，不混入正式候选总体。
  - 次日开收标记：样本${review.trade.observations}，正收益率${pct(review.trade.markPositiveRate)}，平均标记收益${pct(review.trade.averageNextDayOpenToCloseMark)}；可实现净收益另行记录，不能与标记收益混称。
- 校准状态：${review.calibration.status}。${review.calibration.note}

| 分组 | 总数 | 有效 | 晋级 | 失败 | 未解析 | 晋级率 | 覆盖率 | 95%区间 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
${renderMetricRow('正式候选', review.overall)}
${renderMetricRow('等待开板', review.waitOpen)}

## 二、次日标记收益（非可实现交易结果）

- 定义：nextDayOpenToCloseMark = (nextDayClose - nextDayOpen) / nextDayOpen；它只描述次日价格路径，不证明开盘排队成交，也不代表 T+1 当日可卖。

| 有成交事实 | 收益观测 | 标记正收益 | 标记负收益 | 标记正收益率 | 平均开收标记 | 平均MFE | 平均MAE |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| ${review.trade.tradable} | ${review.trade.observations} | ${review.trade.wins} | ${review.trade.losses} | ${pct(review.trade.markPositiveRate)} | ${pct(review.trade.averageNextDayOpenToCloseMark)} | ${pct(review.trade.averageMfePct)} | ${pct(review.trade.averageMaePct)} |

## 三、按晋级层

| 晋级层 | 总数 | 有效 | 晋级 | 失败 | 未解析 | 晋级率 | 覆盖率 | 95%区间 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
${laneRows || '| -- | 0 | 0 | 0 | 0 | 0 | -- | 0.00% | -- |'}

## 四、按晋级分数段

| 分数段 | 总数 | 有效 | 晋级 | 失败 | 未解析 | 晋级率 | 覆盖率 | 95%区间 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
${scoreRows || '| -- | 0 | 0 | 0 | 0 | 0 | -- | 0.00% | -- |'}

## 五、复盘动作

${review.recommendations.map((item) => `- ${item}`).join('\n')}

## 六、数据口径

- 正式候选：天梯 population=formal，只统计次日是否达到目标连板数。
- 晋级率：晋级 ÷ 有效结果；未解析结果不进入分母，但计入覆盖率。
- 总体复盘按信号日保留最高版本；校准按规则版本分别计数，仅最高版本决定当前状态。每个正式候选在同一信号日、同一版本内按代码去重。
- 归档必须匹配次一交易日及事前冻结的版本、修订和 SHA-256；缺失或冲突标为未解析。只有可核对评分且已解析的正式候选计入校准；研究门槛为 120 个有效信号日、300 个有效候选、覆盖率至少 95%。
- 本报告用于研究和受控实验，不直接修改战法参数，也不构成交易建议。
`
}

export function writePromotionReview(
  ladderRoot: string,
  review: PromotionReview,
): PromotionReviewPaths {
  mkdirSync(ladderRoot, { recursive: true })
  const jsonPath = join(ladderRoot, 'promotion-review.json')
  const markdownPath = join(ladderRoot, 'promotion-review.md')
  const jsonTemp = `${jsonPath}.tmp`
  const markdownTemp = `${markdownPath}.tmp`
  writeFileSync(jsonTemp, JSON.stringify(review, null, 2), 'utf8')
  writeFileSync(markdownTemp, renderPromotionReviewMarkdown(review), 'utf8')
  renameSync(jsonTemp, jsonPath)
  renameSync(markdownTemp, markdownPath)
  return { jsonPath, markdownPath }
}

export function readPromotionReview(ladderRoot: string): PromotionReview | null {
  const path = join(ladderRoot, 'promotion-review.json')
  if (!existsSync(path)) return null
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as PromotionReview
  } catch {
    return null
  }
}


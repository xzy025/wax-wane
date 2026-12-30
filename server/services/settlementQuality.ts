import { todayShanghai } from '../lib/time'
import { captureTime, confirmedSession, inSettlementWindow, type MarketCapture } from './settlementClock'
import { nextConfirmedTradingDate } from './tradingCalendar'

export type CaptureKind = 'structure' | 'tempo' | 'review'
export type ArchiveKind = CaptureKind | 'screener' | 'forward' | 'ladder'
type RecordValue = Record<string, unknown>
const object = (value: unknown): RecordValue => value && typeof value === 'object' ? value as RecordValue : {}
const nonempty = (value: unknown): value is unknown[] => Array.isArray(value) && value.length > 0

export type LadderIdentity = { name: string; version: number; revision: number }

/** Decide from names first: a corrupt or conflicting latest revision cannot
 * silently resurrect an earlier, apparently healthy analysis. */
export function latestLadderIdentity(names: string[]): LadderIdentity | null {
  const ranked = names.flatMap((name) => {
    const m = /^analysis-limit-ladder-v(\d+)(?:-r(\d+))?\.json$/.exec(name)
    return m ? [{ name, version: Number(m[1]), revision: Number(m[2] ?? 1) }] : []
  }).sort((a, b) => b.version - a.version || b.revision - a.revision)
  const latest = ranked[0]
  if (!latest || !Number.isSafeInteger(latest.version) || !Number.isSafeInteger(latest.revision) ||
      latest.revision < 1 || latest.version < 1 ||
      (ranked[1]?.revision === latest.revision && ranked[1].version === latest.version)) return null
  return latest
}

export function matchesLadderIdentity(value: unknown, identity: LadderIdentity): boolean {
  const item = object(value)
  return item.ruleVersion === 'limit-ladder-v' + identity.version && (item.revision ?? 1) === identity.revision &&
    item.archived === true
}

function validLadderTime(value: RecordValue, date: string, now: number): boolean {
  const received = captureTime(object(value.quality).receivedAt)
  const generated = captureTime(value.generatedAt)
  if (!confirmedSession(date) || !(received >= Date.parse(date + 'T15:00:00+08:00') && received <= generated &&
      generated <= now && todayShanghai(received) === date)) return false
  if (todayShanghai(generated) === date) return true
  // Frozen LHB enrichment may create a revision until the next confirmed
  // session's auction. It must still point back to the original close.
  const revision = value.revision
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 2 ||
      typeof value.supersedes !== 'string' || typeof value.ruleVersion !== 'string' ||
      !/^limit-ladder-v\d+$/.test(value.ruleVersion) || value.archived !== true) return false
  const suffix = revision === 2 ? '' : '-r' + (revision - 1)
  if (value.supersedes.split(/[\\/]/).at(-1) !== 'analysis-' + value.ruleVersion + suffix + '.json') return false
  const next = nextConfirmedTradingDate(date)
  return next !== null && generated < Date.parse(next + 'T09:15:00+08:00')
}

function validCapture(value: RecordValue, date: string, kind: CaptureKind, now: number) {
  const capture = object(value.capture)
  const started = captureTime(capture.startedAt)
  const observed = captureTime(capture.observedAt)
  const generated = captureTime(value.generatedAt)
  // The core input can have been read by a different consumer of the same
  // post-close cache. Neither side of the cache may originate before the cutoff.
  if (value.archiveStage !== 'settled' || capture.version !== 1 ||
      typeof capture.calendarSource !== 'string' || !capture.calendarSource.trim() ||
      !(started <= generated && observed <= generated && generated <= now) ||
      ![started, observed, generated].every((ms) => inSettlementWindow(ms) && todayShanghai(ms) === date)) return false
  if (kind === 'structure') {
    const counts = [value.hsCount, value.hwCount, value.lsCount, value.lwCount]
    return (capture.source === 'eastmoney' || (capture.source === 'quicktiny' && value.volumeProgress === 100 && value.volumeAdjusted !== true)) &&
      value.dataAsOf === date && value.qualityPassed === true && Number(value.boardTotal) > 0 &&
      counts.every((count) => Number.isSafeInteger(count) && Number(count) >= 0) &&
      counts.reduce<number>((sum, count) => sum + Number(count), 0) === value.boardTotal &&
      Array.isArray(value.topHs) && Array.isArray(value.topLs)
  }
  if (kind === 'tempo') {
    const dates = value.dates
    const benchmark = object(value.benchmark).cells
    const rows = value.rows
    if (capture.source !== 'daily-bars' || !Array.isArray(dates) || dates.length !== 5 || dates.at(-1) !== date ||
        !dates.every((day, i) => typeof day === 'string' && (i === 0 || nextConfirmedTradingDate(dates[i - 1]) === day)) ||
        !Array.isArray(benchmark) || benchmark.length !== dates.length ||
        !benchmark.every((cell, i) => object(cell).date === dates[i] && Number.isFinite(object(cell).chg)) ||
        !nonempty(rows) || new Set(rows.map((row) => object(row).code)).size !== rows.length) return false
    return rows.every((row) => {
      const { code, cells } = object(row)
      return typeof code === 'string' && code.length > 0 && nonempty(cells) && object(cells.at(-1)).date === date &&
        cells.every((cell, i) => dates.includes(object(cell).date) && Number.isFinite(object(cell).chg) &&
          (i === 0 || String(object(cell).date) > String(object(cells[i - 1]).date)))
    })
  }

  if (value.marketDataAsOf !== date ||
      ![value.overnight, value.calendar, value.asia, value.news, value.dragonTiger].every(Array.isArray)) return false
  if (nonempty(value.dragonTiger)) {
    const lhb = captureTime(value.dragonTigerObservedAt)
    if (!(lhb >= Date.parse(date + 'T15:00:00+08:00') && lhb <= generated)) return false
  }
  return validReviewIndices(object(value.ashare).indices, capture.source, date, observed)
}

/** The collector and archive reader must agree on which index quotes can settle. */
export function validReviewIndices(indices: unknown, source: unknown, date: string, observed: number): boolean {
  const codes = ['000001', '399001', '399006']
  if ((source !== 'tencent' && source !== 'eastmoney') ||
      !Array.isArray(indices) || indices.length !== codes.length) return false
  return codes.every((code) => {
    const quote = object(indices.find((q) => object(q).code === code))
    const time = quote.quoteTime
    return quote.dataAsOf === date && Number.isFinite(quote.price) && Number(quote.price) > 0 &&
      Number.isFinite(quote.changePct) && typeof time === 'string' && /^(?:1[5-9]|2[0-3]):[0-5]\d:[0-5]\d$/.test(time) &&
      Date.parse(date + 'T' + time + '+08:00') <= observed
  })
}

/** Classification is recomputed at every read/write, never inferred from path, age or a label alone. */
export function classifyCapture<T extends MarketCapture & { asof: string }>(input: T, kind: CaptureKind): T {
  const candidate = { ...input, archiveStage: 'settled' as const }
  return validSettlementArchive(candidate, input.asof, kind) ? candidate : { ...input, archiveStage: 'preview' }
}

export function validSettlementArchive(input: unknown, date: string, kind: ArchiveKind, now = Date.now()): boolean {
  if (!['screener', 'structure', 'tempo', 'review', 'forward', 'ladder'].includes(kind)) return false
  const timestamp = Date.parse(date + 'T00:00:00Z')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== date) return false
  const value = object(input)
  if (value.asof !== date || value.archiveStage === 'preview' || value.archiveStage === 'unverified') return false
  if (kind === 'structure' || kind === 'tempo' || kind === 'review') return validCapture(value, date, kind, now)
  const quality = object(value.quality)
  if (kind === 'screener') return object(value.dataQuality).passed === true && value.closed === true &&
    value.signalState === 'confirmed' && value.marketDataAsOf === date && value.marketDataDegraded !== true
  if (kind === 'forward') return Number.isInteger(object(value.overall).n) && Number(object(value.overall).n) >= 0 &&
    Number.isInteger(value.snapshotCount) && Number(value.snapshotCount) >= 0 && Array.isArray(value.strategies) &&
    value.strategies.every((strategy) => Array.isArray(object(strategy).picks) && (object(strategy).picks as unknown[]).every((pick) => {
      const p = object(pick)
      return typeof p.asof === 'string' && p.asof <= date &&
        (p.exitDate === '' || (typeof p.exitDate === 'string' && p.exitDate <= date))
    }))
  return nonempty(value.stocks) && quality.sourceDate === date && quality.coreDataComplete === true &&
    validLadderTime(value, date, now) &&
    quality.settled === true && quality.sentimentStatus === 'full' && quality.limitFieldsComplete === true &&
    Number(quality.klineTotal) > 0 && quality.klineComplete === quality.klineTotal &&
    typeof quality.adjustment === 'string' && quality.adjustment !== 'unknown' &&
    ((value.archiveStage === 'core-settled' && value.formalSignalEligible === false) ||
      (value.archiveStage === 'enriched' && value.formalSignalEligible === true && quality.degraded === false && quality.fundFlowComplete === true && !!quality.providerAt))
}

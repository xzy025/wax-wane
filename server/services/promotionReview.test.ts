import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { setTradingCalendarForTests } from './tradingCalendar'
import { promotionBarEvidence, readFrozenLadderSignal } from './ladderSignal'
import {
  buildPromotionReview,
  loadPromotionInputs,
  type PromotionInput,
  type PromotionRow,
} from './promotionReview'

function row(overrides: Partial<PromotionRow>): PromotionRow {
  return {
    code: '600001',
    name: '样本',
    population: 'formal',
    promotionLane: '1进2',
    fromBoards: 1,
    resultStatus: 'failed',
    promoted: false,
    candidateRank: 1,
    promotionScore: 70,
    ...overrides,
  }
}

function input(signalDate: string, rows: PromotionRow[], ruleVersion = 'limit-ladder-v6'): PromotionInput {
  return {
    signalDate,
    tradeDate: new Date(Date.parse(signalDate) + 86_400_000).toISOString().slice(0, 10),
    ruleVersion,
    sourcePath: `docs/ladder/${signalDate}/outcome-${ruleVersion}.json`,
    rows,
  }
}

let root: string | null = null
beforeEach(() => setTradingCalendarForTests({ source: 'synthetic consecutive sessions', isTradingDay: () => true }))
afterEach(() => {
  setTradingCalendarForTests(null)
  if (root) rmSync(root, { recursive: true, force: true })
  root = null
})

function sample(days = 120) {
  return Array.from({ length: days }, (_, i) => input(
    new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10),
    Array.from({ length: i < 60 ? 3 : 2 }, (_, j) => row({ code: String(600001 + j) })),
  ))
}

describe('promotion review aggregation', () => {
  it('keeps formal and wait-open populations separate and computes uncertainty', () => {
    const review = buildPromotionReview([
      input('2026-08-20', [
        row({ code: '600001', resultStatus: 'promoted', promoted: true, promotionScore: 88, tradable: true, openToClosePct: 1, mfePct: 2, maePct: -1 }),
        row({ code: '600002', resultStatus: 'failed', promoted: false, promotionScore: 72, tradable: true, openToClosePct: -1, mfePct: 1, maePct: -2 }),
        row({ code: '600003', population: 'wait-open', resultStatus: 'promoted', promoted: true }),
      ]),
    ])
    expect(review.overall).toMatchObject({ total: 2, valid: 2, promoted: 1, failed: 1, promotionRate: 50 })
    expect(review.waitOpen).toMatchObject({ total: 1, valid: 1, promoted: 1, promotionRate: 100 })
    expect(review.trade).toMatchObject({ observations: 2, tradable: 2, wins: 1, losses: 1, winRate: 50, averageOpenToClosePct: 0 })
    expect(review.overall.ci95Low).toBeLessThan(50)
    expect(review.overall.ci95High).toBeGreaterThan(50)
    expect(review.calibration.status).toBe('early')
  })

  it('groups by lane and score bucket without treating unresolved as failure', () => {
    const review = buildPromotionReview([
      input('2026-08-20', [
        row({ code: '600001', fromBoards: 2, promotionLane: '2进3', resultStatus: 'promoted', promoted: true, promotionScore: 86 }),
        row({ code: '600002', fromBoards: 2, promotionLane: '2进3', resultStatus: 'unresolved', promoted: null, promotionScore: 68 }),
      ]),
    ])
    expect(review.byLane[0]).toMatchObject({ label: '2进3', total: 2, valid: 1, promoted: 1, unresolved: 1, promotionRate: 100 })
    expect(review.byScoreBucket.map((group) => group.label)).toEqual(['65-74', '85+'])
    expect(review.overall).toMatchObject({ total: 2, valid: 1, unresolved: 1, promotionRate: 100 })
  })
})

describe('promotion calibration evidence', () => {
  it('requires 120 unique resolved dates and 300 unique formal symbols per date/version, not raw counts', () => {
    const batch = sample()
    const { calibration } = buildPromotionReview([...batch, ...batch])
    expect(calibration.ready).toBe(true)
    expect(calibration.byRuleVersion[0]).toMatchObject({ signalDays: 120, validFormalCandidates: 300, formalCandidates: 300 })
    const ready = (inputs: PromotionInput[]) => buildPromotionReview(inputs).calibration.ready
    expect(ready(batch.slice(1))).toBe(false)
    expect(ready(batch.map((item) => ({ ...item, ruleVersion: 'unknown' })))).toBe(false)
    expect(ready(batch.map((item, i) => ({ ...item, ruleVersion: i < 60 ? 'limit-ladder-v5' : item.ruleVersion })))).toBe(false)
    expect(ready(batch.map((item) => ({ ...item, rows: [row({}), row({}), row({})] })))).toBe(false)
    expect(ready(batch.map((item) => ({ ...item, rows: item.rows.map((value) => ({ ...value, resultStatus: 'unresolved', promoted: null })) })))).toBe(false)
    expect(ready(batch.map((item, i) => i ? item : { ...item, rows: item.rows.slice(1) }))).toBe(false)
    expect(ready(batch.map((item, i) => i ? item : { ...item, rows: [row({ population: 'wait-open' })] }))).toBe(false)
    expect(ready(batch.map((item) => ({ ...item, tradeDate: item.signalDate })))).toBe(false)
    expect(ready(batch.map((item) => ({ ...item, rows: item.rows.map((value) => ({ ...value, promoted: true })) })))).toBe(false)
    expect(ready([...batch, { ...batch[0], ruleVersion: 'limit-ladder-v7' }])).toBe(false)
  })

  it('measures coverage against unresolved candidates without rounding up to the gate', () => {
    const covered = (n: number) => sample().map((item, i) => ({
      ...item,
      rows: [...item.rows, ...(i < n ? [row({ code: '600004', resultStatus: 'unresolved', promoted: null })] : [])],
    }))
    expect(buildPromotionReview(covered(15)).calibration.ready).toBe(true)
    expect(buildPromotionReview(covered(16)).calibration.ready).toBe(false)
    expect(buildPromotionReview(covered(16)).overall).toMatchObject({ total: 316, valid: 300, unresolved: 16 })
  })

  it('pins exact signal bytes and revision; never borrows a later score or fills missing candidates', () => {
    const dir = root = mkdtempSync(join(tmpdir(), 'ladder-replay-'))
    const save = (file: string, value: unknown) => {
      const data = JSON.stringify(value)
      writeFileSync(join(dir, file), data)
      return createHash('sha256').update(data).digest('hex')
    }
    const signal = {
      asof: '2026-08-20', ruleVersion: 'limit-ladder-v6', revision: 2, generatedAt: '2026-08-20T18:00:00+08:00',
      archived: true, formalSignalEligible: true, quality: { degraded: false },
      stocks: [
        { code: '600001', consecutiveDays: 1, state: 'candidate', promotionScore: 75 },
        { code: '600002', consecutiveDays: 1, state: 'candidate', promotionScore: 72 },
      ],
    }
    const file = 'analysis-limit-ladder-v6-r2.json'
    const signalHash = save(file, signal)
    const outcome = {
      ...input(signal.asof, [row({ promotionScore: null })]), signalRevision: 2, signalHash,
    }
    expect(readFrozenLadderSignal(dir, outcome, 'pin')).toMatchObject({ signalRevision: 2, signalHash })
    const writeOutcome = (overrides: Record<string, unknown> = {}) => {
      save('outcome-limit-ladder-v6.json', { ...outcome, ...overrides })
      return buildPromotionReview(loadPromotionInputs(dir))
    }
    const changed = { ...signal, stocks: [{ ...signal.stocks[0], promotionScore: 99 }] }
    save('analysis-limit-ladder-v6.json', { ...changed, revision: 1 })
    save('analysis-limit-ladder-v6-r3.json', { ...changed, revision: 3 })
    save('analysis-limit-ladder-v7.json', { ...changed, revision: 1, ruleVersion: 'limit-ladder-v7' })
    const review = writeOutcome()
    expect(review.overall).toMatchObject({ total: 2, valid: 1, unresolved: 1, coverage: 50 })
    expect(review.sources[0]).toMatchObject({ signalRevision: 2, signalHash })
    expect(loadPromotionInputs(dir)[0].rows[0].promotionScore).toBe(75)
    for (const patch of [
      { signalRevision: undefined, signalHash: undefined }, { signalRevision: 1 }, { signalHash: 'bad' },
      { tradeDate: '2026-08-22' }, { rows: [row({ promotionScore: 99 })] },
    ]) {
      expect(writeOutcome(patch).overall.valid).toBe(0)
    }
    save(file, changed)
    expect(writeOutcome().overall.valid).toBe(0)
    expect(loadPromotionInputs(dir)[0].rows[0].promotionScore).toBeNull()
    for (const malformed of [{ stocks: [null] }, { nextDayCandidates: [null] }]) {
      const bad = save(file, { ...signal, ...malformed })
      expect(writeOutcome({ signalHash: bad }).overall.valid).toBe(0)
    }
    save(file, signal)
    expect(writeOutcome({ rows: [{ ...row({}), population: 'invalid' }] }).overall.valid).toBe(0)
    const late = save(file, { ...signal, generatedAt: '2026-08-21T09:15:00+08:00' })
    expect(writeOutcome({ signalHash: late }).overall.valid).toBe(0)
  })
})

describe('raw promotion outcomes', () => {
  it('does not count invalid or disputed observations as promotion failures', () => {
    const prior = {
      date: '2026-09-08', adjustment: 'raw' as const, open: 10, high: 10, low: 10, close: 10, volume: 100,
    }
    const day = { ...prior, date: '2026-09-09', high: 11, close: 11 }
    const outcome = (fields: Partial<typeof day> = {}, ladderPromoted = false) =>
      promotionBarEvidence('600001', prior.date, day.date, [prior, { ...day, ...fields }], ladderPromoted)
    expect(outcome().promoted).toBe(true)
    expect(outcome({ close: 10.99 }).promoted).toBe(false)
    expect(outcome({ close: 10.99 }, true)).toMatchObject({ promoted: null, reason: expect.stringContaining('冲突') })
    for (const fields of [
      { close: 10.999 }, { high: 11.01 }, { low: 8.99 }, { adjustment: undefined },
      { high: NaN }, { low: 10.5 }, { volume: 0 }, { date: '2026-09-10' },
    ]) expect(outcome(fields).promoted).toBeNull()
  })
})

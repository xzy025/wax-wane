import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setTradingCalendarForTests } from './tradingCalendar'
import { buildOutcomeSummary, LadderFormalEligibilityError, settleNextDayFromSnapshots, LIMIT_LADDER_RULE_VERSION } from './limitLadder'
import {
  hasRequiredArchives,
  isSettledArchiveWindowAt,
  runSettledArchivePipeline,
  type SettlementArchiveDeps,
} from './settlementArchive'

const date = '2026-08-31'
const friday = '2026-08-28'
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(date + 'T15:20:00+08:00'))
  setTradingCalendarForTests({ source: 'exchange-fixture', isKnownDate: () => true,
    isTradingDay: (d) => ['2026-08-27', friday, date].includes(d) })
})
afterEach(() => {
  vi.useRealTimers()
  setTradingCalendarForTests(null)
})

function depsFor(archives = new Set<string>()): SettlementArchiveDeps {
  const result = (name: string) => async () => {
    archives.add(name)
    return { asof: date } as never
  }
  return {
    hasScreenerArchive: () => archives.has('screener'),
    hasStructureArchive: () => archives.has('structure'),
    hasTempoArchive: () => archives.has('tempo'),
    hasReviewArchive: () => archives.has('review'),
    hasForwardArchive: () => archives.has('forward'),
    hasLadderArchive: () => archives.has('ladder'),
    scanScreener: result('screener'),
    fetchMarketStructure: result('structure'),
    fetchRotationTempo: result('tempo'),
    fetchDailyReview: result('review'),
    fetchScreenerForward: result('forward'),
    fetchLimitLadderAnalysis: result('ladder'),
    fetchLimitLadderNextDay: async () => { throw new Error('unexpected next-day request') },
    listLimitLadderArchiveDates: () => [],
    loadPromotionInputs: () => [],
    buildPromotionReview: () => ({}) as never,
    writePromotionReview: () => undefined,
    syncDailyJournal: () => ({ written: false, action: 'skipped', reason: 'narrative-unavailable', path: '' }),
  }
}

describe('settled archive pipeline', () => {
  it('refuses an unconfirmed calendar, wrong target, holiday or pre-close invocation before any work', async () => {
    const archives = new Set<string>()
    const deps = depsFor(archives)
    const nowMs = Date.parse(date + 'T10:00:00+08:00')
    expect((await runSettledArchivePipeline(date, deps, { nowMs })).action).toBe('partial')
    expect((await runSettledArchivePipeline(friday, deps)).action).toBe('partial')
    setTradingCalendarForTests({ source: 'estimate', isKnownDate: () => false, isTradingDay: () => true })
    expect(isSettledArchiveWindowAt()).toBe(false)
    expect((await runSettledArchivePipeline(date, deps)).action).toBe('partial')
    setTradingCalendarForTests({ source: 'holiday', isTradingDay: () => false })
    expect((await runSettledArchivePipeline(date, deps)).action).toBe('partial')
    expect(archives.size).toBe(0)
  })

  it('skips absent private components but never generates a forward from an absent screener', async () => {
    const archives = new Set<string>()
    const deps = depsFor(archives)
    delete deps.scanScreener
    const result = await runSettledArchivePipeline(date, deps)
    expect(result.action).toBe('completed')
    expect(archives.has('forward')).toBe(false)
    expect(hasRequiredArchives(date, deps)).toBe(true)
    archives.delete('review')
    expect(hasRequiredArchives(date, deps)).toBe(false)
  })

  it('never counts a preview as a settled review or writes its journal', async () => {
    const archives = new Set<string>()
    const deps = depsFor(archives)
    deps.fetchDailyReview = async () => {
      archives.add('review')
      return { asof: date, archiveStage: 'preview' } as never
    }
    const journal = vi.spyOn(deps, 'syncDailyJournal')
    const result = await runSettledArchivePipeline(date, deps)
    expect(result.action).toBe('partial')
    expect(journal).not.toHaveBeenCalled()
  })

  it('deduplicates adjacent signal dates and checks a real typed settlement, not just a fulfilled promise', async () => {
    const deps = depsFor()
    deps.listLimitLadderArchiveDates = () => [friday, date, friday, '2026-08-27']
    const outcome = {
      signalDate: friday, tradeDate: date, signalRevision: 1, signalHash: 'a'.repeat(64),
      generatedAt: new Date().toISOString(), ruleVersion: LIMIT_LADDER_RULE_VERSION,
      rows: [], summary: buildOutcomeSummary([]),
    }
    const result = settleNextDayFromSnapshots({ signalDate: friday, tradeDate: date, baseRows: [], outcome })
    const next = vi.fn(async () => result)
    deps.fetchLimitLadderNextDay = next
    const run = () => runSettledArchivePipeline(date, deps)
    expect((await run()).steps.find((s) => s.name === 'previous-outcome')?.status).toBe('completed')
    expect(next).toHaveBeenCalledExactlyOnceWith(friday)
    for (const wrong of [
      { ...result, stage: 'open' as const }, { ...result, outcome: null },
      { ...result, outcome: { ...outcome, signalHash: undefined } },
      { ...result, outcome: { ...outcome, generatedAt: new Date(Date.now() + 1).toISOString() } },
      { ...result, outcome: { ...outcome, tradeDate: friday } },
    ]) {
      deps.fetchLimitLadderNextDay = async () => wrong
      expect(await run()).toMatchObject({ action: 'partial', completionLevel: 'core-complete-with-gaps' })
    }
  })

  it('does not substitute an older archive or assume a missing day was closed', async () => {
    const deps = depsFor()
    const next = vi.spyOn(deps, 'fetchLimitLadderNextDay')
    deps.listLimitLadderArchiveDates = () => ['2026-08-27', date, '2026-09-01']
    const run = () => runSettledArchivePipeline(date, deps)
    await run()
    setTradingCalendarForTests({ source: 'incomplete', isKnownDate: (d) => d !== '2026-08-29', isTradingDay: (d) => d === date || d === friday })
    deps.listLimitLadderArchiveDates = () => [friday]
    await run()
    expect(next).not.toHaveBeenCalled()
  })

  it('does not retry a formally ineligible previous ladder as an upstream failure', async () => {
    const deps = depsFor()
    deps.listLimitLadderArchiveDates = () => ['2026-08-28']
    deps.fetchLimitLadderNextDay = async () => { throw new LadderFormalEligibilityError('research-only') }
    const result = await runSettledArchivePipeline(date, deps)
    expect(result.steps.find((step) => step.name === 'previous-outcome')).toMatchObject({ status: 'skipped' })
  })
  it('materializes the required archive chain and remains safe to rerun', async () => {
    const archives = new Set<string>()
    const first = await runSettledArchivePipeline(date, depsFor(archives))
    expect(first.action).toBe('completed')
    expect([...archives]).toEqual(['ladder', 'screener', 'structure', 'tempo', 'review', 'forward'])
    expect(first.steps.find((step) => step.name === 'promotion-review')?.status).toBe('skipped')

    const second = await runSettledArchivePipeline(date, depsFor(archives))
    expect(second.action).toBe('completed')
    expect(second.steps.filter((step) => step.status === 'skipped').length).toBeGreaterThanOrEqual(6)
  })

  it('does not generate forward results when the formal screener archive failed', async () => {
    const deps = depsFor()
    let forwardCalled = false
    deps.scanScreener = async () => ({ asof: '2026-08-30' }) as never
    deps.fetchScreenerForward = async () => {
      forwardCalled = true
      return { asof: date } as never
    }
    const result = await runSettledArchivePipeline(date, deps)
    expect(result.action).toBe('partial')
    expect(forwardCalled).toBe(false)
    expect(result.steps.find((step) => step.name === 'forward')).toMatchObject({
      status: 'skipped',
      reason: '选股正式归档缺失，禁止生成错标 forward',
    })
  })

  it('refreshes historical promotion statistics even when today has no valid ladder archive', async () => {
    const deps = depsFor()
    let promotionWritten = false
    deps.fetchLimitLadderAnalysis = async () => ({ asof: '2026-08-30' }) as never
    deps.loadPromotionInputs = () => [{}] as never
    deps.buildPromotionReview = () => ({}) as never
    deps.writePromotionReview = () => { promotionWritten = true }
    const result = await runSettledArchivePipeline(date, deps)
    expect(result.steps.find((step) => step.name === 'ladder')?.status).toBe('failed')
    expect(result.steps.find((step) => step.name === 'promotion-review')).toMatchObject({ status: 'completed' })
    expect(promotionWritten).toBe(true)
  })

  it('opens only after the settled checkpoint on a trading weekday', () => {
    expect(isSettledArchiveWindowAt(Date.parse('2026-08-31T15:09:59+08:00'))).toBe(false)
    expect(isSettledArchiveWindowAt(Date.parse('2026-08-31T15:10:00+08:00'))).toBe(true)
    expect(isSettledArchiveWindowAt(Date.parse('2026-08-31T23:29:59+08:00'))).toBe(true)
    expect(isSettledArchiveWindowAt(Date.parse('2026-08-31T23:30:00+08:00'))).toBe(false)
    expect(isSettledArchiveWindowAt(Date.parse('2026-08-29T15:10:00+08:00'))).toBe(false)
  })

  it('bounds a hanging external step instead of blocking the whole archive attempt', async () => {
    const deps = depsFor()
    deps.fetchLimitLadderAnalysis = () => new Promise<never>(() => undefined)

    const result = await runSettledArchivePipeline(date, deps, {
      nowMs: Date.parse('2026-08-31T15:20:00+08:00'),
      attemptCount: 1,
      stepTimeoutMs: 5,
    })

    expect(result.action).toBe('partial')
    expect(result.steps.find((step) => step.name === 'ladder')).toMatchObject({
      status: 'failed',
    })
    expect(result.steps.find((step) => step.name === 'ladder')?.reason).toContain('超过 5ms')
  })
})

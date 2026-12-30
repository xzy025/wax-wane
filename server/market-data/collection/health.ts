import { emFetchDebugState } from '../../lib/emFetch'
import { getMarketCenterMode } from './mode'
import { getMarketCenterHealthStore } from './healthStore'
import { getMarketCenterStore } from './store'
import { MARKET_CENTER_DATASETS, type MarketCenterDataset } from './types'

export function buildMarketHealthReport(nowMs = Date.now()) {
  const mode = getMarketCenterMode()
  const health = getMarketCenterHealthStore()
  const store = getMarketCenterStore()

  let eastmoneyCollection: unknown = null
  try {
    eastmoneyCollection = emFetchDebugState()?.collection ?? null
  } catch {
    // keep null on debug-state failures
  }

  const datasets = MARKET_CENTER_DATASETS.map((dataset: MarketCenterDataset) => {
    const record = health.readDataset(dataset)
    const latest = store.readLatest(dataset)
    return {
      dataset,
      health: {
        lastAttemptAt: record.lastAttemptAt,
        lastSuccessAt: record.lastSuccessAt,
        nextDueAt: record.nextDueAt,
        failureKind: record.failureKind,
        consecutiveFailures: record.consecutiveFailures,
        cooldownUntil: record.cooldownUntil,
        queueDepth: record.queueDepth,
        lastErrorClass: record.lastErrorClass,
        statsStartedAt: record.statsStartedAt,
        requests: record.requests,
        sent: record.sent,
        retries: record.retries,
        errors: record.errors,
      },
      latest: latest
        ? {
            snapshotId: latest.snapshotId,
            tradeDate: latest.tradeDate,
            phase: latest.phase,
            receivedAt: latest.receivedAt,
            firstSeenAt: latest.firstSeenAt,
            publishedAt: latest.publishedAt,
            providerAt: latest.providerAt,
            components: latest.components,
          }
        : null,
    }
  })

  datasets.sort((a, b) => {
    const score = (row: (typeof datasets)[number]) => {
      if (row.health.consecutiveFailures > 0) return 0
      if (!row.latest) return 1
      return 2
    }
    const d = score(a) - score(b)
    return d !== 0 ? d : a.dataset.localeCompare(b.dataset)
  })

  return {
    generatedAt: new Date(nowMs).toISOString(),
    mode,
    scheduler: {
      running: null as boolean | null,
      marketCenterJob: null as unknown,
    },
    eastmoneyCollection,
    datasets,
    notes: [
      'This endpoint is read-only and never triggers upstream collection.',
      'Source counters that cannot be measured are reported as unmonitored.',
    ],
  }
}

export function attachSchedulerStatus(
  report: ReturnType<typeof buildMarketHealthReport>,
  coordinator: { running: boolean; jobs: Record<string, unknown> },
) {
  report.scheduler.running = coordinator.running
  report.scheduler.marketCenterJob = coordinator.jobs.marketCenter ?? null
  return report
}

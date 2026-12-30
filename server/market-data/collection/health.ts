import { emFetchDebugState } from '../../lib/emFetch'
import { getMarketCenterMode } from './mode'
import { getMarketCenterHealthStore } from './healthStore'
import { getMarketCenterStore } from './store'
import { evaluateSnapshotFreshness } from './freshness'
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
    const detailed = store.readLatestDetailed(dataset)
    const latest = detailed?.snapshot ?? null
    const freshness = latest ? evaluateSnapshotFreshness(latest, nowMs) : null
    const source = health.readSource(dataset)
    const transportMonitored = record.transportMonitored === true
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
        // Logical batches vs actual network sends.
        batches: record.requests,
        requests: record.requests,
        sent: transportMonitored ? record.sent : 'unmonitored',
        retries: transportMonitored ? record.retries : 'unmonitored',
        networkRequested: transportMonitored ? (record.networkRequested ?? 0) : 'unmonitored',
        transportMonitored,
        errors: record.errors,
        providers: Object.fromEntries(Object.entries(record.providers ?? {}).map(([name, row]) => [
          name, { ...row, errors: row.errorsMonitored ? row.errors : 'unmonitored' },
        ])),
      },
      source: {
        monitored: source.monitored === true,
        requests: source.requests,
        sent: source.monitored ? source.sent : 'unmonitored',
        retries: source.monitored ? source.retries : 'unmonitored',
        networkRequested: source.monitored ? (source.networkRequested ?? 0) : 'unmonitored',
        errors: source.errors,
        lastDurationMs: source.lastDurationMs,
        statsStartedAt: source.statsStartedAt,
      },
      latest: latest
        ? {
            snapshotId: latest.snapshotId,
            tradeDate: latest.tradeDate,
            phase: latest.phase,
            receivedAt: latest.receivedAt,
            firstSeenAt: latest.firstSeenAt,
            publishedAt: latest.publishedAt,
            expiresAt: latest.expiresAt,
            providerAt: latest.providerAt,
            components: latest.components,
            recoveredFromCorruption: detailed?.recoveredFromCorruption ?? false,
            freshness,
          }
        : null,
    }
  })

  datasets.sort((a, b) => {
    const score = (row: (typeof datasets)[number]) => {
      if (row.health.consecutiveFailures > 0) return 0
      if (!row.latest) return 1
      if (row.latest.freshness?.demoteFromFull) return 1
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
      'requests/batches count logical collection attempts; sent/retries come from the HTTP transport layer.',
      'Source counters that cannot be measured are reported as unmonitored.',
      'Expired or wrong-day snapshots are demoted from full and rejected for strategy input.',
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


import { useEffect, useState } from 'react'

interface MarketHealthReport {
  generatedAt: string
  mode: string
  datasets: Array<{
    dataset: string
    health: {
      lastSuccessAt: string | null
      lastAttemptAt: string | null
      nextDueAt: string | null
      failureKind: string
      consecutiveFailures: number
      lastErrorClass: string | null
    }
    latest: {
      tradeDate: string
      receivedAt: string
      firstSeenAt: string
      publishedAt: string
      components: Array<{ key: string; status: string; receivedAt: string | null }>
    } | null
  }>
  notes?: string[]
}

/**
 * Read-only market-center health. Polls only while visible; never triggers collection.
 */
export default function MarketHealthPanel({ language = 'zh' }: { language?: 'zh' | 'en' }) {
  const [report, setReport] = useState<MarketHealthReport | null>(null)
  const [error, setError] = useState<string | null>(null)
  const zh = language === 'zh'

  useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setInterval> | null = null

    const load = async () => {
      try {
        const res = await fetch('/api/ops/market-health')
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const json = (await res.json()) as MarketHealthReport
        if (!cancelled) {
          setReport(json)
          setError(null)
        }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err))
      }
    }

    const start = () => {
      void load()
      timer = setInterval(() => void load(), 30_000)
    }
    const stop = () => {
      if (timer) clearInterval(timer)
      timer = null
    }

    const onVisibility = () => {
      if (document.hidden) stop()
      else start()
    }

    if (!document.hidden) start()
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      cancelled = true
      stop()
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])

  return (
    <section className="market-health-panel" style={{ marginTop: 16, padding: 12, borderRadius: 12, border: '1px solid rgba(127,127,127,0.25)' }}>
      <header style={{ display: 'flex', justifyContent: 'space-between', gap: 8, marginBottom: 8 }}>
        <strong>{zh ? '行情采集健康' : 'Market collection health'}</strong>
        <span style={{ opacity: 0.7, fontSize: 12 }}>
          {report ? `mode=${report.mode} · ${report.generatedAt}` : zh ? '加载中…' : 'Loading…'}
        </span>
      </header>
      {error && <div style={{ color: '#c44' }}>{error}</div>}
      {report && (
        <div style={{ display: 'grid', gap: 8 }}>
          {report.datasets.map((row) => (
            <details key={row.dataset} open={row.health.consecutiveFailures > 0 || !row.latest}>
              <summary style={{ cursor: 'pointer' }}>
                <b>{row.dataset}</b>
                {' · '}
                {row.latest
                  ? `${row.latest.tradeDate} · recv ${row.latest.receivedAt}`
                  : (zh ? '尚无快照' : 'no snapshot')}
                {row.health.consecutiveFailures > 0
                  ? ` · fail=${row.health.failureKind}/${row.health.consecutiveFailures}`
                  : ''}
              </summary>
              <div style={{ fontSize: 12, opacity: 0.85, paddingLeft: 12 }}>
                <div>lastSuccess={row.health.lastSuccessAt ?? '—'} · nextDue={row.health.nextDueAt ?? '—'}</div>
                <div>lastAttempt={row.health.lastAttemptAt ?? '—'} · err={row.health.lastErrorClass ?? '—'}</div>
                {row.latest && (
                  <ul style={{ margin: '4px 0', paddingLeft: 16 }}>
                    {row.latest.components.map((c) => (
                      <li key={c.key}>{c.key}: {c.status} · recv {c.receivedAt ?? 'unknown'}</li>
                    ))}
                  </ul>
                )}
              </div>
            </details>
          ))}
          {report.notes?.map((note) => (
            <div key={note} style={{ fontSize: 11, opacity: 0.65 }}>{note}</div>
          ))}
        </div>
      )}
    </section>
  )
}

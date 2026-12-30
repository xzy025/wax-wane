import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'

/** Process-wide meter for market outbound HTTP. Batch totals live in AsyncLocalStorage. */

export interface OutboundHttpTotals {
  requested: number
  sent: number
  retries: number
}

export interface ProviderTransportTotals extends OutboundHttpTotals {
  completed: number
  errors: number
}

export interface BatchTransportTotals extends OutboundHttpTotals {
  batchId: string
  dataset: string
  providers: Record<string, ProviderTransportTotals>
}

let totals: OutboundHttpTotals = { requested: 0, sent: 0, retries: 0 }
const batches = new AsyncLocalStorage<BatchTransportTotals>()

export function isMarketOutboundHost(url: string): boolean {
  try {
    const hostname = new URL(url).hostname
    const domains = ['eastmoney.com', 'dfcfw.com', 'sinajs.cn', 'sina.com.cn', 'gtimg.cn', 'finance.qq.com', 'longhuvip.com', 'quicktiny.cn', 'sse.com.cn', 'szse.cn', '10jqka.com.cn']
    return domains.some((domain) => hostname === domain || hostname.endsWith('.' + domain))
  } catch {
    return /eastmoney|sina|gtimg|qq\.com|longhuvip|sse\.com|szse|10jqka/i.test(url)
  }
}

export function providerOf(url: string): string {
  try {
    const hostname = new URL(url).hostname
    if (hostname === '10jqka.com.cn' || hostname.endsWith('.10jqka.com.cn')) return 'ths'
    if (hostname.includes('eastmoney') || hostname.endsWith('.dfcfw.com') || hostname === 'dfcfw.com') return 'eastmoney'
    if (hostname.includes('sina')) return 'sina'
    if (hostname.includes('gtimg') || hostname.includes('qq.com')) return 'tencent'
    return hostname
  } catch {
    return 'unknown'
  }
}

function bump(target: OutboundHttpTotals, kind: 'requested' | 'sent', attempt = 0) {
  if (kind === 'requested') target.requested += 1
  else {
    target.sent += 1
    if (attempt > 0) target.retries += 1
  }
}

function bumpBatch(url: string, kind: 'requested' | 'sent', attempt = 0) {
  const batch = batches.getStore()
  if (!batch) return
  bump(batch, kind, attempt)
  const provider = providerOf(url)
  const row = batch.providers[provider] ?? { requested: 0, sent: 0, retries: 0, completed: 0, errors: 0 }
  bump(row, kind, attempt)
  batch.providers[provider] = row
}

export function recordOutboundRequested(url: string): void {
  if (!isMarketOutboundHost(url)) return
  bump(totals, 'requested')
  bumpBatch(url, 'requested')
}

/** attempt=0 is the first send; attempt>0 counts as a retry. */
export function recordOutboundSent(url: string, attempt = 0): void {
  if (!isMarketOutboundHost(url)) return
  bump(totals, 'sent', attempt)
  bumpBatch(url, 'sent', attempt)
}


/** Count an East Money outer retry that starts a new fetchWithProxy call. */
export function recordOutboundRetry(url: string): void {
  if (!isMarketOutboundHost(url)) return
  totals.retries += 1
  const batch = batches.getStore()
  if (!batch) return
  batch.retries += 1
  const provider = providerOf(url)
  const row = batch.providers[provider] ?? { requested: 0, sent: 0, retries: 0, completed: 0, errors: 0 }
  row.retries += 1
  batch.providers[provider] = row
}

/** One terminal result per logical request, including all transport retries. */
export function recordProviderOutcome(url: string, ok: boolean): void {
  const row = batches.getStore()?.providers[providerOf(url)]
  if (!row) return
  row.completed += 1
  if (!ok) row.errors += 1
}

/** A successful HTTP exchange can still fail provider payload validation. */
export function recordProviderPayloadError(url: string): void {
  const row = batches.getStore()?.providers[providerOf(url)]
  if (row) row.errors += 1
}

export function snapshotOutboundHttp(): OutboundHttpTotals {
  return { requested: totals.requested, sent: totals.sent, retries: totals.retries }
}

export function snapshotCurrentBatch(): BatchTransportTotals | null {
  const batch = batches.getStore()
  if (!batch) return null
  return {
    ...batch,
    providers: Object.fromEntries(Object.entries(batch.providers).map(([key, value]) => [key, { ...value }])),
  }
}

export function runWithTransportBatch<T>(dataset: string, work: () => Promise<T>): Promise<T> {
  const batch: BatchTransportTotals = {
    batchId: randomUUID(),
    dataset,
    requested: 0,
    sent: 0,
    retries: 0,
    providers: {},
  }
  return batches.run(batch, work)
}

export function resetOutboundHttpForTests(): void {
  totals = { requested: 0, sent: 0, retries: 0 }
}

import { snapshotCurrentBatch, snapshotOutboundHttp, type OutboundHttpTotals, type ProviderTransportTotals } from './outboundHttpMeter'

export type TransportTotals = OutboundHttpTotals

/**
 * Outbound market HTTP totals from the shared meter (instrumented in fetchWithProxy).
 * Covers East Money, Tencent, Sina and other market hosts that exit through that path.
 */
export function readEmTransportTotals(): TransportTotals | null {
  try {
    return snapshotOutboundHttp()
  } catch {
    return null
  }
}

export function transportDelta(
  before: TransportTotals | null,
  after: TransportTotals | null,
): { monitored: boolean; requested: number; sent: number; retries: number } {
  if (!before || !after) {
    return { monitored: false, requested: 0, sent: 0, retries: 0 }
  }
  return {
    monitored: true,
    requested: Math.max(0, after.requested - before.requested),
    sent: Math.max(0, after.sent - before.sent),
    retries: Math.max(0, after.retries - before.retries),
  }
}

export function readBatchTransportTotals(): (OutboundHttpTotals & { providers: Record<string, ProviderTransportTotals> }) | null {
  const batch = snapshotCurrentBatch()
  if (!batch) return null
  return {
    requested: batch.requested,
    sent: batch.sent,
    retries: batch.retries,
    providers: batch.providers,
  }
}

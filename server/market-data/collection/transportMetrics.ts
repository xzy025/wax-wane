import { emFetchDebugState } from '../../lib/emFetch'

export interface TransportTotals {
  requested: number
  sent: number
  retries: number
}

/** Read process-wide East Money transport counters. Null when unavailable. */
export function readEmTransportTotals(): TransportTotals | null {
  try {
    const collection = emFetchDebugState()?.collection as
      | { modules?: Record<string, { requested?: number; sent?: number; retries?: number }> }
      | null
      | undefined
    if (!collection?.modules) return null
    let requested = 0
    let sent = 0
    let retries = 0
    for (const row of Object.values(collection.modules)) {
      requested += Number(row?.requested ?? 0)
      sent += Number(row?.sent ?? 0)
      retries += Number(row?.retries ?? 0)
    }
    return { requested, sent, retries }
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

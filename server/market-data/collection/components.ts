import type { AShareData } from '../../services/ashare'
import type { HotListData } from '../../services/hotlist'
import type { SnapshotComponentMeta } from './types'

export function ashareComponents(data: AShareData): SnapshotComponentMeta[] {
  return Object.entries(data.quality).map(([key, q]) => ({
    key,
    source: q.source,
    providerAt: q.providerAt ?? null,
    receivedAt: q.receivedAt ?? null,
    status: q.status,
  }))
}

export function hotlistComponents(data: HotListData): SnapshotComponentMeta[] {
  return Object.entries(data.sourceStatus).map(([key, q]) => ({
    key,
    source: q.source,
    providerAt: q.providerAt ?? null,
    receivedAt: q.receivedAt ?? null,
    status: q.status,
  }))
}

export function earliestReceivedAt(components: SnapshotComponentMeta[], fallback: string): string {
  let best: string | null = null
  for (const c of components) {
    if (!c.receivedAt) continue
    if (!best || c.receivedAt < best) best = c.receivedAt
  }
  return best ?? fallback
}

/** Newest component observation. Snapshot expiry must follow fresh fields, not the oldest carried field. */
export function latestReceivedAt(components: SnapshotComponentMeta[], fallback: string): string {
  let best: string | null = null
  for (const c of components) {
    if (!c.receivedAt) continue
    if (!best || c.receivedAt > best) best = c.receivedAt
  }
  return best ?? fallback
}

export function latestProviderAt(components: SnapshotComponentMeta[]): string | null {
  let best: string | null = null
  for (const c of components) {
    if (!c.providerAt) continue
    if (!best || c.providerAt > best) best = c.providerAt
  }
  return best
}

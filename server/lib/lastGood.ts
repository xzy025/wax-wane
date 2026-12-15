import { createComponentQuality, type DataComponentQuality } from '../market-data/dataQuality'

export interface LastGood<T> {
  data: T
  /** When the successful observation was received. Not updated on a failed refresh. */
  dataTime: string
  sourceStatus: 'live' | 'unavailable'
  reason?: string
}

export interface LastGoodSlot<T> {
  save(data: T, dataTime?: string): LastGood<T>
  /** Keep the last success and record that the source is temporarily unavailable. */
  unavailable(reason: string): LastGood<T> | null
  current(): LastGood<T> | null
  clear(): void
}

export function createLastGood<T>(): LastGoodSlot<T> {
  let slot: LastGood<T> | null = null
  return {
    save(data, dataTime = new Date().toISOString()) {
      slot = { data, dataTime, sourceStatus: 'live' }
      return slot
    },
    unavailable(reason) {
      if (!slot) return null
      slot = { data: slot.data, dataTime: slot.dataTime, sourceStatus: 'unavailable', reason }
      return slot
    },
    current() {
      return slot ? { ...slot } : null
    },
    clear() {
      slot = null
    },
  }
}

/** A failed fetch keeps the previous success. A fresh value replaces it. */
export function reuseLastSuccess<T>(
  fresh: T | null | undefined,
  previous: T | null | undefined,
): { value: T | null; reused: boolean } {
  if (fresh != null) return { value: fresh, reused: false }
  if (previous != null) return { value: previous, reused: true }
  return { value: null, reused: false }
}

export function staleSourceQuality(
  component: string,
  source: string,
  previous: { asOf?: string | null; receivedAt?: string | null; providerAt?: string | null } | undefined,
  reason: string,
): DataComponentQuality {
  const dataTime = previous?.receivedAt || previous?.asOf || '上次'
  return createComponentQuality(component, {
    source,
    status: 'stale',
    asOf: previous?.asOf ?? null,
    receivedAt: previous?.receivedAt ?? null,
    providerAt: previous?.providerAt ?? null,
    stale: true,
    warnings: [`来源暂时不可用，沿用 ${dataTime} 的成功结果`, reason],
    missingReasons: ['source temporarily unavailable'],
  })
}

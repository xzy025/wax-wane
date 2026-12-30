import { createHash } from 'node:crypto'

export function sha256Json(value: unknown): string {
  const json = stableStringify(value)
  return createHash('sha256').update(json).digest('hex')
}

/** Deterministic JSON for hashing (sorted object keys). */
export function stableStringify(value: unknown): string {
  return JSON.stringify(sortValue(value))
}

function sortValue(value: unknown): unknown {
  if (value == null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(sortValue)
  const obj = value as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(obj).sort()) {
    out[key] = sortValue(obj[key])
  }
  return out
}

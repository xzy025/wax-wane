export type MarketCenterMode = 'legacy' | 'shadow' | 'local'

export class InvalidMarketCenterModeError extends Error {
  readonly statusCode = 500
  constructor(raw: string) {
    super(`Invalid MARKET_CENTER_MODE "${raw}". Expected legacy|shadow|local.`)
    this.name = 'InvalidMarketCenterModeError'
  }
}

/** Parse MARKET_CENTER_MODE. Missing/empty => legacy. Unknown => throw (refuse to start unsafe). */
export function parseMarketCenterMode(raw: string | undefined | null = process.env.MARKET_CENTER_MODE): MarketCenterMode {
  const value = (raw ?? '').trim().toLowerCase()
  if (!value) return 'legacy'
  if (value === 'legacy' || value === 'shadow' || value === 'local') return value
  throw new InvalidMarketCenterModeError(value)
}

let cached: MarketCenterMode | null = null
let cachedRaw: string | undefined

/** Cached process mode. Re-reads when env string changes (tests). */
export function getMarketCenterMode(): MarketCenterMode {
  const raw = process.env.MARKET_CENTER_MODE
  if (cached != null && raw === cachedRaw) return cached
  cachedRaw = raw
  cached = parseMarketCenterMode(raw)
  return cached
}

/** Test helper: drop cached mode. */
export function resetMarketCenterModeCache(): void {
  cached = null
  cachedRaw = undefined
}

export function isLocalMarketCenter(): boolean {
  return getMarketCenterMode() === 'local'
}

export function isShadowMarketCenter(): boolean {
  return getMarketCenterMode() === 'shadow'
}

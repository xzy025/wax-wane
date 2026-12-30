import { afterEach, describe, expect, it } from 'vitest'
import {
  InvalidMarketCenterModeError,
  parseMarketCenterMode,
  resetMarketCenterModeCache,
  getMarketCenterMode,
} from './mode'

afterEach(() => {
  delete process.env.MARKET_CENTER_MODE
  resetMarketCenterModeCache()
})

describe('MARKET_CENTER_MODE', () => {
  it('defaults to legacy when unset', () => {
    expect(parseMarketCenterMode(undefined)).toBe('legacy')
    expect(parseMarketCenterMode('')).toBe('legacy')
    expect(parseMarketCenterMode('  ')).toBe('legacy')
  })

  it('accepts legacy|shadow|local case-insensitively', () => {
    expect(parseMarketCenterMode('legacy')).toBe('legacy')
    expect(parseMarketCenterMode('SHADOW')).toBe('shadow')
    expect(parseMarketCenterMode('Local')).toBe('local')
  })

  it('rejects unknown modes', () => {
    expect(() => parseMarketCenterMode('prod')).toThrow(InvalidMarketCenterModeError)
    expect(() => parseMarketCenterMode('dual')).toThrow(/legacy\|shadow\|local/)
  })

  it('caches until env changes', () => {
    process.env.MARKET_CENTER_MODE = 'local'
    expect(getMarketCenterMode()).toBe('local')
    process.env.MARKET_CENTER_MODE = 'shadow'
    expect(getMarketCenterMode()).toBe('shadow')
  })
})

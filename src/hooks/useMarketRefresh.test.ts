import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { useMarketRefresh } from './useMarketRefresh'
import { useHighs } from './useHighs'
import { useHotList } from './useHotList'
import { getLastTradingDay, saveDay, invalidateLiveBanners } from '../utils/marketHistory'

afterEach(() => {
  localStorage.clear()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('market request budget', () => {
  it('coalesces rapid refresh presses and keeps archive reads local', async () => {
    vi.useFakeTimers()
    const fetch = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal('fetch', fetch)
    const { result, rerender } = renderHook(date => useMarketRefresh(date), { initialProps: getLastTradingDay() })
    await act(async () => { await Promise.all([result.current.refresh(), result.current.refresh()]) })
    await act(async () => { await result.current.refresh() })
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(result.current.refreshKey).toBe(1)
    expect(result.current.busy).toBe(true)
    act(() => vi.advanceTimersByTime(15_000))
    expect(result.current.busy).toBe(false)
    await act(async () => { await result.current.refresh() })
    expect(fetch).toHaveBeenCalledTimes(2)
    rerender('2020-02-03')
    await act(async () => { await result.current.refresh() })
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(result.current.refreshKey).toBe(3)
  })

  it('reuses a fresh ranking across route remounts but respects explicit invalidation', async () => {
    const date = getLastTradingDay()
    const data = { eastmoney: [{ code: '600000' }], ths: [], dragonTiger: [] }
    saveDay(date, { hotlist: data })
    const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => data })
    vi.stubGlobal('fetch', fetch)
    const first = renderHook(() => useHotList(date))
    expect(fetch).not.toHaveBeenCalled()
    expect(first.result.current.status).toBe('full')
    first.unmount()
    invalidateLiveBanners(date)
    const second = renderHook(() => useHotList(date))
    await act(async () => {})
    expect(second.result.current.status).toBe('full')
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('does not refresh the timestamp of a stale ranking', async () => {
    const date = getLastTradingDay()
    const data = { eastmoney: [{ code: '600000' }], ths: [], dragonTiger: [],
      sourceStatus: { eastmoney: { status: 'stale' } } }
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => data }))
    const { result } = renderHook(() => useHotList(date))
    await act(async () => {})
    expect(result.current.status).toBe('stale')
    expect(result.current.lastUpdated).toBeNull()
  })

  it('runs a single highs scan on demand only and preserves its result on remount', async () => {
    const data = { prevHigh: { count: 1, stocks: [] }, high52w: { count: 0, stocks: [] } }
    const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => data })
    vi.stubGlobal('fetch', fetch)
    const { result, unmount } = renderHook(() => useHighs())
    expect(fetch).not.toHaveBeenCalled()
    await act(async () => { await Promise.all([result.current.refresh(), result.current.refresh()]) })
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(fetch).toHaveBeenCalledWith('/api/highs', expect.anything())
    unmount()
    const again = renderHook(() => useHighs())
    expect(again.result.current.data).toEqual(data)
    expect(fetch).toHaveBeenCalledTimes(1)
  })
})

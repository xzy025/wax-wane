import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { useNewsFlash } from './useNewsFlash'

const mockFetch = vi.fn()
global.fetch = mockFetch as unknown as typeof fetch

const flashData = (tag: string) => ({
  asof: tag,
  items: [{ id: tag, time: '2026-07-07T10:00:00', title: tag, summary: '', source: 'eastmoney', important: false, stocks: [] }],
  sources: { eastmoney: true, sina: true, cls: true },
})

describe('useNewsFlash', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    mockFetch.mockReset()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('reads once and does not poll', async () => {
    let getCount = 0
    mockFetch.mockImplementation((url: string) => {
      if (String(url).startsWith('/api/refresh')) return Promise.resolve({ ok: true })
      getCount++
      return Promise.resolve({ ok: true, json: async () => flashData(getCount === 1 ? 'A' : 'B') })
    })

    const { result } = renderHook(() => useNewsFlash())
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(result.current.data?.asof).toBe('A')
    expect(result.current.loading).toBe(false)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000)
    })
    expect(result.current.data?.asof).toBe('A')
    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(result.current.error).toBeNull()
  })

  it('recovers on explicit reread without invalidating the server cache', async () => {
    let getCount = 0
    mockFetch.mockImplementation((url: string) => {
      if (String(url).startsWith('/api/refresh')) return Promise.resolve({ ok: true })
      getCount++
      if (getCount === 1) return Promise.resolve({ ok: false, status: 502 })
      return Promise.resolve({ ok: true, json: async () => flashData('recovered') })
    })

    const { result } = renderHook(() => useNewsFlash())
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(result.current.error).toBe('flash-load-failed')

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000)
    })
    expect(mockFetch).toHaveBeenCalledTimes(1)
    await act(async () => { await result.current.refresh() })
    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(result.current.data?.asof).toBe('recovered')
    expect(result.current.error).toBeNull()
  })

  it('drops a stale error after a newer read succeeds', async () => {
    let reject: (error: Error) => void
    mockFetch.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail }))
      .mockResolvedValueOnce({ ok: true, json: async () => flashData('latest') })
    const { result } = renderHook(() => useNewsFlash())
    await act(async () => { await result.current.refresh() })
    await act(async () => { reject(new Error('late')) })
    expect(result.current.data?.asof).toBe('latest')
    expect(result.current.error).toBeNull()
    expect(result.current.loading).toBe(false)
  })
})

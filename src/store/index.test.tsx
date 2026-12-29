import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { StoreProvider, useAppDispatch, useAppState } from './index'

vi.mock('./persistence', () => ({
  probeBackendDb: vi.fn(),
  syncImportBatch: vi.fn(),
  syncReviewNote: vi.fn(),
  syncTradeGroups: vi.fn(),
  syncTrades: vi.fn(),
}))

const key = 'trade-review-state'
const saved = JSON.stringify({ trades: [], tradeGroups: [], reviewNotes: {}, importBatches: [] })
beforeEach(() => {
  localStorage.setItem(key, saved)
})
afterEach(() => {
  vi.restoreAllMocks()
  localStorage.removeItem(key)
})

describe('local ledger persistence', () => {
  it('reports a failed save without clearing the previous snapshot', () => {
    const { result } = renderHook(() => ({ state: useAppState(), dispatch: useAppDispatch() }), {
      wrapper: StoreProvider,
    })
    const previous = localStorage.getItem(key)
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError')
    })
    const note = { buyReason: 'test', sellReason: '', executionReview: '', lesson: '' }
    act(() =>
      result.current.dispatch({ type: 'UPDATE_REVIEW_NOTE', payload: { groupId: 'g', note } }),
    )
    expect(result.current.state.storageWarning).toBe(true)
    expect(result.current.state.reviewNotes.g).toEqual(note)
    expect(localStorage.getItem(key)).toBe(previous)
    write.mockRestore()
    act(() =>
      result.current.dispatch({ type: 'UPDATE_REVIEW_NOTE', payload: { groupId: 'g', note } }),
    )
    expect(result.current.state.storageWarning).toBeFalsy()
    expect(JSON.parse(localStorage.getItem(key) ?? '{}').reviewNotes.g).toEqual(note)
  })

  it.each([
    'broken',
    JSON.stringify({ trades: [null], tradeGroups: [] }),
    JSON.stringify({ trades: [], tradeGroups: [], reviewNotes: null }),
  ])('keeps unreadable local data untouched: %s', (original) => {
    localStorage.setItem(key, original)
    const { result } = renderHook(useAppState, { wrapper: StoreProvider })
    expect(result.current.storageWarning).toBe(true)
    expect(localStorage.getItem(key)).toBe(original)
  })
})

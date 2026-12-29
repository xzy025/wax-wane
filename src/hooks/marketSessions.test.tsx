import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, renderHook, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useMarketData } from './useMarketData'
import { useAShareData } from './useAShareData'
import { useMoneyFlow } from './useMoneyFlow'
import { getDay, getLastTradingDay, invalidateLiveBanners, saveDay } from '../utils/marketHistory'
import MoneyFlowView from '../views/MoneyFlowView'
import en from '../i18n/en'
import type { Translation } from '../types'

const fetchMock = vi.fn()
const today = getLastTradingDay()
const prior = new Date(Date.parse(today) - 86_400_000).toISOString().slice(0, 10)
const quotes = (price: number) => ({ indices: [{ price }], customStocks: [] })
const response = (data: unknown) => ({ ok: true, json: async () => data })
const t = en as unknown as Translation
function pending() {
  let resolve!: (value: unknown) => void
  const promise = new Promise(resolvePromise => { resolve = resolvePromise })
  return { promise, resolve }
}

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock.mockReset())
  localStorage.clear()
  localStorage.setItem('custom-stocks', JSON.stringify({ us: [], hk: [] }))
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  localStorage.clear()
})

describe('quote session integrity', () => {
  it.each(['hk', 'us'] as const)('ignores late live %s results and never refreshes a historical watchlist', async market => {
    const late = pending()
    fetchMock.mockReturnValueOnce(late.promise)
    saveDay(prior, { [market]: quotes(101) })
    const { result, rerender } = renderHook(date => useMarketData({ market }, date), { initialProps: today })
    const signal = fetchMock.mock.calls[0][1].signal
    rerender(prior)
    expect(signal.aborted).toBe(true)
    await act(async () => late.resolve(response(quotes(129))))
    expect(result.current.data?.indices[0].price).toBe(101)
    expect(getDay(today)?.[market]).toBeUndefined()
    localStorage.setItem('custom-stocks', JSON.stringify({ [market]: ['TEST'] }))
    await act(async () => { await result.current.refreshCustom() })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(result.current.data?.customStocks).toEqual([])
  })

  it('never falls back to historical A-share data on a failed live load', async () => {
    saveDay(prior, { ashare: quotes(101) })
    fetchMock.mockRejectedValueOnce(new Error('offline'))
    const { result, rerender } = renderHook(date => useAShareData(date), { initialProps: prior })
    expect(result.current.data?.indices[0].price).toBe(101)
    rerender(today)
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.data).toBeNull()
    expect(result.current.status).toBe('unavailable')
  })

  it('ignores stale manual refreshes after switching dates, even if cancellation is ignored', async () => {
    const late = pending()
    saveDay(prior, { ashare: quotes(101) })
    saveDay(today, { ashare: quotes(110) })
    fetchMock.mockResolvedValueOnce(response({ ok: true })).mockReturnValueOnce(late.promise)
    const { result, rerender } = renderHook(date => useAShareData(date), { initialProps: today })
    act(() => { void result.current.refresh() })
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    rerender(prior)
    await act(async () => late.resolve(response(quotes(130))))
    expect(result.current.data?.indices[0].price).toBe(101)
    expect(getDay(today)?.ashare).toEqual(quotes(110))
  })

  it('propagates stale component status even when other quotes are full', async () => {
    const full = { status: 'full', asOf: today }
    const quality = { indices: full, limitUp: { status: 'stale' }, limitDown: full, volume: full, promotion: full, breadth: full }
    fetchMock.mockResolvedValueOnce(response({ ...quotes(110), quality }))
    const { result } = renderHook(() => useAShareData(today))
    await waitFor(() => expect(result.current.status).toBe('stale'))
  })

  it('preserves history, high scans and the quote clock across refreshes and unrelated writes', async () => {
    saveDay(prior, { ashare: quotes(101) })
    const now = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(now - 600_000)
    saveDay(today, { ashare: quotes(110), highs: { count: 2 } })
    vi.spyOn(Date, 'now').mockReturnValue(now)
    saveDay(today, { macro: [] })
    invalidateLiveBanners(prior)
    expect(getDay(prior)?.revalidate?.ashare).toBeUndefined()
    invalidateLiveBanners(today)
    expect(getDay(prior)?.ashare).toEqual(quotes(101))
    expect(getDay(today)?.highs).toEqual({ count: 2 })
    expect(getDay(today)?.revalidate?.highs).toBeUndefined()
    fetchMock.mockRejectedValueOnce(new Error('offline'))
    const { result } = renderHook(() => useAShareData(today))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(result.current.data?.indices[0].price).toBe(110)
    expect(result.current.lastUpdated?.getTime()).toBe(now - 600_000)
    expect(result.current.status).toBe('stale')
  })
})

const emptyBoard = {
  tradeDate: today, window: 1, windowDates: [today], buy: [], sell: [], concepts: [],
  lastUpdated: '2026-04-15T18:00:00+08:00', observedAt: '2026-04-15T17:00:00+08:00',
  status: 'complete', quality: 'verified',
  summary: { inflowCount: 0, outflowCount: 0, totalInflow: 0, totalOutflow: 0 },
}

describe('dragon-tiger board identity', () => {
  it('distinguishes an observed zero from a failed 5-day request at the actual UI', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/dates')) return response({ dates: [today] })
      if (url.includes('window=5')) return { ok: false, status: 503 }
      return response(emptyBoard)
    })
    const user = userEvent.setup()
    const { container } = render(<MoneyFlowView t={t} language="en" />)
    await screen.findByText(new RegExp(t.moneyflow.complete))
    const values = () => Array.from(container.querySelectorAll('.dt-stat-value'), el => el.textContent)
    expect(values()[0]).toBe('0')
    await user.click(screen.getByRole('radio', { name: t.moneyflow.periods.d5 }))
    await screen.findByText(t.moneyflow.loadFail)
    expect(values()).toEqual(['—', '—', '—', '—'])
    expect(screen.queryByText(new RegExp(t.moneyflow.complete))).not.toBeInTheDocument()
  })

  it('rejects a wrong-day response, and retains last-good only on same-key failure', async () => {
    fetchMock.mockResolvedValueOnce(response(emptyBoard))
      .mockResolvedValueOnce({ ok: false, status: 503 })
      .mockResolvedValueOnce(response(emptyBoard))
    const { result, rerender } = renderHook(date => useMoneyFlow(date), { initialProps: today })
    await waitFor(() => expect(result.current.data).toEqual(emptyBoard))
    expect(result.current.lastUpdated?.getTime()).toBe(Date.parse(emptyBoard.observedAt))
    await act(async () => { await result.current.refresh() })
    expect(result.current.error).not.toBeNull()
    expect(result.current.data).toEqual(emptyBoard)
    rerender(prior)
    await waitFor(() => expect(result.current.error).not.toBeNull())
    expect(result.current.data).toBeNull()
    expect(result.current.lastUpdated).toBeNull()
  })

  it('shows 机游共振 between buy and sell, and hides it on the outflow filter', async () => {
    const stock = {
      code: '600000', name: '浦发银行', close: 10, changePct: 1, netAmt: 60, buyAmt: 100, sellAmt: 40,
      dealAmt: 140, days: 1, reason: '日换手率', concepts: ['银行'], buySeats: [], sellSeats: [],
    }
    const board = {
      ...emptyBoard,
      buy: [stock],
      sell: [{ ...stock, code: '000001', name: '平安银行', netAmt: -20 }],
      resonance: [{
        ...stock, instBuy: 80, instSell: 10, instNet: 70, hotBuy: 50, hotSell: 5, hotNet: 45, resonanceBuyAmt: 130,
      }],
      summary: { inflowCount: 1, outflowCount: 1, totalInflow: 60, totalOutflow: 20 },
    }
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/dates')) return response({ dates: [today] })
      return response(board)
    })
    const user = userEvent.setup()
    render(<MoneyFlowView t={t} language="en" />)
    expect(await screen.findByText(t.moneyflow.resonanceTitle)).toBeInTheDocument()
    expect(screen.getByText(t.moneyflow.resonanceBuy)).toBeInTheDocument()
    expect(screen.getByText(t.moneyflow.instNet)).toBeInTheDocument()
    expect(screen.getByText(t.moneyflow.hotNet)).toBeInTheDocument()
    await user.click(screen.getByRole('radio', { name: t.moneyflow.filter.inflow }))
    expect(screen.getByText(t.moneyflow.resonanceTitle)).toBeInTheDocument()
    expect(screen.queryByText(t.moneyflow.sellTitle)).not.toBeInTheDocument()
    await user.click(screen.getByRole('radio', { name: t.moneyflow.filter.outflow }))
    expect(screen.queryByText(t.moneyflow.resonanceTitle)).not.toBeInTheDocument()
    expect(screen.getByText(t.moneyflow.sellTitle)).toBeInTheDocument()
  })

  it('drops an obsolete successful response and rejects a mislabeled window', async () => {
    const late = pending()
    fetchMock.mockReturnValueOnce(late.promise).mockResolvedValueOnce(response(emptyBoard))
    const { result, rerender } = renderHook((days: 1 | 3) => useMoneyFlow(today, days), { initialProps: 1 as 1 | 3 })
    rerender(3)
    await waitFor(() => expect(result.current.error).not.toBeNull())
    await act(async () => late.resolve(response(emptyBoard)))
    expect(result.current.data).toBeNull()
  })
})

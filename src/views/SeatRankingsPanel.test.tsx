import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SeatRankResponse } from '../types/seatRankings'
import SeatRankingsPanel from './SeatRankingsPanel'

describe('limit-up seat rankings', () => {
  afterEach(() => { cleanup(); vi.unstubAllGlobals() })

  it('shows coverage, keeps separate brokerages in a street search and opens the exact seat', async () => {
    const huatai = '华泰证券股份有限公司深圳彩田路证券营业部'
    const lianchu = '联储证券股份有限公司深圳彩田路证券营业部'
    const fixture: SeatRankResponse = {
      window: 60, universe: 'relay', dates: ['2026-12-09', '2026-12-08'], coveredDates: ['2026-12-09'], pendingDates: [],
      missingDates: [{ date: '2026-12-08', reason: '涨停池未核' }], sources: ['quicktiny'], eligibleBuyStockDays: 4,
      entries: [
        { seat: huatai, buyCount: 2, sellCount: 1, activeDays: 1, buyShare: 0.5 },
        { seat: lianchu, buyCount: 1, sellCount: 0, activeDays: 1, buyShare: 0.25 },
        { seat: '武汉紫阳东路证券营业部', buyCount: 1, sellCount: 0, activeDays: 1, buyShare: 0.25 },
      ], events: [],
    }
    const fetch = vi.fn(async (url: string) => new Response(JSON.stringify({ ...fixture,
      events: new URL(url, 'http://localhost').searchParams.get('seat') === huatai
        ? [{ date: '2026-12-09', code: '002268', stock: '电科网安', boards: 5, buyAmount: 13000, sellAmount: null, reasons: ['换手'] }]
        : [],
    })))
    vi.stubGlobal('fetch', fetch)
    const user = userEvent.setup()
    render(<SeatRankingsPanel language="zh" />)
    expect(await screen.findByText(/已覆盖 1\/60 日/)).toBeTruthy()
    expect(fetch.mock.calls[0]?.[0]).toContain('window=60&universe=relay')
    await user.click(screen.getByRole('button', { name: '彩田路' }))
    expect(screen.getByRole('button', { name: huatai })).toBeTruthy()
    expect(screen.getByRole('button', { name: lianchu })).toBeTruthy()
    expect(screen.queryByRole('button', { name: '武汉紫阳东路证券营业部' })).toBeNull()
    await user.click(screen.getByRole('button', { name: huatai }))
    expect(await screen.findByText('电科网安 002268')).toBeTruthy()
  })
})

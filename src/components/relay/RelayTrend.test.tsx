import { render, screen, fireEvent, within } from '@testing-library/react'
import { afterEach, it, expect, vi } from 'vitest'
import type { RelayTrendDay } from '../../../shared/relayFive'
import RelayTrend from './RelayTrend'

const days: RelayTrendDay[] = Array.from({ length: 18 }, (_, i) => ({
  date: '2025-02-' + String(i + 1).padStart(2, '0'),
  poolSource: i < 16 ? 'archive' : 'tdx-bars',
  up: i === 10 ? 426 : 16,
  first: i === 10 ? 420 : 10,
  consecutive: 6,
  broken: 4,
  turnover: 21000,
  high: 5,
  emotion: 3,
  brokenRate: 20,
  proxyPct: -2.5,
  equal: null,
  promotion: i === 14 ? null : 0,
  oneToTwo: 20,
  twoToThree: 50,
  method: i === 14 ? null : 'c',
  advancers: 3,
  decliners: 6,
}))
afterEach(() => vi.unstubAllGlobals())
it('aligns charts, excludes dates beyond the ladder cutoff, and keeps gaps distinct from zero', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ days, source: 'fixture' })))
  const { container, rerender } = render(<RelayTrend date="2025-02-17" refreshKey={0} />)
  const trend = await screen.findByRole('region', { name: '五数趋势图' })
  expect(within(trend).getByText('2025-02-17')).toBeInTheDocument()
  expect(container.querySelectorAll('.rt-plot')).toHaveLength(6)
  expect(container.querySelectorAll('[data-series=high] rect')).toHaveLength(15)
  expect(container.querySelectorAll('[data-series=equal] circle')).toHaveLength(0)
  expect(container.querySelectorAll('[data-series=promotion] circle')).toHaveLength(14)
  expect(within(trend).getByText('口径切换')).toBeInTheDocument()
  expect(
    container.querySelector('[data-series=brokenRate] path')?.getAttribute('d')?.match(/M/g),
  ).toHaveLength(2)
  expect(
    container.querySelector('[data-series=promotion] path')?.getAttribute('d')?.match(/M/g),
  ).toHaveLength(2)
  fireEvent.click(within(trend).getByRole('button', { name: '全部' }))
  expect(container.querySelectorAll('[data-series=high] rect')).toHaveLength(17)
  fireEvent.click(within(trend).getByLabelText('上一档案日'))
  expect(within(trend).getByText('2025-02-16')).toBeInTheDocument()
  fireEvent.click(within(trend).getByTitle('隐藏涨停'))
  expect(container.querySelector('[data-series=up]')).toBeNull()
  fireEvent.click(within(trend).getByText('解除锁定'))
  rerender(<RelayTrend date="2025-02-01" refreshKey={0} />)
  expect(container.querySelectorAll('[data-series=high] rect')).toHaveLength(1)
  expect(container.querySelector('path[d*="NaN"]')).toBeNull()
  rerender(<RelayTrend date="2025-01-31" refreshKey={0} />)
  expect(screen.getByText(/暂无历史记录/)).toBeInTheDocument()
})
it('handles an unavailable local archive', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(Response.json({ error: '缺少工作台' }, { status: 503 })),
  )
  render(<RelayTrend date="2025-02-17" refreshKey={0} />)
  expect(await screen.findByText(/缺少工作台/)).toBeInTheDocument()
})

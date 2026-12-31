import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AuctionResearch } from '../../shared/auctionResearch'
import AuctionResearchPanel from './AuctionResearchPanel'

function sample(date = '2026-11-06'): AuctionResearch {
  return {
    date,
    dates: ['2026-11-06', '2026-11-05'],
    scope: 'sample',
    stages: [
      {
        phase: '0915',
        status: 'missing',
        capturedAt: null,
        requested: 2,
        count: 0,
        note: '无有效快照',
      },
      {
        phase: '0920',
        status: 'replay',
        capturedAt: '2026-11-06T13:00:00+08:00',
        requested: 2,
        count: 2,
        note: '仅回放',
      },
      {
        phase: '0925',
        status: 'imported',
        capturedAt: '2026-11-06T13:10:00+08:00',
        requested: 2,
        count: 2,
        note: '已核对日期',
      },
    ],
    total: 2,
    verified: 1,
    amount: 240000,
    rows: [
      {
        code: '600001',
        name: '测试甲',
        amount: 200000,
        open: 10,
        hands: 200,
        rank: 1,
        boards: 2,
        previousBroken: false,
        price0915: null,
        price0920: 9.82,
      },
      {
        code: '600002',
        name: '测试乙',
        amount: 40000,
        open: null,
        hands: null,
        rank: 2,
        boards: null,
        previousBroken: true,
        price0915: null,
        price0920: 5.03,
      },
    ],
    summary: ['昨日连板 1 家'],
    warnings: ['仅覆盖样本'],
    preview: '本地预览 ' + date,
    delivery: 'disabled',
  }
}

const plan: NonNullable<AuctionResearch['plan']> = {
  signalDate: '2026-11-06',
  targetDate: '2026-11-09',
  generatedAt: '2026-11-06T07:40:00Z',
  omitted: 7,
  warnings: ['缺少板块名单'],
  rows: [
    { code: '600012', name: '候选甲', boards: 3, priority: 1, reasons: ['连板', '自选'] },
    { code: '600013', name: '候选乙', boards: null, priority: 3, reasons: ['消息'] },
  ],
}

describe('auction research', () => {
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it('shows sample scope, missing prices and same-report phone preview; never submits a push', async () => {
    const user = userEvent.setup()
    const fetch = vi.fn(async () => Response.json(sample()))
    vi.stubGlobal('fetch', fetch)
    render(<AuctionResearchPanel />)
    const table = await screen.findByRole('table', { name: '竞价成交额排名' })
    expect(screen.getByText('指定样本 · 覆盖')).toBeInTheDocument()
    expect(screen.getByText('历史回补')).toBeInTheDocument()
    expect(screen.getByText('仅覆盖样本')).toBeInTheDocument()
    expect(screen.getByText('24.00 万')).toBeInTheDocument()
    const first = within(table).getAllByRole('row')[1]
    expect(within(first).getByText('—')).toBeInTheDocument()
    expect(within(first).getByText('9.82')).toBeInTheDocument()
    expect(within(first).getByText('10.00')).toBeInTheDocument()
    await user.click(screen.getByText('手机简报预览'))
    expect(screen.getByText('本地预览 2026-11-06')).toBeVisible()
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(fetch).toHaveBeenCalledWith(
      '/api/relay/auction-research',
      expect.objectContaining({ cache: 'no-store' }),
    )
  })

  it('does not display stale results on date mismatch and retries the selected day on refresh', async () => {
    const user = userEvent.setup()
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json(sample()))
      .mockResolvedValueOnce(Response.json(sample()))
      .mockResolvedValueOnce(Response.json(sample('2026-11-05')))
    vi.stubGlobal('fetch', fetch)
    render(<AuctionResearchPanel />)
    await screen.findByText('测试甲')
    await user.selectOptions(screen.getByLabelText('竞价报告日期'), '2026-11-05')
    expect(await screen.findByText(/竞价报告暂不可用/)).toBeInTheDocument()
    expect(screen.queryByText('测试甲')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '刷新竞价报告' }))
    expect(await screen.findByText('本地预览 2026-11-05')).toBeInTheDocument()
    expect(fetch.mock.calls[2][0]).toBe('/api/relay/auction-research?date=2026-11-05')
  })

  it('selects a separate validation report and resets the selected date', async () => {
    const user = userEvent.setup()
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json(sample()))
      .mockResolvedValueOnce(Response.json(sample('2026-11-05')))
      .mockResolvedValueOnce(Response.json({ ...sample(), warnings: ['独立回放'] }))
    vi.stubGlobal('fetch', fetch)
    render(<AuctionResearchPanel />)
    await screen.findByText('测试甲')
    await user.selectOptions(screen.getByLabelText('竞价报告日期'), '2026-11-05')
    await screen.findByText('本地预览 2026-11-05')
    await user.selectOptions(screen.getByLabelText('竞价数据来源'), 'replay')
    expect(await screen.findByText('独立回放')).toBeInTheDocument()
    expect(fetch.mock.calls[2][0]).toBe('/api/relay/auction-research?source=replay')
  })

  it('keeps the watchlist visible without a ranking and distinguishes missing or wrong-day quotes', async () => {
    const data = sample()
    data.stages[2].status = 'invalid'
    data.rows = []
    data.scope = null
    data.total = 0
    data.preview = ''
    const empty = { name: null, amount: null, rank: null, rankAmount: null }
    data.watchlist = {
      capturedAt: '2026-11-06T01:26:05Z',
      rows: [
        { ...empty, code: '000001', amount: 32100, status: 'unverified' },
        { ...empty, code: '000002', status: 'wrongDate' },
        { ...empty, code: '000003', status: 'unavailable' },
      ],
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json(data)),
    )
    render(<AuctionResearchPanel />)
    const table = await screen.findByRole('table', { name: '竞价观察池' })
    expect(screen.getByText(/有效金额覆盖 1 \/ 3 家 · 上海时间 .*09:26:05/)).toBeVisible()
    expect(within(table).getByText('32,100')).toBeVisible()
    expect(within(table).getByText('暂无可比榜单')).toBeVisible()
    expect(within(table).getByText('行情日期不符')).toBeVisible()
    expect(within(table).getByText('金额不可用')).toBeVisible()
    expect(within(table).queryByText('0')).not.toBeInTheDocument()
    expect(screen.queryByRole('table', { name: '竞价成交额排名' })).not.toBeInTheDocument()
  })

  it('compares exact amounts without treating an uncovered quote as a zero', async () => {
    const data = sample()
    data.scope = 'market'
    data.watchlist = {
      capturedAt: '2026-11-06T09:26:05+08:00',
      rows: [
        {
          code: '600001',
          name: '测试甲',
          amount: 200000,
          rank: 1,
          rankAmount: 200000,
          status: 'match',
        },
        {
          code: '600002',
          name: '测试乙',
          amount: 40000.01,
          rank: 2,
          rankAmount: 40000,
          status: 'different',
        },
        {
          code: '600003',
          name: null,
          amount: 30000,
          rank: null,
          rankAmount: null,
          status: 'uncovered',
        },
      ],
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json(data)),
    )
    render(<AuctionResearchPanel />)
    const table = await screen.findByRole('table', { name: '竞价观察池' })
    const [, first, second, third] = within(table).getAllByRole('row')
    expect(first).toHaveTextContent('金额一致')
    expect(second).toHaveTextContent('金额不一致')
    expect(within(second).getByText('40,000.01')).toBeVisible()
    expect(within(second).getByText('2')).toBeVisible()
    expect(within(second).getByText('40,000')).toBeVisible()
    expect(third).toHaveTextContent('榜单未覆盖')
    expect(within(third).getAllByText('—')).toHaveLength(2)
    expect(screen.getByRole('table', { name: '竞价成交额排名' })).toBeVisible()
  })

  it('shows the plan and its research hypothesis even before the first auction report', async () => {
    const user = userEvent.setup()
    const sentiment = {
      phase: '分歧',
      expectation: '观察修复',
      evidence: ['炸板率走高'],
      checks: ['最高板反馈'],
    }
    const data = {
      ...sample(),
      date: null,
      dates: [],
      stages: [],
      rows: [],
      warnings: [],
      plan: { ...plan, sentiment },
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json(data)),
    )
    render(<AuctionResearchPanel />)
    const card = within(await screen.findByRole('article', { name: '竞价观察计划' }))
    expect(card.getByText('竞价观察计划 · 2026-11-09')).toBeVisible()
    expect(card.getByText(/信号日 2026-11-06 .*15:40:00/)).toBeVisible()
    expect(card.getByText(/7 家未纳入/)).toBeVisible()
    expect(card.getByText('缺少板块名单')).toBeVisible()
    expect(card.getByText('研究假设 · 分歧')).toBeVisible()
    expect(card.getByText('次日预期 · 观察修复')).toBeVisible()
    expect(card.getByText('依据 · 炸板率走高')).toBeVisible()
    expect(card.getByText('待验证 · 最高板反馈')).toBeVisible()
    expect(card.getByText('候选甲')).not.toBeVisible()
    await user.click(card.getByText('观察计划明细'))
    const [, first, second] = within(
      card.getByRole('table', { name: '竞价候选名单' }),
    ).getAllByRole('row')
    expect(within(first).getByText('连板、自选')).toBeVisible()
    expect(within(first).getByText('1')).toBeVisible()
    expect(within(first).getByText('3')).toBeVisible()
    expect(within(second).getByText('—')).toBeVisible()
    expect(screen.queryByText('手机简报预览')).not.toBeInTheDocument()
  })

  it('isolates the latest plan and diagnostics from selected dates and replay', async () => {
    const user = userEvent.setup()
    const response = (date?: string) =>
      Response.json({ ...sample(date), plan, planWarning: '观察池待核验' })
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(response())
        .mockResolvedValueOnce(response('2026-11-05'))
        .mockResolvedValueOnce(response()),
    )
    render(<AuctionResearchPanel />)
    expect(await screen.findByText('观察池待核验')).toBeVisible()
    expect(screen.getByText('竞价报告 · 2026-11-06')).toBeVisible()
    expect(screen.getByRole('article', { name: '竞价观察计划' })).toBeVisible()
    await user.selectOptions(screen.getByLabelText('竞价报告日期'), '2026-11-05')
    await screen.findByText('本地预览 2026-11-05')
    expect(screen.queryByRole('article')).not.toBeInTheDocument()
    expect(screen.queryByText('观察池待核验')).not.toBeInTheDocument()
    await user.selectOptions(screen.getByLabelText('竞价数据来源'), 'replay')
    await screen.findByText('本地预览 2026-11-06')
    expect(screen.queryByRole('article')).not.toBeInTheDocument()
    expect(screen.queryByText('观察池待核验')).not.toBeInTheDocument()
  })

  it('withholds ranking when final validation fails', async () => {
    const data = sample()
    data.stages[2].status = 'invalid'
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json(data)),
    )
    render(<AuctionResearchPanel />)
    expect(await screen.findByText('校验失败')).toBeInTheDocument()
    expect(screen.queryByRole('table')).not.toBeInTheDocument()
  })
})

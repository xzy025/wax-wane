import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { listRelayHistory, getRelayHistory, type RelayHistory } from '../../services/relayHistory'
import RelayHistoryPanel from './RelayHistoryPanel'

vi.mock('../../services/relayHistory', () => ({
  listRelayHistory: vi.fn(),
  getRelayHistory: vi.fn(),
}))

const plan: RelayHistory = {
  kind: 'plan',
  date: '2026-01-09',
  signalDate: '2026-01-09',
  planAvailable: true,
  sourceFile: 'sample-plan.md',
  sourceHash: '0123456789abcdef',
  warnings: [],
  sections: [
    { title: '范围', body: '仅供观察' },
    {
      title: '明日预案',
      body: '| 观察项 | 状态 |\n| --- | --- |\n| 示例 | 待验证 |\n\n[文本](https://example.com) ![图片](https://example.com/a.png) <iframe src="https://example.com"></iframe>',
    },
  ],
}

const auction: RelayHistory = {
  ...plan,
  kind: 'auction',
  date: '2026-01-12',
  sourceFile: 'sample-auction.md',
  warnings: ['方向段未取'],
  sections: [{ title: '竞价', body: '部分有读数' }],
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(listRelayHistory).mockResolvedValue({
    plans: ['2026-01-12', plan.date],
    auctions: [auction.date],
  })
})

describe('RelayHistoryPanel', () => {
  it('loads only when expanded, opens the linked plan and renders safe sections', async () => {
    const user = userEvent.setup()
    vi.mocked(getRelayHistory)
      .mockResolvedValueOnce({ ...plan, date: '2026-01-12' })
      .mockResolvedValueOnce(auction)
      .mockResolvedValueOnce(plan)
    const { container } = render(<RelayHistoryPanel language="zh" />)
    expect(listRelayHistory).not.toHaveBeenCalled()
    expect(getRelayHistory).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: /接力工作台/ }))
    await user.click(await screen.findByRole('button', { name: /竞价对表 · 1/ }))
    expect(await screen.findByText('方向段未取')).toBeInTheDocument()
    expect(screen.getByText('sample-auction.md')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /查看关联预案/ }))
    expect(await screen.findByText('仅供观察')).toBeInTheDocument()
    expect(getRelayHistory).toHaveBeenLastCalledWith('plan', plan.date, expect.any(AbortSignal))
    expect(screen.getByRole('combobox', { name: '档案日期' })).toHaveValue(plan.date)
    await user.selectOptions(screen.getByRole('combobox', { name: '章节' }), '1')
    expect(screen.getByRole('cell', { name: '待验证' })).toBeInTheDocument()
    expect(screen.getByText('文本')).toBeInTheDocument()
    expect(container.querySelector('a, img, iframe')).toBeNull()
  })

  it('never displays a stale response after a date change or hides a missing file error', async () => {
    const user = userEvent.setup()
    let resolveFirst!: (result: RelayHistory) => void
    vi.mocked(getRelayHistory)
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveFirst = resolve
        }),
      )
      .mockRejectedValueOnce(new Error('文件缺失'))
    render(<RelayHistoryPanel language="zh" />)
    await user.click(screen.getByRole('button', { name: /接力工作台/ }))
    await user.selectOptions(await screen.findByRole('combobox'), plan.date)
    expect(await screen.findByRole('alert')).toHaveTextContent('文件缺失')
    await act(async () => resolveFirst({ ...plan, date: '2026-01-12' }))
    expect(screen.queryByText('仅供观察')).not.toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('文件缺失')
  })

  it('does not invent a plan for an auction with no reference', async () => {
    vi.mocked(listRelayHistory).mockResolvedValue({ plans: [], auctions: [auction.date] })
    vi.mocked(getRelayHistory).mockResolvedValue({
      ...auction,
      signalDate: null,
      planAvailable: false,
    })
    const user = userEvent.setup()
    render(<RelayHistoryPanel language="zh" />)
    await user.click(screen.getByRole('button', { name: /接力工作台/ }))
    expect(await screen.findByText(/无可核对的关联预案/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /查看关联预案/ })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /接力复盘 · 0/ }))
    expect(screen.getByRole('status')).toHaveTextContent('未找到该类档案')
    expect(getRelayHistory).toHaveBeenCalledTimes(1)
  })
})

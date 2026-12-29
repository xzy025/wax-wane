import { describe, it, expect, vi, afterEach } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { AgentProvider } from '../agentStore'
import { runAgent } from '../agentLoop'
import { ChatPanel } from './ChatPanel'
import { relayCommand } from '../../services/relayHistory'
import type { Translation } from '../../types'

vi.mock('../../store', () => ({ useAppState: () => ({}) }))
vi.mock('../agentLoop', () => ({ runAgent: vi.fn(() => []) }))

afterEach(() => {
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('接力口令', () => {
  it('只匹配完整口令和可选日期', () => {
    expect(relayCommand(' 接力复盘 ')).toEqual({ kind: 'plan' })
    expect(relayCommand('竞价 20240108')).toEqual({ kind: 'auction', date: '2024-01-08' })
    expect(relayCommand('竞价是什么')).toBeNull()
    expect(relayCommand('复盘')).toBeNull()
  })
  it('查本地档案，失败与成功都不会向模型传入档案', async () => {
    const get = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({
          kind: 'auction',
          date: '2024-01-08',
          signalDate: '2024-01-05',
          planAvailable: true,
          sections: [{ title: '竞价终值', body: '某股 5.20 元' }],
          warnings: [],
          sourceFile: 'sample.md',
          sourceHash: 'abcd',
        }),
      )
      .mockResolvedValueOnce(Response.json({ error: '今日缺档' }, { status: 404 }))
    vi.stubGlobal('fetch', get)
    const scroll = HTMLElement.prototype.scrollIntoView
    HTMLElement.prototype.scrollIntoView = vi.fn()
    try {
      render(
        <AgentProvider>
          <ChatPanel language="zh" t={{} as Translation} />
        </AgentProvider>,
      )
      const input = screen.getByRole('textbox')
      const submit = (value: string) => {
        fireEvent.change(input, { target: { value } })
        const form = input.closest('form')
        if (!form) throw new Error('找不到聊天输入表单')
        fireEvent.submit(form)
      }
      submit('竞价 2024-01-08')
      await screen.findByText(/某股 5.20/)
      expect(get.mock.calls[0][0]).toBe('/api/relay/history?kind=auction&date=2024-01-08')
      submit('接力复盘')
      await screen.findByText(/今日缺档/)
      expect(runAgent).not.toHaveBeenCalled()
      submit('竞价是什么')
      await waitFor(() => expect(runAgent).toHaveBeenCalledOnce())
      expect(JSON.stringify(vi.mocked(runAgent).mock.calls[0][2])).not.toContain('某股')
    } finally {
      HTMLElement.prototype.scrollIntoView = scroll
    }
  })
})

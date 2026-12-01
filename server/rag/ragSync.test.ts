import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  addDocument: vi.fn(async (_doc: { text?: string }) => {}),
  getDocumentCount: vi.fn(async () => 0),
  clearIndex: vi.fn(async () => {}),
}))
vi.mock('./vectorStore', () => mocks)

import { syncTradeGroups } from './ragSync'

describe('syncTradeGroups', () => {
  beforeEach(() => {
    mocks.addDocument.mockClear()
    mocks.getDocumentCount.mockClear()
  })

  it('succeeds on an empty corpus without touching the vector store rows', async () => {
    await expect(syncTradeGroups([], {})).resolves.toMatchObject({ success: true, documentsAdded: 0 })
    expect(mocks.addDocument).not.toHaveBeenCalled()
  })

  it('skips a partial group that has no id and still indexes a complete one', async () => {
    const result = await syncTradeGroups(
      [{ id: '' }, { id: 'tg-1', code: '600519', name: '贵州茅台', pnl: -1, mistakes: undefined as unknown as string[] }],
      {},
    )
    expect(result.success).toBe(true)
    expect(result.documentsAdded).toBe(1)
    expect(mocks.addDocument.mock.calls[0]?.[0]?.text).toContain('贵州茅台')
  })
})

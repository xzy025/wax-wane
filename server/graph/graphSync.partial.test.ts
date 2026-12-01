import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  upsertNode: vi.fn(async (_node: { id?: string; properties?: Record<string, unknown> }) => {}),
  upsertEdge: vi.fn(async () => {}),
}))
vi.mock('./graphSchema', () => ({
  upsertNode: mocks.upsertNode,
  upsertEdge: mocks.upsertEdge,
  getNodesByType: vi.fn(async () => []),
}))

import { describeSyncError, fullGraphSync } from './graphSync'

describe('fullGraphSync on an empty or partial corpus', () => {
  beforeEach(() => {
    mocks.upsertNode.mockClear()
    mocks.upsertEdge.mockClear()
  })

  it('syncs the built-in theories when there are no trades', async () => {
    const result = await fullGraphSync([], {})
    expect(result.nodesCreated).toBeGreaterThan(0)
    expect(mocks.upsertNode.mock.calls.some((call) => call[0]?.id === 'theory:ashareboard')).toBe(true)
  })

  it('reads the client trade shape and skips a row that has no code', async () => {
    await expect(fullGraphSync(
      [
        {
          id: 'tg-1',
          code: '300750',
          name: '宁德时代',
          pnl: 10,
          status: 'Reviewed',
          opened: '2026-01-06',
          mistakes: ['追高'],
        },
        { id: 'partial' },
      ],
      { 'tg-1': { lesson: '等分歧' } },
    )).resolves.toEqual(expect.objectContaining({ nodesCreated: expect.any(Number) }))

    const stock = mocks.upsertNode.mock.calls.map((call) => call[0]).find((node) => node?.id === 'stock:300750')
    expect(stock?.properties).toMatchObject({ code: '300750', name: '宁德时代' })
    expect(mocks.upsertNode.mock.calls.some((call) => String(call[0]?.id).includes('undefined'))).toBe(false)
    expect(mocks.upsertNode.mock.calls.some((call) => call[0]?.id === 'lesson:tg-1')).toBe(true)
  })

  it('turns a blank database AggregateError into a readable code', () => {
    const err = new AggregateError([new Error('')], '')
    ;(err as { code?: string }).code = 'ECONNREFUSED'
    expect(describeSyncError(err)).toBe('ECONNREFUSED')
    expect(describeSyncError(new Error('missing code'))).toBe('missing code')
  })
})

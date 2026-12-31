import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseFinal } from './auctionImport'

const date = '2025-03-12'
const amountKey = '开盘金额<br>2025.03.120#'
const handsKey = '竞价量<br>2025.03.120#'
const row = {
  code: '600001',
  name: '样本甲',
  open: '10.11',
  openDate: date,
  [handsKey]: '1,010',
  [amountKey]: '1,021,110',
  now_price: 20,
  chg: -3,
}
const document = {
  version: 1,
  source: 'workbuddy-tdx-mcp',
  phase: '0925',
  capturedAt: date + 'T09:25:00+08:00',
  date,
  scope: 'sample',
  total: 1,
  pageSize: 80,
  pages: [{ page: 1, rows: [row] }],
}
function parseRow(overrides: Record<string, unknown>) {
  return parseFinal({ ...document, pages: [{ page: 1, rows: [{ ...row, ...overrides }] }] }, date)
}

describe('WorkBuddy opening auction export', () => {
  beforeEach(() => vi.useFakeTimers({ now: new Date('2025-03-13T01:30:00Z') }))
  afterEach(() => vi.useRealTimers())

  it('uses only dated values, checks exact cents and projects safe fields', () => {
    expect(parseFinal(document, date).rows).toEqual([
      { code: row.code, name: row.name, open: 10.11, hands: 1010, amount: 1021110 },
    ])
    expect(parseRow({ [handsKey]: '1.01', [amountKey]: '1,021.11' }).rows[0]).toMatchObject({
      hands: 1.01,
      amount: 1021.11,
    })
    expect(() => parseRow({ [handsKey]: '1.01', [amountKey]: '1,021.10' })).toThrow()
  })

  it('keeps amount-only samples unverified and distinguishes zero from missing', () => {
    for (const amount of [0, 54.19]) {
      const entry = { code: '920001', name: '*ST样本', [amountKey]: amount, now_price: 8 }
      const result = parseFinal({ ...document, pages: [{ page: 1, rows: [entry] }] }, date)
      expect(result.rows[0]).toEqual({
        code: entry.code,
        name: entry.name,
        amount,
        open: null,
        hands: null,
      })
    }
    expect(() => parseRow({ [amountKey]: null })).toThrow()
    expect(() => parseRow({ [handsKey]: null })).toThrow()
    expect(() => parseRow({ open: null })).toThrow()
  })

  it('does not use a stale quantity as an amount-only record or take a price without a dated open', () => {
    expect(() =>
      parseRow({ open: null, [handsKey]: null, '竞价量<br>2025.03.130#': '12' }),
    ).toThrow()
    expect(() => parseRow({ '开盘金额<br>2025.03.130#': '120' })).toThrow()
    expect(() => parseRow({ openDate: undefined })).toThrow()
    expect(() => parseRow({ openDate: '2025-03-13' })).toThrow()
    expect(() => parseRow({ [amountKey]: undefined, amount: 1021110 })).toThrow()
  })

  it('rejects malformed numbers, unsafe magnitudes, invalid stock IDs and markdown injection', () => {
    for (const bad of [
      '1,02,1110',
      '1021110.001',
      Infinity,
      false,
      -2,
      '',
      '1e3',
      '999999999999999',
    ]) {
      expect(() => parseRow({ open: null, [handsKey]: null, [amountKey]: bad })).toThrow()
    }
    for (const name of [
      '',
      '样本\n推送',
      '[样本](https://example.org)',
      '<img>',
      'a'.repeat(100),
    ]) {
      expect(() => parseRow({ name })).toThrow()
    }
    for (const code of ['600001.SH', 1, '123', '999999']) expect(() => parseRow({ code })).toThrow()
  })

  it('rejects dates before 09:25 Shanghai, invalid clocks, timestamps without offsets and future data', () => {
    for (const capturedAt of [
      '2025-03-12T01:24:59Z',
      '2025-03-12T09:25:00',
      '2025-03-13T01:30:01Z',
      '2025-03-12T24:00:00+08:00',
      '2025-02-30T15:00:00Z',
    ]) {
      expect(() => parseFinal({ ...document, capturedAt }, date)).toThrow()
    }
    const capturedAt = '2025-03-13T01:30:00.000Z'
    expect(parseFinal({ ...document, capturedAt }, date).capturedAt).toBe(capturedAt)
    expect(() => parseFinal(document, '2025-03-13')).toThrow()
  })

  it('checks source, version, phase, bounds and scope', () => {
    for (const overrides of [
      { version: 2 },
      { source: 'other' },
      { phase: '0920' },
      { scope: 'other' },
      { scope: 'market' },
      { scope: 'top100', total: 101 },
      { total: 0 },
      { pageSize: 0 },
      { pageSize: '80' },
      { total: 1.5 },
      { pageSize: 9999999 },
    ]) {
      expect(() => parseFinal({ ...document, ...overrides }, date)).toThrow()
    }
  })

  it('fails closed on missing rows, a skipped page, duplicate pages or duplicate securities', () => {
    const first = document.pages[0]
    const second = { page: 2, rows: [{ ...row, code: '600002' }] }
    const base = { ...document, total: 2, pageSize: 1 }
    for (const pages of [
      [first],
      [first, first],
      [first, { ...second, page: 3 }],
      [first, { ...second, rows: [] }],
      [first, { ...second, rows: [row] }],
    ]) {
      expect(() => parseFinal({ ...base, pages }, date)).toThrow()
    }
    expect(parseFinal({ ...base, pages: [second, first] }, date).rows.map((r) => r.code)).toEqual([
      '600001',
      '600002',
    ])
  })

  it('rejects unusable stored rankings even when every row parses independently', () => {
    const read = (scope: string, total: number, zero = false) => {
      const rows = Array.from({ length: total }, (_, i) => ({
        code: String(600000 + i),
        name: '样本',
        [amountKey]: zero ? 0 : i + 1,
      }))
      return parseFinal({ ...document, scope, total, pageSize: 200, pages: [{ page: 1, rows }] }, date)
    }
    expect(() => read('top100', 100, true)).toThrow(expect.objectContaining({ code: 'all-zero' }))
    expect(() => read('top100', 100)).toThrow(expect.objectContaining({ code: 'out-of-order' }))
    expect(() => read('top100', 99)).toThrow(expect.objectContaining({ code: 'incomplete' }))
    expect(() => read('market', 101, true)).toThrow(expect.objectContaining({ code: 'all-zero' }))
  })

  it('merges and ranks all 5,582 synthetic records including a short final page', () => {
    const total = 5582
    const pageSize = 80
    const pages = Array.from({ length: Math.ceil(total / pageSize) }, (_, i) => ({
      page: i + 1,
      rows: Array.from({ length: Math.min(pageSize, total - i * pageSize) }, (_, j) => {
        const index = i * pageSize + j
        return { code: String(600000 + index), name: '样本', [amountKey]: index }
      }),
    }))
    const result = parseFinal(
      { ...document, total, pageSize, scope: 'market', pages: pages.reverse() },
      date,
    )
    expect(result.rows).toHaveLength(total)
    expect(result.rows[0].code).toBe('605581')
    expect(result.rows.at(-1)?.amount).toBe(0)
  })
})

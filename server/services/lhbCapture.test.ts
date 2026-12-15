import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createLhbCaptureStore, type LhbCapture } from './lhbCapture'

const date = '2026-03-10'
const first = '2026-03-10T09:00:00.000Z'
const second = '2026-03-10T09:30:00.000Z'
const third = '2026-03-10T10:00:00.000Z'
let dir: string

function capture(observedAt = first, buyAmt = 200): LhbCapture {
  const row = { code: '600000', name: '测试股', reason: '单日异动' }
  return {
    tradeDate: date, observedAt,
    main: [{ ...row, close: 12, changePct: 10, buyAmt, sellAmt: 100, netAmt: buyAmt - 100 }],
    buy: [{ ...row, name: '测试营业部A', amount: buyAmt }],
    sell: [{ ...row, name: '测试营业部B', amount: 100 }],
  }
}

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'lhb-capture-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

describe('LHB archive', () => {
  it('keeps observed revisions separate and dedupes only unchanged consecutive captures', () => {
    const { save, load } = createLhbCaptureStore(dir)
    save(capture())
    save(capture(second))
    expect(readdirSync(join(dir, date))).toHaveLength(1)
    save(capture(second, 250))
    save(capture(third))
    expect(readdirSync(join(dir, date))).toHaveLength(3)
    expect(load(date)?.observedAt).toBe(third)
    expect(load(date, second)?.main[0].buyAmt).toBe(250)
    expect(load(date, first)?.main[0].buyAmt).toBe(200)
    expect(load(date, '2026-03-10T08:59:59.000Z')).toBeNull()
  })

  it('rejects incomplete rows, a missing side, non-finite values, and invalid dates', () => {
    const { save, load } = createLhbCaptureStore(dir)
    expect(() => save({ ...capture(), sell: [] })).toThrow('Invalid complete LHB capture')
    expect(() => save(capture(first, NaN))).toThrow('Invalid complete LHB capture')
    expect(() => save({ ...capture(), tradeDate: '2026-02-30' })).toThrow('Invalid complete LHB capture')
    expect(load(date)).toBeNull()
    expect(load('../../moneyflow')).toBeNull()
  })

  it('falls back to the previous verified revision after a corrupt or interrupted write', () => {
    const { save, load } = createLhbCaptureStore(dir)
    save(capture())
    save(capture(second, 250))
    const dayDir = join(dir, date)
    const newest = readdirSync(dayDir).sort().at(-1)!
    const path = join(dayDir, newest)
    const damaged = JSON.parse(readFileSync(path, 'utf8'))
    damaged.capture.main[0].buyAmt = 500
    writeFileSync(path, JSON.stringify(damaged))
    writeFileSync(join(dayDir, '.interrupted.tmp'), '{}')
    expect(load(date)).toEqual(capture())
  })
})

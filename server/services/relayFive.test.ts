import { describe, it, expect, afterEach } from 'vitest'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { readFiveRaw } from './relayFiveRaw'
import { buildRelayFive, dailyReference } from './relayFive'
import { computeRelayFive, type FiveInputs } from './relayFiveMetrics'
import { setTradingCalendarForTests } from './tradingCalendar'

const csv =
  '日期,涨停家数_原①,连板家数_原①,首板家数_原①,炸板家数_原①,最高板,情绪高度,两市成交额_亿元,昨涨停今表现_880863_%,成分上涨_家,成分下跌_家,台账实测等权_%,总晋级率_严②_%,一进二_严②_%,二进三_严②_%,晋级率取法'
const date = '2025-05-06'
const row = date + ',4,3,1,2,8,4,12000,4.2,1,2,-1,50,100,0,e'
const reference = dailyReference(csv + '\n' + row, date)
const stock = (code: string, boards: number, strict = true) => ({
  code,
  boards,
  name: '样本',
  strict,
})
const input: FiveInputs = {
  previous: [stock('000001', 1), stock('000002', 2), stock('920111', 1, false)],
  up: [stock('000001', 2), stock('920111', 2, false), stock('000004', 8), stock('000005', 1)],
  broken: [stock('600001', 1), stock('600002', 1, false)],
  returns: { '000001': 3, '000002': -5, '920111': -4 },
}
function calc(patch: Partial<FiveInputs> = {}) {
  const report = computeRelayFive({ ...input, ...patch }, reference, '2025-04-30')
  return Object.fromEntries(report.rows.map((r) => [r.id, r]))
}
describe('five metrics', () => {
  it('uses cohort intersections, not the count of all current consecutive winners', () => {
    const r = calc()
    expect(r.high.raw).toBe(8)
    expect(r.consecutive).toMatchObject({ raw: 3, strict: 2 })
    expect(r.promotion).toMatchObject({
      raw: 66.7,
      strict: 50,
      strictFraction: '1/2',
      comparison: 'match',
    })
    expect(r.oneToTwo.strict).toBe(100)
    expect(r.twoToThree.strict).toBe(0)
    expect(r.brokenRate).toMatchObject({ raw: 33.3, strict: 25 })
    expect(r.equal).toMatchObject({ raw: -2, strict: -1, comparison: 'unavailable' })
  })
  it('does not impute missing values or discard valid zeroes', () => {
    const r = calc({ returns: { '000001': 0, '000002': 0 }, up: [], broken: [] })
    expect(r.equal).toMatchObject({ raw: null, strict: 0, rawFraction: '2/3' })
    expect(calc({ returns: { '000001': -1, '000002': -1.01 } }).equal.strict).toBe(-1.01)
    expect(r.high.raw).toBe(0)
    expect(r.brokenRate.raw).toBeNull()
    expect(r.promotion.raw).toBe(0)
    expect(calc({ previous: [] }).promotion.strict).toBeNull()
    expect(calc({ up: null }).promotion.strict).toBeNull()
    expect(calc({ up: [{ ...stock('000001', 1), boards: null }] }).high.raw).toBeNull()
  })
  it('rejects overlap and duplicates and never treats estimates as verified', () => {
    expect(calc({ broken: input.up }).brokenRate.raw).toBeNull()
    expect(calc({ previous: [stock('000001', 1), stock('000001', 1)] }).equal.raw).toBeNull()
    const report = computeRelayFive(
      input,
      dailyReference(csv + '\n' + row.slice(0, -1) + 'c', date),
      '2025-04-30',
    )
    expect(report.rows.find((r) => r.id === 'promotion')?.comparison).toBe('unavailable')
    expect(report.proxyPct).toBe(4.2)
    expect(() => dailyReference([csv, row, row].join('\n'), date)).toThrow()
    expect(() => dailyReference(csv + '\n' + row.replace(',4,3,', ',6,3,'), date)).toThrow()
  })
})

describe('local files', () => {
  let root: string
  afterEach(async () => {
    setTradingCalendarForTests(null)
    if (root) await rm(root, { recursive: true, force: true })
  })
  it('requires both screener exports to have post-close capture times', async () => {
    root = await mkdtemp(join(tmpdir(), 'relay-close-'))
    const dir = join(root,'raw')
    await mkdir(dir)
    const put = (kind:string, time:string) => writeFile(join(dir,'screener_'+kind+'_20250506_1.json'), JSON.stringify({
      probe:'tdx_screener', params:{message:kind==='zt'?'涨停':'炸板'}, fetched_at:date+'T'+time+'+08:00',
      meta:{code:0,total:1,pageNo:1,currentPageCount:1,rang:'AG'},
      data:[{sec_code:kind==='zt'?'600001':'600002',sec_name:'样本',发生日期:date}]
    }))
    await put('zt','15:30:00')
    await put('zb','10:00:00')
    expect((await readFiveRaw(root,date,null,'')).nativeCapturedAt).toBeNull()
    await put('zb','16:30:00')
    expect((await readFiveRaw(root,date,null,'')).nativeCapturedAt).toBe(date+'T08:30:00.000Z')
  })

  it('respects a holiday calendar and binds historical prices by quote day', async () => {
    root = await mkdtemp(join(tmpdir(), 'relay-five-'))
    const dir = join(root, 'raw')
    await mkdir(dir)
    await mkdir(join(root, 'data'))
    await writeFile(join(root, 'data', '连板接力_五数_日线数据.csv'), csv + '\n' + row)
    setTradingCalendarForTests({
      source: 'fixture',
      isTradingDay: (d) => ['2025-04-30', date].includes(d),
    })
    const prior = join(dir, 'screener_zt_20250430_1.json')
    const current = join(dir, 'screener_zt_20250506_2.json')
    const base = { code: '600111', name: '示例', board: 1, chg: 10 }
    await writeFile(
      prior,
      JSON.stringify({ date: '2025-04-30', fetched_at: date + 'T17:00:00+08:00', rows: [base] }),
    )
    await writeFile(
      current,
      JSON.stringify({
        date,
        zt: [
          { ...base, board: 2 },
          { code: '600222', name: '*ST测试', board: 3 },
        ],
      }),
    )
    const first = await buildRelayFive(root, date)
    expect(first.previousDate).toBe('2025-04-30')
    expect(first.rows[0]).toMatchObject({ raw: 3, strict: 2, comparison: 'different' })
    expect(first.rows[4].raw).toBeNull()
    expect(first.sources).toHaveLength(3)
    await writeFile(
      prior,
      JSON.stringify({
        date: '2025-04-30',
        probe: 'tdx_screener',
        fetched_at: date + 'T17:00:00+08:00',
        data_point: date + ' 盘后',
        note: 'chg／now_price 为查询日的值',
        rows: [base],
      }),
    )
    expect((await buildRelayFive(root, date)).rows[4].raw).toBe(10)
    await writeFile(
      prior,
      JSON.stringify({ date: '2025-04-30', rows: [{ ...base, chg_20250506: -2 }] }),
    )
    expect((await buildRelayFive(root, date)).rows[4].raw).toBe(-2)
    await writeFile(current, JSON.stringify({ date, zt: [base] }))
    expect((await buildRelayFive(root, date)).rows[0].raw).toBeNull()
    await writeFile(
      current,
      JSON.stringify({ date: '2024-05-06', zt: [base, { ...base, code: '600112' }] }),
    )
    expect((await buildRelayFive(root, date)).rows[0].raw).toBeNull()
  })
  it('requires explicit date and complete metadata before accepting an empty pool', async () => {
    root = await mkdtemp(join(tmpdir(), 'relay-zero-'))
    await mkdir(join(root, 'raw'))
    const path = join(root, 'raw', 'screener_zt_20250506_0.json')
    await writeFile(path, JSON.stringify({ rows: [] }))
    expect((await buildRelayFive(root, date)).rows[0].raw).toBeNull()
    await writeFile(
      path,
      JSON.stringify({
        date,
        rows: [],
        meta: { total: 0, pageNo: 1, currentPageCount: 0, code: 0 },
      }),
    )
    expect((await buildRelayFive(root, date)).rows[0].raw).toBe(0)
  })
})

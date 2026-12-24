import { describe, it, expect } from 'vitest'
import {
  dedupeLhbByCode,
  dedupeSeatRows,
  disclosureCycleDays,
  aggregateWindow,
  groupSeatsByCode,
  pickConcepts,
  computeSummary,
  tallyConcepts,
  sumSeatClassNets,
  pickResonance,
} from './moneyflow'

/** 窗口聚合输入的单日个股行（已按个股聚合）。 */
function core(over: Partial<{ code: string; name: string; close: number; changePct: number; buyAmt: number; sellAmt: number; netAmt: number; reason: string }>) {
  return { code: 'A', name: 'aa', close: 10, changePct: 0, buyAmt: 0, sellAmt: 0, netAmt: 0, dealAmt: 0, reason: '', ...over }
}

describe('dedupeLhbByCode', () => {
  it('keeps the largest disclosure for repeated codes, joins reasons, and does not double-count overlapping lists', () => {
    const out = dedupeLhbByCode([
      { code: 'A', name: 'aa', close: 10, changePct: 5, buyAmt: 150, sellAmt: 50, netAmt: 100, reason: '涨幅偏离' },
      { code: 'A', name: 'aa', close: 10, changePct: 5, buyAmt: 80, sellAmt: 20, netAmt: 60, reason: '换手率' },
      { code: 'B', name: 'bb', close: 20, changePct: 2, buyAmt: 500, sellAmt: 0, netAmt: 500, reason: '' },
    ])
    expect(out.map((r) => r.code)).toEqual(['B', 'A']) // 500 before 100
    const a = out.find((r) => r.code === 'A')!
    expect(a.netAmt).toBe(100)
    expect(a.buyAmt).toBe(150)
    expect(a.sellAmt).toBe(50)
    expect(a.dealAmt).toBe(200)
    expect(a.reason).toBe('涨幅偏离; 换手率')
  })
})

describe('dedupeSeatRows', () => {
  it('keeps only the largest same-day amount for the same stock and seat', () => {
    expect(
      dedupeSeatRows([
        { code: 'A', name: '机构专用', amount: 100 },
        { code: 'A', name: '机构专用', amount: 100 },
        { code: 'A', name: '机构专用', amount: 120 },
        { code: 'A', name: '游资甲', amount: 80 },
      ]),
    ).toEqual([
      { code: 'A', name: '机构专用', amount: 120 },
      { code: 'A', name: '游资甲', amount: 80 },
    ])
  })
})

describe('disclosureCycleDays', () => {
  it('distinguishes official three-day cumulative disclosures from daily reasons', () => {
    expect(disclosureCycleDays('连续三个交易日内，涨幅偏离值累计达到20%的证券')).toBe(3)
    expect(disclosureCycleDays('连续3个交易日内日收盘价格涨幅偏离值累计达到20%')).toBe(3)
    expect(disclosureCycleDays('异常期间价格涨幅偏离值累计达到32.88%')).toBe(3)
    expect(disclosureCycleDays('日换手率达到20%的前5只证券')).toBe(1)
  })
})

describe('aggregateWindow', () => {
  it('sums net/buy/sell across days, counts board days, takes latest from most-recent day, sorts net desc', () => {
    // days passed descending (most recent first)
    const out = aggregateWindow([
      {
        date: '2026-06-18',
        rows: [
          core({ code: 'A', name: 'aa', changePct: 9, buyAmt: 150, sellAmt: 50, netAmt: 100, reason: '涨幅偏离' }),
          core({ code: 'B', name: 'bb', changePct: 3, buyAmt: 80, sellAmt: 0, netAmt: 80 }),
        ],
      },
      {
        date: '2026-06-17',
        rows: [core({ code: 'A', name: 'aa', changePct: -2, buyAmt: 60, sellAmt: 10, netAmt: 50, reason: '换手率' })],
      },
    ])
    expect(out.map((r) => r.code)).toEqual(['A', 'B']) // 150 vs 80
    const a = out[0]
    expect(a.netAmt).toBe(150)
    expect(a.buyAmt).toBe(210)
    expect(a.sellAmt).toBe(60)
    expect(a.dealAmt).toBe(270) // 210 + 60
    expect(a.days).toBe(2)
    expect(a.changePct).toBe(9) // most-recent day (06-18)
    expect(a.reason).toBe('涨幅偏离; 换手率')
    expect(out[1].days).toBe(1)
  })

  it('returns empty for no days', () => {
    expect(aggregateWindow([])).toEqual([])
  })
})

describe('groupSeatsByCode', () => {
  it('groups seats per stock, sums same-seat amounts, sorts desc, caps at topN', () => {
    const map = groupSeatsByCode(
      [
        { code: 'A', name: '机构专用', amount: 100 },
        { code: 'A', name: '机构专用', amount: 50 }, // 同营业部累加 → 150
        { code: 'A', name: '沪股通专用', amount: 200 },
        { code: 'A', name: '游资甲', amount: 30 },
        { code: 'A', name: '游资乙', amount: 10 }, // 第 4 名应被 topN=3 截掉
        { code: 'B', name: '机构专用', amount: 5 },
      ],
      3,
    )
    const a = map.get('A')!
    expect(a.map((s) => s.name)).toEqual(['沪股通专用', '机构专用', '游资甲']) // 200,150,30
    expect(a.find((s) => s.name === '机构专用')!.amount).toBe(150)
    expect(a).toHaveLength(3)
    expect(map.get('B')).toEqual([{ name: '机构专用', amount: 5 }])
  })

  it('skips rows with empty code or name', () => {
    const map = groupSeatsByCode([
      { code: '', name: '机构专用', amount: 100 },
      { code: 'A', name: '', amount: 100 },
    ])
    expect(map.size).toBe(0)
  })

  it('窗口累计:同营业部跨多日的金额合并(3日/5日榜营业部 = 各日席位原始行 flat 后归组)', () => {
    // 模拟 buildWindow:把 3 天的席位原始行拼在一起喂给 groupSeatsByCode → 同营业部跨日累加。
    const day1 = [{ code: 'A', name: '沪股通专用', amount: 100 }, { code: 'A', name: '游资甲', amount: 40 }]
    const day2 = [{ code: 'A', name: '沪股通专用', amount: 60 }] // 同营业部第二天再买
    const day3 = [{ code: 'A', name: '游资甲', amount: 50 }]
    const a = groupSeatsByCode([day1, day2, day3].flat(), 3).get('A')!
    expect(a).toEqual([
      { name: '沪股通专用', amount: 160 }, // 100 + 60 跨日累加
      { name: '游资甲', amount: 90 }, // 40 + 50
    ])
  })
})

describe('pickConcepts', () => {
  it('drops style/stat boards via blocklist, dedupes, keeps first N real concepts', () => {
    const boards = ['科技风格', '半导体', '百元股', '半导体', 'PCB', '历史新高', 'AI存储', '机器人']
    expect(pickConcepts(boards, 3)).toEqual(['半导体', 'PCB', 'AI存储']) // 风格/百元股/历史新高 滤除，去重，截 3
  })

  it('returns empty when all boards are filtered out', () => {
    expect(pickConcepts(['百元股', '融资融券', '沪股通', '近期新高'])).toEqual([])
  })
})

describe('computeSummary', () => {
  it('splits inflow/outflow by net sign and totals (outflow positive)', () => {
    const s = computeSummary([{ netAmt: 100 }, { netAmt: 50 }, { netAmt: -30 }, { netAmt: 0 }])
    expect(s.inflowCount).toBe(2)
    expect(s.outflowCount).toBe(1)
    expect(s.totalInflow).toBe(150)
    expect(s.totalOutflow).toBe(30)
  })
})

describe('tallyConcepts', () => {
  it('counts concept occurrences across stocks, sorts by count desc', () => {
    const out = tallyConcepts([
      { concepts: ['PCB', '半导体'] },
      { concepts: ['PCB', '机器人'] },
      { concepts: ['PCB'] },
    ])
    expect(out[0]).toEqual({ name: 'PCB', count: 3 })
    expect(out.map((c) => c.name)).toContain('半导体')
    expect(out.find((c) => c.name === '机器人')!.count).toBe(1)
  })
})

describe('sumSeatClassNets / pickResonance (机游共振)', () => {
  const row = (code: string, name: string, amount: number, reason = '日换手率达到20%的前5只证券') => ({
    code, name, amount, reason,
  })
  const HOT = '国泰君安证券股份有限公司南京太平南路证券营业部'
  const LHASA = '东方财富证券股份有限公司拉萨团结路第一证券营业部'
  const THREE_DAY = '连续三个交易日内，涨幅偏离值累计达到20%的证券'

  it('classifies 机构专用 as inst and known hot-money seats as hot; 拉萨/北向/普通营业部 are ignored', () => {
    const nets = sumSeatClassNets([
      {
        buy: [
          row('A', '机构专用', 300),
          row('A', HOT, 200),
          row('A', LHASA, 900),
          row('A', '沪股通专用', 900),
          row('A', '某某证券普通营业部', 900),
        ],
        sell: [row('A', '机构专用', 100), row('A', HOT, 50)],
      },
    ])
    expect(nets.get('A')).toEqual({ instBuy: 300, instSell: 100, instNet: 200, hotBuy: 200, hotSell: 50, hotNet: 150 })
  })

  it('dedupes repeated same-day seat rows and skips non-single-day disclosures, summing across days', () => {
    const nets = sumSeatClassNets([
      { buy: [row('A', '机构专用', 100), row('A', '机构专用', 100), row('A', HOT, 999, THREE_DAY)], sell: [] },
      { buy: [row('A', HOT, 40)], sell: [row('A', HOT, 10)] },
    ])
    expect(nets.get('A')).toMatchObject({ instBuy: 100, hotBuy: 40, hotSell: 10, hotNet: 30 })
  })

  it('keeps only stocks where institutions AND hot money net bought, sorted by instBuy + hotBuy desc', () => {
    const nets = sumSeatClassNets([
      {
        buy: [
          row('A', '机构专用', 100),
          row('A', HOT, 100),
          row('B', '机构专用', 500),
          row('B', HOT, 300),
          row('C', '机构专用', 800),
          row('D', HOT, 800),
          row('E', '机构专用', 50),
          row('E', HOT, 400),
        ],
        sell: [row('E', HOT, 400)],
      },
    ])
    const stocks = ['A', 'B', 'C', 'D', 'E', 'F'].map((code) => ({ code }))
    const out = pickResonance(stocks, nets)
    // C: 无游资；D: 无机构；E: 游资净额 = 0；F: 无席位数据
    expect(out.map((s) => s.code)).toEqual(['B', 'A'])
    expect(out[0].resonanceBuyAmt).toBe(800)
    expect(out[1].resonanceBuyAmt).toBe(200)
  })
})

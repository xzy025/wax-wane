import { describe, expect, it } from 'vitest'
import { parseRelayHistory } from './relayHistoryParser'

const day = '2025-03-10'
const auction = [
  '# 环节 B 对表（2025-03-10）',
  '预案取自 连板接力复盘_20250307.md',
  '## 2. 竞价终值',
  '### 2.1 观察名单',
  '| 标的 | 昨收 | **今开** | 开盘涨跌 | 09:35 现价 | 收盘 |',
  '|---|---|---|---|---|---|',
  '| 示例甲 | 20 | **21** | +5% | 21.12 | 21.85 |',
  '事后修订说明',
  '## 3. 盘中快照',
  '| 标的 | 今开 | 现价 |',
  '|---|---|---|',
  '| 示例乙 | 30 | 32 |',
  '## 4. 预案观察项对照（只记 09:25 能判的）',
  '| # | 观察项 | 09:25 读数 | 判定 |',
  '|---|---|---|---|',
  '| ① | 观察晋级 | 须收盘 | 未到可判时点 |',
  '| ② | 高标表现 | 未取 | 未核 |',
  '| ③ | 关注成交 | 后补内容 | 盘后作废 |',
  '## 5. 收盘复核',
  '全天晋级 88%',
].join('\r\n')

describe('parseRelayHistory', () => {
  it('links an explicit prior plan and projects only the auction fields of mixed tables', () => {
    const parsed = parseRelayHistory(auction, 'auction', day)
    expect(parsed.signalDate).toBe('2025-03-07')
    expect(parsed.sections).toHaveLength(2)
    expect(parsed.sections[0].body).toContain('| 示例甲 | 20 | 21 | +5% |')
    expect(parsed.sections[1].body).toContain('| ① | 观察晋级 | 未到可判时点 |')
    expect(parsed.sections[1].body).toContain('| ② | 高标表现 | 未取 |')
    expect(JSON.stringify(parsed)).not.toMatch(/09:35|21\.12|21\.85|示例乙|88%|后补内容|作废|修订说明/)
  })

  it.each(['无引用', '连板接力复盘_20250310.md', '连板接力复盘_20250229.md',
    '连板接力复盘_20250305.md 或 连板接力复盘_20250306.md'])('never guesses from %s', ref => {
    const parsed = parseRelayHistory(auction.replace('连板接力复盘_20250307.md', ref), 'auction', day)
    expect(parsed.signalDate).toBeNull()
    expect(parsed.warnings.join('')).toContain('未关联预案')
  })

  it('refuses an inconsistent date and unsupported auction sections', () => {
    expect(parseRelayHistory(auction, 'auction', '2025-03-11').sections).toEqual([])
    const empty = parseRelayHistory('# 对表 2025-03-10\n## 收盘\n今日终值', 'auction', day)
    expect(empty.sections).toEqual([])
    expect(empty.warnings.join('')).toContain('未找到')
  })

  it('does not link plans from incidental citations or an invalid title date', () => {
    const source = auction.replace('预案取自', '板型参考')
    expect(parseRelayHistory(source, 'auction', day).signalDate).toBeNull()
    const invalid = auction.replace(day, '2025-02-30').replace('预案取自', '数据时点 2025-03-10')
    expect(parseRelayHistory(invalid, 'auction', day).sections).toEqual([])
  })

  it('removes roles, changes of board and later annotations from quote subjects', () => {
    const source = auction.replace('| 示例甲 |', [
      '| 锚 · 示例甲 000111（2→3 板） | 20 | 21 | +5% | 23 | 25 |',
      '| 高标 · 示例乙 000222 盘后晋级 | 20 | 21 | +5% | 23 | 25 |',
      '| 示例丙断板 | 20 | 21 | +5% | 23 | 25 |',
      '| 候选① 示例丁 000333 |',
    ].join('\n'))
    const section = parseRelayHistory(source, 'auction', day).sections[0]
    expect(section.title).toBe('开盘价摘录（采集时点未核）')
    expect(section.body).toContain('| 示例甲 000111 |')
    expect(section.body).toContain('| 示例乙 000222 |')
    expect(section.body).toContain('| 示例丁 000333 |')
    expect(section.body).not.toMatch(/候选|锚|高标|→|晋级|断板|盘后/)
  })

  it('reads legacy timestamps and keeps table structure while excluding private sections', () => {
    const source = [
      '\ufeff# 复盘',
      '> 数据时点：2025-03-10 16:20',
      '## 1. 五数',
      '| 原 | 严 |',
      '|---|---|',
      '| 13 | 12 |',
      '### 持仓记录',
      '#### 明细',
      '个人信息',
      '## 2. 持仓处置',
      '持有明细',
      '## 3. 明日预案',
      'C:\\Private\\secret.md',
      '仅观察',
    ].join('\n')
    const parsed = parseRelayHistory(source, 'plan', day)
    expect(parsed.signalDate).toBe(day)
    expect(parsed.sections).toEqual([
      { title: '1. 五数', body: '| 原 | 严 |\n|---|---|\n| 13 | 12 |' },
      { title: '3. 明日预案', body: '仅观察' },
    ])
  })

  it('excludes opening quotes appended in later subsections', () => {
    const source = ['# 环节 B 对表（2025-03-10）', '## 竞价终值', '|标的|今开|', '|---|---|', '|示例甲|12|',
      '### 盘后补充', '|标的|今开|', '|---|---|', '|示例乙|99|'].join('\n')
    const result = parseRelayHistory(source, 'auction', day)
    expect(result.sections[0].body).toContain('示例甲')
    expect(result.sections[0].body).not.toContain('示例乙')
  })

  it('retains the original day and warns on a later backfill', () => {
    const parsed = parseRelayHistory('# 复盘 2025-03-10（2025-03-21 回补）\n## 相位\n未判', 'plan', day)
    expect(parsed.signalDate).toBe(day)
    expect(parsed.warnings.join('')).toContain('事后补录')
  })
})

interface Section {
  title: string
  body: string
}

export interface RelayHistoryParsed {
  sections: Section[]
  warnings: string[]
  signalDate: string | null
}

function documentDate(value: string): string | null {
  const match = value.match(/\b(\d{4})[-/年]?(\d{2})[-/月]?(\d{2})\b/)
  if (!match) return null
  const date = match.slice(1).join('-')
  return Number.isFinite(Date.parse(date)) && new Date(date).toISOString().startsWith(date) ? date : null
}

function referencedPlan(text: string, date: string): string | null {
  const refs = new Set<string>()
  let sourceSection = false
  for (const line of text.split(/\r?\n/)) {
    if (/^#{1,2}\s/.test(line)) sourceSection = /预案来源/.test(line)
    // Other citations (e.g. a previous stock's board history) aren't plan links.
    if (!sourceSection && !/预案取自|对照对象|昨日复盘|预案来源|^连板接力复盘_/.test(clean(line))) continue
    for (const match of line.matchAll(/连板接力复盘_(\d{8})\.md/g)) {
      const ref = documentDate(match[1])
      if (!ref || ref >= date) return null
      refs.add(ref)
    }
  }
  return refs.size === 1 ? [...refs][0] : null
}

function clean(line: string): string {
  return line.trim().replace(/\*\*|`/g, '').replace(/^>\s*/, '')
}

function cells(line: string): string[] {
  return line.slice(1, -1).split('|').map(clean)
}

const quoteColumns = /^(?:昨收|今开|开盘|竞价终值|当日开盘价|竞价开＝现价|开盘涨跌|涨停价|0?9:25 终值)$/
const openingColumn = /^(?:今开|开盘|竞价终值|当日开盘价|竞价开＝现价|0?9:25 终值)$/
const laterContent = /更正|事后|盘后|后补|补录|回补|修订|重算|复核|盘中|午后|回封|后续|收盘|最终|开盘后|0?9:2[6-9]|1\d:\d\d|0?9:[3-5]\d/
const quoteValue = /^(?:[＋+−-]?\d[\d,]*(?:\.\d+)?%?(?:\s*＝\s*涨停价|\s*\([+−-]?\d+(?:\.\d+)?%\))?|—)$/
const privateContent = /持仓|[A-Za-z]:[\\/]|file:\/\//i

function asTableRow(values: string[]): string {
  return '| ' + values.join(' | ') + ' |'
}

// Historical first columns can contain a role and a later board transition.
// Project just a single security identifier, never a group or its commentary.
function auctionSubject(raw: string): string | null {
  const subject = raw.replace(/^(?:锚|高标|候选)[①-⑳]?\s*(?:·\s*|\s+)/, '')
    .split(/[（(]/, 1)[0].trim().replace(/^\*(.+)\*$/, '$1')
  if (/^880863\s*(?:昨日涨停|「昨日涨停」)$/.test(subject)) return '昨日涨停 880863'
  const match = subject.match(/^(\*?[\p{Script=Han}A-Za-z]{1,8})(?:\s+(\d{6})(?!\d)|$)/u)
  if (!match || laterContent.test(match[1]) || /涨停|跌停|晋级|断板|炸板|连板|回落|开板|封板|一字|成功|失败/.test(match[1])) return null
  return match[2] ? match[1] + ' ' + match[2] : match[1]
}

// Keep the question and only the unresolved disposition. Free text in either
// of the two answer columns may have been revised after 09:25.
function observationRow(row: string[]): string | null {
  const [id, question, reading, verdict] = row
  if (!/^[①-⑳\d]+$/.test(id) || !question || laterContent.test(question)) return null
  const status = verdict.startsWith('未到可判时点') ? '未到可判时点'
    : reading.startsWith('未取') ? '未取'
      : '仅供观察，未判'
  return asTableRow([id, question, status])
}

// The same file can contain both 09:25 quotes and later corrections, sometimes
// even in the same table. Never return whole sections from an auction file.
function auctionSection(title: string, lines: string[]): Section | null {
  const observations = /观察项/.test(title) && /只记\s*(?:竞价|09:25)/.test(title)
  if (!observations && !/竞价读数|竞价终值|当日开盘价/.test(title)) return null
  if (laterContent.test(title)) return null
  const output: string[] = []
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('|') || !/^\|[\s:|-]+\|$/.test(lines[i + 1] ?? '')) continue
    const header = cells(lines[i])
    const columns = header.map(name => name.replace(/[（(].*?[）)]$/, ''))
    const indices = columns.flatMap((name, index) => quoteColumns.test(name) && !laterContent.test(header[index]) ? [index] : [])
    if (observations) {
      if (header.length !== 4 || header[0] !== '#' || !/^(?:09:25|竞价)\s*读数$/.test(header[2]) || header[3] !== '判定') continue
    } else if (!/^(?:标的|票|对象)$/.test(header[0]) ||
      !indices.some(index => openingColumn.test(columns[index]))) continue

    const rows: string[] = []
    i += 2
    for (; i < lines.length && lines[i].startsWith('|'); i++) {
      const row = cells(lines[i])
      if (row.length !== header.length) continue
      if (observations) {
        const observation = observationRow(row)
        if (observation) rows.push(observation)
      } else {
        const values = indices.map(index => row[index])
        const subject = auctionSubject(row[0])
        if (!subject || values.some(value => !quoteValue.test(value))) continue
        rows.push(asTableRow([subject, ...values]))
      }
    }
    if (rows.length) {
      const names = observations ? ['序号', '原观察问题', '竞价阶段'] : [header[0], ...indices.map(index => columns[index])]
      output.push(asTableRow(names), asTableRow(names.map(() => '---')), ...rows, '')
    }
  }
  if (!output.length) return null
  return { title: observations ? '预案观察项对照' : '开盘价摘录（采集时点未核）', body: output.join('\n').trim() }
}

/** Legacy Markdown is display evidence only. No HTML or embedded scripts are executed. */
export function parseRelayHistory(text: string, kind: 'plan' | 'auction', date: string): RelayHistoryParsed {
  const [heading, ...lines] = text.trim().split(/\r?\n/)
  // Older templates date the introductory data timestamp instead of the H1.
  const stamp = lines.slice(0, 6).find(line => /数据时点/.test(line)) ?? ''
  const declared = documentDate(/\d{4}/.test(heading) ? heading : stamp)
  if (!/^#\s/.test(heading) || !declared || declared !== date) {
    return { sections: [], signalDate: null, warnings: [declared ? '文档日期与文件名不一致' : '无法核实文档标题或数据时点日期'] }
  }
  const signalDate = kind === 'plan' ? date : referencedPlan(text, date)
  const warnings: string[] = []
  const sections: Section[] = []
  if (kind === 'auction') {
    warnings.push('仅摘录可识别的竞价列与观察表，不能还原完整竞价过程或证明原文当时已留存。')
    if (!signalDate) warnings.push('缺少唯一可核实的前序复盘文件引用，未关联预案。')
  }
  if (/补做|补记|补录|回补/.test(heading)) warnings.push('原文标注为事后补录，不能作为事前证据。')
  let title = ''
  let body: string[] = []
  function flush() {
    if (!title || privateContent.test(title)) return
    if (kind === 'auction') {
      const section = auctionSection(title, body)
      if (section) sections.push(section)
    } else {
      const content = body.filter(line => !/^-{3,}$/.test(line)).join('\n').trim()
      if (content) sections.push({ title, body: content })
    }
  }
  let skipDepth = 0
  for (const line of lines) {
    const value = clean(line)
    if (/^##\s/.test(line)) {
      flush()
      title = value.slice(2).trim()
      body = []
      skipDepth = 0
      continue
    }
    const depth = line.match(/^(#{3,6})\s/)?.[1].length
    if (depth && (!skipDepth || depth <= skipDepth)) {
      skipDepth = privateContent.test(value) || (kind === 'auction' && laterContent.test(value)) ? depth : 0
    }
    if (!skipDepth && !privateContent.test(value)) {
      body.push(value.replace(/^#{3,6}\s+/, ''))
    }
  }
  flush()
  if (!sections.length) warnings.push(kind === 'auction' ? '未找到可安全展示的竞价表格。' : '未找到可展示的复盘章节。')
  return { sections, warnings, signalDate }
}

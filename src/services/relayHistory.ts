import type { RelayFive } from '../../shared/relayFive'
export type { RelayFive, RelayFiveRow } from '../../shared/relayFive'

export type RelayKind = 'plan' | 'auction'

export interface RelayHistory {
  five?: RelayFive
  kind: RelayKind
  date: string
  signalDate: string | null
  sourceFile: string
  sourceHash: string
  sections: { title: string; body: string }[]
  warnings: string[]
  planAvailable: boolean
}

async function read<T>(query: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch('/api/relay/history' + query, { cache: 'no-store', signal })
  const data = await response.json().catch(() => null)
  if (!response.ok || !data)
    throw new Error(data?.error || '接力档案接口不可用，请确认本地服务已更新。')
  return data as T
}

export function listRelayHistory(signal?: AbortSignal) {
  return read<{ plans: string[]; auctions: string[] }>('', signal)
}

export function getRelayHistory(kind: RelayKind, date?: string, signal?: AbortSignal) {
  const query = new URLSearchParams({ kind })
  if (date !== undefined) query.set('date', date)
  return read<RelayHistory>('?' + query, signal)
}

export function relayCommand(text: string) {
  const match = /^(接力复盘|竞价)(?:\s+(\d{4}-\d{2}-\d{2}|\d{8}))?$/.exec(text.trim())
  if (!match) return null
  const kind: RelayKind = match[1] === '竞价' ? 'auction' : 'plan'
  return { kind, date: match[2]?.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3') }
}

function fiveSummary(five: RelayFive) {
  const lines = five.rows.map((row) => {
    const show = (n: number | null, fraction: string | null) =>
      n == null ? '—' : n + row.unit + (fraction ? ' (' + fraction + ')' : '')
    const scope = { raw: '原①', strict: '严②', unknown: '范围未核' }[row.scope]
    const ref = row.reference == null ? '' : ' ｜ 参考' + scope + ' ' + show(row.reference, null)
    return (
      row.label +
      '　' +
      show(row.raw, row.rawFraction) +
      ' / ' +
      show(row.strict, row.strictFraction) +
      ref +
      (row.comparison === 'different' ? '（有差异）' : '')
    )
  })
  return [
    '五数逐股复算 · 原① / 严②，— 表示不可算',
    ...lines,
    '880863 指数代理 ' + (five.proxyPct == null ? '—' : five.proxyPct + '%') + '，与逐股等权分列。',
    ...five.warnings,
  ].join('\n')
}

// Plain text only. Historical markdown is local evidence, never a model prompt.
export function relayExcerpt(doc: RelayHistory) {
  const auction = doc.kind === 'auction'
  const key = auction
    ? /开盘价|竞价终值|观察项|对照|对表|动作结论|竞价读数/
    : /五数|相位|预案|候选池|允许动作|禁止事项/
  const matched = doc.sections.filter((s) => key.test(s.title))
  const sections = (matched.length ? matched : doc.sections).slice(0, 8)
  return [
    doc.date + (auction ? ' 竞价对表' : ' 接力复盘') + ' · 历史研究摘录',
    '档案可能经过修订，行情未独立验真，不产生交易许可。',
    ...(auction && doc.planAvailable
      ? ['对应预案可输入「接力复盘 ' + doc.signalDate + '」查询。']
      : []),
    ...doc.warnings,
    ...(!auction && doc.five ? [fiveSummary(doc.five)] : []),
    ...sections.map(({ title, body }) => {
      const excerpt = body.replace(/\*\*/g, '').replace(/^\s*\|[-: |]+\|\s*$/gm, '')
      return title + '\n' + (excerpt.length > 900 ? excerpt.slice(0, 900) + '…（节选）' : excerpt)
    }),
    doc.sourceFile + ' · SHA256 ' + doc.sourceHash.slice(0, 12),
    '其余章节请在连板天梯的接力工作台查看。',
  ].join('\n\n')
}

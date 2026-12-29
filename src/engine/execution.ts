import type { ParsedTrade } from '../types'

export function normalizeTradeDate(value: string): string | null {
  const match = /^(\d{4})[-/.年]?(\d{1,2})[-/.月]?(\d{1,2})日?$/.exec(value.trim())
  if (!match) return null
  const iso = [match[1], match[2].padStart(2, '0'), match[3].padStart(2, '0')].join('-')
  const ms = Date.parse(iso)
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === iso ? iso : null
}

/** Execution IDs, NOT order IDs (an order may have many legitimate fills). */
export function execution(trade: ParsedTrade) {
  const fields = new Map(
    Object.entries(trade.raw).map(([k, v]) => [
      k.toLowerCase().replace(/[\s_-]/g, ''),
      String(v).trim(),
    ]),
  )
  function read(...keys: string[]) {
    return keys.map((key) => fields.get(key)).find(Boolean) ?? ''
  }
  const broker = read('券商', '证券公司', '券商名称', 'broker', 'brokerid')
  const account = read(
    '资金账号',
    '资金帐号',
    '资金账户',
    '证券账号',
    '证券账户',
    '股东代码',
    '股东账号',
    '账户',
    '账号',
    'account',
    'accountid',
    'accountno',
  )
  const id = read(
    '成交编号',
    '成交序号',
    '成交号码',
    '成交流水号',
    '成交号',
    '执行编号',
    '流水号',
    'executionid',
    'execid',
    'tradeid',
    'fillid',
  )
  const order = read('委托编号', '合同编号', '委托号', 'orderid', 'orderno')
  const rawTime = read('成交时间', '交易时间', 'tradetime', 'executiontime', 'time')
  const time = rawTime.replace(/:/g, '').replace(/^(\d{5})(?=\.|$)/, '0$1')
  const date = normalizeTradeDate(trade.tradeDate) ?? trade.tradeDate
  const scope = [broker, account, trade.stockCode]
  const positionKey = account || broker ? JSON.stringify(scope) : trade.stockCode
  const key = id
    ? JSON.stringify(['fill', ...scope, date, id])
    : JSON.stringify([
        'row',
        ...scope,
        date,
        time,
        order,
        trade.side,
        trade.quantity,
        trade.price,
        trade.grossAmount,
        trade.commission,
        trade.stampTax,
        trade.transferFee,
        trade.otherFee,
      ])
  return { date, time, positionKey, key, hasExecutionId: Boolean(id) }
}

function newLedgerId(): string {
  // LAN HTTP deployments may expose getRandomValues but not randomUUID.
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export function identifyTrade(trade: ParsedTrade): ParsedTrade {
  if (trade.ledgerId && trade.importKey) return trade
  return {
    ...trade,
    ledgerId: trade.ledgerId ?? newLedgerId(),
    importKey: trade.importKey ?? execution(trade).key,
  }
}

/**
 * For statements without an execution ID, match occurrences, not a set:
 * two otherwise identical partial fills in one statement must both survive.
 * Without IDs or different timestamps, two separate one-row statements can
 * be indistinguishable; surface that ambiguity rather than silently appending.
 */
export function newExecutions(existing: readonly ParsedTrade[], incoming: readonly ParsedTrade[]) {
  const seen = new Map<string, number>()
  for (const trade of existing) {
    const key = trade.importKey ?? execution(trade).key
    seen.set(key, (seen.get(key) ?? 0) + 1)
  }
  const added: ParsedTrade[] = []
  let ambiguous = 0
  for (const trade of incoming) {
    const { key, hasExecutionId } = execution(trade)
    const remaining = seen.get(key) ?? 0
    if (remaining > 0) {
      if (!hasExecutionId) {
        ambiguous++
        seen.set(key, remaining - 1)
      }
      continue
    }
    if (hasExecutionId) seen.set(key, 1)
    added.push(identifyTrade({ ...trade, importKey: key }))
  }
  return { added, skipped: incoming.length - added.length, ambiguous }
}

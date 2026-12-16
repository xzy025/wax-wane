import type { ParsedTrade, TradeGroup } from '../types'
import { identifyTrade, newExecutions, normalizeTradeDate } from './execution'
import { feeFen, netCash, replayTrades, toFen } from './position'
import { groupsFromFills } from './tradeGroup'

export interface Ledger {
  trades: ParsedTrade[]
  tradeGroups: TradeGroup[]
}

function signature(g: TradeGroup) {
  return JSON.stringify([
    g.code,
    normalizeTradeDate(g.opened),
    g.closed && normalizeTradeDate(g.closed),
  ])
}

function uniqueCycles(groups: TradeGroup[]) {
  const unique = new Map<string, TradeGroup | null>()
  for (const group of groups) {
    const key = signature(group)
    unique.set(key, unique.has(key) ? null : group)
  }
  return unique
}

/** Replay a complete ledger, never both a prefix balance and its executions. */
function project(rows: ParsedTrade[], prior: TradeGroup[], migrate = false): Ledger {
  const replay = replayTrades(rows, true)
  const groups = groupsFromFills(replay.fills)
  const byId = new Map(prior.map((g) => [g.id, g]))
  // Old tg-001 style IDs are unsafe to infer by ordinal. Migrate only a unique
  // stock/open/close match in BOTH snapshots. Leave ambiguous notes untouched.
  const legacy = migrate ? uniqueCycles(prior.filter((g) => !g.openTradeId)) : null
  const current = legacy && uniqueCycles(groups)
  const anchors = new Set(rows.map((t) => t.reviewGroupId))
  const newAnchors = new Map<string, string>()
  const tradeGroups = groups.map((group) => {
    const key = signature(group)
    const old = byId.get(group.id) ?? (current?.get(key) ? legacy?.get(key) : null)
    const id = old?.id ?? group.id
    if (group.openTradeId && !anchors.has(id) && !id.startsWith('merged-')) {
      newAnchors.set(group.openTradeId, id)
    }
    return old
      ? { ...group, id, strategy: old.strategy, mistakes: old.mistakes, status: old.status }
      : group
  })
  const trades = replay.trades.map((trade) => {
    const id = trade.ledgerId && newAnchors.get(trade.ledgerId)
    return id ? { ...trade, reviewGroupId: id } : trade
  })
  return { trades, tradeGroups }
}

export function hydrateLedger(ledger: Ledger): Ledger {
  if (!ledger.trades.length) return ledger
  return project(ledger.trades.map(identifyTrade), ledger.tradeGroups, true)
}

export function importLedger(ledger: Ledger, rows: ParsedTrade[]) {
  const { added, skipped, ambiguous } = newExecutions(ledger.trades, rows)
  const next = added.length ? project([...ledger.trades, ...added], ledger.tradeGroups) : ledger
  const addedIds = new Set(added.map((trade) => trade.ledgerId))
  const imported = next.trades.filter((t) => addedIds.has(t.ledgerId))
  const errors = imported.filter((t) => t.validationStatus === 'error').length
  return { next, skipped, ambiguous, added: imported, errors }
}

export function editLedger(ledger: Ledger, index: number, edited: ParsedTrade): Ledger {
  const old = ledger.trades[index]
  if (!old) return ledger
  const grossAmount =
    old.quantity === edited.quantity && old.price === edited.price
      ? old.grossAmount
      : toFen(edited.price, edited.quantity) / 100
  const rows = [...ledger.trades]
  rows[index] = {
    ...edited,
    ledgerId: old.ledgerId,
    importKey: old.importKey,
    reviewGroupId: old.reviewGroupId,
    grossAmount,
    // A signed broker debit stays signed; fallback imports use positive outlays.
    netAmount:
      (edited.side === 'buy' && old.netAmount < 0 ? -1 : 1) *
      netCash(edited.side, grossAmount, feeFen(edited)),
  }
  return project(rows, ledger.tradeGroups)
}

import { countsAsBuyOpportunity } from './executionFills'

export interface OpportunityRef {
  code: string
  group: string
  monitorOnly?: boolean
}

const GROUP_PRIORITY = [
  'breakout',
  'breakoutCont',
  'bhold',
  'bigbreak',
  'volbreak',
  'highdiv',
  'pullback',
  'fundres',
  'trendnew',
]

function priority(group: string): number {
  const index = GROUP_PRIORITY.indexOf(group)
  return index === -1 ? GROUP_PRIORITY.length : index
}

/**
 * One stock in several buy groups is one opportunity. Monitor and research
 * rows stay in `monitor` so lists can still show overlap.
 */
export function dedupeBuyOpportunities<T extends OpportunityRef>(items: T[]): {
  opportunities: T[]
  collapsed: T[]
  monitor: T[]
  overlapCodes: string[]
} {
  const monitor = items.filter((item) => !countsAsBuyOpportunity(item))
  const buys = items.filter((item) => countsAsBuyOpportunity(item))
  const byCode = new Map<string, T[]>()
  for (const item of buys) {
    const list = byCode.get(item.code) ?? []
    list.push(item)
    byCode.set(item.code, list)
  }
  const opportunities: T[] = []
  const collapsed: T[] = []
  const overlapCodes: string[] = []
  for (const [code, group] of byCode) {
    const ranked = [...group].sort((a, b) => priority(a.group) - priority(b.group) || a.group.localeCompare(b.group))
    opportunities.push(ranked[0])
    collapsed.push(...ranked.slice(1))
    if (group.length > 1) overlapCodes.push(code)
  }
  opportunities.sort((a, b) => a.code.localeCompare(b.code))
  overlapCodes.sort()
  return { opportunities, collapsed, monitor, overlapCodes }
}

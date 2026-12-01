import { isAShareSession } from '../lib/cache'

/**
 * Default provider order for ordinary live quotes and ordinary K-lines.
 * East Money stays registered for datasets only it publishes (limit-up pools,
 * dragon-tiger lists, moneyflow, F10, sector boards) and as a last resort
 * when Tencent and Sina both fail. It is not the default.
 */
export const ORDINARY_QUOTE_PROVIDER_ORDER = ['tencent', 'sina', 'eastmoney'] as const
export const ORDINARY_KLINE_PROVIDER_ORDER = ['tencent', 'sina', 'eastmoney'] as const

const UNIQUE_EASTMONEY_ORDER = {
  'limit-pool': ['eastmoney', 'sina', 'kaipanla'],
  flow: ['eastmoney', 'kaipanla', 'quicktiny'],
  board: ['eastmoney', 'kaipanla', 'quicktiny'],
  ladder: ['kaipanla', 'quicktiny'],
  calendar: ['szse-official-calendar', 'trading-calendar-config'],
} as const

export function defaultProviderOrder(datasetId: string): readonly string[] {
  if (datasetId === 'quote') return ORDINARY_QUOTE_PROVIDER_ORDER
  if (datasetId === 'kline') return ORDINARY_KLINE_PROVIDER_ORDER
  return UNIQUE_EASTMONEY_ORDER[datasetId as keyof typeof UNIQUE_EASTMONEY_ORDER] ?? []
}

/** East Money's push2delay mirror is about 15 minutes behind the live book. */
export function isDelayedEastMoneyQuoteHost(hostOrUrl: string): boolean {
  return hostOrUrl.toLowerCase().includes('push2delay')
}

/**
 * Drop delayed quote mirrors while the A-share session is open.
 * After the close the same mirror may still be used: the delayed close matches
 * the settled close. An empty result means every candidate was delayed, and
 * callers must not put the delayed host back.
 */
export function omitDelayedQuoteHosts(hosts: readonly string[], duringMarketHours: boolean): string[] {
  if (!duringMarketHours) return [...hosts]
  return hosts.filter((host) => !isDelayedEastMoneyQuoteHost(host))
}

export function liveQuoteHosts(hosts: readonly string[]): string[] {
  return omitDelayedQuoteHosts(hosts, isAShareSession())
}

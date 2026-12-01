// US Market Data Fetcher

import { createCache } from '../lib/cache'
import {
  fetchIndexQuotesWithFallback,
  fetchQuotesByCodes,
  type IndexQuote,
  type IndexSpec,
} from './emQuotes'

export interface USData {
  indices: IndexQuote[]
}

// Fixed banner indices. secids verified against the live API (f14 names:
// 道琼斯 / 纳斯达克 / 标普500); codes are the stable keys the frontend uses.
const US_INDICES: IndexSpec[] = [
  { secid: '100.DJIA', code: 'DJI' },
  { secid: '100.NDX', code: 'IXIC' },
  { secid: '100.SPX', code: 'SPX' },
]

/** qt.gtimg.cn symbols verified against the live book (usINX is the S&P 500). */
const US_TENCENT: Record<string, string> = {
  DJI: 'usDJI',
  IXIC: 'usIXIC',
  SPX: 'usINX',
}

const usCache = createCache<USData>({
  name: 'US',
  ttl: 60_000,
  fetcher: async () => ({ indices: await fetchIndexQuotesWithFallback(US_INDICES, US_TENCENT) }),
})

export function clearUSCache() {
  usCache.clear()
}

export async function fetchUSData(): Promise<USData> {
  return usCache.get()
}

export async function fetchUSStockQuotes(codes: string[]): Promise<IndexQuote[]> {
  return fetchQuotesByCodes(codes)
}

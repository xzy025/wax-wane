/** Process-wide meter for market outbound HTTP (East Money, Tencent, Sina, etc.). */

export interface OutboundHttpTotals {
  requested: number
  sent: number
  retries: number
}

let totals: OutboundHttpTotals = { requested: 0, sent: 0, retries: 0 }

export function isMarketOutboundHost(url: string): boolean {
  try {
    const hostname = new URL(url).hostname
    const domains = ['eastmoney.com', 'sinajs.cn', 'sina.com.cn', 'gtimg.cn', 'finance.qq.com', 'longhuvip.com', 'quicktiny.cn', 'sse.com.cn', 'szse.cn']
    return domains.some((domain) => hostname === domain || hostname.endsWith('.' + domain))
  } catch {
    return /eastmoney|sina|gtimg|qq\.com|longhuvip|sse\.com|szse/i.test(url)
  }
}

export function recordOutboundRequested(url: string): void {
  if (!isMarketOutboundHost(url)) return
  totals.requested += 1
}

/** attempt=0 is the first send; attempt>0 counts as a retry. */
export function recordOutboundSent(url: string, attempt = 0): void {
  if (!isMarketOutboundHost(url)) return
  totals.sent += 1
  if (attempt > 0) totals.retries += 1
}

export function snapshotOutboundHttp(): OutboundHttpTotals {
  return { requested: totals.requested, sent: totals.sent, retries: totals.retries }
}

export function resetOutboundHttpForTests(): void {
  totals = { requested: 0, sent: 0, retries: 0 }
}

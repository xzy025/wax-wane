import { SINA_HEADERS } from '../lib/emHeaders'
import { fetchWithProxy } from '../lib/llm'

export interface TencentSpotQuote {
  code: string
  name: string
  price: number
  prevClose: number
  open: number
  high: number
  low: number
  /** Matched volume in lots (手), as published by qt.gtimg.cn. */
  volumeLots: number
  /** Turnover in yuan. */
  turnoverYuan: number
  changeAmt: number
  changePct: number
  pe: number | null
  /** Total market cap in yuan, when the feed publishes it. */
  marketCapYuan: number | null
  /** Circulating market cap in yuan, when the feed publishes it. */
  circulatingMarketCapYuan: number | null
  tradeDate: string | null
  quoteTime: string | null
}

function num(value: unknown): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

function yiToYuan(raw: number): number | null {
  if (!Number.isFinite(raw) || raw <= 0) return null
  return raw * 1e8
}

function turnoverYuan(parts: string[]): number {
  const precise = num((parts[35] ?? '').split('/')[2])
  if (precise > 0) return precise
  const wan = num(parts[37])
  return wan > 0 ? wan * 10_000 : 0
}

function tradeStamp(raw: string): { tradeDate: string | null; quoteTime: string | null } {
  const digits = raw.replace(/\D/g, '')
  if (digits.length < 8) return { tradeDate: null, quoteTime: null }
  const tradeDate = `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)}`
  const quoteTime = digits.length >= 14
    ? `${digits.slice(8, 10)}:${digits.slice(10, 12)}:${digits.slice(12, 14)}`
    : null
  return { tradeDate, quoteTime }
}

/** Shanghai stocks and Shanghai indices use sh; Beijing uses bj; everything else is sz. */
export function tencentAshareSymbol(code: string): string {
  if (code.startsWith('6')) return `sh${code}`
  if (/^(4|8|920)/.test(code)) return `bj${code}`
  return `sz${code}`
}

let gbkDecoder: InstanceType<typeof TextDecoder> | null | undefined
function decodeGbk(buf: ArrayBuffer): string {
  if (gbkDecoder === undefined) {
    try {
      gbkDecoder = new TextDecoder('gbk')
    } catch {
      gbkDecoder = null
    }
  }
  return (gbkDecoder ?? new TextDecoder()).decode(buf)
}

export function parseTencentQuoteText(text: string): TencentSpotQuote[] {
  const out: TencentSpotQuote[] = []
  for (const line of text.split(/[;\n]/)) {
    const match = line.match(/v_(?:sh|sz|bj)(\d{6})="([^"]*)"/)
    if (!match) continue
    const parts = match[2].split('~')
    if (parts.length < 35) continue
    const price = num(parts[3])
    const prevClose = num(parts[4])
    const { tradeDate, quoteTime } = tradeStamp(parts[30] ?? '')
    out.push({
      code: match[1],
      name: parts[1] ?? '',
      price,
      prevClose,
      open: num(parts[5]),
      high: num(parts[33]),
      low: num(parts[34]),
      volumeLots: num(parts[6]),
      turnoverYuan: turnoverYuan(parts),
      changeAmt: num(parts[31]) || price - prevClose,
      changePct: num(parts[32]) || (prevClose > 0 ? ((price - prevClose) / prevClose) * 100 : 0),
      pe: num(parts[39]) > 0 ? num(parts[39]) : null,
      marketCapYuan: yiToYuan(num(parts[45])),
      circulatingMarketCapYuan: yiToYuan(num(parts[44])),
      tradeDate,
      quoteTime,
    })
  }
  return out
}

/** HK/US index and peer rows use the same tilde layout, but not the A-share symbol regex. */
export interface TencentLooseQuote {
  symbol: string
  name: string
  price: number
  prevClose: number
  open: number
  high: number
  low: number
  changeAmt: number
  changePct: number
}

function numOrNull(value: unknown): number | null {
  if (value == null || value === '') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

/**
 * Parse qt.gtimg.cn rows whose symbols are not 6-digit A-shares
 * (`hkHSI`, `usDJI`, `hk01888`, `usGLW`). Field positions match the A-share row:
 * name, price, previous close, open, change, high, low.
 */
export function parseTencentLooseQuotes(text: string): TencentLooseQuote[] {
  const out: TencentLooseQuote[] = []
  for (const match of text.matchAll(/v_([A-Za-z0-9.]+)="([^"]*)"/g)) {
    const parts = match[2].split('~')
    if (parts.length < 35) continue
    const price = num(parts[3])
    const prevClose = num(parts[4])
    if (!(price > 0)) continue
    const changeAmt = numOrNull(parts[31])
    const changePct = numOrNull(parts[32])
    out.push({
      symbol: match[1],
      name: parts[1] ?? '',
      price,
      prevClose,
      open: num(parts[5]),
      high: num(parts[33]),
      low: num(parts[34]),
      changeAmt: changeAmt ?? price - prevClose,
      changePct: changePct ?? (prevClose > 0 ? ((price - prevClose) / prevClose) * 100 : 0),
    })
  }
  return out
}

async function fetchTencentQuoteText(symbols: string[]): Promise<string> {
  const chunks: string[] = []
  for (let i = 0; i < symbols.length; i += 60) {
    const chunk = symbols.slice(i, i + 60)
    const res = await fetchWithProxy(`https://qt.gtimg.cn/q=${chunk.join(',')}`, {
      headers: { ...SINA_HEADERS, Referer: 'https://gu.qq.com/' },
      signal: AbortSignal.timeout(6_000),
    })
    if (!res.ok) throw new Error(`Tencent quote HTTP ${res.status}`)
    chunks.push(decodeGbk(await res.arrayBuffer()))
  }
  return chunks.join('\n')
}

export async function fetchTencentQuotesBySymbols(symbols: string[]): Promise<TencentSpotQuote[]> {
  if (symbols.length === 0) return []
  return parseTencentQuoteText(await fetchTencentQuoteText(symbols))
}

export async function fetchTencentLooseQuotes(symbols: string[]): Promise<TencentLooseQuote[]> {
  const unique = [...new Set(symbols.filter(Boolean))]
  if (unique.length === 0) return []
  return parseTencentLooseQuotes(await fetchTencentQuoteText(unique))
}

export function fetchTencentQuotesByCodes(codes: string[]): Promise<TencentSpotQuote[]> {
  return fetchTencentQuotesBySymbols(codes.map(tencentAshareSymbol))
}

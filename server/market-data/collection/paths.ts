import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { MARKET_CENTER_DATASETS, type MarketCenterDataset } from './types'

const moduleDir = path.dirname(fileURLToPath(import.meta.url))
const serverRoot = path.resolve(moduleDir, '../..')

export function defaultMarketCenterRoot(): string {
  return path.join(serverRoot, 'data', 'market-center')
}

export function resolveMarketCenterRoot(override?: string): string {
  const raw = (override ?? process.env.MARKET_CENTER_ROOT ?? '').trim()
  if (!raw) return defaultMarketCenterRoot()
  return path.resolve(raw)
}

export function assertDataset(dataset: string): MarketCenterDataset {
  if ((MARKET_CENTER_DATASETS as readonly string[]).includes(dataset)) {
    return dataset as MarketCenterDataset
  }
  throw new Error(`Unknown market-center dataset "${dataset}"`)
}

export function assertTradeDate(tradeDate: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(tradeDate)) {
    throw new Error(`Invalid tradeDate "${tradeDate}"`)
  }
  return tradeDate
}

/** Join under root; reject path traversal. Each part must be a single safe segment. */
export function safeJoin(root: string, ...parts: string[]): string {
  const resolvedRoot = path.resolve(root)
  for (const part of parts) {
    if (!part || part.includes('\0')) throw new Error('Invalid path segment')
    if (part !== path.basename(part) || part === '.' || part === '..') {
      throw new Error(`Unsafe path segment "${part}"`)
    }
    if (!/^[A-Za-z0-9._-]+$/.test(part)) {
      throw new Error(`Unsafe path segment "${part}"`)
    }
  }
  const full = path.resolve(resolvedRoot, ...parts)
  const rel = path.relative(resolvedRoot, full)
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('Path escapes market-center root')
  }
  return full
}

export function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true })
}

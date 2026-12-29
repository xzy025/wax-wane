import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const SCREENER_UNIVERSE_VERSION = 2

export interface StoredScreenerUniverse {
  version: number
  savedAt: string
  tradeDate: string
  expectedTotal: number
  validCount: number
  /** 唯一有效股票数 / 可处理股票分母；旧格式缓存无法验证，标记 legacy 后归 0。 */
  coverage: number
  sources: string[]
  validatedAt: string
  /** 旧格式(缺 version/tradeDate/expectedTotal)缓存只能读，完成一次合格全量抓取前不能当正式 fallback。 */
  legacy: boolean
  rows: Record<string, unknown>[]
}

export interface PersistScreenerUniverseArgs {
  rows: Record<string, unknown>[]
  tradeDate: string
  expectedTotal: number
  sources: string[]
  validatedAt?: string
}

const DEFAULT_STORE_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'data', 'screener-universe.json')

/** Runtime-resolved path so tests can point the store at a temp file. */
function storePath(): string {
  return process.env.SCREENER_UNIVERSE_STORE ?? DEFAULT_STORE_PATH
}

function datedPath(tradeDate: string): string {
  return join(dirname(storePath()), 'by-date', `${tradeDate}.json`)
}

export function loadScreenerUniverse(): StoredScreenerUniverse | null {
  try {
    const raw = JSON.parse(readFileSync(storePath(), 'utf8')) as Partial<StoredScreenerUniverse> & {
      rows?: Record<string, unknown>[]
    }
    if (!raw || !Array.isArray(raw.rows) || raw.rows.length === 0 || typeof raw.savedAt !== 'string') {
      return null
    }
    const legacy =
      raw.version !== SCREENER_UNIVERSE_VERSION ||
      typeof raw.tradeDate !== 'string' ||
      typeof raw.expectedTotal !== 'number'
    return {
      version: legacy ? 0 : SCREENER_UNIVERSE_VERSION,
      savedAt: raw.savedAt,
      tradeDate: legacy ? 'legacy' : (raw.tradeDate as string),
      expectedTotal: legacy ? raw.rows.length : (raw.expectedTotal as number),
      validCount: legacy ? raw.rows.length : (raw.validCount ?? raw.rows.length),
      coverage: legacy ? 0 : (raw.coverage ?? 0),
      sources: legacy ? [] : (raw.sources ?? []),
      validatedAt: legacy ? raw.savedAt : (raw.validatedAt ?? raw.savedAt),
      legacy,
      rows: raw.rows,
    }
  } catch {
    return null
  }
}

/**
 * Full-market quote pool cache with a verified completeness watermark.
 * Only a candidate whose coverage does NOT drop below the stored last-good may
 * replace it; a partial/duplicated crawl can never degrade the fallback pool.
 * Returns true when the store was replaced.
 */
export function persistScreenerUniverse(args: PersistScreenerUniverseArgs): boolean {
  if (!args.rows.length || !Number.isFinite(args.expectedTotal) || args.expectedTotal <= 0) {
    return false
  }
  const uniqueByCode = new Map<string, Record<string, unknown>>()
  for (const row of args.rows) {
    const code = String(row.f12 ?? '').trim()
    if (/^\d{6}$/.test(code) && !uniqueByCode.has(code)) uniqueByCode.set(code, row)
  }
  if (uniqueByCode.size === 0) return false
  const validCount = [...uniqueByCode].filter(
    ([, row]) => Number(row.f2) > 0 && String(row.f14 ?? '').trim().length > 0,
  ).length
  const coverage = validCount / args.expectedTotal
  const clean = args.rows.map(({ __clistHost: _host, __quoteSource: _source, __expectedActive: _active, ...row }) => row)
  const now = args.validatedAt ?? new Date().toISOString()

  const existing = loadScreenerUniverse()
  writeDatedUniverseSnapshot(args, clean, validCount, coverage, now)
  if (existing && !existing.legacy && Math.round(existing.coverage * 1e4) > Math.round(coverage * 1e4)) {
    return false
  }

  mkdirSync(dirname(storePath()), { recursive: true })
  const tmp = `${storePath()}.${process.pid}.tmp`
  writeFileSync(
    tmp,
    JSON.stringify(
      {
        version: SCREENER_UNIVERSE_VERSION,
        savedAt: now,
        tradeDate: args.tradeDate,
        expectedTotal: args.expectedTotal,
        validCount,
        coverage,
        sources: args.sources,
        validatedAt: now,
        rows: clean,
      },
      null,
      2,
    ),
    'utf8',
  )
  renameSync(tmp, storePath())
  return true
}

function writeDatedUniverseSnapshot(
  args: PersistScreenerUniverseArgs,
  rows: Record<string, unknown>[],
  validCount: number,
  coverage: number,
  now: string,
): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(args.tradeDate)) return
  const path = datedPath(args.tradeDate)
  const existing = readDated(path)
  if (existing && Math.round(existing.coverage * 1e4) > Math.round(coverage * 1e4)) return
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(
    tmp,
    JSON.stringify(
      {
        version: SCREENER_UNIVERSE_VERSION,
        savedAt: now,
        tradeDate: args.tradeDate,
        expectedTotal: args.expectedTotal,
        validCount,
        coverage,
        sources: args.sources,
        validatedAt: now,
        legacy: false,
        rows,
      },
      null,
      2,
    ),
    'utf8',
  )
  renameSync(tmp, path)
}

function readDated(path: string): StoredScreenerUniverse | null {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as StoredScreenerUniverse
    if (!raw || raw.tradeDate == null || !Array.isArray(raw.rows)) return null
    return raw
  } catch {
    return null
  }
}

/**
 * Universe captured on `tradeDate`. A missing file is unavailable.
 * This never falls back to the latest store, whose names and liquidity are today's.
 */
export function loadPointInTimeUniverse(tradeDate: string): StoredScreenerUniverse | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(tradeDate)) return null
  const stored = readDated(datedPath(tradeDate))
  if (!stored || stored.tradeDate !== tradeDate) return null
  return stored
}

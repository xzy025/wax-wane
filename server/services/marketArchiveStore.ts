import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { todayShanghai } from '../lib/time'
import { mayReplaceDatedArchive } from './archiveReplacement'
import { captureTime, inSettlementWindow, type MarketCapture } from './settlementClock'
import { validSettlementArchive, type CaptureKind } from './settlementQuality'

export const MARKET_ARCHIVE_ROOT = fileURLToPath(new URL('../../docs/screener/', import.meta.url))

type Snapshot = MarketCapture & { asof: string; generatedAt?: string }
type Shape<T> = (value: unknown) => value is T

/** Legacy snapshots are display-only. Missing metadata must not be invented by
 * a cold start, nor may stale or future files prevent a new settlement. */
export function readMarketArchive<T extends Snapshot>(
  dir: string, kind: CaptureKind, date: string, shape: Shape<T>,
): T | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date > todayShanghai()) return null
  try {
    const raw: unknown = JSON.parse(readFileSync(join(dir, kind + '-' + date + '.json'), 'utf8'))
    if (!shape(raw) || raw.asof !== date || captureTime(raw.generatedAt) > Date.now()) return null
    if (validSettlementArchive(raw, date, kind)) return raw
    return { ...raw, archiveStage: 'unverified' }
  } catch {
    return null
  }
}

export function latestMarketArchive<T extends Snapshot>(dir: string, kind: CaptureKind, shape: Shape<T>): T | null {
  try {
    const prefix = kind + '-'
    for (const name of readdirSync(dir).filter((file) => file.startsWith(prefix) && file.endsWith('.json')).sort().reverse()) {
      const value = readMarketArchive(dir, kind, name.slice(prefix.length, -5), shape)
      if (value) return value
    }
  } catch { /* empty archive */ }
  return null
}

export function acceptMarketSeed(value: Snapshot): boolean {
  return !inSettlementWindow() || (value.asof === todayShanghai() && value.archiveStage === 'settled')
}

/** Only formal results go to dated files; previews remain in the live cache.
 * Serialize the read/compare/rename across the scheduler and manual CLI. Never
 * upgrade an older file in place without first preserving its original bytes. */
export function writeMarketArchive(dir: string, kind: CaptureKind, value: Snapshot): boolean {
  if (!inSettlementWindow() || value.asof !== todayShanghai() || !validSettlementArchive(value, value.asof, kind)) return false
  mkdirSync(dir, { recursive: true })
  const name = kind + '-' + value.asof + '.json'
  const target = join(dir, name)
  const lock = target + '.lock'
  const temp = target + '.' + randomUUID() + '.tmp'
  writeFileSync(lock, String(process.pid), { flag: 'wx' })
  try {
    if (existsSync(target)) {
      const original = readFileSync(target)
      let previous: unknown
      try { previous = JSON.parse(original.toString('utf8')) } catch { /* preserve malformed legacy bytes below */ }
      if (validSettlementArchive(previous, value.asof, kind)) {
        if (!mayReplaceDatedArchive(value, previous, value.asof, kind)) return false
      } else {
        const backup = join(dir, 'unverified')
        mkdirSync(backup, { recursive: true })
        const hash = createHash('sha256').update(original).digest('hex')
        const saved = join(backup, hash + '-' + name)
        if (!existsSync(saved)) writeFileSync(saved, original, { flag: 'wx' })
        else if (!readFileSync(saved).equals(original)) throw new Error('无法核实旧档备份，拒绝覆盖')
      }
    }
    writeFileSync(temp, JSON.stringify(value, null, 2), { flag: 'wx' })
    renameSync(temp, target)
    return true
  } finally {
    try { if (existsSync(temp)) unlinkSync(temp) } finally { unlinkSync(lock) }
  }
}

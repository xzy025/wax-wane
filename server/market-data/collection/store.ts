import fs from 'node:fs'
import path from 'node:path'
import { sha256Json } from './hash'
import { assertDataset, assertTradeDate, ensureDir, resolveMarketCenterRoot, safeJoin } from './paths'
import type { LatestPointer, MarketCenterDataset, MarketCenterSnapshot } from './types'

export interface MarketCenterStore {
  root: string
  readLatest<T = unknown>(dataset: MarketCenterDataset): MarketCenterSnapshot<T> | null
  readSnapshot<T = unknown>(dataset: MarketCenterDataset, relativePath: string): MarketCenterSnapshot<T> | null
  publish<T>(snapshot: MarketCenterSnapshot<T>): LatestPointer
  listSnapshotPaths(dataset: MarketCenterDataset, tradeDate?: string): string[]
}

function atomicWriteFile(target: string, body: string): void {
  ensureDir(path.dirname(target))
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmp, body, 'utf8')
  // Validate temp is readable JSON before publish.
  JSON.parse(fs.readFileSync(tmp, 'utf8'))
  fs.renameSync(tmp, target)
}

export function createMarketCenterStore(root = resolveMarketCenterRoot()): MarketCenterStore {
  ensureDir(root)

  function latestPointerPath(dataset: MarketCenterDataset): string {
    return safeJoin(root, dataset, 'latest.json')
  }

  function readLatestPointer(dataset: MarketCenterDataset): LatestPointer | null {
    const p = latestPointerPath(dataset)
    if (!fs.existsSync(p)) return null
    try {
      return JSON.parse(fs.readFileSync(p, 'utf8')) as LatestPointer
    } catch {
      return null
    }
  }

  function readSnapshotFile<T>(fullPath: string): MarketCenterSnapshot<T> | null {
    try {
      const snap = JSON.parse(fs.readFileSync(fullPath, 'utf8')) as MarketCenterSnapshot<T>
      if (snap?.schemaVersion !== 1 || !snap.payloadHash || !snap.snapshotId) return null
      const expected = sha256Json(snap.payload)
      if (expected !== snap.payloadHash) return null
      return snap
    } catch {
      return null
    }
  }

  return {
    root,

    readLatest<T = unknown>(dataset: MarketCenterDataset): MarketCenterSnapshot<T> | null {
      assertDataset(dataset)
      const pointer = readLatestPointer(dataset)
      if (!pointer) return null
      const parts = pointer.relativePath.split(/[\\/]/).filter(Boolean)
      const full = safeJoin(root, dataset, ...parts)
      const snap = readSnapshotFile<T>(full)
      if (!snap) return null
      // Preserve original times from snapshot, not pointer rewrite times.
      return snap
    },

    readSnapshot<T = unknown>(dataset: MarketCenterDataset, relativePath: string): MarketCenterSnapshot<T> | null {
      assertDataset(dataset)
      if (relativePath.includes('..') || path.isAbsolute(relativePath)) {
        throw new Error('Invalid snapshot relative path')
      }
      const parts = relativePath.split(/[\\/]/).filter(Boolean)
      const full = safeJoin(root, dataset, ...parts)
      return readSnapshotFile<T>(full)
    },

    publish<T>(snapshot: MarketCenterSnapshot<T>): LatestPointer {
      assertDataset(snapshot.dataset)
      assertTradeDate(snapshot.tradeDate)
      if (snapshot.schemaVersion !== 1) throw new Error('Unsupported schemaVersion')
      const hash = sha256Json(snapshot.payload)
      if (hash !== snapshot.payloadHash) {
        throw new Error('payloadHash mismatch')
      }

      const relativePath = path.join(snapshot.tradeDate, snapshot.phase, `${snapshot.snapshotId}.json`)
      const full = safeJoin(root, snapshot.dataset, snapshot.tradeDate, snapshot.phase, `${snapshot.snapshotId}.json`)
      atomicWriteFile(full, JSON.stringify(snapshot, null, 2))

      const existing = readLatestPointer(snapshot.dataset)
      if (existing) {
        // Only advance when newer by receivedAt/publishedAt.
        const existingTime = Date.parse(existing.receivedAt || existing.publishedAt)
        const nextTime = Date.parse(snapshot.receivedAt || snapshot.publishedAt)
        if (Number.isFinite(existingTime) && Number.isFinite(nextTime) && nextTime < existingTime) {
          return existing
        }
      }

      const pointer: LatestPointer = {
        dataset: snapshot.dataset,
        snapshotId: snapshot.snapshotId,
        tradeDate: snapshot.tradeDate,
        phase: snapshot.phase,
        relativePath: relativePath.replace(/\\/g, '/'),
        publishedAt: snapshot.publishedAt,
        receivedAt: snapshot.receivedAt,
        firstSeenAt: snapshot.firstSeenAt,
        payloadHash: snapshot.payloadHash,
      }
      atomicWriteFile(latestPointerPath(snapshot.dataset), JSON.stringify(pointer, null, 2))
      return pointer
    },

    listSnapshotPaths(dataset: MarketCenterDataset, tradeDate?: string): string[] {
      assertDataset(dataset)
      const base = tradeDate
        ? safeJoin(root, dataset, assertTradeDate(tradeDate))
        : safeJoin(root, dataset)
      if (!fs.existsSync(base)) return []
      const out: string[] = []
      const walk = (dir: string, prefix: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (entry.name.startsWith('.')) continue
          const full = path.join(dir, entry.name)
          const rel = prefix ? `${prefix}/${entry.name}` : entry.name
          if (entry.isDirectory()) walk(full, rel)
          else if (entry.isFile() && entry.name.endsWith('.json') && entry.name !== 'latest.json') {
            out.push(rel.replace(/\\/g, '/'))
          }
        }
      }
      walk(base, tradeDate ?? '')
      return out
    },
  }
}

let defaultStore: MarketCenterStore | null = null

export function getMarketCenterStore(): MarketCenterStore {
  if (!defaultStore) defaultStore = createMarketCenterStore()
  return defaultStore
}

/** Tests: point at a temp root. */
export function resetMarketCenterStore(root?: string): MarketCenterStore {
  defaultStore = createMarketCenterStore(root ?? resolveMarketCenterRoot())
  return defaultStore
}

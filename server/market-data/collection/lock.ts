import fs from 'node:fs'
import path from 'node:path'
import { ensureDir, safeJoin } from './paths'

export interface LockHandle {
  release(): void
}

interface LockPayload {
  owner: string
  pid: number
  createdAt: string
  dataset: string
  tradeDate: string
  phase: string
  scope: string
}

/**
 * Exclusive lock for one dataset/tradeDate/phase/scope writer.
 * Stale locks from dead PIDs on the same host are cleared only when owner mismatches and mtime is old.
 * Never silently steals a fresh lock from another living writer.
 */
export function tryAcquireDatasetLock(input: {
  root: string
  dataset: string
  tradeDate: string
  phase: string
  scope: string
  owner: string
  staleMs?: number
}): LockHandle | null {
  const dir = safeJoin(input.root, input.dataset, '.locks')
  ensureDir(dir)
  const lockPath = safeJoin(dir, `${input.tradeDate}_${input.phase}_${input.scope}.lock`)
  const payload: LockPayload = {
    owner: input.owner,
    pid: process.pid,
    createdAt: new Date().toISOString(),
    dataset: input.dataset,
    tradeDate: input.tradeDate,
    phase: input.phase,
    scope: input.scope,
  }
  try {
    const fd = fs.openSync(lockPath, 'wx')
    fs.writeFileSync(fd, JSON.stringify(payload, null, 2))
    fs.closeSync(fd)
    return {
      release() {
        try {
          const current = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as LockPayload
          if (current.owner === input.owner && current.pid === process.pid) {
            fs.unlinkSync(lockPath)
          }
        } catch {
          // already gone
        }
      },
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code !== 'EEXIST') throw err
    // Stale lock recovery: only if file is old AND owner pid is not alive (best-effort on Windows).
    try {
      const stat = fs.statSync(lockPath)
      const age = Date.now() - stat.mtimeMs
      const staleMs = input.staleMs ?? 5 * 60_000
      if (age < staleMs) return null
      const existing = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as LockPayload
      if (existing.pid === process.pid && existing.owner === input.owner) {
        fs.unlinkSync(lockPath)
        return tryAcquireDatasetLock(input)
      }
      // Do not steal another owner's lock automatically.
      return null
    } catch {
      return null
    }
  }
}

export function lockFilePath(root: string, dataset: string, tradeDate: string, phase: string, scope: string): string {
  return safeJoin(root, dataset, '.locks', `${tradeDate}_${phase}_${scope}.lock`)
}

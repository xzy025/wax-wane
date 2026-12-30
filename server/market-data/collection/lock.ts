import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { ensureDir, safeJoin } from './paths'

export interface LockHandle {
  release(): void
  recoveredStaleLock?: boolean
  runId: string
}

interface LockPayload {
  owner: string
  pid: number
  runId: string
  createdAt: string
  dataset: string
  tradeDate: string
  phase: string
  scope: string
}

export interface LockRecoveryEvent {
  at: string
  dataset: string
  tradeDate: string
  phase: string
  scope: string
  previousOwner: string
  previousPid: number
  previousRunId?: string
  reason: string
}

const recoveryLog: LockRecoveryEvent[] = []

export function drainLockRecoveryEvents(): LockRecoveryEvent[] {
  return recoveryLog.splice(0, recoveryLog.length)
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'EPERM') return true
    return false
  }
}

/**
 * Exclusive lock for one dataset/tradeDate/phase/scope writer.
 * Each acquire gets a unique runId. A live lock from the same pid/owner is never
 * deleted unconditionally — only expired locks whose owner pid is dead may be recovered.
 */
export function tryAcquireDatasetLock(input: {
  root: string
  dataset: string
  tradeDate: string
  phase: string
  scope: string
  owner: string
  staleMs?: number
  runId?: string
}): LockHandle | null {
  const dir = safeJoin(input.root, input.dataset, '.locks')
  ensureDir(dir)
  const lockPath = safeJoin(dir, `${input.tradeDate}_${input.phase}_${input.scope}.lock`)
  const recoveryPath = safeJoin(dir, 'recovery.jsonl')
  const runId = input.runId ?? randomUUID()
  const payload: LockPayload = {
    owner: input.owner,
    pid: process.pid,
    runId,
    createdAt: new Date().toISOString(),
    dataset: input.dataset,
    tradeDate: input.tradeDate,
    phase: input.phase,
    scope: input.scope,
  }

  const writeRecovery = (event: LockRecoveryEvent) => {
    recoveryLog.push(event)
    try {
      fs.appendFileSync(recoveryPath, `${JSON.stringify(event)}\n`, 'utf8')
    } catch {
      // best-effort audit trail
    }
  }

  try {
    const fd = fs.openSync(lockPath, 'wx')
    fs.writeFileSync(fd, JSON.stringify(payload, null, 2))
    fs.closeSync(fd)
    return {
      runId,
      release() {
        try {
          const current = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as LockPayload
          if (
            current.owner === input.owner
            && current.pid === process.pid
            && current.runId === runId
          ) {
            fs.unlinkSync(lockPath)
          }
        } catch {
          // already gone or not ours
        }
      },
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code !== 'EEXIST') throw err
    try {
      const stat = fs.statSync(lockPath)
      const age = Date.now() - stat.mtimeMs
      const staleMs = input.staleMs ?? 5 * 60_000
      const existing = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as LockPayload

      // Never delete a live same-pid/same-owner lock just to re-enter.
      if (age >= staleMs && !pidAlive(existing.pid)) {
        writeRecovery({
          at: new Date().toISOString(),
          dataset: input.dataset,
          tradeDate: input.tradeDate,
          phase: input.phase,
          scope: input.scope,
          previousOwner: existing.owner,
          previousPid: existing.pid,
          previousRunId: existing.runId,
          reason: `stale lock age=${age}ms owner pid ${existing.pid} not alive`,
        })
        fs.unlinkSync(lockPath)
        const handle = tryAcquireDatasetLock({ ...input, runId })
        if (handle) handle.recoveredStaleLock = true
        return handle
      }

      return null
    } catch {
      return null
    }
  }
}

export function lockFilePath(root: string, dataset: string, tradeDate: string, phase: string, scope: string): string {
  return safeJoin(root, dataset, '.locks', `${tradeDate}_${phase}_${scope}.lock`)
}

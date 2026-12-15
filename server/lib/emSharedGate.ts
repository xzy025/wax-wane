// Cross-process East Money start gap and cooldown. One file on this machine is
// shared by the server and CLI jobs. It spaces request starts; it does not
// rotate addresses or evade a block.
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

export interface EmGateSnapshot {
  nextAt: number
  cooldownUntil: number
}

export interface EmSharedGate {
  /** Reserve the next global start. Does not move the cursor when cooling down. */
  claim(now: number, gapMs: number): EmGateSnapshot & { start: number }
  /** Push the next start later after a late wake. Never moves it earlier. */
  extend(until: number): void
  setCooldown(until: number): void
  peek(): EmGateSnapshot
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, ms))
}

export function createMemoryEmGate(): EmSharedGate {
  const state: EmGateSnapshot = { nextAt: 0, cooldownUntil: 0 }
  return {
    claim(now, gapMs) {
      if (state.cooldownUntil > now) return { start: now, nextAt: state.nextAt, cooldownUntil: state.cooldownUntil }
      const start = Math.max(now, state.nextAt)
      state.nextAt = start + gapMs
      return { start, nextAt: state.nextAt, cooldownUntil: state.cooldownUntil }
    },
    extend(until) {
      if (state.nextAt < until) state.nextAt = until
    },
    setCooldown(until) {
      state.cooldownUntil = Math.max(state.cooldownUntil, until)
    },
    peek: () => ({ ...state }),
  }
}

function readState(file: string): EmGateSnapshot {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<EmGateSnapshot>
    const nextAt = Number(raw.nextAt)
    const cooldownUntil = Number(raw.cooldownUntil)
    return {
      nextAt: Number.isFinite(nextAt) ? nextAt : 0,
      cooldownUntil: Number.isFinite(cooldownUntil) ? cooldownUntil : 0,
    }
  } catch {
    return { nextAt: 0, cooldownUntil: 0 }
  }
}

function writeState(file: string, state: EmGateSnapshot): void {
  const dir = dirname(file)
  mkdirSync(dir, { recursive: true })
  const temp = join(dir, `.${process.pid}-${Date.now()}.em-gate.tmp`)
  writeFileSync(temp, JSON.stringify(state))
  renameSync(temp, file)
}

function withLock<T>(lockPath: string, fn: () => T): T {
  const start = Date.now()
  while (true) {
    try {
      closeSync(openSync(lockPath, 'wx'))
      break
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > 5_000) unlinkSync(lockPath)
      } catch {
        // Another process released or stole the stale lock.
      }
      if (Date.now() - start > 8_000) {
        throw new Error('East Money shared rate-limit lock timed out', { cause: err })
      }
      sleepSync(10)
    }
  }
  try {
    return fn()
  } finally {
    try {
      unlinkSync(lockPath)
    } catch {
      // The lock file is already gone.
    }
  }
}

export function defaultEmSharedGatePath(): string {
  return process.env.EM_SHARED_GATE_PATH?.trim() || join(tmpdir(), 'wax-wane-em-rate-limit.json')
}

export function createFileEmGate(file = defaultEmSharedGatePath()): EmSharedGate {
  const lockPath = file + '.lock'
  const update = (fn: (state: EmGateSnapshot) => void): EmGateSnapshot =>
    withLock(lockPath, () => {
      const state = readState(file)
      fn(state)
      writeState(file, state)
      return state
    })
  return {
    claim(now, gapMs) {
      let start = now
      const state = update((current) => {
        if (current.cooldownUntil > now) {
          start = now
          return
        }
        start = Math.max(now, current.nextAt)
        current.nextAt = start + gapMs
      })
      return { start, nextAt: state.nextAt, cooldownUntil: state.cooldownUntil }
    },
    extend(until) {
      update((current) => {
        if (current.nextAt < until) current.nextAt = until
      })
    },
    setCooldown(until) {
      update((current) => {
        current.cooldownUntil = Math.max(current.cooldownUntil, until)
      })
    },
    peek: () => readState(file),
  }
}

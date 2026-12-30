import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  resetSchedulerCoordinator,
  startSchedulerCoordinator,
  type SchedulerCoordinatorJobs,
} from './schedulerCoordinator'

afterEach(() => {
  resetSchedulerCoordinator()
  vi.useRealTimers()
})

describe('scheduler coordinator', () => {
  it('owns one timer and prevents overlapping job batches', async () => {
    vi.useFakeTimers()
    let active = 0
    let maxActive = 0
    let calls = 0
    const jobs: SchedulerCoordinatorJobs = {
      checkpoint: async () => {
        active += 1
        maxActive = Math.max(maxActive, active)
        calls += 1
        await new Promise<void>((resolve) => setTimeout(resolve, 50))
        active -= 1
      },
      crossMarket: () => undefined,
      limitLadder: () => undefined,
      moneyFlow: () => undefined,
      firstBoard: () => undefined,
      settlement: () => undefined,
      newsFlash: () => undefined,
    }

    expect(startSchedulerCoordinator({ intervalMs: 1000, runImmediately: false, jobs })).toBe(true)
    expect(startSchedulerCoordinator({ intervalMs: 1000, runImmediately: false, jobs })).toBe(false)

    await vi.advanceTimersByTimeAsync(1000)
    expect(calls).toBe(1)
    expect(maxActive).toBe(1)

    await vi.advanceTimersByTimeAsync(1000)
    expect(calls).toBe(2)
  })

  it('does not let a slow job block other jobs on the next tick', async () => {
    vi.useFakeTimers()
    let releaseSlowJob: () => void = () => undefined
    let slowCalls = 0
    let fastCalls = 0
    const jobs: SchedulerCoordinatorJobs = {
      checkpoint: async () => {
        slowCalls += 1
        await new Promise<void>((resolve) => {
          releaseSlowJob = resolve
        })
      },
      crossMarket: () => undefined,
      limitLadder: () => undefined,
      moneyFlow: () => undefined,
      firstBoard: () => {
        fastCalls += 1
      },
      settlement: () => undefined,
      newsFlash: () => undefined,
    }

    startSchedulerCoordinator({ intervalMs: 1000, runImmediately: false, jobs })
    await vi.advanceTimersByTimeAsync(1000)
    await vi.advanceTimersByTimeAsync(1000)

    expect(slowCalls).toBe(1)
    expect(fastCalls).toBe(2)
    releaseSlowJob()
    await Promise.resolve()
  })
})


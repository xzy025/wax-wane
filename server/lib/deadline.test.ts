import { describe, expect, it } from 'vitest'
import { withDeadline } from './deadline'

describe('withDeadline', () => {
  it('returns the value when the work finishes inside the budget', async () => {
    await expect(withDeadline(Promise.resolve('ok'), 50, 'fast')).resolves.toBe('ok')
  })

  it('rejects when the work never settles, so the caller can degrade', async () => {
    await expect(withDeadline(new Promise(() => {}), 20, 'hung quote')).rejects.toThrow('hung quote exceeded 20ms')
  })
})
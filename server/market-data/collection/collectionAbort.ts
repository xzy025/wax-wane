import { AsyncLocalStorage } from 'node:async_hooks'

const store = new AsyncLocalStorage<AbortSignal>()

/** Run market-center collection work with a deadline AbortSignal visible to nested fetches. */
export function runWithCollectionAbort<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  return store.run(signal, work)
}

export function activeCollectionAbort(): AbortSignal | undefined {
  return store.getStore()
}

/** Merge an optional caller signal with the active collection deadline. */
export function mergeCollectionAbort(caller?: AbortSignal | null): AbortSignal | undefined {
  const active = store.getStore()
  if (!active && !caller) return undefined
  if (active && caller) return AbortSignal.any([active, caller])
  return active ?? caller ?? undefined
}

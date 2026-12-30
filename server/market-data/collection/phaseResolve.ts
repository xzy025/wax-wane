import { marketCenterPhaseAt } from './phase'
import type { MarketCenterPhase } from './types'

/**
 * Resolve the publish phase from the collection start clock.
 * A collect that starts at 14:59:58 and finishes at 15:00:02 stays intraday.
 * Settlement is only used when collection itself started in the settlement window.
 */
export function resolvePublishPhase(input: {
  collectionStartedMs: number
  publishMs?: number
}): MarketCenterPhase {
  const startPhase = marketCenterPhaseAt(input.collectionStartedMs)
  // Independent settlement validation: must have started after the close bell.
  if (startPhase === 'settlement') return 'settlement'
  if (startPhase === 'premarket' || startPhase === 'intraday') return startPhase
  return startPhase
}


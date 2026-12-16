import { captureTime, type MarketCapture } from './settlementClock'
import { validSettlementArchive, type ArchiveKind } from './settlementQuality'

export function mayReplaceDatedArchive(next: unknown, previous: unknown, target: string, kind: ArchiveKind): boolean {
  if (!validSettlementArchive(next, target, kind)) return false
  const n = next as Record<string, unknown>
  if (!previous || typeof previous !== 'object') return true
  const p = previous as Record<string, unknown>
  if (p.asof !== target) return true
  if ((kind === 'review' || kind === 'tempo' || kind === 'structure') && validSettlementArchive(previous, target, kind)) {
    const nextCapture = (n as MarketCapture).capture
    const prevCapture = (p as MarketCapture).capture
    if (captureTime(nextCapture?.startedAt) <= captureTime(prevCapture?.startedAt) ||
        captureTime(nextCapture?.observedAt) < captureTime(prevCapture?.observedAt) ||
        captureTime(n.generatedAt) < captureTime(p.generatedAt)) return false
    if (kind === 'review') {
      const quotes = (value: Record<string, unknown>) =>
        (value.ashare as { indices: { code: string; quoteTime: string }[] }).indices
      if (quotes(n).some((q) => {
        const old = quotes(p).find((item) => item.code === q.code)
        return !old || q.quoteTime < old.quoteTime
      })) return false
    }
  }
  if (kind === 'tempo' && Array.isArray(p.rows)) return (n.rows as unknown[]).length >= p.rows.length
  if (kind === 'structure' && Number.isFinite(Number(p.boardTotal))) return Number(n.boardTotal) >= Number(p.boardTotal)
  if (kind === 'review') {
    if (p.narrative && !n.narrative) return false
    for (const field of ['news', 'dragonTiger', 'overnight', 'asia']) {
      const before = p[field], after = n[field]
      if (Array.isArray(before) && before.length > (Array.isArray(after) ? after.length : 0)) return false
    }
  }
  return true
}

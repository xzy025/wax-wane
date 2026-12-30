import fs from 'node:fs'
import { ensureDir, safeJoin } from './paths'
import type { MarketCenterDataset } from './types'

export interface SlotClaim {
  dataset: MarketCenterDataset
  tradeDate: string
  slotId: string
  owner: string
  pid: number
  claimedAt: string
}

function slotPath(root: string, dataset: MarketCenterDataset, tradeDate: string, slotId: string): string {
  // slotId may contain ':' — flatten to a safe filename segment.
  const safeSlot = slotId.replace(/[^A-Za-z0-9._-]+/g, '_')
  return safeJoin(root, dataset, '.slots', tradeDate, `${safeSlot}.claimed`)
}

/**
 * Persistently claim a collection slot across processes and restarts.
 * Returns true only for the first successful claim of this dataset/tradeDate/slotId.
 */
export function tryClaimCollectionSlot(input: {
  root: string
  dataset: MarketCenterDataset
  tradeDate: string
  slotId: string
  owner?: string
}): boolean {
  const dir = safeJoin(input.root, input.dataset, '.slots', input.tradeDate)
  ensureDir(dir)
  const target = slotPath(input.root, input.dataset, input.tradeDate, input.slotId)
  const payload: SlotClaim = {
    dataset: input.dataset,
    tradeDate: input.tradeDate,
    slotId: input.slotId,
    owner: input.owner ?? `pid:${process.pid}`,
    pid: process.pid,
    claimedAt: new Date().toISOString(),
  }
  try {
    const fd = fs.openSync(target, 'wx')
    fs.writeFileSync(fd, JSON.stringify(payload, null, 2))
    fs.closeSync(fd)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'EEXIST') return false
    throw err
  }
}

export function hasCollectionSlotClaim(input: {
  root: string
  dataset: MarketCenterDataset
  tradeDate: string
  slotId: string
}): boolean {
  return fs.existsSync(slotPath(input.root, input.dataset, input.tradeDate, input.slotId))
}

export function readCollectionSlotClaim(input: {
  root: string
  dataset: MarketCenterDataset
  tradeDate: string
  slotId: string
}): SlotClaim | null {
  const p = slotPath(input.root, input.dataset, input.tradeDate, input.slotId)
  if (!fs.existsSync(p)) return null
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8')) as SlotClaim
  } catch {
    return null
  }
}

import { mkdir, writeFile, rename } from 'node:fs/promises'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { todayShanghai } from '../lib/time'
import { ServerChanProvider, type NotificationMessage } from './auctionBrief'
import { auctionRoot, loadAuction, deliveryFile } from './auctionResearch'
import { isTradingDay, shanghaiClockAt } from './tradingCalendar'

type Sender = { configured: boolean; send(message: NotificationMessage): Promise<{ ok: boolean }> }

// Lock before the network call. Never retry an ambiguous outcome automatically.
export async function runAuctionResearchTick(
  now: number,
  sender: Sender = new ServerChanProvider(),
) {
  const root = auctionRoot()
  if (!root || process.env.AUCTION_RESEARCH_PUSH_ENABLED !== 'true' || !sender.configured) return
  const date = todayShanghai(now)
  const { seconds } = shanghaiClockAt(now)
  if (seconds < 9 * 3600 + 27 * 60 || seconds >= 9 * 3600 + 30 * 60 || !isTradingDay(date)) return
  const report = await loadAuction(date)
  const final = report.stages.find((s) => s.phase === '0925')
  if (
    !final?.capturedAt ||
    final.status !== 'imported' ||
    !report.preview ||
    report.amount <= 0 ||
    !report.scope ||
    report.scope === 'sample' ||
    report.delivery !== 'pending' ||
    (report.scope === 'top100' && report.total !== 100) ||
    Date.parse(final.capturedAt) > now ||
    todayShanghai(Date.parse(final.capturedAt)) !== date
  )
    return
  const path = deliveryFile(root, date)
  await mkdir(dirname(path), { recursive: true })
  const entry = { date, preview: report.preview, createdAt: new Date(now).toISOString() }
  try {
    await writeFile(path, JSON.stringify({ ...entry, status: 'unknown' }), { flag: 'wx' })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return
    throw e
  }
  let status = 'unknown'
  try {
    const receipt = await sender.send({ title: date + ' 09:25 竞价研究', body: entry.preview })
    status = receipt.ok ? 'sent' : 'failed'
  } catch {
    /* May already have reached the provider. No credentials or network errors in storage. */
  }
  const tmp = path + '.' + randomUUID()
  await writeFile(tmp, JSON.stringify({ ...entry, status }))
  await rename(tmp, path)
}

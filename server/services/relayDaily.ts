import { readRelayArchive } from './relayFive'
import { collectRelay, cutoff, readCapture } from './relayCapture'
import { isTradingDay } from './tradingCalendar'
import { todayShanghai } from '../lib/time'
import { hasTdxMcp } from './relayTdxMcp'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { RelayTrendDay } from '../../shared/relayFive'

export function findGap(
  days: RelayTrendDay[],
  archiveEnd: string,
  needsNative: (date: string) => boolean = () => false,
) {
  return days
    .slice(-90)
    .find(
      (day) =>
        day.date > archiveEnd &&
        (!day.poolSource ||
          day.poolSource === 'legacy' ||
          (day.poolSource === 'tdx-bars' && needsNative(day.date)) ||
          [day.up, day.high, day.consecutive, day.brokenRate, day.promotion, day.proxyPct].some(
            (n) => n === null,
          )),
    )
}

async function nativeAvailable(root: string) {
  if (hasTdxMcp()) return () => true
  const files = await readdir(join(root, 'raw')).catch(() => [] as string[])
  return (date: string) =>
    ['zt', 'zb'].every((kind) =>
      files.some(
        (name) =>
          name.startsWith('screener_' + kind + '_' + date.replaceAll('-', '') + '_') &&
          name.endsWith('.json'),
      ),
    )
}

export async function captureFromArchive(root: string, now: number, full: boolean) {
  const { days } = await readRelayArchive(root, now)
  const first = days[0]?.date
  if (!first) throw Error('缺少五数日线起始日期')
  const saved = full ? [] : await readCapture(root)
  const gap = findGap(
    saved.map((r) => r.day),
    days[days.length - 1].date,
    await nativeAvailable(root),
  )
  return collectRelay(root, gap?.date ?? saved.at(-2)?.day.date ?? first, now)
}

let nextCheck = 0
export async function runRelayCaptureTick(now: number) {
  const root = process.env.RELAY_HISTORY_ROOT?.trim()
  if (!root || process.env.RELAY_AUTO_CAPTURE === '0' || now < nextCheck || process.env.VITEST)
    return
  nextCheck = now + 15 * 60_000
  let end = cutoff(now)
  for (let i = 0; i < 15 && !isTradingDay(end); i++) end = todayShanghai(Date.parse(end) - 86400000)
  const saved = (await readCapture(root)).map((r) => r.day)
  if ((saved.at(-1)?.date ?? '') >= end) {
    const archiveEnd = (await readRelayArchive(root, now)).days.at(-1)?.date ?? ''
    if (!findGap(saved, archiveEnd, await nativeAvailable(root))) return
    nextCheck = now + 60 * 60_000
  }
  const result = await captureFromArchive(root, now, false)
  if (result.failures.length || !result.through || result.through < end)
    throw Error('五数补采未完成 ' + result.failures.join(' '))
}

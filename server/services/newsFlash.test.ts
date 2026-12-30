import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { emFetch } from '../lib/emFetch'
import {
  clearNewsFlashCache,
  fetchNewsFlash,
  fetchNewsFlashWindow,
  runNewsFlashTick,
} from './newsFlash'

vi.mock('../lib/emFetch', () => ({ emFetch: vi.fn() }))

const day = '2026-12-28'
const start = '2026-12-25T15:00:00+08:00'
const end = day + 'T09:15:00+08:00'
let root: string
const tick = (time: string, date = day) => {
  const now = Date.parse(date + 'T' + time + ':00+08:00')
  vi.setSystemTime(now)
  return runNewsFlashTick(now)
}
const emulate = (titles: string[]) => {
  vi.mocked(emFetch).mockImplementation(async (url) =>
    Response.json(
      url.includes('eastmoney')
        ? {
            data: {
              fastNewsList: titles.map((title) => ({
                showTime: day + ' 07:55:00',
                title,
                code: title,
              })),
            },
          }
        : {},
    ),
  )
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'ww-flash-'))
  vi.stubEnv('NEWS_FLASH_ROOT', root)
  vi.useFakeTimers({ toFake: ['Date'] })
  emulate(['早报'])
})
afterEach(async () => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.resetAllMocks()
  await rm(root, { recursive: true, force: true })
})

test('readers and cache refresh never fetch or backfill a missed slot', async () => {
  await tick('08:00', '2026-12-27')
  await tick('08:05')
  await tick('09:25')
  clearNewsFlashCache()
  expect(await fetchNewsFlash()).toMatchObject({ stale: true, items: [] })
  const data = await fetchNewsFlashWindow(start, end)
  expect(data.sourceCoverage.succeeded).toEqual([])
  expect(data.sourceCoverage.warnings.join()).toContain('没有可用')
  expect(emFetch).not.toHaveBeenCalled()
})

test('one request per source per slot under concurrency; no post-cutoff backfill', async () => {
  await Promise.all([tick('08:00'), tick('08:00')])
  await tick('08:04')
  expect(emFetch).toHaveBeenCalledTimes(3)
  emulate(['早报', '增量'])
  await tick('08:50')
  emulate(['增量', '补充'])
  await tick('09:10')
  clearNewsFlashCache()
  expect((await fetchNewsFlash()).items).toHaveLength(3)
  emulate(['盘后修订'])
  await tick('15:30')
  const morning = await fetchNewsFlash(Date.parse(end))
  expect(morning.items.map((item) => item.title)).not.toContain('盘后修订')
  expect(morning.items).toHaveLength(3)
  const data = await fetchNewsFlashWindow(start, end)
  expect(data.items.map((item) => item.title).sort()).toEqual(['早报', '增量', '补充'].sort())
  expect(data.sourceCoverage.succeeded).toEqual(['eastmoney'])
  expect(data.sourceCoverage.warnings.join()).toContain('跨日')
  expect(emFetch).toHaveBeenCalledTimes(12)
})

test('old or future source pages cannot renew the batch timestamp', async () => {
  vi.mocked(emFetch).mockImplementation(async () =>
    Response.json({
      data: {
        fastNewsList: [
          { title: '过期', showTime: '2026-12-24 07:50:00' },
          { title: '未来', showTime: day + ' 10:00:00' },
        ],
      },
    }),
  )
  await expect(tick('09:10')).rejects.toThrow('三源全部失败')
  expect(await fetchNewsFlash()).toMatchObject({ stale: true, items: [] })
})

test('failed sources cannot renew stale data or trigger a retry storm', async () => {
  await tick('08:00')
  emulate([])
  await expect(tick('08:50')).rejects.toThrow('三源全部失败')
  await tick('08:51')
  expect(emFetch).toHaveBeenCalledTimes(6)
  expect(await fetchNewsFlash()).toMatchObject({
    items: [],
    stale: true,
    sources: { eastmoney: false },
  })
  await tick('07:00', '2026-12-29')
  expect((await fetchNewsFlash()).stale).toBe(true)
})

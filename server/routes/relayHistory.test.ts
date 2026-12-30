import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import express from 'express'
import { once } from 'node:events'
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import relayHistory from './relayHistory'

describe('local relay archive', () => {
  let root: string
  let base: string
  const app = express().use(relayHistory)
  const server = app.listen(0, '127.0.0.1')
  it('protects auction files and rejects invalid trading dates', async () => {
    const url = base.replace('/history', '/auction-research')
    expect((await fetch(url, { headers: { origin: 'https://invalid.example' } })).status).toBe(403)
    expect((await fetch(url + '?date=2024-02-31')).status).toBe(400)
    expect((await fetch(url + '?path=abc')).status).toBe(400)
    expect((await fetch(url)).headers.get('cache-control')).toBe('private, no-store')
  })
  beforeAll(async () => {
    if (!server.listening) await once(server, 'listening')
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('no test address')
    base = 'http://127.0.0.1:' + addr.port + '/api/relay/history'
    root = await mkdtemp(join(tmpdir(), 'ww-relay-'))
    vi.stubEnv('RELAY_HISTORY_ROOT', root)
    await writeFile(
      join(root, '连板接力复盘_20240105.md'),
      '# 连板接力复盘 · 2024-01-05\n## 明日预案\n收盘档案内容',
    )
    await writeFile(
      join(root, '连板接力_对表_20240108.md'),
      '# 连板接力 · 环节 B 对表（2024-01-08）\n## 1. 预案来源\n预案取自 连板接力复盘_20240105.md\n',
    )
    await writeFile(join(root, '连板接力_对表_20240108-review.md'), 'ignored')
    await writeFile(join(root, '连板接力复盘_20240231.md'), 'ignored')
    await writeFile(join(root, '连板接力_持仓台账.md'), 'private')
  })
  afterAll(async () => {
    server.close()
    vi.unstubAllEnvs()
    if (root) await rm(root, { recursive: true, force: true })
  })
  it('lists only exact daily files and resolves explicit references across a weekend', async () => {
    expect(await (await fetch(base)).json()).toEqual({
      plans: ['2024-01-05'],
      auctions: ['2024-01-08'],
    })
    const result = await fetch(base + '?kind=auction&date=2024-01-08')
    expect(result.headers.get('cache-control')).toContain('no-store')
    const doc = await result.json()
    expect(doc).toMatchObject({
      signalDate: '2024-01-05',
      planAvailable: true,
      executionEligible: false,
      sourceHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    })
    expect(JSON.stringify(doc)).not.toContain('收盘档案内容')
    expect(doc).not.toHaveProperty('five')
    const plan = await (await fetch(base + '?kind=plan&date=2024-01-05')).json()
    expect(plan).toHaveProperty('five.rows.0.raw', null)
    expect(plan).toMatchObject({ sections: [expect.objectContaining({ body: '收盘档案内容' })] })
  })
  it('blocks remote callers, malformed dates, arbitrary paths and missing days', async () => {
    expect((await fetch(base, { headers: { 'x-forwarded-for': '192.168.1.12' } })).status).toBe(403)
    expect((await fetch(base, { headers: { Origin: 'http://localhost:9999' } })).status).toBe(403)
    expect((await fetch(base + '?path=..')).status).toBe(400)
    expect((await fetch(base + '?kind=plan&date=2024-02-31')).status).toBe(400)
    expect((await fetch(base + '?kind=plan&date=2024-01-08')).status).toBe(404)
  })
  it('uses Shanghai today without silently falling back to a previous report', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2024-01-08T01:24:59Z'))
    try {
      expect((await fetch(base + '?kind=auction')).status).toBe(409)
      clock.mockReturnValue(Date.parse('2024-01-08T07:30:00Z'))
      const missing = await fetch(base + '?kind=plan')
      expect(missing.status).toBe(404)
      expect(await missing.text()).toContain('接力复盘 2024-01-05')
    } finally {
      clock.mockRestore()
    }
  })
  it('returns a configuration message without exposing filesystem paths', async () => {
    vi.stubEnv('RELAY_HISTORY_ROOT', '')
    try {
      const result = await fetch(base)
      expect(result.status).toBe(503)
      expect(await result.text()).not.toContain(root)
    } finally {
      vi.stubEnv('RELAY_HISTORY_ROOT', root)
    }
  })
  it('serves only local, settled five-number rows, sorted with missing and zero values distinct', async () => {
    const trend = new URL('/api/relay/trend', base)
    const dir = join(root, 'data')
    const file = join(dir, '连板接力_五数_日线数据.csv')
    const header =
      '日期,涨停家数_原①,连板家数_原①,首板家数_原①,炸板家数_原①,最高板,情绪高度,两市成交额_亿元,昨涨停今表现_880863_%,成分上涨_家,成分下跌_家,台账实测等权_%,总晋级率_严②_%,一进二_严②_%,二进三_严②_%,晋级率取法'
    const first = '2024-01-05,0,0,0,0,0,,0,0,0,0,,,,,'
    const second = '2024-01-08,7,3,4,2,6,4,13254,-0.5,2,4,-1.25,25,0,100,e'
    const third = '2024-01-09,8,2,6,5,4,3,11440,1,8,3,,19,30,20,c'
    await mkdir(dir)
    await writeFile(file, ['\ufeff' + header, third, second, first].join('\r\n'))
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2024-01-08T06:59:59Z'))
    try {
      expect((await fetch(trend, { headers: { 'x-forwarded-for': '192.168.1.12' } })).status).toBe(
        403,
      )
      expect((await fetch(trend.href + '?path=..')).status).toBe(400)
      const before = await fetch(trend)
      expect(before.headers.get('cache-control')).toContain('no-store')
      expect(await before.json()).toMatchObject({
        days: [
          {
            date: '2024-01-05',
            up: 0,
            brokenRate: null,
            emotion: null,
            proxyPct: 0,
            equal: null,
            method: null,
          },
        ],
        source: expect.stringMatching(/\.csv · SHA256 [0-9a-f]{64}$/),
      })
      clock.mockReturnValue(Date.parse('2024-01-08T07:00:00Z'))
      expect(await (await fetch(trend)).json()).toMatchObject({
        days: [
          { date: '2024-01-05' },
          {
            date: '2024-01-08',
            up: 7,
            consecutive: 3,
            first: 4,
            broken: 2,
            high: 6,
            emotion: 4,
            turnover: 13254,
            brokenRate: 22.2,
            proxyPct: -0.5,
            equal: -1.25,
            advancers: 2,
            decliners: 4,
            promotion: 25,
            oneToTwo: 0,
            twoToThree: 100,
            method: 'e',
          },
        ],
      })
      for (const invalid of [
        second,
        third.replace('01-09', '02-31'),
        third.replace('11440', 'script'),
        third.replace('8,2,6', '9,2,6'),
      ]) {
        await writeFile(file, [header, second, invalid].join('\n'))
        const result = await fetch(trend)
        expect(result.status).toBe(503)
        expect(await result.text()).not.toContain(root)
      }
    } finally {
      clock.mockRestore()
    }
  })
})

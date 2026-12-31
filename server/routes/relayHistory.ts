import { Router, type Request } from 'express'
import { createHash } from 'node:crypto'
import { readdir, readFile, lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { todayShanghai } from '../lib/time'
import { isTradingDay, shanghaiClockAt } from '../services/tradingCalendar'
import { parseRelayHistory } from '../services/relayHistoryParser'
import { buildRelayFive, readRelayTrend } from '../services/relayFive'

import { loadCurrentPlan } from '../services/auctionPlan'
import { loadAuction, validAuctionDate } from '../services/auctionResearch'

const router = Router()
const loopback = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
function localRequest(req: Request) {
  const origin = req.get('origin')
  const forwarded = req.get('x-forwarded-for')
  const localHost = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i
  return (
    loopback.has(req.socket.remoteAddress ?? '') &&
    localHost.test(req.get('host') ?? '') &&
    (!origin ||
      origin === 'http://' + req.get('host') ||
      origin === 'https://' + req.get('host')) &&
    (!req.get('sec-fetch-site') || req.get('sec-fetch-site') === 'same-origin') &&
    (!forwarded || forwarded.split(',').every((ip) => loopback.has(ip.trim())))
  )
}

function validDate(date: string) {
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(date) &&
    Number.isFinite(Date.parse(date)) &&
    new Date(date).toISOString().slice(0, 10) === date
  )
}

// Only exact daily reports. Reviews, ledgers, backups and arbitrary paths are never candidates.
async function index(root: string) {
  const plans = new Map<string, string>()
  const auctions = new Map<string, string>()
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isFile()) continue
    const match = /^(连板接力复盘|连板接力_对表)_(\d{4})(\d{2})(\d{2})\.md$/.exec(entry.name)
    if (!match) continue
    const date = [match[2], match[3], match[4]].join('-')
    if (validDate(date)) (match[1] === '连板接力复盘' ? plans : auctions).set(date, entry.name)
  }
  return { plans, auctions }
}

router.get('/api/relay/auction-research', async (req, res) => {
  res.set('Cache-Control', 'private, no-store')
  if (!localRequest(req)) return res.status(403).json({ error: '竞价研究仅限本机访问' })
  const date = req.query.date
  try {
    if (
      Object.keys(req.query).some((k) => k !== 'date' && k !== 'source') ||
      (req.query.source !== undefined && req.query.source !== 'replay') ||
      (date !== undefined && (typeof date !== 'string' || !validAuctionDate(date)))
    )
      return res.status(400).json({ error: '请指定有效交易日' })
    const report = await loadAuction(date, req.query.source === 'replay')
    if (!date && !req.query.source) Object.assign(report, await loadCurrentPlan())
    return res.json(report)
  } catch {
    return res.status(503).json({ error: '本地竞价档案读取失败' })
  }
})

router.get(['/api/relay/history', '/api/relay/trend'], (req, res, next) => {
  res.set('Cache-Control', 'private, no-store')
  if (!localRequest(req))
    return res.status(403).json({ error: '历史档案仅允许通过本机同源页面查看' })
  const root = process.env.RELAY_HISTORY_ROOT?.trim()
  if (!root) return res.status(503).json({ error: '未配置本地工作台目录 RELAY_HISTORY_ROOT' })
  res.locals.relayRoot = root
  next()
})

router.get('/api/relay/trend', async (req, res) => {
  if (Object.keys(req.query).length) return res.status(400).json({ error: '趋势查询无需参数' })
  try {
    return res.json(await readRelayTrend(res.locals.relayRoot))
  } catch {
    return res.status(503).json({ error: '五数日线档案不可用，请检查文件、表头、日期和数值。' })
  }
})

router.get('/api/relay/history', async (req, res) => {
  const root: string = res.locals.relayRoot
  const { kind, date: requested } = req.query
  if (
    Object.keys(req.query).some((key) => !['kind', 'date'].includes(key)) ||
    (kind !== undefined && kind !== 'plan' && kind !== 'auction') ||
    (requested !== undefined && (!kind || typeof requested !== 'string' || !validDate(requested)))
  ) {
    return res.status(400).json({ error: '请使用 plan 或 auction 及有效日期 YYYY-MM-DD' })
  }
  try {
    const { plans, auctions } = await index(root)
    const dates = (map: Map<string, string>) => [...map.keys()].sort().reverse()
    if (!kind) return res.json({ plans: dates(plans), auctions: dates(auctions) })
    const now = Date.now()
    const today = todayShanghai(now)
    const date = typeof requested === 'string' ? requested : today
    const entries = kind === 'plan' ? plans : auctions
    const file = entries.get(date)
    const latest = dates(entries).find((d) => d < date)
    const label = kind === 'plan' ? '接力复盘' : '竞价'
    const start = kind === 'plan' ? 15 * 3600 : 9 * 3600 + 25 * 60
    const tooEarly = date > today || (date === today && shanghaiClockAt(now).seconds < start)
    const closed = !requested && !isTradingDay(date)
    if (closed || tooEarly || !file) {
      const why = closed
        ? '日历显示休市'
        : tooEarly
          ? '尚未到达' + label + '查询时点'
          : '没有' + label + '档案'
      const hint = latest ? '可输入「' + label + ' ' + latest + '」查看历史。' : ''
      return res
        .status(tooEarly && !closed ? 409 : 404)
        .json({ error: date + ' ' + why + '。' + hint })
    }
    const path = join(root, file)
    const stat = await lstat(path)
    if (!stat.isFile() || stat.size > 1024 * 1024)
      return res.status(422).json({ error: '历史文件类型或大小异常' })
    const raw = await readFile(path)
    const parsed = parseRelayHistory(raw.toString('utf8'), kind, date)
    const signalDate = parsed.signalDate
    // Auction views must never read close data, even if requested after settlement.
    const five =
      kind === 'plan' && signalDate === date
        ? await buildRelayFive(root, date, raw.toString('utf8')).catch(() => {
            parsed.warnings.push('五数复算不可用，保留原始复盘内容。')
            return undefined
          })
        : undefined
    const planAvailable =
      !!signalDate &&
      validDate(signalDate) &&
      plans.has(signalDate) &&
      (kind === 'plan' || signalDate < date)
    if (signalDate && !planAvailable && kind === 'auction')
      parsed.warnings.push('未找到所引用的预案文件，不自动替换为最近一份。')
    return res.json({
      ...parsed,
      five,
      kind,
      date,
      planAvailable,
      sourceFile: file,
      sourceHash: createHash('sha256').update(raw).digest('hex'),
      mode: 'legacy-replay',
      executionEligible: false,
    })
  } catch {
    return res
      .status(503)
      .json({ error: '历史档案无法读取，请检查本地工作台目录、权限和文档格式。' })
  }
})

export default router

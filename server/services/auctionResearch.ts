import { lstat, readFile, readdir } from 'node:fs/promises'
import { join, isAbsolute } from 'node:path'
import type { AuctionResearch, AuctionStage, Final, FinalRow } from '../../shared/auctionResearch'
import { todayShanghai } from '../lib/time'
import {
  isTradingDay,
  shanghaiClockAt,
  nextConfirmedTradingDate,
  listTradingDates,
} from './tradingCalendar'
import { parseSnapshots, parseRawRanking } from './auctionSnapshots'
import { parseWatchlist } from './auctionWatchlist'
import { AuctionRankingError, parseFinal } from './auctionImport'
import { readCapture } from './relayCapture'
import { cacheDir } from './relayPools'

const phases = ['0915', '0920', '0925'] as const
type Phase = (typeof phases)[number]
type Window = Map<string, { time: string; price: number }>
function stamp(phase: Phase) {
  return phase.slice(0, 2) + ':' + phase.slice(2)
}
type Prior = Awaited<ReturnType<typeof readCapture>>[number]

export function auctionRoot(replay = false) {
  const path = (
    replay ? process.env.AUCTION_REPLAY_ROOT : process.env.AUCTION_RESEARCH_ROOT
  )?.trim()
  return path && isAbsolute(path) ? path : null
}

export function validAuctionDate(d: string) {
  return (
    /^\d{4}-\d\d-\d\d$/.test(d) &&
    Number.isFinite(Date.parse(d)) &&
    new Date(d).toISOString().slice(0, 10) === d &&
    d <= todayShanghai() &&
    isTradingDay(d)
  )
}

async function readJson(path: string) {
  const stat = await lstat(path)
  if (!stat.isFile() || stat.size > 12 * 1024 * 1024) throw Error('文件异常')
  return JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''))
}

function windowData(x: Record<string, unknown>, date: string, phase: Phase, stage: AuctionStage) {
  const start = Date.parse(date + 'T09:' + phase.slice(2) + ':00+08:00')
  if (!x || typeof x.capturedAt !== 'string' || typeof x.requested !== 'number') throw Error()
  const at = Date.parse(x.capturedAt)
  if (
    x.version !== 1 ||
    x.date !== date ||
    x.phase !== phase ||
    x.source !== 'tdxaidata' ||
    (x.mode !== 'live' && x.mode !== 'replay') ||
    typeof x.capturedAt !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(x.capturedAt) ||
    !Number.isFinite(at) ||
    at > Date.now() ||
    at < start ||
    (x.mode === 'live' ? at >= start + 60_000 : at < Date.parse(date + 'T09:25:00+08:00')) ||
    !Number.isSafeInteger(x.requested) ||
    x.requested > 20000 ||
    !Array.isArray(x.rows) ||
    !x.rows.length ||
    x.rows.length > x.requested
  )
    throw Error()
  const prices: Window = new Map()
  for (const r of x.rows) {
    if (
      typeof r.code !== 'string' ||
      !/^(?:[03648]\d{5}|92\d{4})$/.test(r.code) ||
      prices.has(r.code) ||
      typeof r.time !== 'string' ||
      !new RegExp('^' + phase + '(0[0-9]|10)$').test(r.time) ||
      (x.mode === 'live' && start + Number(r.time.slice(4)) * 1000 > at) ||
      ![r.price, r.volume, r.leaveQty].every(Number.isFinite) ||
      r.price <= 0 ||
      r.volume < 0
    )
      throw Error()
    prices.set(r.code, { time: r.time, price: r.price })
  }
  stage.count = prices.size
  stage.requested = x.requested
  stage.status = prices.size < x.requested ? 'partial' : x.mode
  stage.capturedAt = x.capturedAt
  stage.note = (x.mode === 'live' ? '当时采集' : '历史回放') + ' · 首 10 秒虚拟价，未核定量纲及方向'
  return prices
}

function validPool(item: Prior | undefined) {
  const pool = item?.pool
  if (
    !item ||
    !pool?.source ||
    pool.date !== item.day.date ||
    pool.up.length !== item.day.up ||
    pool.broken.length !== item.day.broken ||
    new Set([...pool.up, ...pool.broken].map((s) => s.code)).size !==
      pool.up.length + pool.broken.length
  )
    return null
  return pool
}

function priorContext(
  history: Prior[],
  date: string,
  final: Final,
  summary: string[],
  warnings: string[],
) {
  const byDate = new Map(
    history.filter((item) => item.day.date < date).map((item) => [item.day.date, item]),
  )
  const prev = history.find((item) => item.day.date === date)?.previousDate
  const from = new Date(Date.parse(date) - 31 * 86400000).toISOString().slice(0, 10)
  const last = prev || listTradingDates(from, date).at(-2)
  const prior = last && last < date ? byDate.get(last) : undefined
  const pool = validPool(prior)
  const boards = new Map<string, number>()
  const broken = new Set<string>()
  if (!pool || !prior) {
    warnings.push('缺少对应前一交易日的完整五数名单，未统计连板和炸板。')
    return { boards, broken }
  }
  if (!prev && nextConfirmedTradingDate(prior.day.date) !== date)
    warnings.push('前一交易日按可用日历估算，请核对日期。')
  for (const s of pool.broken) broken.add(s.code)
  for (const s of pool.up) {
    if (Number.isSafeInteger(s.boards) && Number(s.boards) > 0) {
      boards.set(s.code, Number(s.boards))
      continue
    }
    let n = 1,
      p: Prior | undefined = prior
    while (p?.previousDate && p.previousDate < p.day.date) {
      p = byDate.get(p.previousDate)
      const before = validPool(p)
      if (!before) break
      if (!before.up.some((o) => o.code === s.code)) {
        boards.set(s.code, n)
        break
      }
      n++
    }
  }
  const d = prior.day
  const codes = new Set(final.rows.map((r) => r.code))
  const hit = pool.up.filter((s) => codes.has(s.code))
  summary.push(
    d.date +
      ' 涨停 ' +
      d.up +
      ' 家，连板 ' +
      (d.consecutive ?? '—') +
      ' 家，最高 ' +
      (d.high ?? '—') +
      ' 板，炸板率 ' +
      (d.brokenRate == null ? '—' : d.brokenRate + '%') +
      '。',
  )
  summary.push(
    '本次名单含昨日涨停 ' +
      hit.length +
      ' 家（已确认连板 ' +
      hit.filter((s) => (boards.get(s.code) ?? 0) > 1).length +
      ' 家），昨日炸板 ' +
      pool.broken.filter((s) => codes.has(s.code)).length +
      ' 家。',
  )
  const yesterday = new Set(hit.map((s) => s.code))
  for (const [label, group] of [
    ['涨停', yesterday],
    ['炸板', broken],
  ] as const) {
    const matched = final.rows.filter((r) => group.has(r.code))
    if (!matched.length) continue
    summary.push(
      '昨日' +
        label +
        '组在本次名单成交 ' +
        yuan(matched.reduce((n, r) => n + r.amount, 0)) +
        '，金额最高为' +
        matched[0].name +
        '。',
    )
  }
  return { boards, broken }
}

const scopeLabel = { sample: '样本', top100: '前百榜单', market: '分页名单' }
function yuan(a: number) {
  if (a >= 1e8) return (a / 1e8).toFixed(2) + ' 亿元'
  return (a / 10000).toFixed(2) + ' 万元'
}
export function deliveryFile(root: string, date: string) {
  return join(cacheDir(root), 'auction-delivery', date + '.json')
}
export async function loadAuction(date?: string, replay = false): Promise<AuctionResearch> {
  const root = auctionRoot(replay)
  if (date !== undefined && !validAuctionDate(date)) throw Error('无效交易日')
  const dates: string[] = []
  if (root) {
    try {
      for (const e of await readdir(root, { withFileTypes: true }))
        if (e.isDirectory() && validAuctionDate(e.name)) dates.push(e.name)
      dates.sort().reverse()
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    }
  }
  const target = date ?? dates[0] ?? null
  const result: AuctionResearch = {
    dates,
    date: target,
    scope: null,
    total: 0,
    amount: 0,
    verified: 0,
    summary: [],
    warnings: [],
    preview: '',
    rows: [],
    delivery: 'disabled',
    stages: [],
  }
  if (!root || !target || !dates.includes(target)) {
    result.warnings.push(
      root
        ? '尚无竞价文件'
        : replay
          ? '未配置本机 AUCTION_REPLAY_ROOT'
          : '未配置本机 AUCTION_RESEARCH_ROOT',
    )
    return result
  }
  if (replay) result.warnings.push('验证目录，只读回放，不参与推送。')
  else if (target !== todayShanghai()) result.warnings.push('历史回放，仅供研究。')
  const prices: Partial<Record<Phase, Window>> = {}
  let final: Final | undefined
  for (const phase of phases) {
    const stage: AuctionStage = {
      phase,
      status: 'missing',
      count: 0,
      requested: 0,
      capturedAt: null,
      note: '',
    }
    result.stages.push(stage)
    try {
      const x = await readJson(join(root, target, phase + '.json'))
      if (phase !== '0925') {
        prices[phase] = windowData(x, target, phase, stage)
        continue
      }
      final = parseFinal(x, target)
      Object.assign(stage, {
        status: 'imported',
        count: final.total,
        requested: final.total,
        capturedAt: final.capturedAt,
        note: '开盘金额 · 指定交易日',
      })
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue
      stage.status = 'invalid'
      stage.note =
        e instanceof AuctionRankingError ? e.message : '文件、日期、时间、分页或数值未通过校验'
      result.warnings.push(stamp(phase) + ' 校验失败，已隔离。')
    }
  }
  if (replay && result.stages[2].status === 'missing') {
    const rawRoot = process.env.AUCTION_CHECK_ROOT?.trim()
    if (rawRoot && isAbsolute(rawRoot)) {
      try {
        const folder = join(rawRoot, target)
        if (!(await lstat(folder)).isDirectory()) throw Error()
        const path = join(folder, '0925-top100-raw.json')
        const file = await lstat(path)
        final = parseRawRanking(await readJson(path), target, file.mtime.toISOString())
        Object.assign(result.stages[2], {
          status: 'imported',
          count: 100,
          requested: 100,
          note: '原始榜单 · 文件时间不代表行情时间',
        })
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
          result.stages[2].status = 'invalid'
          result.stages[2].note = '原始百强榜未通过校验'
          result.warnings.push('百强榜查询口径、时间、排序或价量异常，已隔离。')
        }
      }
    }
  }
  // Enrich the page after building the phone preview, even when the ranking failed.
  async function withWatchlist(folder: string, day: string) {
    try {
      result.watchlist = parseWatchlist(
        await readJson(join(folder, day, 'quotes-0925.json')),
        day,
        final,
      )
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT')
        result.warnings.push('观察池文件校验失败，已隔离。')
    }
    return result
  }
  if (replay) {
    try {
      const samples = parseSnapshots(
        await readJson(join(root, target, 'quotes-audit.json')),
        target,
        final,
      )
      result.samples = samples
      // Both interfaces use the same provider. A different quote second cannot prove a price error.
      for (const phase of ['0915', '0920'] as const) {
        const sdk = prices[phase]
        let matched = 0,
          shifted = 0,
          missing = 0,
          timely = 0
        const conflicts: string[] = []
        for (const sample of samples) {
          const quote = phase === '0915' ? sample.early : sample.locked
          if (quote.offset <= 10) timely++
          const point = sdk?.get(sample.code)
          if (!point) missing++
          else if (point.time !== quote.time.replaceAll(':', '')) shifted++
          else if (point.price === quote.price) matched++
          else conflicts.push(sample.code)
        }
        const tag = stamp(phase)
        result.summary.push(
          tag +
            ' MCP 首 10 秒覆盖 ' +
            timely +
            '/' +
            samples.length +
            ' 家。' +
            (sdk
              ? '与 TdxAiData 同秒同价 ' +
                matched +
                ' 家，同秒异价 ' +
                conflicts.length +
                ' 家，错时 ' +
                shifted +
                ' 家，未覆盖 ' +
                missing +
                ' 家。'
              : '缺少可对照的 TdxAiData 快照。'),
        )
        if (conflicts.length)
          result.warnings.push(tag + ' 通达信两接口同秒虚拟价不一致：' + conflicts.join('、'))
      }
      const early = samples.flatMap((s) => [s.early, s.locked])
      const exact = samples.filter((s) => !s.final.delta).length
      const hasRanking = final && final.scope !== 'sample'
      const covered = samples.filter((s) => s.rank !== null)
      const different = covered.filter((s) => s.rankAmount !== s.final.amount)
      result.summary.push(
        '三阶段样本 ' + samples.length + ' 家，终值价量精确闭合 ' + exact + ' 家。',
      )
      if (hasRanking)
        result.summary.push(
          '榜单覆盖 ' +
            covered.length +
            '/' +
            samples.length +
            ' 家，金额一致 ' +
            (covered.length - different.length) +
            ' 家。未覆盖不计为差异。',
        )
      if (different.length)
        result.warnings.push('榜单与快照金额不同：' + different.map((s) => s.code).join('、'))
      if (early.some((r) => r.offset > 10))
        result.warnings.push('超过首 10 秒的快照只供回放，不作为首笔或锁单时点排名依据。')
      if (early.some((r) => r.delta) || exact !== samples.length)
        result.warnings.push('金额差可用单精度运算复现，仍待核实。')
      for (const s of result.stages) {
        if (s.status !== 'missing') continue
        const readings = samples.map((x) =>
          s.phase === '0915' ? x.early : s.phase === '0920' ? x.locked : x.final,
        )
        const seconds = readings.map((r) => r.offset)
        s.status = 'replay'
        s.count = s.requested = samples.length
        s.note = '实采快照 · 偏移 +' + Math.min(...seconds) + ' 至 +' + Math.max(...seconds) + ' 秒'
      }
      if (!final) {
        result.preview = [
          target + ' · 三阶段快照回放（仅预览）',
          ...result.summary,
          ...samples
            .slice(0, 5)
            .map(
              (s) =>
                s.name +
                ' ' +
                s.early.price +
                ' → ' +
                s.locked.price +
                ' → ' +
                s.final.price +
                ' 元，开盘金额 ' +
                yuan(s.final.amount) +
                (s.final.delta ? '（待核）' : ''),
            ),
          ...result.warnings,
          '来源：通达信 tdx_quotes',
        ].join('\n')
        return withWatchlist(root, target)
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT')
        result.warnings.push('三阶段快照校验失败，已隔离。')
    }
  }
  if (!final) {
    for (const phase of ['0915', '0920'] as const) {
      const window = prices[phase]
      if (window?.size)
        result.summary.push(
          stamp(phase) +
            ' 虚拟价（元） · 按文件顺序展示前 5 家 · ' +
            Array.from(window)
              .slice(0, 5)
              .map(([code, { price }]) => code + ' ' + price.toFixed(2))
              .join('，'),
        )
    }
    result.warnings.push('缺少有效终值，不生成成交榜或推送。')
    return withWatchlist(root, target)
  }
  if (
    result.stages[2].capturedAt &&
    Date.parse(final.capturedAt) >= Date.parse(target + 'T09:30:00+08:00')
  )
    result.warnings.push('榜单在开盘后采集，仅供复盘，不能证明 09:27 已可用。')
  result.total = final.total
  result.scope = final.scope
  result.verified = final.rows.filter((r) => r.open !== null && r.hands !== null).length
  result.amount = final.rows.reduce((s, r) => s + Math.round(r.amount * 100), 0) / 100
  if (!result.verified) result.warnings.push('榜单仅提供开盘金额，缺少价格及数量，无法核对价量。')
  else if (result.verified < result.total) result.warnings.push('部分记录仅有金额，未核对价量。')
  const historyRoot = process.env.RELAY_HISTORY_ROOT?.trim()
  let context = { boards: new Map<string, number>(), broken: new Set<string>() }
  try {
    context = priorContext(
      historyRoot ? await readCapture(historyRoot) : [],
      target,
      final,
      result.summary,
      result.warnings,
    )
  } catch {
    result.warnings.push('五数缓存异常，已跳过关联。')
  }
  result.rows = final.rows.slice(0, 100).map((r: FinalRow, i) => ({
    ...r,
    rank: i + 1,
    boards: context.boards.get(r.code) ?? null,
    previousBroken: context.broken.has(r.code),
    price0915: prices['0915']?.get(r.code)?.price ?? null,
    price0920: prices['0920']?.get(r.code)?.price ?? null,
  }))
  const pair = result.rows.filter((r) => r.price0915 !== null && r.price0920 !== null)
  if (pair.length)
    result.summary.push(
      '展示榜中两时点均有虚拟价 ' +
        pair.length +
        ' 家，09:20 较 09:15 走高 ' +
        pair.filter((r) => Number(r.price0920) > Number(r.price0915)).length +
        ' 家。',
    )
  for (const s of result.stages.slice(0, 2)) {
    if (s.status === 'partial' || s.status === 'replay')
      result.warnings.push(
        stamp(s.phase) + ' ' + s.note.split(' · ')[0] + ' ' + s.count + '/' + s.requested + ' 家。',
      )
  }
  const missing = result.stages.filter((s) => s.status === 'missing').map((s) => stamp(s.phase))
  const lines = [
    target + ' 09:25 竞价研究 · ' + scopeLabel[final.scope] + ' ' + final.total + ' 只',
    '开盘金额合计 ' +
      yuan(result.amount) +
      (result.verified ? '，价量核对 ' + result.verified + '/' + result.total : '，仅金额'),
    ...result.rows
      .slice(0, 5)
      .map((r) => r.rank + '. ' + r.name + ' ' + r.code + '　' + yuan(r.amount)),
    ...result.summary,
    ...result.warnings,
    ...(missing.length ? [missing.join('、') + ' 未采集。'] : []),
    pair.length ? '来源：通达信 MCP 及 TdxAiData · 仅供复盘' : '来源：通达信 MCP · 仅供复盘',
  ]
  result.preview = lines.join('\n')
  if (replay) return withWatchlist(root, target)
  if (
    process.env.AUCTION_RESEARCH_PUSH_ENABLED === 'true' &&
    process.env.SERVERCHAN_SEND_KEY?.trim() &&
    target === todayShanghai() &&
    final.scope !== 'sample' &&
    (final.scope !== 'top100' || final.total === 100) &&
    result.amount > 0 &&
    shanghaiClockAt().seconds < 34200
  )
    result.delivery = 'pending'
  try {
    const sent = await readJson(deliveryFile(root, target))
    result.delivery = ['sent', 'failed'].includes(sent.status) ? sent.status : 'unknown'
    if (typeof sent.preview === 'string' && sent.preview !== result.preview) {
      result.warnings.push('当前数据已更新，手机预览保留首次提交内容。')
      result.preview = sent.preview
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') result.delivery = 'unknown'
  }
  return withWatchlist(root, target)
}

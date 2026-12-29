// 东财研报主动拉取。飞书群 PDF 同步继续保留，两源都落到 docs/research/，
// 下游按文件名指纹分析，不改研报流水线。
//
// 清单：reportapi.eastmoney.com/report/list（qType=0 个股研报，零签名，要 Referer）。
// PDF：pdf.dfcfw.com/pdf/H3_{infoCode}_1.pdf。
// 落盘沿用飞书同步：点前缀 .part → 校验 %PDF- → 设 mtime 为发布日上海零点 → rename。
// 去重按最终文件名，已存在则跳过，不另存 -2 副本。
//
// 默认同日全市场个股研报（code=*）。EM_REPORT_CODES 给出 6 位代码时只拉这些关注股。
// 同花顺一致预期和问财不在这里。

import { existsSync, mkdirSync, renameSync, unlinkSync, utimesSync, writeFileSync } from 'fs'
import { join } from 'path'
import { EM_HEADERS } from '../lib/emHeaders'
import { emFetch, type EmFetchInit } from '../lib/emFetch'
import { todayShanghai } from '../lib/time'
import { ANALYSES_DIR, RESEARCH_DIR } from './researchFiles'

const REPORT_API = 'https://reportapi.eastmoney.com/report/list'
const PDF_PREFIX = 'https://pdf.dfcfw.com/pdf/H3_'
const REPORT_HEADERS = {
  'User-Agent': EM_HEADERS['User-Agent'],
  Referer: 'https://data.eastmoney.com/',
}
const MIN_PDF_BYTES = 1024
const DEFAULT_MAX_PAGES = 3
const DEFAULT_MAX_DOWNLOADS = 20
const PAGE_SIZE = 50

export interface EastmoneyReport {
  infoCode: string
  title: string
  orgSName: string
  publishDate: string
  stockCode: string
  stockName: string
}

export interface ReportListPage {
  reports: EastmoneyReport[]
  totalPages: number
}

type ReportFetcher = (url: string, init?: EmFetchInit) => Promise<Response>

export function reportPdfUrl(infoCode: string): string {
  return `${PDF_PREFIX}${encodeURIComponent(infoCode)}_1.pdf`
}

export function reportListUrl(input: { begin: string; end: string; page: number; code?: string; pageSize?: number }): string {
  const code = input.code && input.code !== '*' ? input.code : '*'
  const params = new URLSearchParams({
    industryCode: '*',
    pageSize: String(input.pageSize ?? PAGE_SIZE),
    industry: '*',
    rating: '*',
    ratingChange: '*',
    beginTime: input.begin,
    endTime: input.end,
    pageNo: String(input.page),
    fields: '',
    qType: '0',
    orgCode: '',
    code,
    rcode: '',
    p: String(input.page),
    pageNum: String(input.page),
    pageNumber: String(input.page),
  })
  return `${REPORT_API}?${params.toString()}`
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

export function parseReportListPayload(payload: unknown): ReportListPage {
  const rec = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {}
  const data = Array.isArray(rec.data) ? rec.data : []
  const reports: EastmoneyReport[] = []
  for (const row of data) {
    if (!row || typeof row !== 'object') continue
    const item = row as Record<string, unknown>
    const infoCode = asText(item.infoCode)
    if (!infoCode) continue
    const published = asText(item.publishDate).slice(0, 10)
    reports.push({
      infoCode,
      title: asText(item.title),
      orgSName: asText(item.orgSName),
      publishDate: /^\d{4}-\d{2}-\d{2}$/.test(published) ? published : '',
      stockCode: asText(item.stockCode),
      stockName: asText(item.stockName),
    })
  }
  const totalPages = Math.max(1, Number(rec.TotalPage) || 1)
  return { reports, totalPages }
}

function sanitizeSegment(raw: string, max: number): string {
  const name = raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\\/<>:"|?*\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[. ]+/, '')
    .replace(/[. ]+$/, '')
  return name.slice(0, max).trim()
}

/** `{发布日}_{机构}_{标题}.pdf`。同名文件视为同一篇，调用方据此跳过。 */
export function buildReportFileName(report: Pick<EastmoneyReport, 'publishDate' | 'orgSName' | 'title' | 'infoCode'>): string {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(report.publishDate) ? report.publishDate : 'undated'
  const org = sanitizeSegment(report.orgSName, 40) || '未知机构'
  const title = sanitizeSegment(report.title, 80) || sanitizeSegment(report.infoCode, 40) || 'report'
  return `${date}_${org}_${title}.pdf`
}

export function publishDayMs(publishDate: string): number {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(publishDate) ? publishDate : todayShanghai()
  return Date.parse(`${date}T00:00:00+08:00`)
}

function readCodes(raw: string | undefined): string[] {
  if (!raw) return []
  const out: string[] = []
  for (const part of raw.split(/[,，\s]+/)) {
    const code = part.trim()
    if (/^\d{6}$/.test(code) && !out.includes(code)) out.push(code)
  }
  return out
}

export interface ReportPullOptions {
  /** 发布日窗口，缺省为上海今日。 */
  begin?: string
  end?: string
  /** 空数组表示全市场 code=*。 */
  codes?: string[]
  dir?: string
  maxPages?: number
  maxDownloads?: number
  fetchImpl?: ReportFetcher
}

export interface ReportPullResult {
  begin: string
  end: string
  listed: number
  downloaded: number
  skipped: number
  failed: number
  files: string[]
  errors: string[]
}

async function listOneCode(
  fetchImpl: ReportFetcher,
  input: { begin: string; end: string; code?: string; maxPages: number },
): Promise<EastmoneyReport[]> {
  const out: EastmoneyReport[] = []
  let totalPages = 1
  for (let page = 1; page <= totalPages && page <= input.maxPages; page++) {
    const res = await fetchImpl(reportListUrl({ begin: input.begin, end: input.end, page, code: input.code }), {
      headers: REPORT_HEADERS,
      timeoutMs: 20_000,
    })
    if (!res.ok) throw new Error(`研报清单 HTTP ${res.status}`)
    const pageData = parseReportListPayload(await res.json())
    totalPages = pageData.totalPages
    out.push(...pageData.reports)
    if (!pageData.reports.length) break
  }
  return out
}

function isPdf(buf: Buffer): boolean {
  return buf.length >= MIN_PDF_BYTES && buf.subarray(0, 5).toString('latin1') === '%PDF-'
}

/**
 * 拉清单并下载尚未落盘的 PDF。单个文件失败不影响其余文件。
 * 目录缺省为研报流水线扫描的 RESEARCH_DIR。
 */
export async function pullEastmoneyReports(options: ReportPullOptions = {}): Promise<ReportPullResult> {
  const begin = options.begin ?? todayShanghai()
  const end = options.end ?? begin
  const dir = options.dir ?? RESEARCH_DIR
  const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES
  const maxDownloads = options.maxDownloads ?? DEFAULT_MAX_DOWNLOADS
  const fetchImpl = options.fetchImpl ?? emFetch
  const codes = options.codes ?? []
  const targets = codes.length ? codes : [undefined]
  const seen = new Set<string>()
  const listed: EastmoneyReport[] = []
  for (const code of targets) {
    const rows = await listOneCode(fetchImpl, { begin, end, code, maxPages })
    for (const row of rows) {
      if (row.publishDate && (row.publishDate < begin || row.publishDate > end)) continue
      if (seen.has(row.infoCode)) continue
      seen.add(row.infoCode)
      listed.push(row)
    }
  }
  mkdirSync(dir, { recursive: true })
  const result: ReportPullResult = {
    begin,
    end,
    listed: listed.length,
    downloaded: 0,
    skipped: 0,
    failed: 0,
    files: [],
    errors: [],
  }
  for (const report of listed) {
    if (result.downloaded >= maxDownloads) break
    const fileName = buildReportFileName(report)
    const finalPath = join(dir, fileName)
    if (existsSync(finalPath)) {
      result.skipped += 1
      continue
    }
    const tmpPath = join(dir, `.em-report-${report.infoCode.replace(/[^\w-]/g, '')}.part`)
    try {
      const res = await fetchImpl(reportPdfUrl(report.infoCode), { headers: REPORT_HEADERS, timeoutMs: 60_000 })
      if (!res.ok) throw new Error(`PDF HTTP ${res.status}`)
      const buf = Buffer.from(await res.arrayBuffer())
      if (!isPdf(buf)) throw new Error('内容不是 PDF')
      if (existsSync(finalPath)) {
        result.skipped += 1
        continue
      }
      writeFileSync(tmpPath, buf)
      const stamp = new Date(publishDayMs(report.publishDate))
      utimesSync(tmpPath, stamp, stamp)
      renameSync(tmpPath, finalPath)
      result.downloaded += 1
      result.files.push(fileName)
    } catch (err) {
      result.failed += 1
      result.errors.push(`${report.infoCode}: ${err instanceof Error ? err.message : String(err)}`)
      try {
        if (existsSync(tmpPath)) unlinkSync(tmpPath)
      } catch {
        // 半截临时文件留在点前缀下，扫描会跳过
      }
    }
  }
  return result
}

// ---------- 惰性触发，对齐飞书同步 ----------

const SYNC_COOLDOWN_MS = 5 * 60_000
const FAIL_RETRY_MS = 30 * 60_000
let syncing = false
let cooldownUntil = 0
let lastSyncAt: string | null = null
let lastError: string | null = null

export interface ReportPullStatus {
  configured: boolean
  syncing: boolean
  lastSyncAt: string | null
  lastError: string | null
}

export function getReportPullStatus(): ReportPullStatus {
  return { configured: true, syncing, lastSyncAt, lastError }
}

export function resetReportPullCooldown(): void {
  cooldownUntil = 0
}

/** 研报面板打开时顺手拉当日东财研报。冷却和失败限流与飞书同步同级，不阻塞 GET。 */
export async function kickReportPull(onUpdate?: () => void): Promise<void> {
  if (syncing || Date.now() < cooldownUntil) return
  syncing = true
  cooldownUntil = Date.now() + SYNC_COOLDOWN_MS
  try {
    const codes = readCodes(process.env.EM_REPORT_CODES)
    const result = await pullEastmoneyReports({ codes, dir: RESEARCH_DIR })
    lastSyncAt = new Date().toISOString()
    lastError = result.errors.length ? result.errors[result.errors.length - 1] : null
    if (result.downloaded > 0) onUpdate?.()
    if (result.failed > 0 && result.downloaded === 0 && result.skipped === 0 && result.listed > 0) {
      throw new Error(lastError ?? '研报 PDF 下载失败')
    }
    try {
      mkdirSync(ANALYSES_DIR, { recursive: true })
      writeFileSync(
        join(ANALYSES_DIR, 'report-pull.json'),
        JSON.stringify({ lastSyncAt, lastError, listed: result.listed, downloaded: result.downloaded, skipped: result.skipped }, null, 2),
      )
    } catch (err) {
      console.warn('[ReportPull] 状态写盘失败(非致命):', err instanceof Error ? err.message : err)
    }
  } catch (err) {
    cooldownUntil = Date.now() + FAIL_RETRY_MS
    lastError = err instanceof Error ? err.message : String(err)
    console.warn('[ReportPull] 拉取失败(30 分钟后重试):', lastError)
  } finally {
    syncing = false
    onUpdate?.()
  }
}

import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildReportFileName, parseReportListPayload, pullEastmoneyReports, reportListUrl, reportPdfUrl } from './reportPull'

describe('report list helpers', () => {
  it('parses the reportapi page and builds a stable pdf name', () => {
    const page = parseReportListPayload({
      TotalPage: 7,
      data: [
        {
          title: '点评报告：主业稳健',
          orgSName: '华龙证券',
          publishDate: '2026-12-09 00:00:00.000',
          infoCode: 'AP202612091832533806',
          stockCode: '603345',
          stockName: '安井食品',
        },
        { title: '缺编码', orgSName: '某券商' },
      ],
    })
    expect(page.totalPages).toBe(7)
    expect(page.reports).toHaveLength(1)
    expect(buildReportFileName(page.reports[0])).toBe('2026-12-09_华龙证券_点评报告：主业稳健.pdf')
    expect(buildReportFileName({ ...page.reports[0], title: 'a/b:c', orgSName: ' 机构 ' })).toBe('2026-12-09_机构_a b c.pdf')
    expect(reportPdfUrl('AP1')).toBe('https://pdf.dfcfw.com/pdf/H3_AP1_1.pdf')
    expect(reportListUrl({ begin: '2026-12-09', end: '2026-12-09', page: 1, code: '603345' })).toContain('code=603345')
    expect(reportListUrl({ begin: '2026-12-09', end: '2026-12-09', page: 1 })).toContain('qType=0')
  })
})

describe('pullEastmoneyReports', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
    dirs.length = 0
  })

  function tempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'wax-report-'))
    dirs.push(dir)
    return dir
  }

  it('saves a pdf once and skips the same filename', async () => {
    const dir = tempDir()
    let pdfCalls = 0
    const fetchImpl = async (url: string) => {
      if (url.includes('/report/list')) {
        return Response.json({
          TotalPage: 1,
          data: [
            {
              title: '主业稳健',
              orgSName: '华龙证券',
              publishDate: '2026-12-09 00:00:00.000',
              infoCode: 'AP1',
              stockCode: '603345',
              stockName: '安井食品',
            },
          ],
        })
      }
      pdfCalls += 1
      return new Response(Buffer.from(`%PDF-${'a'.repeat(1100)}`))
    }
    const first = await pullEastmoneyReports({ begin: '2026-12-09', end: '2026-12-09', dir, fetchImpl })
    expect(first.downloaded).toBe(1)
    expect(first.files).toEqual(['2026-12-09_华龙证券_主业稳健.pdf'])
    expect(readFileSync(join(dir, first.files[0])).subarray(0, 5).toString()).toBe('%PDF-')
    const second = await pullEastmoneyReports({ begin: '2026-12-09', end: '2026-12-09', dir, fetchImpl })
    expect(second.downloaded).toBe(0)
    expect(second.skipped).toBe(1)
    expect(pdfCalls).toBe(1)
  })

  it('rejects a body that is not a pdf and still lists the report', async () => {
    const dir = tempDir()
    const fetchImpl = async (url: string) => {
      if (url.includes('/report/list')) {
        return Response.json({
          TotalPage: 1,
          data: [{ title: '坏文件', orgSName: '机构', publishDate: '2026-12-09', infoCode: 'APBAD', stockCode: '600000', stockName: '浦发银行' }],
        })
      }
      return new Response('<html>not a pdf</html>')
    }
    const result = await pullEastmoneyReports({ begin: '2026-12-09', end: '2026-12-09', dir, fetchImpl })
    expect(result.listed).toBe(1)
    expect(result.downloaded).toBe(0)
    expect(result.failed).toBe(1)
    expect(result.errors[0]).toContain('不是 PDF')
  })
})

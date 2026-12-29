// 东财研报主动拉取实抓：清单 + 一篇 PDF + 同名再跑应跳过。
//   npm --prefix server run probe:report-pull
//   DATE=2026-12-09 npm --prefix server run probe:report-pull
import { mkdtempSync, readFileSync, rmSync, statSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { pullEastmoneyReports } from '../services/reportPull'

async function main() {
  const date = process.env.DATE || '2026-12-09'
  const dir = mkdtempSync(join(tmpdir(), 'wax-report-probe-'))
  console.log(`研报探针 · ${date} → ${dir}`)
  try {
    const first = await pullEastmoneyReports({ begin: date, end: date, dir, maxPages: 1, maxDownloads: 1 })
    console.log(`清单 ${first.listed} 篇，下载 ${first.downloaded}，跳过 ${first.skipped}，失败 ${first.failed}`)
    if (first.errors.length) console.log('错误:', first.errors.join(' | '))
    if (first.downloaded !== 1 || !first.files[0]) {
      console.log('❌ 没有下载到 PDF')
      process.exit(1)
    }
    const file = join(dir, first.files[0])
    const buf = readFileSync(file)
    const magic = buf.subarray(0, 5).toString('latin1')
    console.log(`文件 ${first.files[0]} ${buf.length} 字节 magic ${magic}`)
    if (magic !== '%PDF-' || buf.length < 1024) {
      console.log('❌ 落盘内容不是 PDF')
      process.exit(1)
    }
    const before = statSync(file)
    const second = await pullEastmoneyReports({ begin: date, end: date, dir, maxPages: 1, maxDownloads: 1 })
    const after = statSync(file)
    console.log(`再跑：下载 ${second.downloaded}，跳过 ${second.skipped}（单轮上限 1，已存在的文件应被跳过）`)
    const sameFile = before.size === after.size && before.mtimeMs === after.mtimeMs
    const pass = second.skipped >= 1 && sameFile
    console.log(pass ? '✅ 清单、PDF、按文件名跳过都通过' : '❌ 已落盘的文件被重下或没有跳过')
    process.exit(pass ? 0 : 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error('探针异常:', err instanceof Error ? err.message : err)
  process.exit(1)
})

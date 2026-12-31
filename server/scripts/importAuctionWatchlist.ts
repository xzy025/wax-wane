import { lstat, readFile } from 'node:fs/promises'
import { validAuctionDate } from '../services/auctionResearch'
import { parseWatchlist } from '../services/auctionWatchlist'
import { publishAuctionFile } from './auctionFile'

async function main() {
  const [date, path, output, ...rest] = process.argv.slice(2)
  if (!validAuctionDate(date) || !path || rest.length) throw Error()
  const stat = await lstat(path)
  if (!stat.isFile() || stat.size > 1024 * 1024) throw Error()
  const doc: unknown = JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''))
  const { capturedAt, rows } = parseWatchlist(doc, date)
  if (output) await publishAuctionFile(output, date, 'quotes-0925.json', doc)
  console.log(
    JSON.stringify({
      date,
      capturedAt,
      requested: rows.length,
      available: rows.filter((r) => r.amount !== null).length,
      wrongDate: rows.filter((r) => r.status === 'wrongDate').length,
      published: !!output,
    }),
  )
}
main().catch((e) => {
  console.error(
    e?.code === 'EEXIST'
      ? '观察池已存在，禁止覆盖'
      : '观察池导入失败，请检查交易日、09:25 至 09:30 采集窗口、来源、代码和文件路径',
  )
  process.exitCode = 1
})

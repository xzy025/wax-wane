import { readFile, lstat } from 'node:fs/promises'
import { publishAuctionFile } from './auctionFile'
import { AuctionRankingError } from '../services/auctionImport'
import { normalizeAuctionPages } from '../services/auctionPages'
import { validAuctionDate } from '../services/auctionResearch'

async function main() {
  const [date, path, output, ...rest] = process.argv.slice(2)
  if (!validAuctionDate(date) || !path || rest.length) throw Error()
  const stat = await lstat(path)
  if (!stat.isFile() || stat.size > 64 * 1024 * 1024) throw Error()
  const { doc, result } = normalizeAuctionPages(
    JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, '')),
    date,
  )
  if (output) await publishAuctionFile(output, date, '0925.json', doc)
  console.log(
    JSON.stringify({
      date,
      scope: doc.scope,
      count: result.total,
      pages: doc.pages.length,
      top5: result.rows.slice(0, 5).map((r) => [r.code, r.amount]),
      published: !!output,
    }),
  )
}
main().catch((e) => {
  console.error(
    e instanceof AuctionRankingError
      ? `导入失败 [${e.code}] ${e.message}`
      : e?.code === 'EEXIST'
        ? '终值已存在，禁止覆盖'
        : '导入失败，请检查交易日、原始分页、字段及目录权限',
  )
  process.exitCode = 1
})

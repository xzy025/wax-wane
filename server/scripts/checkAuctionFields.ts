import { readFileSync, statSync } from 'node:fs'
import { compareAuctionFields } from '../services/auctionComparison'
function read(path: string) {
  if (statSync(path).size > 8 * 1024 * 1024) throw Error()
  return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))
}
try {
  const [date, reference, fields] = process.argv.slice(2)
  const result = compareAuctionFields(date, read(reference), read(fields))
  console.log(JSON.stringify(result, null, 2))
  if (!result.consistent) process.exitCode = 1
  else if (result.verified !== result.count) process.exitCode = 3
} catch {
  console.error('无法校验。请检查日期、TOP100 基准及原始 {meta,data} 文件。')
  process.exitCode = 2
}

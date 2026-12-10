import { config } from 'dotenv'
import { fileURLToPath } from 'node:url'
import { backfillSeatRankings, seatRankingDates } from '../services/seatRankings'

config({ path: fileURLToPath(new URL('../.env', import.meta.url)), quiet: true })

const [first, last] = process.argv.slice(2)
const dates = await seatRankingDates(last)
const selected = first ? dates.filter((date) => date >= first) : dates.slice(0, 20)
if (!selected.length) throw new Error('指定范围没有已结算的交易日')
const results = await backfillSeatRankings(selected)
console.table(results)
console.log(`已覆盖 ${results.filter((day) => day.covered).length}/${selected.length} 个交易日`)
if (results.some((day) => !day.covered)) process.exitCode = 1

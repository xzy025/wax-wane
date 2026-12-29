// 龙虎榜交易所备胎实抓。深交所、上交所各要看到至少一条可解析记录。
//   npm --prefix server run probe:lhb-exchange
//   DATE=2026-12-09 npm --prefix server run probe:lhb-exchange
import { loadExchangeLhb } from '../services/exchangeLhb'

async function main() {
  const date = process.env.DATE || '2026-12-09'
  console.log(`交易所龙虎榜探针 · ${date}`)
  const day = await loadExchangeLhb(date)
  const szse = day.rows.filter((row) => row.code.startsWith('0') || row.code.startsWith('3'))
  const sse = day.rows.filter((row) => row.code.startsWith('6'))
  console.log(`深交所列表 ${day.szseListed} 行，解析出席位的深市 ${szse.length} 只`)
  console.log(`上交所席位块 ${day.sseListed}，解析出沪市 ${sse.length} 只，原文 ${day.sseRaw.length} 字`)
  console.log(`tlsVerified=${day.tlsVerified}`)
  if (day.warnings.length) console.log('警告:', day.warnings.join(' | '))
  const sampleSz = szse[0]
  const sampleSh = sse[0]
  if (sampleSz) console.log(`深市样例 ${sampleSz.code} ${sampleSz.name} 净额 ${sampleSz.netAmt} 原因 ${sampleSz.reason}`)
  if (sampleSh) console.log(`沪市样例 ${sampleSh.code} ${sampleSh.name} 净额 ${sampleSh.netAmt} 原因 ${sampleSh.reason.slice(0, 40)}`)
  const pass = szse.length > 0 && sse.length > 0 && day.sseRaw.length > 0
  console.log(pass ? '✅ 深交所、上交所都拿到了' : '❌ 有一边没有解析出证券')
  process.exit(pass ? 0 : 1)
}

main().catch((err) => {
  console.error('探针异常:', err instanceof Error ? err.message : err)
  process.exit(1)
})

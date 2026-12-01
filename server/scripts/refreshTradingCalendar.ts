import { refreshOfficialTradingCalendar } from '../services/exchangeCalendar'

const calendar = await refreshOfficialTradingCalendar({ force: true })
if (!calendar) {
  console.error('官方交易日历刷新失败，已保留上一份缓存（如果有）')
  process.exit(1)
}
console.log(JSON.stringify({
  source: calendar.source,
  fetchedAt: calendar.fetchedAt,
  coverageFrom: calendar.coverageFrom,
  coverageTo: calendar.coverageTo,
  tradingDays: calendar.tradingDates.length,
  disagreements: calendar.disagreements,
}, null, 2))

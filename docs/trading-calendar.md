# 交易日历

交易日判断的主源是交易所公布的日历，不再是手写假日表。

## 主源

深交所按月公布每一天是否开市：

`https://www.szse.cn/api/report/exchange/onepersistenthour/monthList?month=YYYY-MM`

`jyrq` 是日期，`jybz=1` 是交易日，`jybz=0` 是休市（含周末）。刷新时取上海时区「去年同月」起的 27 个月，覆盖大约一年历史和一年以后。

同一次刷新也会请求上交所查询接口：

`https://query.sse.com.cn/commonQuery.do?isPagination=false&sqlId=COMMON_SSE_XXPL_JYJS_JYRL_L`

请求带 `Referer: https://www.sse.com.cn/disclosure/dealinstruc/calendar/`。截至 2026-12-01，这个 `sqlId` 的 `result` 仍为空，所以日度开休市标志实际采用深交所。接口一旦返回带日期的记录，会并进同一份日历：两边都明确表态且互相矛盾的日期按休市处理，并写进缓存的 `disagreements`。

沪深 A 股休市安排由证监会统一通知，两所公告一致。深交所这份月历就是可机器读取的官方日历。

## 缓存

成功的日历写入 `server/data/trading-calendar/official.json`（`server/data/` 已在 `.gitignore` 中，不会进仓库）。进程内再留一份内存副本。12 小时内、且覆盖范围至少延伸到未来 60 天时，后续请求直接读缓存，不会逐请求打交易所。

单月请求失败会重试 3 次。仍然失败时，若上一份缓存里已经有这个月，就沿用上一份，避免一次断线把春节这类工作日休市挖成空洞。交易所还没公布的未来月份会返回空列表，这不算失败。

读取顺序：

1. 内存或磁盘上的官方缓存
2. 仅当官方缓存不存在时，才看 `TRADING_CALENDAR_FILE` / `A_SHARE_TRADING_CALENDAR_FILE`
3. 再没有时，按周一到周五，并减去 `A_SHARE_HOLIDAYS` / `TRADING_HOLIDAYS`

手写假日文件只是交易所不可达、且还没有缓存时的应急回退。

## 如何刷新

- 服务启动时在后台刷新一次。缓存仍新鲜则不会访问交易所。
- 手动强制刷新：在仓库根目录执行 `npm run calendar:refresh --prefix server`。
- 缓存路径可用 `TRADING_CALENDAR_CACHE_FILE` 改到别的文件，测试用这个变量隔离默认缓存。

刷新不完整（当月没有数据，或有效日期太少）时保留上一份缓存，不会用空结果覆盖。

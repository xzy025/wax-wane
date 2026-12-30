# Market Center Mode (MD-001)

环境变量 `MARKET_CENTER_MODE`：

| 值 | 行为 |
|---|---|
| `legacy`（默认，未配置时） | 保持现有页面驱动缓存拉取。不启用采集中心写路径。 |
| `shadow` | 读路径与 legacy 相同；仅在一次成功的现有采集结果上旁路落盘，**不会**再开第二套上游采集。 |
| `local` | 调度器写、查询只读。`/api/ashare` 与 `/api/hotlist` 的 GET、缓存未命中、历史读和全局刷新都不得触发这两个数据集的上游采集。监控页 `GET /api/ops/market-health` 也只读。 |
| 其他值 | **拒绝启用**（进程在解析时抛错）。 |

可选 `MARKET_CENTER_ROOT`：采集快照根目录。默认 `server/data/market-center`（已在 `server/data/` gitignore 下）。

新高扫描（`/api/highs`）仍为显式触发，不纳入本模式的自动采集。

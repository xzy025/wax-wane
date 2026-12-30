# WorkBuddy 竞价任务提示词

在已连接通达信的 WorkBuddy 中使用。先手动运行一次历史测试，确认原始字段与额度。日常任务和全量验证分开运行。下面的路径适用于同一台 Windows 电脑，项目位于 D:\AI\codex\wax-wane-auction。通达信调用可能消耗积分。

## 1. 历史榜单小测试

```text
只用通达信 MCP 的 tdx_screener 查询 2026年12月28日集合竞价金额排行，rang=AG，pageNo=1，pageSize=100。只允许这一次查询，不自动重试，不调用其他工具获取行情，不发送消息。确认 meta.code=0、meta.rang=AG、meta.total=100、meta.pageNo=1、meta.currentPageCount=100 且实际返回 100 条。若不足、返回结构不一致或报错，请停下报告实际字段和条数，不要补写。
请将实际响应中的 meta 和 data 通过本地脚本原样取出，不能让模型转抄、补齐或编造行。只保留 meta 中的 code、rang、total、pageNo、currentPageCount、pageSize、query（后两者仅当原始响应有时保留），data 只保留 sec_code、sec_name、开盘金额<br>2026.12.280#。若无法取得原始结构化响应，停止并说明。不要保留密钥。将原始页封装为 UTF-8 JSON 对象，结构为 {"scope":"top100","capturedAt":"实际获取时间，ISO 8601 含时区","pageSize":100,"pages":[{"meta":原始元数据对象,"data":原始数据数组}]}。先写临时文件，再发布到 D:\AI\market-data\workbuddy-check\2026-12-28-top100.json，目录不存在则创建。已存在就停止，绝不覆盖。不要写正式目录。
在 D:\AI\codex\wax-wane-auction 下运行下列只校验命令。报告退出状态、行数和前五名，失败时不得修改原始值使其通过。
.\server\node_modules\.bin\tsx.cmd server/scripts/importAuctionPages.ts 2026-12-28 D:\AI\market-data\workbuddy-check\2026-12-28-top100.json
```

## 2. 每日 09:25 终值榜

在小测试成功且已确认积分预算后配置交易日任务。建议先于北京时间 09:26 手动联调，确认当日字段发布时间。以下任务本身不负责发微信。

```text
执行 wax-wane 当日竞价榜。按北京时间取交易日 D（YYYY-MM-DD）。仅在确认当日为沪深交易日且 09:25:15 至 09:29:59 之间执行，否则退出。若 D:\AI\market-data\auction\D\0925.json 已存在则跳过，D 表示实际日期。不要修改项目、设置、凭据或发送消息。
仅调用一次通达信 MCP tdx_screener，message 为当日中文日期加“集合竞价金额排行”（例如 2026年12月28日集合竞价金额排行），rang=AG，pageNo=1，pageSize=100。不重试。确认 meta.code=0、meta.rang=AG、meta.total=100、meta.pageNo=1、meta.currentPageCount=100 且有 100 条。必须有当日精确字段“开盘金额<br>YYYY.MM.DD0#”。不得替换为最新价、涨幅、全天成交额或前一日数据。
用脚本从真实 MCP 返回对象保留 meta 的 code、rang、total、pageNo、currentPageCount、pageSize、query（后两者若存在），data 的 sec_code、sec_name、当日开盘金额原始列，保留字段原名和数值。不能转抄、推算、猜测或补行。无法取得原始结构化响应、额度不足、时间过早、数据不全或报错均停下说明原因。原始页封装为 UTF-8 JSON，结构为 {"scope":"top100","capturedAt":"实际获取时间，ISO 8601 含时区","pageSize":100,"pages":[{"meta":原始元数据对象,"data":原始数据数组}]}。禁止写入认证信息。生成 D:\AI\market-data\workbuddy-inbox\D-top100.json，自动创建目录，禁止覆盖已有文件。
在 D:\AI\codex\wax-wane-auction 下运行下面的命令，替换独立参数 D 和文件名里的 D 为实际 YYYY-MM-DD，盘符不变。
.\server\node_modules\.bin\tsx.cmd server/scripts/importAuctionPages.ts D D:\AI\market-data\workbuddy-inbox\D-top100.json D:\AI\market-data\auction
完成后只报告返回状态、条数和文件路径。不要自行改写正式目录。
```

## 3. 全量分页验证

这个任务可能需要几十次收费查询，先确认预算，勿放进日常任务。输出仅供校验。

```text
只用通达信 MCP tdx_screener，message 固定为“2026年12月28日竞价金额”，rang=AG，pageSize=100。先查询第一页，报告 meta.total、实际每页行数及预计总请求数，等待我确认剩余额度后再继续。不要重复取第一页。若 meta.total 和前次 5582 不同，先报告差异。
确认后按 pageNo 递增，直至末页。任何一页异常都停止，不得无限重试。逐页用本地脚本保存真实返回对象，meta 只保留 code、rang、total、pageNo、currentPageCount 及原有的 pageSize、query，data 只保留 sec_code、sec_name、开盘金额<br>2026.12.280#，禁止模型转写明细或合成缺失数据。无法读取工具原始结构化结果时停止。不要保存凭据。
把全部页封装为 {"scope":"market","capturedAt":"实际采集结束时间，ISO 8601 含时区","pageSize":100,"pages":[各页的 meta 和 data 对象]}，UTF-8 保存至 D:\AI\market-data\workbuddy-check\2026-12-28-market.json，不覆盖。不要写正式目录或发送消息。
在 D:\AI\codex\wax-wane-auction 运行下面的校验命令，报告条数、页数、前五名和失败原因。
.\server\node_modules\.bin\tsx.cmd server/scripts/importAuctionPages.ts 2026-12-28 D:\AI\market-data\workbuddy-check\2026-12-28-market.json
```

## 4. 多字段对账和验证回放

将可选的 AUCTION_REPLAY_ROOT 设为仓库外的独立验证目录，例如 D:/AI/market-data/workbuddy-check/replay。使用 importAuctionPages.ts 的第三个参数指定这个目录，即可把验收过的分页发布到验证区。重启本地后端后，在「连板天梯 → 集合竞价」中切换「日常采集」和「验证回放」。回放不关联推送回执，也不参与发送任务。避免将两处配置指向同一个目录。

多字段查询原始响应应保存为包含 meta 和 data 的独立 JSON，不能用模型补填。数据源额外请求可能消耗积分。对账命令在本地只读执行。

```powershell
$folder = 'D:\AI\market-data\workbuddy-check'
.\server\node_modules\.bin\tsx.cmd server/scripts/checkAuctionFields.ts 2026-12-28 "$folder\2026-12-28-top100.json" "$folder\2026-12-28-multifield.json"
```

按六位证券代码关联，单独列出新增、缺失、名称或金额变化、缺少价量和格式或算术异常。只尝试读取与交易日完全一致的「开盘价」「竞价量」「开盘金额」日期列。此处开盘价字段名和单位仍需真实返回确认，未知字段只列出供检查。历史核验不得从 now_price、chg 或其他日期取值。consistent 表示名单、金额及已有价量没有发现冲突，是否全部价量闭合还需查看 verified。退出码 0 表示百条均闭合，1 表示数据存在差异，2 表示文件或结构错误，3 表示名单一致但部分价量缺失。此命令不修改文件、不调用网络、不推送。

## 逐股实采对照

在已完成三阶段采集后执行以下命令。目录名为实际交易日，示例日期需要替换。脚本仅向独立验证目录发布 quotes-audit.json，不生成日常采集文件。

```powershell
python -B server/scripts/audit_workbuddy_quotes.py D:\AI\market-data\workbuddy-check\2026-12-30 --export-replay D:\AI\market-data\workbuddy-check\replay
```

导出模式返回 0 表示文件已原子发布，带标签的迟到快照和疑似浮点差异允许保留。缺阶段、金额冲突、未核实、代码不齐或已有文件时返回 2。禁止将验证目录设置为推送目录。

在 server/.env 配置 AUCTION_REPLAY_ROOT 指向上例 replay 目录，AUCTION_CHECK_ROOT 指向其上一级 workbuddy-check，重启后端，选择「连板天梯 → 集合竞价 → 验证回放」。只把实采偏移用于展示，迟到快照不写入首笔排名。只读目录中的每个日期优先读取已校验的 0925.json。若缺失，可对照 AUCTION_CHECK_ROOT 下同日目录中的 0925-top100-raw.json。该文件须含 MCP 原始 meta、data；查询明确为同日金额降序，首个分页恰好 100 条，按日期列校验。文件时间仅作导入时序检查，不能证明行情时间。缺少榜单时只显示样本，榜单未覆盖的股票不计为差异。两接口同属通达信，交叉检查仅验证同源一致性。

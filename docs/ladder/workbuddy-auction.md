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
仅调用一次通达信 MCP tdx_screener，message 为当日中文日期加“集合竞价金额排行”（例如 2026年12月28日集合竞价金额排行），rang=AG，pageNo=1，pageSize=100。不重试。确认 meta.code=0、meta.rang=AG、meta.total=100、meta.pageNo=1、meta.currentPageCount=100 且有 100 条。必须有当日精确字段“开盘金额<br>YYYY.MM.DD0#”。不得替换为最新价、涨幅、全天成交额或前一日数据。用脚本按原始页序校验 100 个不同代码、金额全部为正且从高到低（允许相等）。全零、含零、缺值或乱序均停止，报告原因，不写 inbox，不运行导入，不自行排序。
用脚本从真实 MCP 返回对象保留 meta 的 code、rang、total、pageNo、currentPageCount、pageSize、query（后两者若存在），data 的 sec_code、sec_name、当日开盘金额原始列，保留字段原名和数值。不能转抄、推算、猜测或补行。无法取得原始结构化响应、额度不足、时间过早、数据不全或报错均停下说明原因。原始页封装为 UTF-8 JSON，结构为 {"scope":"top100","capturedAt":"实际获取时间，ISO 8601 含时区","pageSize":100,"pages":[{"meta":原始元数据对象,"data":原始数据数组}]}。禁止写入认证信息。生成 D:\AI\market-data\workbuddy-inbox\D-top100.json，自动创建目录，禁止覆盖已有文件。
在已包含本轮校验的 D:\AI\codex\wax-wane-auc-001 下运行下面的命令，替换独立参数 D 和文件名里的 D 为实际 YYYY-MM-DD，盘符不变。
.\server\node_modules\.bin\tsx.cmd server/scripts/importAuctionPages.ts D D:\AI\market-data\workbuddy-inbox\D-top100.json D:\AI\market-data\auction
完成后只报告返回状态、条数和文件路径。不要自行改写正式目录。
```

## 2A. 09:26 逐股观察池试采

下面的提示词可单独复制给 WorkBuddy。先用原来的三只样本做一次试采。目录指向本轮开发工作树，切换部署后需同步替换脚本路径。后端读取的 AUCTION_RESEARCH_ROOT 应与命令最后一个参数一致。逐股接口和选股接口都来自通达信，只检查同源一致性。采集时刻是收到响应的时间，不能证明行情在该秒已更新。

```text
执行一次 wax-wane 竞价观察池试采。北京时间确认今天为沪深交易日 D（YYYY-MM-DD），仅在 09:26:00 至 09:26:59 发起。所有路径只替换独立日期 D 或文件名中的日期 D，保留盘符。禁止修改项目、凭据、定时任务、榜单或发送消息。
工作目录 D:\AI\codex\wax-wane-auc-001。先确认 server\scripts\importAuctionWatchlist.ts 和 server\node_modules\.bin\tsx.cmd 存在。若 D:\AI\market-data\auction\D\quotes-0925.json 或 D:\AI\market-data\workbuddy-inbox\D-quotes-0925.json 已存在，跳过，不覆盖。
只用通达信 MCP tdx_quotes 批量查询沪市 600000、深市 000001 和 300750 一次。不支持批量、额度不足或无法读取结构化原始响应时停止并报告，不重试、不改用选股接口。记录真实收包时间，若达到 09:30 则停止。
用脚本从原始结果按证券代码提取数据，禁止模型转抄、按位置配对、补值、换算或使用最新成交额。生成 UTF-8 JSON 对象，字段仅有 version 数字 1、source 字符串 "workbuddy-tdx-mcp/tdx_quotes"、date 字符串 D、capturedAt 实际收包 ISO 时间含时区、requested 数组 ["600000","000001","300750"]、rows 数组。
rows 每项只含 code 六位字符串、name 真实简称（可省略）、HQDate 原值和 ProInfo 对象（仅保留 OpenAmo 原值）。保留错日和零值，字段缺失就省略，没返回的代码只保留在 requested。代码无法识别、重复或越界则停止。禁止包含认证信息。独占新建 D:\AI\market-data\workbuddy-inbox\D-quotes-0925.json，目录不存在可创建。
替换日期后运行
.\server\node_modules\.bin\tsx.cmd server/scripts/importAuctionWatchlist.ts D D:\AI\market-data\workbuddy-inbox\D-quotes-0925.json D:\AI\market-data\auction
报告退出码、实际收包时间、请求数、有效金额数、错日数、输出路径。有效数为零也要如实报告，不能据此判断资金态度。不要写 0925.json，不触发推送。
```

若盘后补采当日榜单，保留实际采集时间，沿用第 2 节的完整性校验。开盘后采集的数据只供复盘。观察池可以单独显示，缺榜或只有样本榜时不产生逐股排名。只有有效的正式榜单有资格进入原有推送流程。

## 2B. 自动观察池和次日研究假设

后端配置 AUCTION_RESEARCH_ROOT 和 RELAY_HISTORY_ROOT，确保交易日历覆盖信号日至下一交易日。日常模式最新页单独显示计划，历史报告和验证回放不附带这份计划。计划只用于研究，无发送权限。

- 上海时间收盘日 15:30 起每分钟检查一次本地五数缓存，到下一确认交易日 09:15 冻结。未确认交易日、收盘名单缺失或过期时不向后借用已知日期。启动晚于冻结时刻不补造当日计划。
- 输出位于 AUCTION_RESEARCH_ROOT 下的 plans/YYYY-MM-DD.json，文件名用目标日。更新失败时保留上次成功版本并标注警告。存在同名日期的 .failed 标记时不用于采集，恢复后由系统清除。
- 一级为昨日连板和有交易证据的断板股，二级为炸板股和补充名单，三级为首板或板数未核实的涨停股。按代码合并理由，最多保留 100 只，显示截断数。未入池不能解释为资金态度。
- 可选补充文件 plans/YYYY-MM-DD.extras.json 的根对象包含 targetDate 和 rows。每条含 code 六位字符串、name、reason。理由限自选、消息、板块核心、大幅回撤。当前这些额外类别来自本地补充文件，系统未自动抓取消息或板块。
- 同源且相邻两日比较最高板、连板家数、严格口径晋级率、炸板率和昨日涨停股等权表现。炸板率下降记作改善。至少三项同向且无反向才标方向。缺项或换源时不判定。次日假设尚未回测，不构成下单信号。

### WorkBuddy 试采通过后的观察池取样

确认第 2A 节逐股接口支持批量且积分预算允许后，才用下段替换第 2A 节固定样本选择。每日二选一，保持单次请求。

```text
只在 09:26 窗口读取 AUCTION_RESEARCH_ROOT 下 plans/D.json，D 为当日北京时间日期。若文件缺失、同目录存在 D.failed、targetDate 与 D 不符、generatedAt 晚于或等于当日 09:15、rows 为空、代码重复或非六位，停止并报告。按原文件顺序取前 3 只，作为本次 requested，并用同一份代码数组调用 tdx_quotes。通过原始 BaseInfo.Code 关联，使用 HQInfo.HQDate 和 ProInfo.OpenAmo，禁止按返回位置补值。市场映射不明确、接口不支持或数据结构不明时停止。沿用第 2A 节的时间、文件、校验和禁止推送要求。只报告样本覆盖情况，不将结果标为全量。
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

## 5. 三阶段同秒核验试采

只做一次交易日验证。以下为 WorkBuddy 提示词，需先确认 MCP 额度。已有同类任务时复用，避免重复请求。本次试采与第 2A、2B 节的 09:26 任务二选一。行情时间落在窗口内不代表一开窗就收到，也不能证明真实隔夜委托数量。

```text
仅在已确认的下一个沪深交易日做一次试采，使用北京时间。为 09:15、09:20、09:25 三个时间点准备同一批 600000（沪市）、000001 和 300750（深市）。提前准备好脚本，每个时点到达后立即调用一次通达信 MCP tdx_quotes 批量查询，目标为首 10 秒。不能批量就停止并说明，不拆分、不重试、不改用 screener。若已错过对应分钟，记录缺失，不补造快照。不要改项目、凭据或推送。
D 是实际交易日 YYYY-MM-DD，P 是 0915、0920 或 0925。每次仅独占新建 D:\AI\market-data\workbuddy-check\D\P-raw.json。按原始结构化返回用脚本提取，禁止模型转抄，禁止认证信息，禁止覆盖。根对象 stage 为 P，scheduledAt 为目标时刻 ISO 8601 含时区，fetchedBy 为 "workbuddy-tdx-mcp/tdx_quotes"，quotes 是三行数组。
每行含 code 六位字符串、setcode 沪 1 深 0、requestTime 和 responseTime 的真实请求及收包时间（ISO 8601 含时区）、quote 对象。quote 保留 BaseInfo 的 Code、Setcode、Name、Unit，HQInfo 的 HQDate、HQTime、Open、Volume、Amount，ProInfo 的 OpenAmo，以及 BspInfo 前两档的 BuyP、SellP、BuyV、SellV。保持原值和对象层级，按 BaseInfo.Code 配对。字段缺失就省略，禁止用零补齐。
三阶段结束后，在 D:\AI\codex\wax-wane-auc-001 运行以下命令，替换日期目录 D，保留盘符。
python -B server/scripts/audit_workbuddy_quotes.py D:\AI\market-data\workbuddy-check\D --export-replay D:\AI\market-data\workbuddy-check\replay
报告每阶段真实行情秒、请求延迟、首 10 秒覆盖数、金额精确一致数、待核数、退出码及输出路径。导出成功只代表可供回放，不能视作实盘验收。不得写正式目录或触发推送。
```

如另有同日 TdxAiData 的 0915.json 或 0920.json，可放在 AUCTION_REPLAY_ROOT 下同一日期目录。验证回放按交易日、股票代码和行情秒对齐虚拟价，错时与未覆盖单列。两个接口同属通达信，不能证明跨供应商一致性。终值金额用同期有效的榜单核验。缺榜时仍可看到样本价量复算结果。

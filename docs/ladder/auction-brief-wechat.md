# 集合竞价微信简报配置

## 1. 配置 Server酱

登录 [Server酱](https://sct.ftqq.com/)，绑定微信并取得 SendKey。在
`server/.env` 中增加：

```dotenv
AUCTION_PUSH_ENABLED=true
SERVERCHAN_SEND_KEY=SCT-your-send-key-here
AUCTION_BRIEF_AI_ENABLED=true
AUCTION_BRIEF_AI_TIMEOUT_MS=4000
```

SendKey 只能保存在本机 `server/.env`。接口响应、日志和每日简报归档均不回显该值。

## 2. 测试微信通道

后端运行后执行：

```powershell
Invoke-RestMethod -Method Post http://127.0.0.1:3002/api/ladder/notifications/serverchan/test `
  -Headers @{ 'X-Wax-Wane-Token' = 'wax-wane-dev-localhost' }
```

未设置 `WAX_WANE_API_TOKEN` 时，上面的默认凭证只接受本机回环上的直接请求。自定义凭证时改成该值。

该操作会实际消耗一条 Server酱额度。正常交易日固定发送两条：

- 09:28：使用冻结的9:25竞价终值和9:15-9:25过程数据。
- 09:35：在首个有效确认快照生成后发送承接更新。

## 3. 安装本机自启

在项目根目录运行：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install-auction-autostart.ps1
```

任务会在用户登录及周一至周五09:05尝试启动前后端。启动脚本会检查端口，避免重复启动；
后端12秒后仍未监听时写入 `.runtime/startup.err.log`，并在通知配置可用时发送启动失败告警。

立即验证任务：

```powershell
Start-ScheduledTask -TaskName 'AshareAuctionBrief'
Get-ScheduledTaskInfo -TaskName 'AshareAuctionBrief'
```

前端地址为 `http://localhost:3000/ladder`，后端地址为
`http://localhost:3002`。电脑需要在09:15前开机、登录并联网。

## 4. 归档与降级

每日结构化简报和投递记录写在本地 `docs/ladder/YYYY-MM-DD/`（以及 `docs/ladder/YYYY/MM/DD/`）。这些是可再生成的归档，已被 `.gitignore` 排除，克隆仓库时不会带上：

- `auction-brief-limit-ladder-v3.json`
- `notification-delivery-limit-ladder-v3.json`

部分数据源失败时仍发送带覆盖率和警告的规则简报。若9:25冻结快照完全缺失，只发送数据缺失
告警，不使用9:35累计成交额伪装竞价额。AI超时、失败或输出越界时自动回退规则模板。

## 只读竞价研究面板和独立推送

这组功能独立于原来的 09:28 和 09:35 简报。开发分支的 server/.env 里填写以下配置，交换目录必须是仓库外的本机绝对路径。

```dotenv
AUCTION_RESEARCH_ROOT=D:/AI/market-data/auction
AUCTION_RESEARCH_PUSH_ENABLED=false
```

1. 参照 [WorkBuddy 提示词](workbuddy-auction.md) 导出金额榜。校验命令不提供第三个输出目录时仅检查，提供目录才发布。原始输入包含每页 meta 和 data，程序要求所有页总数一致、页码连续、列日期准确、代码不重复。分页覆盖以供应商声明为准。金额榜没有价格与数量时，网页会标明缺少价量。不能据此判定零成交或交易失败。
2. 正式目录按交易日分层。每日最终文件为 YYYY-MM-DD/0925.json，版本 1，source 为 workbuddy-tdx-mcp，phase 为 0925，date 为交易日，capturedAt 为实际取得时间（含时区）。scope 支持 sample、top100、market。total、pageSize 是数字。pages 中每项包含从 1 开始的 page 及 rows。每行有字符串 code、name 和原始日期列 开盘金额&lt;br&gt;YYYY.MM.DD0#。逐股对表时另提供 open、openDate、竞价量&lt;br&gt;YYYY.MM.DD0#，分别为元、交易日和手，计算至分校验。09:15 和 09:20 的采集方式见 [通达信脚本说明](../auction-tdx-probe.md)。
3. 在对应工作区启动本机服务，打开「连板天梯」单日模式的「集合竞价」。最新视图每 30 秒刷新，选定历史日期可手动刷新。本机接口 GET /api/relay/auction-research 支持 date=YYYY-MM-DD。若已配置 RELAY_HISTORY_ROOT，使用该工作区已采集的五数缓存关联昨日涨停和炸板名单。回放资料不升级交易资格。
4. 仅在准备实际发送时，配置 SERVERCHAN_SEND_KEY 并将 AUCTION_RESEARCH_PUSH_ENABLED 设为 true，再重启后端。建议保持 AUCTION_PUSH_ENABLED=false。两项同时开启时，研究汇总优先，旧版简报仅归档。每个交易日北京时间 09:27 起，将当时可用的快照摘要、09:25 终值榜单和质量提示合成一条。若终值迟到，等到 09:30 前，逾期跳过。每日最多尝试一次，后续更新仅在页面查看。样本、非正金额、缺页及不足百条的前百榜单不发送。独立目录的试验数据不应接入启用推送的实例。
5. 后端在 server/data/relay 下以交换目录和交易日记录首次提交。服务商确认仅代表已提交。发送状态不明时先查服务商记录，系统不自行重发。目录内原始材料和 .env 不得提交。服务端校验能发现结构和算术问题，无法证明源文件未经改写，也无法独立核验供应商覆盖范围。

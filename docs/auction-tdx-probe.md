# 通达信竞价接口验证

本工具只读检查 SDK 响应。它不写入行情库，不更新排名，不调用下单接口。运行环境为 Python 3.10 以上，使用独立 Python 环境。离线测试不需要行情账号。

```powershell
python -B server/scripts/test_probe_tdx_auction.py
python -m pip install tdxaidata==1.3.9
python -c "import tdxaidata,pathlib; print(pathlib.Path(tdxaidata.__file__).parent/'lib'/'TdxAiData.ini')"
```

在上面输出的本机 SDK 配置文件的 [Token] 节填写数据服务 Key。使用仓库外的环境，勿将配置和行情提交到 Git。已配置 TDX_AI_DATA_LIB 时，以实际加载的动态库旁的配置为准。客户端自带的旧动态库可能缺少 GetBatchCallAuctionInStr。

```powershell
python -B server/scripts/probe_tdx_auction.py 20261228 600000.SH 000001.SZ 300750.SZ
```

Windows 已配置客户端数据服务 Key 时，可直接给脚本传入客户端配置文件路径。此选项在临时目录构建独立的 SDK 配置，结束时清理。不要在命令行传入 Key。数据接口消耗积分，先用 --curve-only 减少请求。遇到 quota_or_key_error 请先在会员中心确认积分和授权，脚本不会继续请求快照。

```powershell
python -B server/scripts/probe_tdx_auction.py --client-ini 'D:\new_tdx64\PYPlugins\TdxAiData.ini' --curve-only 20261228 600000.SH
```

日期为所请求的历史早盘日期。第二个接口始终查询当前快照。每个接口在独立进程里运行，30 秒超时。退出码 0 只表示所有请求标的的竞价曲线在两个目标窗口有有效点，且在请求当前快照时存在正数 Open、Volume、Amount。退出码 1 表示至少一项未通过，需要按返回状态排查。停牌、未成交等情形可以造成缺失。SDK 诊断信息不会原样输出。

- sampled 表示 09:15 和 09:20 各自向后 10 秒内有有效采样。offset_seconds 是行情时间相对整点的偏移，elapsed_ms 是一次 API 调用耗时，两者都不能证明实时行情推送速度。
- has_092500_tick 只表示时序中存在该时间。收盘后快照中的累计成交额不能当作开盘集合竞价成交额。
- token_error 表示 SDK 报告凭据相关问题。empty、invalid、missing_window 分别表示没有记录、字段或时序错误、采样点不足。sdk_diagnostic 表示 SDK 有其他输出或返回结构不符合预期，需单独排查。

## 授权后的验收

1. 用两个交易日分别抽取沪深样本，对照独立来源核验日期、量的单位、剩余方向。两个日期返回相同曲线时先排查日期参数是否生效。
2. 在供应商允许的额度内逐步扩大股票列表，记录请求数、有效数、缺失清单和耗时。未验证全市场覆盖前只报告样本结果。
3. 交易日现场记录 09:15 和 09:20 附近的请求与接收时间，核验返回数据当时就可见。历史补采不计入实时验收。
4. 在 09:25 后、09:30 前独立核实交易日期、市场阶段、实际成交价量和金额，另测无成交标的。未核实前保持 final_trade_verified=false。

参考 [官方 SDK](https://pypi.org/project/tdxaidata/) 和 [批量集合竞价](https://help.tdx.com.cn/quant/docs/markdown/mindoc-1hjbidnohpjn4/mindoc-1hlsf010md5gg.html)。

## 选择性导出 09:15 和 09:20 样本

独立脚本 `server/scripts/capture_tdx_auction.py` 将指定股票的竞价时序导出为只读研究样本。它只调用一次早盘曲线接口，不调用当前成交快照。运行会消耗通达信积分。以下离线测试不访问行情服务。

```powershell
python -B -m unittest discover -s server/scripts -p 'test_*tdx_auction.py'
```

将 `--out` 指向与服务端 `AUCTION_RESEARCH_ROOT` 相同的本机绝对路径，使用仓库外的 NTFS 目录。保存路径为 `<根目录>/<YYYY-MM-DD>/0915.json` 或 `0920.json`。脚本先关闭临时文件，再以硬链接原子发布。同一时点已有文件时不会覆盖，也不会发起新请求。需要重新采样时，将新样本导出到另一个目录复核。

历史回放示例（日期为已完成开盘集合竞价的交易日）：

```powershell
python -B server/scripts/capture_tdx_auction.py --out 'D:\AI\market-data\auction' --phase 0920 --replay 2026-12-28 --client-ini 'D:\new_tdx64\PYPlugins\TdxAiData.ini' 600000.SH 000001.SZ 300750.SZ
```

Windows 任务计划程序可分别创建两个任务。在“程序或脚本”中填写安装了 SDK 的 Python 解释器绝对路径，“起始于”填写仓库根目录。仅在确认授权与额度后启用。触发器按北京时间设置，示例参数如下。

| 交易日触发时刻 | 添加参数 |
|---|---|
| 09:15:15 | `-B server/scripts/capture_tdx_auction.py --out "D:\AI\market-data\auction" --phase 0915 --live --client-ini "D:\new_tdx64\PYPlugins\TdxAiData.ini" 600000.SH 000001.SZ 300750.SZ` |
| 09:20:15 | `-B server/scripts/capture_tdx_auction.py --out "D:\AI\market-data\auction" --phase 0920 --live --client-ini "D:\new_tdx64\PYPlugins\TdxAiData.ini" 600000.SH 000001.SZ 300750.SZ` |

- 时间按北京时间判断。实采要求发起和接收都在目标时点后的首分钟内，回放要求目标日 09:25 已过。默认过滤周末。设置任务进程环境变量 `TRADING_CALENDAR_FILE` 指向项目支持的 `cn-trading-calendar-v1` 日历，可防止节假日调用。也可用 `A_SHARE_HOLIDAYS` 传入逗号分隔的休市日期。脚本不自动读取服务端 .env。
- 每只股票仅取目标整点起 0 至 10 秒内的首个有效时序点。输出的 `time` 是行情时间，`capturedAt` 是收到响应的时间。原始接口通常只返回时分秒，日期依据请求参数，有日期证据冲突时舍弃该票，无法单凭样本证明上游没有错日。
- `volume` 和 `leaveQty` 保留供应商原始数值及符号，未核定单位和方向，不换算买卖金额。文件记录 `mode` 为 `live` 或 `replay`，不推送消息，也不生成 09:25 终值。
- 退出码 0 表示全部请求代码有样本，3 表示已发布部分样本，1 表示未发布，2 表示命令行参数有误。样本覆盖率只针对请求的股票。未开启自动重试，避免连续消耗积分。

## WorkBuddy 实时三阶段样本核验

在仓库根目录执行以下只读命令。参数是以交易日期命名的测试目录，包含 0915-raw.json、0920-raw.json 和 0925-raw.json。默认核对三只沪深样本，可以用 --codes 后接六位代码列表替换。

```powershell
python -B server/scripts/audit_workbuddy_quotes.py D:\AI\market-data\workbuddy-check\2026-12-30
python -B server/scripts/test_audit_workbuddy_quotes.py
```

- 每份文件使用 stage、scheduledAt、fetchedBy 和 quotes 数组，逐只保存 code、setcode、requestTime、responseTime、quote。以 HQInfo.HQDate 和 HQTime 为行情时间。计划时间和文件写入时间不能代替行情时间。
- 09:15 和 09:20 的前 10 秒标为 target_window，无法据此证明是第一笔。其后同阶段标为 late_snapshot。仅记录实际存在的二档键。双边报价和数量不一致、跨阶段、代码或交易日不符均拦截。
- 09:25 后核对 Open、Volume、Amount 和 OpenAmo，不解析虚拟盘口。delta 为接口金额减价量复算值。float32_candidate 仅表示按单精度逐次相乘能在接口显示精度内复现，不能视为精确闭合。
- 退出码 0 表示样本检查未发现上述异常，1 表示缺文件、迟到、疑似精度差异或字段不足，2 表示结构、时间、证券或金额冲突。该命令不发布榜单、不发送微信，不适用于验证真实隔夜委托笔数。

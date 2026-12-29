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

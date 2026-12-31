import { useEffect, useState } from 'react'
import { ArrowsClockwise, CellSignalHigh, DeviceMobile } from 'phosphor-react'
import type { AuctionPlan } from '../../shared/auctionPlan'
import type { AuctionResearch, AuctionStage, AuctionWatchlist } from '../../shared/auctionResearch'
import './AuctionResearchPanel.css'

const stages = { '0915': '可撤单阶段', '0920': '锁单阶段', '0925': '竞价终值' }
const labels = {
  missing: '未采集',
  invalid: '校验失败',
  partial: '部分数据',
  live: '实时采集',
  replay: '历史回补',
  imported: '已导入',
}
const scopes = { sample: '指定样本', top100: '金额榜 TOP 100', market: '市场分页名单' }
const delivery = {
  disabled: '未启用或不在推送范围',
  pending: '待提交',
  sent: '已提交推送',
  failed: '推送失败',
  unknown: '状态待核实',
}
const count = new Intl.NumberFormat('zh-CN')
const clock = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  timeZone: 'Asia/Shanghai',
  hourCycle: 'h23',
})

function money(amount: number) {
  if (amount >= 1e8) return (amount / 1e8).toFixed(2) + ' 亿'
  if (amount >= 1e4) return (amount / 1e4).toFixed(2) + ' 万'
  return count.format(amount) + ' 元'
}

function Timeline({ items }: { items: AuctionStage[] }) {
  return (
    <ol className="ar-stages" aria-label="竞价采集阶段">
      {items.map((stage) => (
        <li key={stage.phase} data-state={stage.status}>
          <div>
            <strong>
              {stage.phase.slice(0, 2)}:{stage.phase.slice(2)} {stages[stage.phase]}
            </strong>
            <span>
              {stage.status === 'replay' && stage.capturedAt === null
                ? '实采回放'
                : labels[stage.status]}
            </span>
          </div>
          {stage.requested > 0 && (
            <small>
              记录 {count.format(stage.count)} / {count.format(stage.requested)} 家
            </small>
          )}
          {stage.capturedAt && Number.isFinite(Date.parse(stage.capturedAt)) && (
            <small>采集于 {clock.format(new Date(stage.capturedAt))}</small>
          )}
          {stage.note && <p>{stage.note}</p>}
        </li>
      ))}
    </ol>
  )
}

function Ranking({ data }: { data: AuctionResearch }) {
  const [expanded, setExpanded] = useState(false)
  const { rows } = data
  const limit = expanded ? rows.length : 5
  const max = Math.max(...rows.map((row) => row.amount), 1)
  return (
    <div className="ar-ranking">
      <div className="ar-heading">
        <h3>竞价成交额排名</h3>
        <small>前 {Math.min(limit, rows.length)} 家 · 价格单位为元</small>
      </div>
      <div className="ar-scroll" tabIndex={0} role="region" aria-label="横向滚动查看竞价明细">
        <table aria-label="竞价成交额排名">
          <thead>
            <tr>
              <th>排名</th>
              <th>证券</th>
              <th>成交额</th>
              <th>昨日</th>
              <th>09:15 虚拟价</th>
              <th>09:20 虚拟价</th>
              <th>开盘价</th>
              <th>竞价量（手）</th>
            </tr>
          </thead>
          <tbody>
            {rows.slice(0, limit).map((row) => (
              <tr key={row.code}>
                <td>{row.rank}</td>
                <td>
                  <strong>{row.name}</strong>
                  <small>{row.code}</small>
                </td>
                <td title={count.format(row.amount) + ' 元'}>
                  {money(row.amount)}
                  <span className="ar-bar" aria-hidden="true">
                    <i style={{ width: (row.amount / max) * 100 + '%' }} />
                  </span>
                </td>
                <td>{row.previousBroken ? '炸板' : row.boards ? row.boards + ' 板' : '—'}</td>
                <td>{row.price0915?.toFixed(2) ?? '—'}</td>
                <td>{row.price0920?.toFixed(2) ?? '—'}</td>
                <td>{row.open?.toFixed(2) ?? '—'}</td>
                <td>{row.hands === null ? '—' : count.format(row.hands)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length > 5 && (
        <button
          type="button"
          className="ar-more"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {!expanded ? '展开前 ' + rows.length + ' 家' : '收起排名'}
        </button>
      )}
    </div>
  )
}

function SnapshotCards({ data }: { data: AuctionResearch }) {
  const ranked = data.scope === 'top100' || data.scope === 'market'
  return (
    <div className="ar-observations">
      <div className="ar-heading">
        <h3>三阶段实采对照</h3>
        <small>行情时间 · 虚拟价 → 开盘价</small>
      </div>
      <div className="ar-observation-grid">
        {data.samples?.map((s) => (
          <article key={s.code}>
            <div className="ar-heading">
              <strong>
                {s.name} <small>{s.code}</small>
              </strong>
              <span>{s.rank ? '榜单第 ' + s.rank + ' 名' : ranked ? '未入榜' : '待对榜'}</span>
            </div>
            {[s.early, s.locked, s.final].map((r, index) => (
              <div className="ar-point" key={r.time}>
                <div>
                  <time>{r.time}</time>
                  <small>{index === 2 ? '开盘' : r.offset > 10 ? '窗口外' : '窗口内'}</small>
                </div>
                <div>
                  <strong>{r.price.toFixed(2)}</strong>
                  <small>{count.format(r.lots)} 手</small>
                </div>
                <div>
                  <strong>{money(r.amount)}</strong>
                  <small>
                    {index === 2
                      ? r.delta
                        ? '差 ' + r.delta + ' 元'
                        : '价量一致'
                      : [
                          r.buy !== null ? '买二 ' + count.format(r.buy) : '',
                          r.sell !== null ? '卖二 ' + count.format(r.sell) : '',
                        ]
                          .filter(Boolean)
                          .join(' / ') || '二档缺失'}
                  </small>
                </div>
              </div>
            ))}
            {s.rankAmount !== null && (
              <p>
                榜单金额 {count.format(s.rankAmount)} 元 ·{' '}
                {s.rankAmount === s.final.amount
                  ? '一致'
                  : '差 ' + Number((s.final.amount - s.rankAmount).toFixed(2)) + ' 元'}
              </p>
            )}
            <details>
              <summary>查看请求延迟与复算差额</summary>
              {[s.early, s.locked, s.final].map((r) => (
                <p key={r.time}>
                  {r.time} · 请求偏移 {(r.delay / 1000).toFixed(2)} 秒 · 差 {r.delta} 元
                </p>
              ))}
            </details>
          </article>
        ))}
      </div>
      <p>
        前两行显示虚拟撮合，末行显示开盘结果。差额为接口金额减价量复算值，缺少二档数据不按零处理。
      </p>
    </div>
  )
}

const watchStatus = {
  match: '金额一致',
  different: '金额不一致',
  uncovered: '榜单未覆盖',
  unavailable: '金额不可用',
  unverified: '暂无可比榜单',
  wrongDate: '行情日期不符',
}

function Watchlist({ capturedAt, rows }: AuctionWatchlist) {
  const available = rows.filter((row) => row.amount !== null).length
  return (
    <div className="ar-observations">
      <div className="ar-heading">
        <h3>竞价观察池 · 通达信同源核对</h3>
        <small>
          有效金额覆盖 {available} / {rows.length} 家 · 上海时间{' '}
          {clock.format(new Date(capturedAt))} 采集
        </small>
      </div>
      <p>逐股快照仅供观察，不参与排名或推送。零值及缺失金额均记为不可用。</p>
      <div className="ar-scroll" tabIndex={0} role="region" aria-label="横向滚动查看观察池明细">
        <table aria-label="竞价观察池">
          <thead>
            <tr>
              <th>证券</th>
              <th>核对状态</th>
              <th>快照金额（元）</th>
              <th>榜单名次</th>
              <th>榜单金额（元）</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.code}>
                <td>
                  {row.name && <strong>{row.name}</strong>}
                  <small>{row.code}</small>
                </td>
                <td>{watchStatus[row.status]}</td>
                <td>{row.amount === null ? '—' : count.format(row.amount)}</td>
                <td>{row.rank ?? '—'}</td>
                <td>{row.rankAmount === null ? '—' : count.format(row.rankAmount)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

function ObservationPlan({ plan }: { plan: AuctionPlan }) {
  const { rows, sentiment } = plan
  return (
    <div className="ar-observation-grid">
      <article aria-label="竞价观察计划">
        <div className="ar-heading">
          <h3>竞价观察计划 · {plan.targetDate}</h3>
          <span>{rows.length} 家候选</span>
        </div>
        <small>
          信号日 {plan.signalDate} · 上海时间 {clock.format(new Date(plan.generatedAt))} 生成
        </small>
        {sentiment && (
          <div className="ar-summary">
            <h3>研究假设 · {sentiment.phase}</h3>
            <p>次日预期 · {sentiment.expectation}</p>
            {sentiment.evidence.length > 0 && <p>依据 · {sentiment.evidence.join(' · ')}</p>}
            {sentiment.checks.length > 0 && <p>待验证 · {sentiment.checks.join(' · ')}</p>}
          </div>
        )}
        {(plan.omitted > 0 || plan.warnings.length > 0) && (
          <ul className="ar-warnings">
            {plan.omitted > 0 && <li>已达观察池上限，另有 {plan.omitted} 家未纳入。</li>}
            {plan.warnings.map((warning, i) => (
              <li key={i}>{warning}</li>
            ))}
          </ul>
        )}
        <details className="ar-phone">
          <summary>
            观察计划明细<span>优先级 1 最高</span>
          </summary>
          <div className="ar-scroll" tabIndex={0} role="region" aria-label="横向滚动查看计划明细">
            <table aria-label="竞价候选名单">
              <thead>
                <tr>
                  <th>优先级</th>
                  <th>证券</th>
                  <th>连板数</th>
                  <th>入池原因</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.code}>
                    <td>{row.priority}</td>
                    <td>
                      <strong>{row.name}</strong>
                      <small>{row.code}</small>
                    </td>
                    <td>{row.boards ?? '—'}</td>
                    <td>{row.reasons.join('、')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      </article>
    </div>
  )
}

function Report({ data }: { data: AuctionResearch }) {
  const valid =
    data.stages.some((stage) => stage.phase === '0925' && stage.status === 'imported') &&
    data.scope &&
    data.total > 0 &&
    data.rows.length > 0
  return (
    <>
      <Timeline items={data.stages} />
      {data.warnings.length > 0 && (
        <ul className="ar-warnings">
          {data.warnings.map((warning, i) => (
            <li key={i}>{warning}</li>
          ))}
        </ul>
      )}
      {data.samples?.length ? <SnapshotCards data={data} /> : null}
      {data.watchlist?.rows.length ? <Watchlist {...data.watchlist} /> : null}
      {valid && data.scope ? (
        <>
          <dl className="ar-metrics">
            <div>
              <dt>{scopes[data.scope]} · 覆盖</dt>
              <dd>{count.format(data.total)} 家</dd>
            </div>
            <div>
              <dt>范围内成交额合计</dt>
              <dd title={count.format(data.amount) + ' 元'}>{money(data.amount)}</dd>
            </div>
            <div>
              <dt>价量金额核对覆盖</dt>
              <dd>
                {data.verified ? (
                  <>
                    {count.format(data.verified)} <small>/ {count.format(data.total)} 家</small>
                  </>
                ) : (
                  '缺少价量'
                )}
              </dd>
            </div>
          </dl>
          <Ranking data={data} />
        </>
      ) : (
        <p className="ar-notice">
          {data.samples?.length || data.watchlist?.rows.length
            ? '仅有逐股快照，尚无独立成交额排名。'
            : '暂无通过校验的竞价终值，暂不展示成交额排名。'}
        </p>
      )}
      {data.summary.length > 0 && (
        <div className="ar-summary">
          <h3>竞价摘要</h3>
          {data.summary.map((line, i) => (
            <p key={i}>{line}</p>
          ))}
        </div>
      )}
      <details className="ar-phone">
        <summary>
          <DeviceMobile size={17} />
          手机简报预览 <span>{delivery[data.delivery]}</span>
        </summary>
        <pre>{data.preview || '尚无简报'}</pre>
      </details>
    </>
  )
}

type Result = { replay: boolean; date: string; data: AuctionResearch | null }

export default function AuctionResearchPanel({ refreshKey = 0 }: { refreshKey?: number }) {
  const [replay, setReplay] = useState(false)
  const [date, setDate] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [result, setResult] = useState<Result>()
  const [dates, setDates] = useState<string[]>([])
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    let fetching = false
    async function load() {
      if (fetching) return
      fetching = true
      try {
        const params = new URLSearchParams()
        if (date) params.set('date', date)
        if (replay) params.set('source', 'replay')
        const response = await fetch(
          '/api/relay/auction-research' + (params.size ? '?' + params.toString() : ''),
          {
            signal,
            cache: 'no-store',
          },
        )
        if (!response.ok) throw Error()
        const data: AuctionResearch = await response.json()
        if (
          !Array.isArray(data.dates) ||
          !Array.isArray(data.stages) ||
          !Array.isArray(data.rows) ||
          !Array.isArray(data.warnings) ||
          !Array.isArray(data.summary) ||
          (date && data.date !== date)
        )
          throw Error()
        if (!signal.aborted) {
          setDates(data.dates)
          setResult({ replay, date, data })
        }
      } catch {
        if (!signal.aborted) setResult({ replay, date, data: null })
      } finally {
        fetching = false
      }
    }
    void load()
    // Latest follows new local imports, even before today's ladder has been published.
    const timer = !date
      ? window.setInterval(() => {
          if (!document.hidden) void load()
        }, 30000)
      : null
    return () => {
      controller.abort()
      if (timer !== null) window.clearInterval(timer)
    }
  }, [date, refresh, refreshKey, replay])

  const data = result?.date === date && result.replay === replay ? result.data : undefined
  return (
    <section className="auction-research" aria-label="集合竞价研究">
      <div className="ar-heading">
        <h2>
          <CellSignalHigh size={18} /> 集合竞价 <small>只读研究</small>
        </h2>
        <div className="ar-actions">
          <select
            aria-label="竞价数据来源"
            value={replay ? 'replay' : 'daily'}
            onChange={(event) => {
              setResult(undefined)
              setDates([])
              setDate('')
              setReplay(event.target.value === 'replay')
            }}
          >
            <option value="daily">日常采集</option>
            <option value="replay">验证回放</option>
          </select>
          <select aria-label="竞价报告日期" value={date} onChange={(e) => setDate(e.target.value)}>
            <option value="">最新{!date && data?.date ? ' · ' + data.date : ''}</option>
            {dates.map((day) => (
              <option key={day} value={day}>
                {day}
              </option>
            ))}
          </select>
          <button type="button" onClick={() => setRefresh((n) => n + 1)} aria-label="刷新竞价报告">
            <ArrowsClockwise size={16} /> 刷新
          </button>
        </div>
      </div>
      {!replay && !date && data?.planWarning && (
        <p className="ar-notice" role="status">
          {data.planWarning}
        </p>
      )}
      {!replay && !date && data?.plan && (
        <>
          <ObservationPlan key={data.plan.targetDate} plan={data.plan} />
          {data.date && <h3>竞价报告 · {data.date}</h3>}
        </>
      )}
      {data?.date ? (
        <Report key={data.date} data={data} />
      ) : (
        <p className="ar-notice" role="status">
          {data === undefined
            ? '读取竞价报告中…'
            : data === null
              ? '竞价报告暂不可用，请稍后刷新。'
              : data.warnings?.join(' · ') || '等待导入首份竞价报告。'}
        </p>
      )}
    </section>
  )
}

import { useEffect, useState } from 'react'
import type { SeatFeedback, SeatFeedbackPoint, SeatFeedbackSummary, SeatRankEvent, SeatRankResponse, SeatRankUniverse, SeatRankWindow } from '../types/seatRankings'
import { fetchWithTimeout } from '../utils/fetchWithTimeout'

const windows = [20, 60, 120] as const
const universes = ['relay', 'first', 'all'] as const
const pageSize = 25

function formatPct(value: number | null): string {
  return value == null ? '—' : `${(100 * value).toFixed(1)}%`
}

function SeatEventFeedback({ event, zh }: { event: SeatRankEvent; zh: boolean }) {
  const [attempt, setAttempt] = useState(0)
  const [feedback, setFeedback] = useState<SeatFeedback | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    if (!attempt) return
    const controller = new AbortController()
    const params = new URLSearchParams({ date: event.date, code: event.code })
    void fetchWithTimeout(`/api/moneyflow/seat-feedback?${params}`, 30_000, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const outcome = await response.json() as SeatFeedback
        if (!controller.signal.aborted) setFeedback(outcome)
      }).catch(() => {
        if (!controller.signal.aborted) setFailed(true)
      })
    return () => controller.abort()
  }, [event.code, event.date, attempt])

  function label(point: SeatFeedbackPoint, showOpen = false): string {
    if (point.status === 'pending') return zh ? '待结算' : 'Pending'
    if (point.status === 'unavailable') return zh ? '行情未核' : 'Price unavailable'
    const open = showOpen ? `${zh ? '开盘' : 'Open'} ${formatPct(point.openReturn)} / ` : ''
    return `${open}${zh ? '收盘' : 'Close'} ${formatPct(point.closeReturn)} (${point.date})`
  }

  if (feedback) return <span>{`T+1 ${label(feedback.next, true)} · T+5 ${label(feedback.fifth)}`}</span>
  if (attempt > 0 && !failed) return <span role="status">{zh ? '读取行情…' : 'Loading prices…'}</span>
  return <button type="button" className="filter-chip" onClick={() => { setFailed(false); setAttempt((n) => n + 1) }}>
    {failed ? (zh ? '重试读取行情' : 'Retry prices') : (zh ? '查看次日 / 五日反馈' : 'View 1-/5-day returns')}
  </button>
}

function SeatSummary({ query, zh }: { query: string; zh: boolean }) {
  const [request, setRequest] = useState(0)
  const [summary, setSummary] = useState<SeatFeedbackSummary | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!request) return
    const controller = new AbortController()
    void fetchWithTimeout(`/api/moneyflow/seat-rankings?${query}&summary=1`, 90_000, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const data = await response.json() as SeatFeedbackSummary
        if (!controller.signal.aborted) setSummary(data)
      }).catch(() => {
        if (!controller.signal.aborted) setFailed(true)
      })
    return () => controller.abort()
  }, [query, request])
  if (request > 0 && !failed && !summary) return <p role="status">{zh ? '正在汇总复权行情…' : 'Loading adjusted prices…'}</p>
  if (!summary) return <button type="button" className="filter-chip" onClick={() => { setFailed(false); setRequest((n) => n + 1) }}>
    {failed ? (zh ? '重试反馈汇总' : 'Retry return summary') : (zh ? '汇总买榜反馈' : 'Summarize buy-list returns')}
  </button>
  return <div className="seat-rankings-scroll">
    <p className="muted-line">{zh
      ? `沪深300基准 · ${summary.coveredDates} 个已覆盖交易日 · ${summary.totalBuyEvents} 条买榜事件`
      : `CSI 300 benchmark · ${summary.coveredDates} covered sessions · ${summary.totalBuyEvents} buy-list events`}</p>
    <table>
      <thead><tr>{(zh ? ['窗口', '有效样本', '超额中位数', '正超额占比', '待结算', '未取得']
        : ['Horizon', 'Usable', 'Median excess', 'Positive excess', 'Pending', 'Unavailable']).map((text) => <th key={text} scope="col">{text}</th>)}</tr></thead>
      <tbody>{([['T+1', summary.next], ['T+5', summary.fifth]] as const).map(([horizon, stats]) => <tr key={horizon}>
        <td>{horizon}</td><td>{stats.samples}</td>
        <td>{stats.medianExcess == null ? '—' : `${(100 * stats.medianExcess).toFixed(1)}${zh ? ' 个百分点' : ' pp'}`}</td>
        <td>{formatPct(stats.positiveShare)}</td><td>{stats.pending}</td><td>{stats.unavailable}</td>
      </tr>)}</tbody>
    </table>
  </div>
}

export default function SeatRankingsPanel({ date, language }: { date?: string; language: 'zh' | 'en' }) {
  const zh = language === 'zh'
  const [window, setWindow] = useState<SeatRankWindow>(60)
  const [universe, setUniverse] = useState<SeatRankUniverse>('relay')
  const [search, setSearch] = useState('')
  const [seat, setSeat] = useState<string>()
  const [visible, setVisible] = useState(pageSize)
  const [eventVisible, setEventVisible] = useState(pageSize)
  const [revision, setRevision] = useState(0)
  const [data, setData] = useState<SeatRankResponse | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const params = new URLSearchParams({ window: String(window), universe })
    if (date) params.set('date', date)
    if (seat) params.set('seat', seat)
    setData(null)
    setError(null)
    async function load() {
      try {
        const response = await fetchWithTimeout(`/api/moneyflow/seat-rankings?${params}`, 25_000, { signal: controller.signal })
        if (!response.ok) {
          const body = await response.json().catch(() => null) as { error?: string } | null
          throw new Error(body?.error ?? `HTTP ${response.status}`)
        }
        const result = await response.json() as SeatRankResponse
        if (controller.signal.aborted) return
        setData(result)
        if (result.pendingDates.length > 0) timer = setTimeout(() => void load(), 3500)
      } catch (cause) {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : 'Load failed')
      }
    }
    void load()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [date, revision, seat, universe, window])

  const query = search.normalize('NFKC').replace(/\s+/g, '').toLowerCase()
  const entries = data?.entries.map((entry, index) => ({ ...entry, rank: index + 1 }))
    .filter((entry) => entry.seat.toLowerCase().includes(query)) ?? []
  const names = { relay: zh ? '2 板及以上' : '2+ limits', first: zh ? '首板' : 'First board', all: zh ? '全部涨停' : 'All limit-ups' }
  const amount = (yuan: number | null) => yuan == null ? '—' : yuan.toLocaleString(zh ? 'zh-CN' : 'en-US', { maximumFractionDigits: 0 })
  const summaryQuery = new URLSearchParams({ window: String(window), universe, seat: seat ?? '' })
  if (date) summaryQuery.set('date', date)

  return <section className="seat-rankings" aria-label={zh ? '涨停席位排行' : 'Limit-up seat rankings'}>
    <div className="seat-rankings-toolbar">
      <label>{zh ? '窗口' : 'Window'}
        <select value={window} onChange={(e) => { setWindow(Number(e.target.value) as SeatRankWindow); setVisible(pageSize) }}>
          {windows.map((days) => <option key={days} value={days}>{days}{zh ? ' 个交易日' : ' sessions'}</option>)}
        </select>
      </label>
      <label>{zh ? '样本' : 'Universe'}
        <select value={universe} onChange={(e) => { setUniverse(e.target.value as SeatRankUniverse); setVisible(pageSize) }}>
          {universes.map((value) => <option key={value} value={value}>{names[value]}</option>)}
        </select>
      </label>
      <label>{zh ? '查找席位' : 'Search seats'}
        <input type="search" value={search} onChange={(e) => { setSearch(e.target.value); setVisible(pageSize) }} />
      </label>
      {['彩田路', '紫阳东路'].map((name) => <button type="button" className="filter-chip" key={name}
        onClick={() => { setSearch(name); setVisible(pageSize) }}>{name}</button>)}
    </div>
    {error && <p className="banner-error" role="alert">{error} <button type="button" onClick={() => setRevision((n) => n + 1)}>{zh ? '重试' : 'Retry'}</button></p>}
    {!data && !error && <p className="muted-line" role="status">{zh ? '读取席位排行…' : 'Loading seat rankings…'}</p>}
    {data && <>
      <p className="muted-line" role="status">
        {data.dates.length ? `${data.dates.at(-1)} ~ ${data.dates[0]} · ` : ''}
        {zh
          ? `已覆盖 ${data.coveredDates.length}/${data.window} 日 · 买榜样本 ${data.eligibleBuyStockDays} 个股票交易日`
          : `${data.coveredDates.length}/${data.window} sessions covered · ${data.eligibleBuyStockDays} buy-list stock-days`}
        {data.pendingDates.length > 0 && (zh ? ` · 正在补齐 ${data.pendingDates.length} 日` : ` · Loading ${data.pendingDates.length} more`)}
      </p>
      <p className="muted-line">{zh ? '买榜／卖榜按股票和交易日分别去重。覆盖率的分母为已覆盖日内符合筛选条件、出现在单日买榜上的股票交易日数。' : 'Each side counts a stock once per session. Share uses eligible single-day buy-list stock-days on covered dates.'}</p>
      {data.sources.length > 0 && <p className="muted-line">{zh ? '涨停池来源 ' : 'Limit-up sources '}{data.sources.join(' · ')}</p>}
      {data.missingDates.length > 0 && <details>
        <summary>{zh ? `${data.missingDates.length} 日数据缺口` : `${data.missingDates.length} missing sessions`}</summary>
        <ul>{data.missingDates.map((day) => <li key={day.date}>{day.date} · {day.reason}</li>)}</ul>
        <button type="button" className="filter-chip" onClick={() => setRevision((n) => n + 1)}>{zh ? '重新检查' : 'Check again'}</button>
      </details>}
      {!entries.length && !data.pendingDates.length && <p className="muted-line">{zh ? '已覆盖数据中未找到匹配的营业部' : 'No matching brokerage in covered data'}</p>}
      {!!entries.length && <div className="seat-rankings-scroll"><table>
        <thead><tr>{['#', zh ? '营业部' : 'Brokerage', zh ? '买榜' : 'Buy list', zh ? '卖榜' : 'Sell list', zh ? '活跃天数' : 'Active days', zh ? '买榜覆盖率' : 'Buy share'].map((text) => <th key={text} scope="col">{text}</th>)}</tr></thead>
        <tbody>{entries.slice(0, visible).map((entry) => <tr key={entry.seat}>
          <td>{entry.rank}</td>
          <td><button type="button" className="seat-rankings-link" aria-expanded={seat === entry.seat}
            onClick={() => { setSeat(seat === entry.seat ? undefined : entry.seat); setEventVisible(pageSize) }}>{entry.seat}</button></td>
          <td>{entry.buyCount}</td><td>{entry.sellCount}</td><td>{entry.activeDays}</td><td>{formatPct(entry.buyShare)}</td>
        </tr>)}</tbody>
      </table></div>}
      {entries.length > visible && <button type="button" className="filter-chip" onClick={() => setVisible((n) => n + pageSize)}>{zh ? '更多席位' : 'More seats'}</button>}
      {seat && !!data.events.length && <section className="seat-rankings-detail">
        <h3>{seat}</h3>
        <SeatSummary key={`${summaryQuery}:${data.coveredDates.length}`} query={summaryQuery.toString()} zh={zh} />
        <div className="seat-rankings-scroll"><table>
          <thead><tr>{(zh ? ['日期', '股票', '板数', '买榜金额（元）', '卖榜金额（元）', '上榜原因', '反馈（以事件日收盘为基准）']
            : ['Date', 'Stock', 'Boards', 'Buy (CNY)', 'Sell (CNY)', 'Reasons', 'Returns from event close']).map((text) => <th key={text} scope="col">{text}</th>)}</tr></thead>
          <tbody>{data.events.slice(0, eventVisible).map((event) => <tr key={`${seat}:${event.date}:${event.code}`}>
            <td>{event.date}</td><td>{event.stock} {event.code}</td><td>{event.boards}</td>
            <td>{amount(event.buyAmount)}</td><td>{amount(event.sellAmount)}</td><td title={event.reportedSeats?.join(' / ')}>{event.reasons.join(' / ')}</td>
            <td><SeatEventFeedback event={event} zh={zh} /></td>
          </tr>)}</tbody>
        </table></div>
        {data.events.length > eventVisible && <button type="button" className="filter-chip" onClick={() => setEventVisible((n) => n + pageSize)}>{zh ? '更多明细' : 'More events'}</button>}
      </section>}
    </>}
  </section>
}

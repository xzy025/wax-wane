import { useState, type ReactNode } from 'react'
import { ArrowClockwise, ArrowUp, ArrowDown, ChartBar } from 'phosphor-react'
import { useMoneyFlow, useTradingDates, type LhbStock, type ResonanceStock, type Seat } from '../hooks/useMoneyFlow'
import MarketDatePicker, { getLastTradingDay } from '../components/MarketDatePicker'
import SeatRankingsPanel from './SeatRankingsPanel'
import { GlassLayer, GlassLens } from '../components/liquid-glass'
import type { Translation } from '../types'

const TRACK_OPTICS = { pointerLight: false }

interface MoneyFlowViewProps {
  t: Translation
  language: 'zh' | 'en'
}

type FlowFilter = 'all' | 'inflow' | 'outflow'
type Period = 1 | 3 | 5

/** A-share convention: red = up/inflow, green = down/outflow. Null/0 → neutral. */
function colorClass(n: number | null): string {
  if (n == null || n === 0) return ''
  return n > 0 ? 'positive-text' : 'negative-text'
}

function fmtPct(n: number | null): string {
  if (n == null) return '—'
  return `${n >= 0 ? '+' : ''}${n.toFixed(2)}%`
}

/** 元 → 亿(≥1亿) / 万，带符号。 */
function fmtYi(yuan: number): string {
  const sign = yuan < 0 ? '-' : ''
  const abs = Math.abs(yuan)
  if (abs >= 1e8) return `${sign}${(abs / 1e8).toFixed(2)}亿`
  return `${sign}${(abs / 1e4).toFixed(0)}万`
}

function emHref(code: string): string {
  return `https://quote.eastmoney.com/${code.startsWith('6') ? 'sh' : 'sz'}${code}.html`
}

export default function MoneyFlowView({ t, language }: MoneyFlowViewProps) {
  const [period, setPeriod] = useState<Period>(1)
  const [date, setDate] = useState('') // '' → latest trading day
  const { dates, latest } = useTradingDates()
  const { data, loading, error, lastUpdated, refresh } = useMoneyFlow(date || undefined, period)
  const [flow, setFlow] = useState<FlowFilter>('all')
  const [concept, setConcept] = useState<string | null>(null) // null → 全部
  const [showSeatRankings, setShowSeatRankings] = useState(false)

  const m = t.moneyflow
  const selectedDate = date || data?.tradeDate || latest || getLastTradingDay()
  // An empty provisional response is not a verified zero-flow observation.
  const summary = data && (data.buy.length || data.sell.length ||
    data.quality === 'verified' || data.status === 'complete') ? data.summary : null

  // 概念太多会糊成墙：只保留出现 ≥2 次的共性概念作筛选 chips。
  const conceptChips = (data?.concepts ?? []).filter((c) => c.count >= 2)
  // 切换窗口后标签可能不全，不让已消失的筛选项把整张榜藏起来。
  const activeConcept = conceptChips.some((c) => c.name === concept) ? concept : null
  const matchConcept = (s: LhbStock) => !activeConcept || s.concepts.includes(activeConcept)
  const buy = (data?.buy ?? []).filter(matchConcept)
  const sell = (data?.sell ?? []).filter(matchConcept)
  const resonance = (data?.resonance ?? []).filter(matchConcept)
  const totalCount = (data?.buy.length ?? 0) + (data?.sell.length ?? 0)

  const showBuy = flow !== 'outflow'
  const showSell = flow !== 'inflow'
  const boardCols = (showBuy ? 2 : 0) + (showSell ? 1 : 0)

  return (
    <section className="view-stack moneyflow-view">
      <div className="panel-title themes-toolbar">
        <h2>{m.title}</h2>
        <MarketDatePicker
          selectedDate={selectedDate}
          onSelect={setDate}
          onRefresh={refresh}
          t={t}
          availableDates={dates.size ? dates : undefined}
        />
        {lastUpdated && (
          <span className="themes-updated">
            {loading ? '…' : `${m.lastUpdated} ${lastUpdated.toLocaleTimeString()}`}
          </span>
        )}
      </div>

      <p className="muted-line">{m.hint}</p>

      <div className="dt-filter">
        <button type="button" className={`seg-btn ${showSeatRankings ? 'active' : ''}`}
          aria-expanded={showSeatRankings} onClick={() => setShowSeatRankings((value) => !value)}>
          {language === 'zh' ? '涨停席位排行' : 'Limit-up seat rankings'}
        </button>
      </div>
      {showSeatRankings && <SeatRankingsPanel date={date || undefined} language={language} />}

      {data && (
        <p className="muted-line" role="status">
          {[
            m.tradeDate + ' ' + data.tradeDate,
            data.windowDates && period > 1 && data.windowDates.join(' / '),
            data.status === 'provisional' && m.provisional,
            data.status === 'complete' && m.complete,
            data.fromSnapshot && m.saved,
            data.source === 'exchange' && m.exchange,
            data.quality === 'partial' && m.partial,
            data.quality === 'legacy' && m.legacy,
            data.archiveError && m.archiveError,
          ].filter(Boolean).join(' · ')}
        </p>
      )}
      {error && <div className="banner-error">{data ? m.previous : m.loadFail}</div>}

      <div className="dt-segs">
        <div className="seg-group lg-seg-group" role="radiogroup" aria-label={m.periodLabel} data-glass-host="">
          <GlassLayer surface="hybrid" swell={false} pull={false} optics={TRACK_OPTICS} />
          <GlassLens value={String(period)} />
          {([1, 3, 5] as Period[]).map((p) => (
            <button
              key={p}
              type="button"
              role="radio"
              aria-checked={period === p}
              className={`seg-btn lg-seg-btn ${period === p ? 'active' : ''}`}
              onClick={() => setPeriod(p)}
            >
              {period === p && <span data-glass-highlight="" className="lg-lens-highlight" />}
              <span className="lg-segmented-text">
                {p === 1 ? m.periods.today : p === 3 ? m.periods.d3 : m.periods.d5}
              </span>
            </button>
          ))}
        </div>
      </div>

      {/* 汇总 */}
      <div className="dt-summary">
        <Stat label={m.summary.inflowCount} value={summary?.inflowCount == null ? '—' : `${summary.inflowCount}${m.stocksUnit}`} tone="up" />
        <Stat label={m.summary.outflowCount} value={summary?.outflowCount == null ? '—' : `${summary.outflowCount}${m.stocksUnit}`} tone="down" />
        <Stat label={m.summary.totalInflow} value={summary?.totalInflow == null ? '—' : fmtYi(summary.totalInflow)} tone="up" />
        <Stat label={m.summary.totalOutflow} value={summary?.totalOutflow == null ? '—' : fmtYi(summary.totalOutflow)} tone="down" />
      </div>

      {/* 筛选：净流入/净流出 + 概念 */}
      <div className="dt-filter">
        <div className="seg-group lg-seg-group" role="radiogroup" aria-label={m.filter.all} data-glass-host="">
          <GlassLayer surface="hybrid" swell={false} pull={false} optics={TRACK_OPTICS} />
          <GlassLens value={flow} />
          {(['all', 'inflow', 'outflow'] as FlowFilter[]).map((f) => (
            <button
              key={f}
              type="button"
              role="radio"
              aria-checked={flow === f}
              className={`seg-btn lg-seg-btn ${flow === f ? 'active' : ''}`}
              onClick={() => setFlow(f)}
            >
              {flow === f && <span data-glass-highlight="" className="lg-lens-highlight" />}
              <span className="lg-segmented-text">{m.filter[f]}</span>
            </button>
          ))}
        </div>
        {conceptChips.length > 0 && (
          <div className="dt-chips">
            <button
              type="button"
              className={`filter-chip ${activeConcept === null ? 'active' : ''}`}
              onClick={() => setConcept(null)}
            >
              {m.conceptAll} ({totalCount})
            </button>
            {conceptChips.map((c) => (
              <button
                key={c.name}
                type="button"
                className={`filter-chip ${activeConcept === c.name ? 'active' : ''}`}
                onClick={() => setConcept(activeConcept === c.name ? null : c.name)}
              >
                {c.name} ({c.count})
              </button>
            ))}
          </div>
        )}
      </div>

      {!data ? (
        <MoneyFlowEmpty loading={loading} message={m.noData} hint={m.hint} refreshLabel={m.refresh} onRefresh={refresh} />
      ) : totalCount === 0 ? (
        <MoneyFlowEmpty message={m.noData} hint={m.hint} refreshLabel={m.refresh} onRefresh={refresh} />
      ) : (
        <div className={`dt-board cols-${boardCols}`}>
          {showBuy && (
            <Column title={m.buyTitle} count={buy.length} dir="up">
              {buy.map((s) => (
                <LhbCard key={s.code} s={s} t={t} showDays={period > 1} />
              ))}
            </Column>
          )}
          {showBuy && (
            <Column title={m.resonanceTitle} count={resonance.length} dir="up">
              {resonance.length === 0 ? (
                <p className="muted-line dt-resonance-empty">{m.resonanceEmpty}</p>
              ) : (
                resonance.map((s) => <LhbCard key={s.code} s={s} t={t} showDays={period > 1} resonance={s} />)
              )}
            </Column>
          )}
          {showSell && (
            <Column title={m.sellTitle} count={sell.length} dir="down">
              {sell.map((s) => (
                <LhbCard key={s.code} s={s} t={t} showDays={period > 1} />
              ))}
            </Column>
          )}
        </div>
      )}
    </section>
  )
}

function MoneyFlowEmpty({
  loading,
  message,
  hint,
  refreshLabel,
  onRefresh,
}: {
  loading?: boolean
  message: string
  hint: string
  refreshLabel: string
  onRefresh: () => void
}) {
  return (
    <div className={`tab-empty-state moneyflow-empty${loading ? ' is-loading' : ''}`} role="status">
      <span className="tab-empty-icon"><ChartBar size={20} aria-hidden="true" /></span>
      <div>
        <strong>{loading ? '…' : message}</strong>
        <p>{hint}</p>
      </div>
      <button type="button" className="text-button" onClick={onRefresh} disabled={loading}>
        <ArrowClockwise size={15} className={loading ? 'spin' : ''} aria-hidden="true" />
        {refreshLabel}
      </button>
    </div>
  )
}

function Stat({ label, value, tone }: { label: string; value: string; tone: 'up' | 'down' }) {
  return (
    <div className="dt-stat">
      <span className="dt-stat-label">{label}</span>
      <span className={`dt-stat-value mono ${tone === 'up' ? 'positive-text' : 'negative-text'}`}>{value}</span>
    </div>
  )
}

function Column({
  title,
  count,
  dir,
  children,
}: {
  title: string
  count: number
  dir: 'up' | 'down'
  children: ReactNode
}) {
  return (
    <div className="dt-col">
      <h3 className={`dt-col-head ${dir === 'up' ? 'positive-text' : 'negative-text'}`}>
        {dir === 'up' ? <ArrowUp size={15} weight="bold" /> : <ArrowDown size={15} weight="bold" />}
        {title} <small>({count})</small>
      </h3>
      <div className="dt-col-body">{children}</div>
    </div>
  )
}

function LhbCard({
  s,
  t,
  showDays,
  resonance,
}: {
  s: LhbStock
  t: Translation
  showDays: boolean
  resonance?: ResonanceStock
}) {
  const m = t.moneyflow
  const up = s.netAmt >= 0
  return (
    <article className={`dt-card ${up ? 'is-buy' : 'is-sell'}`}>
      <div className="dt-card-head">
        <span className="dt-name">
          <a href={emHref(s.code)} target="_blank" rel="noreferrer" className="theme-stock-name">
            {s.name}
          </a>
          <small>{s.code}</small>
          {showDays && (
            <span className="dt-days">
              {m.daysOnBoard} {s.days}
              {m.daysSuffix}
            </span>
          )}
        </span>
        <span className={`dt-net mono ${colorClass(s.netAmt)}`}>
          {up ? '↑' : '↓'} {fmtYi(s.netAmt)}
        </span>
      </div>

      <div className="dt-card-sub">
        <span className={`mono ${colorClass(s.changePct)}`}>{fmtPct(s.changePct)}</span>
        <span className="dt-deal">
          {m.dealAmt} <b className="mono">{fmtYi(s.dealAmt)}</b>
        </span>
      </div>

      {s.reason && (
        <p className="dt-reason" title={s.reason}>
          <span className="dt-reason-label">{m.reasonLabel}</span>
          {s.reason}
        </p>
      )}

      {resonance && (
        <div className="dt-card-sub dt-resonance">
          <span className="dt-resonance-buy">
            {m.resonanceBuy} <b className="mono positive-text">{fmtYi(resonance.resonanceBuyAmt)}</b>
          </span>
          <span>
            {m.instNet} <b className={`mono ${colorClass(resonance.instNet)}`}>{fmtYi(resonance.instNet)}</b>
          </span>
          <span>
            {m.hotNet} <b className={`mono ${colorClass(resonance.hotNet)}`}>{fmtYi(resonance.hotNet)}</b>
          </span>
        </div>
      )}

      <SeatRow label={m.buySeats} seats={s.buySeats} tone="up" />
      <SeatRow label={m.sellSeats} seats={s.sellSeats} tone="down" />

      <div className="dt-card-foot">
        {s.concepts.length > 0 && (
          <div className="dt-tags">
            {s.concepts.map((c) => (
              <span className="dt-tag" key={c}>
                {c}
              </span>
            ))}
          </div>
        )}
        <a href={emHref(s.code)} target="_blank" rel="noreferrer" className="dt-quote-link">
          {m.quote}
        </a>
      </div>
    </article>
  )
}

function SeatRow({ label, seats, tone }: { label: string; seats: Seat[]; tone: 'up' | 'down' }) {
  if (seats.length === 0) return null
  return (
    <div className="dt-seats">
      <span className="dt-seats-label">{label}</span>
      <span className="dt-seat-list">
        {seats.map((seat, i) => (
          <span className={`dt-seat ${tone === 'up' ? 'is-buy' : 'is-sell'}`} key={`${seat.name}-${i}`}>
            {seat.name}
            <b className="mono">{fmtYi(seat.amount)}</b>
          </span>
        ))}
      </span>
    </div>
  )
}

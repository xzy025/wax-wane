import { useEffect, useState, type MouseEvent } from 'react'
import { CaretDown, ChartLineUp, CaretLeft, CaretRight } from 'phosphor-react'
import type { RelayTrendDay as Day } from '../../../shared/relayFive'
import './RelayTrend.css'

type Field = Exclude<keyof Day, 'date' | 'method' | 'audit' | 'poolSource'>
type Series = { field: Field; name: string; color: string; bar?: boolean }
type Plot = { title: string; series: Series[] }
const plots: Plot[] = [
  {
    title: '涨停结构 · 家',
    series: [
      { field: 'up', name: '涨停', color: '#ff7979' },
      { field: 'first', name: '首板', color: '#ffb454' },
      { field: 'consecutive', name: '连板', color: '#b89bff' },
    ],
  },
  {
    title: '两市成交额 · 万亿',
    series: [{ field: 'turnover', name: '量能', bar: true, color: '#6aa9f8' }],
  },
  { title: '炸板率 · %', series: [{ field: 'brokenRate', name: '炸板率', color: '#ffad58' }] },
  {
    title: '连板高度 · 板',
    series: [
      { field: 'high', name: '最高板', color: '#ff747e', bar: true },
      { field: 'emotion', name: '情绪高度', color: '#53cbf7' },
    ],
  },
  {
    title: '昨涨停今表现 · %',
    series: [
      { field: 'proxyPct', name: '880863', color: '#ff965c', bar: true },
      { field: 'equal', name: '昨板等权', color: '#70bdff' },
    ],
  },
  {
    title: '晋级率 · %',
    series: [
      { field: 'promotion', name: '总晋级', color: '#bc9aff' },
      { field: 'oneToTwo', name: '一进二', color: '#ffab53' },
      { field: 'twoToThree', name: '二进三', color: '#4bcde8' },
    ],
  },
]
const summary: [Field, string, string][] = [
  ['high', '最高板', '板'],
  ['consecutive', '连板家数', '家'],
  ['promotion', '总晋级率', '%'],
  ['brokenRate', '炸板率', '%'],
  ['proxyPct', '昨涨停 · 指数代理', '%'],
]
function display(v: number | null, unit = '') {
  return v === null ? '—' : v + unit
}
function change(day: Day, prev: Day | undefined, key: Field, unit: string) {
  if (key === 'brokenRate' && prev && day.poolSource !== prev.poolSource) return '口径切换'
  const v = day[key],
    p = prev?.[key]
  if (v === null || p == null) return '—'
  const diff = Number((v - p).toFixed(2))
  return diff === 0
    ? '持平'
    : (diff > 0 ? '↑ ' : '↓ ') + Math.abs(diff) + (unit === '%' ? 'pt' : unit)
}
function get(day: Day, field: Field) {
  const n = day[field]
  return n !== null && field === 'turnover' ? n / 10000 : n
}
function point(i: number, n: number) {
  return (100 * (i + 0.5)) / n
}
function ticks(days: Day[], active: number) {
  const every = Math.max(1, Math.ceil(days.length / 8))
  return (
    <div className="rt-dates" aria-hidden="true">
      {days.map((day, i) =>
        (i % every === 0 && Math.abs(active - i) > days.length / 12) || i === active ? (
          <span
            className={
              i === active
                ? 'rt-current'
                : i % (every * 2) === 0 && Math.abs(active - i) > days.length / 5
                  ? 'rt-major'
                  : ''
            }
            key={day.date}
            style={{ left: point(i, days.length) + '%' }}
          >
            {day.date.slice(5)}
          </span>
        ) : null,
      )}
    </div>
  )
}

function ChartRow({
  plot,
  days,
  active,
  move,
  lock,
}: {
  plot: Plot
  days: Day[]
  active: number
  move: (index: number) => void
  lock: (index: number) => void
}) {
  const [hidden, setHidden] = useState<Field[]>([])
  const series = plot.series.filter((s) => !hidden.includes(s.field))
  const day = days[active]
  const numbers = series
    .flatMap((s) => days.map((d) => get(d, s.field)))
    .filter((v): v is number => v !== null)
  const max = Math.max(0, ...numbers),
    min = Math.min(0, ...numbers)
  const step = max - min > 100 ? 50 : max - min > 20 ? 10 : max - min > 4 ? 2 : 1
  const hi = Math.ceil(max / step) * step || (min < 0 ? 0 : 1)
  const lo = Math.floor(min / step) * step
  const y = (n: number) => (100 * (hi - n)) / (hi - lo)
  const cursor = point(active, days.length)
  const indexAt = (e: MouseEvent<HTMLDivElement>) => {
    const bounds = e.currentTarget.getBoundingClientRect()
    return Math.min(
      days.length - 1,
      Math.max(0, Math.floor(((e.clientX - bounds.left) / bounds.width) * days.length)),
    )
  }
  return (
    <div className="rt-row">
      <div className="rt-labels">
        <strong>{plot.title}</strong>
        {plot.series.map(({ field, name, color }) => {
          const on = !hidden.includes(field)
          const n = get(day, field)
          const label = (
            <>
              <i
                style={{
                  background:
                    field === 'proxyPct'
                      ? 'linear-gradient(90deg,var(--red) 50%,var(--green) 50%)'
                      : color,
                }}
              />
              {name}
              <b>{n === null ? '—' : field === 'turnover' ? n.toFixed(4) : n}</b>
            </>
          )
          return plot.series.length === 1 ? (
            <span key={field}>{label}</span>
          ) : (
            <button
              type="button"
              key={field}
              aria-pressed={on}
              disabled={on && series.length === 1}
              title={on ? '隐藏' + name : '显示' + name}
              onClick={() => setHidden(on ? [...hidden, field] : hidden.filter((f) => f !== field))}
            >
              {label}
            </button>
          )
        })}
        {plot.series[0].field === 'brokenRate' && <small>炸板 {display(day.broken, '家')}</small>}
        {plot.series[0].field === 'proxyPct' && (
          <small>
            成分 ↑{display(day.advancers)} ↓{display(day.decliners)}
          </small>
        )}
      </div>
      <div
        className="rt-plot"
        onPointerMove={(e) => {
          if (e.pointerType === 'mouse') move(indexAt(e))
        }}
        onClick={(e) => lock(indexAt(e))}
      >
        {[hi, lo < 0 && hi > 0 ? 0 : (hi + lo) / 2, lo].map((t) => (
          <span className="rt-grid" style={{ top: y(t) + '%' }} key={t}>
            <span>{t}</span>
          </span>
        ))}
        {lo < 0 && hi > 0 && <span className="rt-zero" style={{ top: y(0) + '%' }} />}
        <span
          className="rt-guide"
          style={{ left: cursor + '%', width: Math.min(6, 95 / days.length) + '%' }}
        />
        {!numbers.length && <span className="rt-empty">区间内暂无读数</span>}
        {series.map(({ field, bar, color }) => {
          let drawing = false
          const values = days.map((d) => get(d, field))
          const path = values
            .map((v, i) => {
              if (v === null) {
                drawing = false
                return ''
              }
              const boundary =
                field === 'brokenRate' && days[i - 1]?.poolSource !== days[i].poolSource
              const cmd = drawing && !boundary ? 'L' : 'M'
              drawing = true
              return cmd + point(i, days.length) + ' ' + y(v)
            })
            .join(' ')
          return (
            <svg key={field} className="rt-svg" data-series={field} aria-hidden="true">
              {!bar && (
                <svg viewBox="0 0 100 100" preserveAspectRatio="none" overflow="visible">
                  <path
                    d={path}
                    stroke={color}
                    fill="none"
                    vectorEffect="non-scaling-stroke"
                    strokeWidth="2"
                    strokeLinejoin="round"
                  />
                </svg>
              )}
              {values.map((v, i) => {
                if (v === null) return null
                const x = point(i, days.length)
                const w = Math.min(4, 56 / days.length)
                if (bar)
                  return (
                    <rect
                      key={i}
                      x={x - w / 2 + '%'}
                      y={Math.min(y(0), y(v)) + '%'}
                      width={w + '%'}
                      height={Math.abs(y(0) - y(v)) + '%'}
                      rx="2"
                      fill={field === 'proxyPct' ? (v >= 0 ? 'var(--red)' : 'var(--green)') : color}
                      opacity={i === active ? 1 : 0.64}
                    />
                  )
                const conversion =
                  ['promotion', 'oneToTwo', 'twoToThree'].includes(field) && days[i].method === 'c'
                return (
                  <circle
                    key={i}
                    cx={x + '%'}
                    cy={y(v) + '%'}
                    r={active === i ? 4 : days.length > 32 ? 1.7 : 2.7}
                    fill={conversion ? 'var(--surface)' : color}
                    stroke={active === i ? 'var(--ink)' : color}
                    strokeWidth="1.4"
                  />
                )
              })}
            </svg>
          )
        })}
      </div>
    </div>
  )
}

function TrendChart({
  archive,
  source,
  cutoff,
}: {
  archive: Day[]
  source: string
  cutoff: string
}) {
  const [size, setSize] = useState(15)
  const [open, setOpen] = useState(true)
  const [pinned, setPinned] = useState<number | null>(null)
  const [hover, setHover] = useState<number | null>(null)
  const days = size ? archive.slice(-size) : archive
  const active = pinned ?? hover ?? days.length - 1
  const day = days[active]
  const prev = archive[archive.length - days.length + active - 1]
  function select(i: number | null) {
    setPinned(i)
    setHover(null)
  }
  const latest = days[days.length - 1].date
  return (
    <section className="relay-trend" aria-label="五数趋势图">
      <header>
        <button
          type="button"
          className="rt-title"
          onClick={() => setOpen(!open)}
          aria-expanded={open}
        >
          <ChartLineUp size={20} weight="bold" />
          五数趋势图
          <CaretDown size={14} />
        </button>
        <span className="rt-range">
          {days[0].date} — {latest} · {days.length} 日
        </span>
        {latest !== cutoff && <span className="rt-stale">档案截至 {latest}</span>}
        <div className="rt-windows">
          {[15, 30, 0].map((n) => (
            <button
              key={n}
              type="button"
              aria-pressed={size === n}
              onClick={() => {
                select(null)
                setSize(n)
              }}
            >
              {n ? n + ' 日' : '全部'}
            </button>
          ))}
        </div>
      </header>
      <div className="rt-overview">
        <div className="rt-select">
          <div>
            <button
              type="button"
              aria-label="上一档案日"
              disabled={!active}
              onClick={() => select(active - 1)}
            >
              <CaretLeft />
            </button>
            <b>{day.date}</b>
            <button
              type="button"
              aria-label="下一档案日"
              disabled={active === days.length - 1}
              onClick={() => select(active + 1)}
            >
              <CaretRight />
            </button>
          </div>
          {pinned !== null ? (
            <button type="button" className="rt-release" onClick={() => select(null)}>
              解除锁定
            </button>
          ) : (
            <small>较前一档案日</small>
          )}
        </div>
        {summary.map(([field, name, unit]) => (
          <div className="rt-kpi" key={field}>
            <span>{name}</span>
            <div>
              <b>{display(day[field], unit)}</b>
              <small>{change(day, prev, field, unit)}</small>
            </div>
          </div>
        ))}
      </div>
      {open && (
        <>
          <div className="rt-caption">
            <span>家数含 ST、北交所 · 晋级剔除两者 · 炸板率换源处断线</span>
            <span>
              当日晋级率{' '}
              {day.method === 'e' ? '● 逐票交集' : day.method === 'c' ? '○ 分档换算' : '取法未核'}
            </span>
            <span>移动对照 · 点击锁定 · 点图例显隐</span>
          </div>
          {day.audit && (
            <div className="rt-caption">
              <span>
                {day.date} · {day.audit}
              </span>
            </div>
          )}
          <div className="rt-body" onPointerLeave={() => setHover(null)}>
            {ticks(days, active)}
            {plots.map((plot) => (
              <ChartRow
                key={plot.title}
                plot={plot}
                days={days}
                active={active}
                move={setHover}
                lock={(i) => select(i === pinned ? null : i)}
              />
            ))}
            {ticks(days, active)}
          </div>
          <details className="rt-source">
            <summary>数据口径与来源 · 历史参考，缺值断线</summary>
            <p>
              涨停 = 首板 + 连板。炸板率按炸板家数 ÷（涨停家数 +
              炸板家数）计算。情绪高度剔除重组一字。成交额按亿元换算为万亿元。
            </p>
            <p>
              880863
              为指数代理，昨板等权另列。成分涨跌家数不含平盘。晋级率实心点为逐票交集，空心点为分档换算。pt
              为百分点。
            </p>
            <p>
              工作台原值优先。补采优先使用通达信选股器的成对名单。日线复算按当前沪深北名单、未复权前收及最高价识别触板，收盘低于涨停价计炸板，无法判断收盘封单。除权、停复牌及历史名单变化可能造成差异。等权要求昨涨停股涨幅全覆盖。补采情绪高度仅在最高板中有非一字板时显示。仅供历史研究。
            </p>
            <code>{source}</code>
          </details>
        </>
      )}
    </section>
  )
}

export default function RelayTrend({ date, refreshKey }: { date: string; refreshKey: number }) {
  const [archive, setArchive] = useState<{ days: Day[]; source: string }>()
  const [error, setError] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    async function load() {
      try {
        const res = await fetch('/api/relay/trend', {
          signal: controller.signal,
          cache: 'no-store',
        })
        const data = await res.json()
        if (!res.ok || !Array.isArray(data?.days)) throw new Error(data?.error || '五数档案不可用')
        if (!controller.signal.aborted) {
          setArchive(data)
          setError('')
        }
      } catch (e) {
        if (!controller.signal.aborted)
          setError(e instanceof Error ? e.message : '五数档案读取失败')
      }
    }
    void load()
    return () => controller.abort()
  }, [refreshKey])
  if (error) return <div className="rt-notice">五数趋势图 · {error}</div>
  if (!archive) return <div className="rt-notice">正在读取五数趋势…</div>
  const days = archive.days.filter((d) => d.date <= date)
  if (!days.length) return <div className="rt-notice">五数趋势图 · 截至 {date} 暂无历史记录</div>
  return (
    <TrendChart
      key={date + '-' + archive.source}
      archive={days}
      source={archive.source}
      cutoff={date}
    />
  )
}

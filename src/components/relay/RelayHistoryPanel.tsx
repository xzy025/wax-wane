import { useCallback, useEffect, useState } from 'react'
import { CaretDown, Notebook } from 'phosphor-react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import {
  listRelayHistory,
  getRelayHistory,
  type RelayHistory as Report,
  type RelayKind as Kind,
} from '../../services/relayHistory'
import './RelayHistoryPanel.css'
import { RelayFivePanel } from './RelayFivePanel'

type Archive = Awaited<ReturnType<typeof listRelayHistory>>

function useArchiveRead<T>(read: (signal: AbortSignal) => Promise<T>) {
  const [data, setData] = useState<T>()
  const [error, setError] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    read(controller.signal).then(
      (result) => {
        if (!controller.signal.aborted) setData(result)
      },
      (reason) => {
        if (!controller.signal.aborted)
          setError(reason instanceof Error ? reason.message : '读取档案失败')
      },
    )
    return () => controller.abort()
  }, [read])
  return { data, error }
}

function ReportBody({
  report,
  openPlan,
  zh,
}: {
  report: Report
  openPlan: (date: string) => void
  zh: boolean
}) {
  const [index, setIndex] = useState(0)
  const section = report.sections[index]
  const signalDate = report.signalDate
  return (
    <>
      <div className="relay-history-row">
        <span>{report.sourceFile}</span>
        <details>
          <summary>SHA256 · {report.sourceHash.slice(0, 12)}</summary>
          <code>{report.sourceHash}</code>
        </details>
        {report.kind === 'auction' &&
          (signalDate && report.planAvailable ? (
            <button type="button" onClick={() => openPlan(signalDate)}>
              {zh ? '查看关联预案' : 'View linked plan'} · {signalDate}
            </button>
          ) : (
            <span className="relay-history-warning">
              {zh ? '无可核对的关联预案' : 'Linked plan unavailable'} {signalDate}
            </span>
          ))}
      </div>
      {report.warnings.map((warning, i) => (
        <div className="relay-history-warning" key={i}>
          {warning}
        </div>
      ))}
      {report.kind === 'plan' && report.five && <RelayFivePanel five={report.five} />}
      {section ? (
        <>
          <label className="relay-history-row">
            {zh ? '章节' : 'Section'}
            <select value={index} onChange={(event) => setIndex(Number(event.target.value))}>
              {report.sections.map((item, i) => (
                <option key={i} value={i}>
                  {item.title}
                </option>
              ))}
            </select>
          </label>
          <article key={index} lang="zh-CN" aria-label={section.title}>
            <strong>{section.title}</strong>
            <ReactMarkdown
              remarkPlugins={[remarkGfm]}
              skipHtml
              disallowedElements={['a', 'img']}
              unwrapDisallowed
              components={{
                table: ({ children }) => (
                  <div className="relay-history-table">
                    <table>{children}</table>
                  </div>
                ),
              }}
            >
              {section.body}
            </ReactMarkdown>
          </article>
        </>
      ) : (
        <span>{zh ? '此档案没有可展示的章节' : 'No sections available'}</span>
      )}
    </>
  )
}

function ReportReader({
  kind,
  date,
  openPlan,
  zh,
}: {
  kind: Kind
  date: string
  openPlan: (date: string) => void
  zh: boolean
}) {
  // The reader is keyed by kind and date, so older text cannot linger under a new date.
  const read = useCallback(
    (signal: AbortSignal) => getRelayHistory(kind, date, signal),
    [kind, date],
  )
  const { data, error } = useArchiveRead(read)
  if (error) return <span role="alert">{error}</span>
  if (!data) return <span role="status">{zh ? '正在读取档案…' : 'Reading archive…'}</span>
  return <ReportBody report={data} openPlan={openPlan} zh={zh} />
}

function ArchivePicker({ archive, zh }: { archive: Archive; zh: boolean }) {
  const [kind, setKind] = useState<Kind>(archive.plans.length ? 'plan' : 'auction')
  const [selection, setSelection] = useState({
    plan: archive.plans[0],
    auction: archive.auctions[0],
  })
  const dates = kind === 'plan' ? archive.plans : archive.auctions
  const date = selection[kind]
  function openPlan(plan: string) {
    setSelection({ ...selection, plan })
    setKind('plan')
  }
  return (
    <>
      <div className="relay-history-row">
        <button type="button" aria-pressed={kind === 'plan'} onClick={() => setKind('plan')}>
          {zh ? '接力复盘' : 'Close plan'} · {archive.plans.length}
        </button>
        <button type="button" aria-pressed={kind === 'auction'} onClick={() => setKind('auction')}>
          {zh ? '竞价对表' : 'Auction'} · {archive.auctions.length}
        </button>
        {date && (
          <label>
            {zh ? '档案日期' : 'Archive date'}
            <select
              value={date}
              onChange={(event) => setSelection({ ...selection, [kind]: event.target.value })}
            >
              {dates.map((day) => (
                <option key={day}>{day}</option>
              ))}
            </select>
          </label>
        )}
      </div>
      {date ? (
        <ReportReader key={kind + date} kind={kind} date={date} openPlan={openPlan} zh={zh} />
      ) : (
        <span role="status">{zh ? '未找到该类档案' : 'No archives for this view'}</span>
      )}
    </>
  )
}

function ArchiveReader({ zh }: { zh: boolean }) {
  const { data, error } = useArchiveRead(listRelayHistory)
  if (error) return <span role="alert">{error}</span>
  if (!data) return <span role="status">{zh ? '正在读取目录…' : 'Reading index…'}</span>
  return <ArchivePicker archive={data} zh={zh} />
}

export default function RelayHistoryPanel({ language }: { language: 'zh' | 'en' }) {
  const zh = language === 'zh'
  const [expanded, setExpanded] = useState(false)
  return (
    <section className="relay-history">
      <button
        type="button"
        className="relay-history-toggle"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        <Notebook size={18} />
        <strong>{zh ? '接力工作台' : 'Relay archive'}</strong>
        <span>
          {zh ? '接力复盘 / 竞价对表 · 只读研究' : 'Close plans / Auctions · Research only'}
        </span>
        <CaretDown size={16} />
      </button>
      {expanded && (
        <div className="relay-history-content">
          <div className="relay-history-warning">
            {zh
              ? '历史文档可能经过修订，原始行情未经独立验证。档案日期独立于天梯日期。'
              : 'Historical documents may include revisions. Quotes are unverified. Archive dates are independent of the ladder.'}
          </div>
          <ArchiveReader zh={zh} />
        </div>
      )}
    </section>
  )
}

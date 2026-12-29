import { useState, useRef, useEffect, useCallback } from 'react'
import { CaretLeft, CaretRight, ArrowClockwise } from 'phosphor-react'
import { GlassButton } from './liquid-glass'
import { todayStr, getLastTradingDay } from '../utils/marketHistory'
import type { Translation } from '../types'

export { getLastTradingDay }

interface MarketDatePickerProps {
  selectedDate: string
  onSelect: (date: string) => void
  onRefresh: () => void
  refreshDisabled?: boolean
  t: Translation
  /** 若提供，仅集合内的日期可选（用于屏蔽节假日；不提供则仅周末+30天范围校验，保持原行为）。 */
  availableDates?: Set<string>
}

function daysAgo(n: number): string {
  const d = new Date()
  d.setDate(d.getDate() - n)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function formatDisplay(date: string): string {
  const parts = date.split('-')
  return `${parts[0]}-${parts[1]}-${parts[2]}`
}

function isTradingDay(dateStr: string): boolean {
  const date = new Date(dateStr + 'T00:00:00')
  const day = date.getDay()
  // 0 = Sunday, 6 = Saturday
  return day !== 0 && day !== 6
}

function isSelectable(date: string, availableDates?: Set<string>): boolean {
  // 服务端交易日历是权威口径；调用方可传最近 N 个交易日，集合外（含周末、节假日、过期日）全禁用。
  if (availableDates) return availableDates.has(date)
  const now = new Date()
  const hours = now.getHours()
  const minutes = now.getMinutes()
  const isBeforePreMarket = hours < 9 || (hours === 9 && minutes < 15)

  // 如果在开盘前，最大可选日期是昨天
  const maxDate = isBeforePreMarket ? daysAgo(1) : todayStr()
  const minDate = daysAgo(30)
  if (date < minDate || date > maxDate || !isTradingDay(date)) return false
  return true
}

function getMonthDays(
  year: number,
  month: number,
): { day: number; dateStr: string; isCurrentMonth: boolean }[] {
  const firstDay = new Date(year, month, 1).getDay() // 0=Sun
  const daysInMonth = new Date(year, month + 1, 0).getDate()
  const days: { day: number; dateStr: string; isCurrentMonth: boolean }[] = []

  // Previous month padding
  const prevMonthDays = new Date(year, month, 0).getDate()
  for (let i = firstDay - 1; i >= 0; i--) {
    const d = prevMonthDays - i
    const m = month === 0 ? 12 : month
    const y = month === 0 ? year - 1 : year
    const dateStr = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
    days.push({ day: d, dateStr, isCurrentMonth: false })
  }

  // Current month
  for (let d = 1; d <= daysInMonth; d++) {
    const dateStr = `${year}-${String(month + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`
    days.push({ day: d, dateStr, isCurrentMonth: true })
  }

  // Next month padding
  const remaining = 42 - days.length
  for (let d = 1; d <= remaining; d++) {
    const m = month === 11 ? 1 : month + 2
    const y = month === 11 ? year + 1 : year
    const dateStr = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
    days.push({ day: d, dateStr, isCurrentMonth: false })
  }

  return days
}

const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六']

export default function MarketDatePicker({ selectedDate, onSelect, onRefresh, refreshDisabled, t, availableDates }: MarketDatePickerProps) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)

  // Calendar shows the month of the selected date
  const [calYear, setCalYear] = useState(() => {
    const parts = selectedDate.split('-')
    return parseInt(parts[0])
  })
  const [calMonth, setCalMonth] = useState(() => {
    const parts = selectedDate.split('-')
    return parseInt(parts[1]) - 1
  })

  // Sync calendar when selectedDate changes externally
  useEffect(() => {
    const parts = selectedDate.split('-')
    setCalYear(parseInt(parts[0]))
    setCalMonth(parseInt(parts[1]) - 1)
  }, [selectedDate])

  // Close on click/tap outside
  useEffect(() => {
    if (!open) return
    const handler = (e: Event) => {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    document.addEventListener('pointerdown', handler)
    document.addEventListener('mousedown', handler)
    return () => {
      document.removeEventListener('pointerdown', handler)
      document.removeEventListener('mousedown', handler)
    }
  }, [open])

  // Close on Escape
  useEffect(() => {
    if (!open) return
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  }, [open])

  const handleSelect = useCallback(
    (dateStr: string) => {
      if (isSelectable(dateStr, availableDates)) {
        onSelect(dateStr)
        setOpen(false)
      }
    },
    [onSelect, availableDates],
  )

  const prevMonth = () => {
    if (calMonth === 0) {
      setCalMonth(11)
      setCalYear(calYear - 1)
    } else {
      setCalMonth(calMonth - 1)
    }
  }

  const nextMonth = () => {
    if (calMonth === 11) {
      setCalMonth(0)
      setCalYear(calYear + 1)
    } else {
      setCalMonth(calMonth + 1)
    }
  }

  const days = getMonthDays(calYear, calMonth)
  const today = todayStr()

  return (
    <div className="date-picker lg-row-controls" ref={ref}>
      <GlassButton
        size="md"
        className="date-picker-btn"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {formatDisplay(selectedDate)}
      </GlassButton>
      <GlassButton
        size="md"
        className="date-picker-refresh w-10 !px-0"
        disabled={refreshDisabled}
        onClick={onRefresh}
        title="刷新数据"
        aria-label="刷新数据"
      >
        <ArrowClockwise size={16} />
      </GlassButton>

      {open && (
        <>
          <div
            className="date-picker-backdrop"
            aria-hidden="true"
            onClick={() => setOpen(false)}
          />
          <div className="date-picker-popup">
          <div className="date-picker-header">
            <button className="date-picker-nav" type="button" onClick={prevMonth}>
              <CaretLeft size={14} />
            </button>
            <span className="date-picker-title">
              {calYear}年{calMonth + 1}月
            </span>
            <button className="date-picker-nav" type="button" onClick={nextMonth}>
              <CaretRight size={14} />
            </button>
          </div>
          <div className="date-picker-weekdays">
            {WEEKDAYS.map((d) => (
              <span key={d} className="date-picker-weekday">
                {d}
              </span>
            ))}
          </div>
          <div className="date-picker-grid">
            {days.map(({ day, dateStr, isCurrentMonth }) => {
              const selectable = isSelectable(dateStr, availableDates)
              const isSelected = dateStr === selectedDate
              const isToday = dateStr === today
              return (
                <button
                  key={dateStr}
                  type="button"
                  className={[
                    'date-picker-day',
                    !isCurrentMonth ? 'other-month' : '',
                    !selectable ? 'disabled' : '',
                    isSelected ? 'selected' : '',
                    isToday ? 'today' : '',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                  disabled={!selectable}
                  onClick={() => handleSelect(dateStr)}
                >
                  {day}
                </button>
              )
            })}
          </div>
          </div>
        </>
      )}
    </div>
  )
}

import React, { useEffect } from 'react'
import { NavLink } from 'react-router-dom'
import { ChartLineUp, Globe, List, Moon, SquaresFour, Sun, X } from 'phosphor-react'
import { GlassLayer } from './liquid-glass'
import type { ThemeMode } from '../hooks/useTheme'
import type { Translation } from '../types'

export interface MobileNavItem {
  id: string
  icon: React.ComponentType<{ size?: number; 'aria-hidden'?: boolean }>
  path: string
  section: string
}

export interface MobileNavSection {
  readonly id: string
  readonly zh: string
  readonly en: string
}

const MOBILE_PRIMARY_TAB_IDS = ['market', 'ladder', 'dashboard', 'agent'] as const

interface MobileHeaderProps {
  title: string
  language: 'zh' | 'en'
  onToggleLanguage: () => void
  theme?: ThemeMode
  onToggleTheme?: () => void
  navOpen: boolean
  onToggleNav: () => void
  t: Translation
}

export function MobileHeader({
  title,
  language,
  onToggleLanguage,
  theme = 'dark',
  onToggleTheme,
  navOpen,
  onToggleNav,
  t,
}: MobileHeaderProps) {
  const themeLabel =
    theme === 'dark'
      ? language === 'zh'
        ? '切换浅色模式'
        : 'Switch to light mode'
      : language === 'zh'
        ? '切换深色模式'
        : 'Switch to dark mode'

  return (
    <header className="mobile-header">
      <div className="mobile-header-left">
        <NavLink to="/market" className="mobile-brand-mark" aria-label="Wax Wane">
          <ChartLineUp size={17} aria-hidden={true} />
        </NavLink>
        <span className="mobile-header-title">{title}</span>
      </div>

      <div className="mobile-header-actions">
        {onToggleTheme && (
          <button
            type="button"
            className="mobile-header-btn mobile-theme-btn"
            onClick={onToggleTheme}
            aria-label={themeLabel}
            aria-pressed={theme === 'light'}
            title={themeLabel}
          >
            {theme === 'dark' ? (
              <Sun size={16} aria-hidden={true} />
            ) : (
              <Moon size={16} aria-hidden={true} />
            )}
          </button>
        )}
        <button
          type="button"
          className="mobile-header-btn mobile-lang-btn"
          onClick={onToggleLanguage}
          aria-label={t.language.label}
        >
          <Globe size={16} aria-hidden={true} />
          <span>{language === 'zh' ? 'EN' : '中'}</span>
        </button>
        <button
          type="button"
          className={`mobile-header-btn mobile-menu-btn ${navOpen ? 'active' : ''}`}
          onClick={onToggleNav}
          aria-label={language === 'zh' ? '打开导航菜单' : 'Open navigation menu'}
          aria-expanded={navOpen}
          aria-controls="mobile-nav-sheet"
        >
          {navOpen ? <X size={19} aria-hidden={true} /> : <List size={19} aria-hidden={true} />}
        </button>
      </div>
    </header>
  )
}

interface MobileTabBarProps {
  items: MobileNavItem[]
  activeView: string
  language: 'zh' | 'en'
  navOpen: boolean
  onToggleNav: () => void
  t: Translation
}

export function MobileTabBar({
  items,
  activeView,
  language,
  navOpen,
  onToggleNav,
  t,
}: MobileTabBarProps) {
  const primaryItems = MOBILE_PRIMARY_TAB_IDS.map((id) => items.find((item) => item.id === id)).filter(
    (item): item is MobileNavItem => Boolean(item),
  )
  const isSecondaryActive = !MOBILE_PRIMARY_TAB_IDS.includes(
    activeView as (typeof MOBILE_PRIMARY_TAB_IDS)[number],
  )

  return (
    <div className="mobile-tabbar-dock">
      <div className="mobile-tabbar-glass relative isolate rounded-[28px]" data-glass-host="">
        <GlassLayer surface="hybrid" pull={false} interactive={false} />
        <nav
          className="mobile-tabbar"
          aria-label={language === 'zh' ? '底部主导航' : 'Bottom navigation'}
        >
          {primaryItems.map((item) => {
            const Icon = item.icon
            return (
              <NavLink
                key={item.id}
                to={item.path}
                className={({ isActive }) => `mobile-tab-item ${isActive && !navOpen ? 'active' : ''}`}
              >
                <Icon size={20} aria-hidden={true} />
                <span>{t.nav[item.id]}</span>
              </NavLink>
            )
          })}
          <button
            type="button"
            className={`mobile-tab-item ${navOpen || isSecondaryActive ? 'active' : ''}`}
            onClick={onToggleNav}
            aria-expanded={navOpen}
            aria-controls="mobile-nav-sheet"
          >
            <span className="mobile-tab-icon-wrap">
              <SquaresFour size={20} aria-hidden={true} />
              {isSecondaryActive && !navOpen && <i className="mobile-tab-dot" aria-hidden={true} />}
            </span>
            <span>{language === 'zh' ? '更多' : 'More'}</span>
          </button>
        </nav>
      </div>
    </div>
  )
}

interface MobileNavSheetProps {
  open: boolean
  onClose: () => void
  items: MobileNavItem[]
  sections: readonly MobileNavSection[]
  language: 'zh' | 'en'
  t: Translation
}

export function MobileNavSheet({
  open,
  onClose,
  items,
  sections,
  language,
  t,
}: MobileNavSheetProps) {
  useEffect(() => {
    if (!open) return
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.body.style.overflow = prevOverflow
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [open, onClose])

  if (!open) return null

  return (
    <div
      className="mobile-sheet-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={language === 'zh' ? '全部功能导航' : 'All navigation sections'}
      id="mobile-nav-sheet"
      onClick={onClose}
    >
      <div className="mobile-sheet" onClick={(e) => e.stopPropagation()}>
        <div className="mobile-sheet-handle" aria-hidden="true" />
        <div className="mobile-sheet-header">
          <div className="mobile-sheet-brand">
            <div className="mobile-brand-mark">
              <ChartLineUp size={17} aria-hidden={true} />
            </div>
            <div>
              <strong>Wax Wane</strong>
              <span>{t.appSubtitle}</span>
            </div>
          </div>
          <button
            type="button"
            className="mobile-sheet-close"
            onClick={onClose}
            aria-label={language === 'zh' ? '关闭导航菜单' : 'Close navigation menu'}
          >
            <X size={20} aria-hidden={true} />
          </button>
        </div>

        <div className="mobile-sheet-body">
          {sections.map((section) => (
            <div className="mobile-sheet-section" key={section.id}>
              <span className="mobile-sheet-section-label">
                {language === 'zh' ? section.zh : section.en}
              </span>
              <div className="mobile-sheet-grid">
                {items
                  .filter((item) => item.section === section.id)
                  .map((item) => {
                    const Icon = item.icon
                    return (
                      <NavLink
                        key={item.id}
                        to={item.path}
                        onClick={onClose}
                        className={({ isActive }) =>
                          `mobile-sheet-item ${isActive ? 'active' : ''}`
                        }
                      >
                        <Icon size={19} aria-hidden={true} />
                        <span>{t.nav[item.id]}</span>
                      </NavLink>
                    )
                  })}
              </div>
            </div>
          ))}

          <div className="mobile-sheet-card">
            <span>{t.sidebar.costLabel}</span>
            <strong>{t.sidebar.costMode}</strong>
            <small>{t.sidebar.costHint}</small>
          </div>
        </div>
      </div>
    </div>
  )
}

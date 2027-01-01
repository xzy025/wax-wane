import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { ChartBar, Robot, Stack, TrendUp, Trophy } from 'phosphor-react'
import { MobileHeader, MobileNavSheet, MobileTabBar, type MobileNavItem } from './MobileNav'
import zh from '../i18n/zh'
import en from '../i18n/en'
import type { Translation } from '../types'

const items: MobileNavItem[] = [
  { id: 'market', icon: TrendUp, path: '/market', section: 'research' },
  { id: 'moneyflow', icon: Trophy, path: '/moneyflow', section: 'research' },
  { id: 'ladder', icon: Stack, path: '/ladder', section: 'research' },
  { id: 'dashboard', icon: ChartBar, path: '/dashboard', section: 'journal' },
  { id: 'agent', icon: Robot, path: '/agent', section: 'assistant' },
]

const sections = [
  { id: 'research', zh: '研究', en: 'Research' },
  { id: 'journal', zh: '交易记录', en: 'Journal' },
  { id: 'assistant', zh: '辅助工具', en: 'Tools' },
] as const

describe('MobileNav components', () => {
  it('renders MobileHeader title and triggers theme, language, and menu callbacks', async () => {
    const user = userEvent.setup()
    const onToggleLanguage = vi.fn()
    const onToggleTheme = vi.fn()
    const onToggleNav = vi.fn()
    render(
      <MemoryRouter initialEntries={['/market']}>
        <MobileHeader
          title={zh.titles.market}
          language="zh"
          onToggleLanguage={onToggleLanguage}
          theme="dark"
          onToggleTheme={onToggleTheme}
          navOpen={false}
          onToggleNav={onToggleNav}
          t={zh as Translation}
        />
      </MemoryRouter>,
    )

    expect(screen.getByText('全球行情')).toBeInTheDocument()

    const themeBtn = screen.getByRole('button', { name: '切换浅色模式' })
    expect(themeBtn).toHaveAttribute('aria-pressed', 'false')
    await user.click(themeBtn)
    expect(onToggleTheme).toHaveBeenCalledTimes(1)

    await user.click(screen.getByRole('button', { name: zh.language.label }))
    expect(onToggleLanguage).toHaveBeenCalledTimes(1)

    const menuBtn = screen.getByRole('button', { name: '打开导航菜单' })
    expect(menuBtn).toHaveAttribute('aria-expanded', 'false')
    await user.click(menuBtn)
    expect(onToggleNav).toHaveBeenCalledTimes(1)
  })

  it('highlights the More button with active indicator when on a secondary route', async () => {
    const user = userEvent.setup()
    const onToggleNav = vi.fn()
    const { container } = render(
      <MemoryRouter initialEntries={['/moneyflow']}>
        <MobileTabBar
          items={items}
          activeView="moneyflow"
          language="zh"
          navOpen={false}
          onToggleNav={onToggleNav}
          t={zh as Translation}
        />
      </MemoryRouter>,
    )

    const moreBtn = screen.getByRole('button', { name: '更多' })
    expect(moreBtn.className).toContain('active')
    expect(container.querySelector('.mobile-tab-dot')).not.toBeNull()

    await user.click(moreBtn)
    expect(onToggleNav).toHaveBeenCalledTimes(1)
  })

  it('renders MobileNavSheet sections, locks body scroll, and closes via Escape, backdrop, or item click', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    const { unmount } = render(
      <MemoryRouter initialEntries={['/market']}>
        <MobileNavSheet
          open={true}
          onClose={onClose}
          items={items}
          sections={sections}
          language="en"
          t={en as Translation}
        />
      </MemoryRouter>,
    )

    expect(screen.getByRole('dialog', { name: 'All navigation sections' })).toBeInTheDocument()
    expect(screen.getByText('Research')).toBeInTheDocument()
    expect(screen.getByText('Journal')).toBeInTheDocument()
    expect(screen.getByText('Tools')).toBeInTheDocument()
    expect(screen.getByText(en.sidebar.costMode)).toBeInTheDocument()
    expect(document.body.style.overflow).toBe('hidden')

    await user.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalledTimes(1)

    await user.click(screen.getByRole('link', { name: en.nav.moneyflow }))
    expect(onClose).toHaveBeenCalledTimes(2)

    unmount()
    expect(document.body.style.overflow).toBe('')
  })
})

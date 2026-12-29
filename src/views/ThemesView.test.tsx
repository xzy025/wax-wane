import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import en from '../i18n/en'
import type { Translation } from '../types'
import ThemesView from './ThemesView'

const hook = vi.hoisted(() => ({ useThemes: vi.fn() }))
vi.mock('../hooks/useThemes', () => ({ useThemes: hook.useThemes }))

const t = en as Translation

describe('ThemesView', () => {
  beforeEach(() => hook.useThemes.mockReset())

  it('shows a load failure instead of an empty board registry', () => {
    hook.useThemes.mockReturnValue({
      themes: null,
      quoteStatus: null,
      loading: false,
      error: 'Failed to fetch themes',
      lastUpdated: null,
      refresh: vi.fn(),
    })
    render(<ThemesView t={t} language="en" />)
    expect(screen.getByText(en.themes.loadFail)).toBeInTheDocument()
    expect(screen.queryByText(en.themes.noData)).not.toBeInTheDocument()
    expect(screen.getAllByText('—')).toHaveLength(2)
  })

  it('lists a board when its quotes have not arrived', () => {
    hook.useThemes.mockReturnValue({
      themes: [{
        id: 'optical-fiber',
        name: '光纤光缆',
        nameEn: 'Optical Fiber',
        blurb: 'fiber',
        summary: {
          count: 0,
          avgChangePct: 0,
          upCount: 0,
          downCount: 0,
          leader: null,
          divergencePct: 0,
          limitUpCount: 0,
          maxBoards: 0,
        },
        constituents: [{
          code: '600522',
          name: '600522',
          label: '海缆',
          price: 0,
          changePct: 0,
          pe: null,
          pb: null,
          marketCap: 0,
          chg60: null,
          chgYtd: null,
          found: false,
          limitUp: false,
          boards: 0,
        }],
        peers: [],
      }],
      quoteStatus: 'unavailable',
      loading: false,
      error: null,
      lastUpdated: null,
      refresh: vi.fn(),
    })
    render(<ThemesView t={t} language="en" />)
    expect(screen.getAllByText('Optical Fiber').length).toBeGreaterThan(0)
    expect(screen.getByText(en.themes.partial)).toBeInTheDocument()
    expect(screen.getAllByText('600522').length).toBeGreaterThan(0)
    expect(screen.queryByText('+0.00%')).not.toBeInTheDocument()
  })
})

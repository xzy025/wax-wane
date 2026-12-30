import { useCallback, useEffect, useState } from 'react'

export type ThemeMode = 'dark' | 'light'

export const THEME_STORAGE_KEY = 'wax-wane-theme'
const DARK_BG = '#070a12'
const LIGHT_BG = '#edf2fa'

export function readInitialTheme(): ThemeMode {
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY)
    if (saved === 'light' || saved === 'dark') return saved
  } catch {
    // Ignore storage access restrictions (e.g. private mode / sandbox)
  }
  return 'dark'
}

export function applyThemeToDocument(theme: ThemeMode): void {
  const root = document.documentElement
  root.dataset.theme = theme
  root.classList.toggle('dark', theme === 'dark')
  root.style.background = theme === 'light' ? LIGHT_BG : DARK_BG
  root.style.colorScheme = theme

  const colorSchemeMeta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]')
  if (colorSchemeMeta) colorSchemeMeta.content = theme

  const themeColorMeta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
  if (themeColorMeta) themeColorMeta.content = theme === 'light' ? LIGHT_BG : DARK_BG
}

export function useTheme() {
  const [theme, setTheme] = useState<ThemeMode>(readInitialTheme)

  useEffect(() => {
    applyThemeToDocument(theme)
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, theme)
    } catch {
      // Ignore storage quota / privacy mode errors
    }
  }, [theme])

  const toggleTheme = useCallback(() => {
    setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'))
  }, [])

  return { theme, setTheme, toggleTheme }
}

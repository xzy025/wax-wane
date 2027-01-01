import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'
import {
  detectMountedStrategyPanels,
  formatBuildMetaContent,
  resolveBuildInfo,
} from './buildInfo'

describe('buildInfo', () => {
  it('prefers explicit VITE_BUILD_* env overrides and formats meta content', () => {
    const info = resolveBuildInfo({
      cwd: tmpdir(),
      env: {
        VITE_BUILD_SHA: 'ede7918442a0123456789abcdef',
        VITE_BUILD_REF: 'main',
        VITE_BUILD_TIME: '2027-01-01T18:00:00.000Z',
      },
      runGit: () => 'should-not-be-called',
    })

    expect(info.sha).toBe('ede7918442a0123456789abcdef')
    expect(info.shortSha).toBe('ede7918442a0')
    expect(info.ref).toBe('main')
    expect(info.builtAt).toBe('2027-01-01T18:00:00.000Z')
    expect(info.mountedStrategyPanels).toEqual([])
    expect(formatBuildMetaContent(info)).toBe(
      'ede7918442a0 | 2027-01-01T18:00:00.000Z | panels:none',
    )
  })

  it('falls back to git metadata and detects mounted strategy panels in src/views', () => {
    const root = mkdtempSync(join(tmpdir(), 'wax-wane-build-info-'))
    try {
      const viewsDir = join(root, 'src', 'views')
      mkdirSync(viewsDir, { recursive: true })
      writeFileSync(join(viewsDir, 'ScreenerView.tsx'), 'export default function ScreenerView() { return null }')
      writeFileSync(join(viewsDir, 'RotationView.tsx'), 'export default function RotationView() { return null }')

      expect(detectMountedStrategyPanels(root)).toEqual(['RotationView', 'ScreenerView'])

      const info = resolveBuildInfo({
        cwd: root,
        env: {},
        now: new Date('2027-01-01T18:05:00.000Z'),
        runGit: (args) => (args.includes('HEAD') && !args.includes('--abbrev-ref') ? 'abcdef1234567890' : 'main'),
      })

      expect(info.shortSha).toBe('abcdef123456')
      expect(info.ref).toBe('main')
      expect(info.mountedStrategyPanels).toEqual(['RotationView', 'ScreenerView'])
      expect(formatBuildMetaContent(info)).toBe(
        'abcdef123456 | 2027-01-01T18:05:00.000Z | panels:RotationView,ScreenerView',
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('gracefully falls back to unknown when git and env are unavailable', () => {
    const info = resolveBuildInfo({
      cwd: tmpdir(),
      env: {},
      now: new Date('2027-01-01T18:10:00.000Z'),
      runGit: () => undefined,
    })

    expect(info.sha).toBe('unknown')
    expect(info.shortSha).toBe('unknown')
    expect(info.ref).toBe('unknown')
  })
})

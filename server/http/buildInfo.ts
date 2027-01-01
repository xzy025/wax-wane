import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

/**
 * Public UI mount points defined in src/strategy-ui/index.tsx.
 * Listing which optional panels were present at build time helps deployment
 * scripts verify that private strategy views were overlaid before releasing.
 */
export const STRATEGY_PANEL_NAMES = ['ResearchPanel', 'RotationView', 'ScreenerView'] as const

export interface BuildInfo {
  sha: string
  shortSha: string
  ref: string
  builtAt: string
  mountedStrategyPanels: string[]
}

export interface ResolveBuildInfoOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
  now?: Date
  runGit?: (args: string[], cwd: string) => string | undefined
}

function defaultRunGit(args: string[], cwd: string): string | undefined {
  try {
    const out = execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    }).trim()
    return out || undefined
  } catch {
    return undefined
  }
}

function sanitizeToken(value: string | undefined, fallback: string): string {
  const trimmed = value?.trim()
  if (!trimmed) return fallback
  const cleaned = trimmed.replace(/[^a-zA-Z0-9._/-]/g, '')
  return cleaned || fallback
}

export function detectMountedStrategyPanels(cwd: string): string[] {
  return STRATEGY_PANEL_NAMES.filter((name) =>
    existsSync(resolve(cwd, 'src', 'views', `${name}.tsx`)),
  )
}

export function resolveBuildInfo(options: ResolveBuildInfoOptions = {}): BuildInfo {
  const cwd = options.cwd ?? process.cwd()
  const env = options.env ?? process.env
  const now = options.now ?? new Date()
  const runGit = options.runGit ?? defaultRunGit

  const rawSha =
    env.VITE_BUILD_SHA ||
    env.GITHUB_SHA ||
    runGit(['rev-parse', 'HEAD'], cwd)
  const sha = sanitizeToken(rawSha, 'unknown')
  const shortSha = sha === 'unknown' ? 'unknown' : sha.slice(0, 12)

  const rawRef =
    env.VITE_BUILD_REF ||
    env.GITHUB_REF_NAME ||
    runGit(['rev-parse', '--abbrev-ref', 'HEAD'], cwd)
  const ref = sanitizeToken(rawRef, 'unknown')

  const builtAt = env.VITE_BUILD_TIME?.trim() || now.toISOString()
  const mountedStrategyPanels = detectMountedStrategyPanels(cwd)

  return {
    sha,
    shortSha,
    ref,
    builtAt,
    mountedStrategyPanels,
  }
}

export function formatBuildMetaContent(info: BuildInfo): string {
  const panels = info.mountedStrategyPanels.length > 0
    ? info.mountedStrategyPanels.join(',')
    : 'none'
  return `${info.shortSha} | ${info.builtAt} | panels:${panels}`
}

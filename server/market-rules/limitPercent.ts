// Shared with browser screening. Do not pull the server's filesystem-backed
// exchange calendar into the browser for a percentage-only indication.
import { defaultSecurityMaster, isRiskWarningActive, type SecurityMasterSnapshot } from './securityMaster'

export const MAIN_BOARD_RISK_WARNING_CHANGE_DATE = '2026-07-06'

export function limitPercent(security: SecurityMasterSnapshot, asOfDate: string): number {
  if (security.board === 'beijing') return 30
  if (security.board === 'chinext' || security.board === 'star') return 20
  if (security.board === 'main' && isRiskWarningActive(security, asOfDate) && asOfDate < MAIN_BOARD_RISK_WARNING_CHANGE_DATE) return 5
  return 10
}

export function securityObservedOnDate(
  code: string,
  asOfDate: string,
  name: string | null | undefined,
  nameObservedOn: string | null | undefined,
): Partial<SecurityMasterSnapshot> | null {
  if (!name || nameObservedOn !== asOfDate) return null
  if (!/ST|退/i.test(name)) return null
  return defaultSecurityMaster(code, asOfDate, {
    riskWarning: true,
    riskWarningEffectiveFrom: asOfDate,
    source: 'name-observed-on-as-of-date',
  })
}

export function changePctReachesUpperLimit(input: {
  code: string
  asOfDate: string
  changePct: number
  name?: string | null
  nameObservedOn?: string | null
  security?: Partial<SecurityMasterSnapshot> | null
}): boolean {
  const observed = input.security ?? securityObservedOnDate(input.code, input.asOfDate, input.name, input.nameObservedOn)
  const security = defaultSecurityMaster(input.code, input.asOfDate, observed ?? {})
  if (security.suspended || security.listingDate || security.board === 'unknown' || security.exchange === 'UNKNOWN' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(input.asOfDate) || !Number.isFinite(input.changePct)) return false
  return input.changePct + 1e-6 >= limitPercent(security, input.asOfDate) - security.tickSize / 2
}

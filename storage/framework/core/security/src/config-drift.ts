/**
 * Production Security-Posture & Config-Drift Evaluator.
 *
 * Runs at production server boot or CI preflight to catch misconfigurations:
 * APP_DEBUG=true, missing/weak APP_KEY, disabled firewall/HSTS, or wildcard CORS
 * combined with credentialed cookies.
 */

export interface SecurityPostureInput {
  nodeEnv: string
  appDebug?: boolean | string
  appKey?: string
  firewallEnabled?: boolean
  hstsEnabled?: boolean
  corsAllowCredentials?: boolean
  corsOrigins?: string[]
  cspMode?: string
}

export interface SecurityPostureFinding {
  severity: 'warning' | 'critical'
  code: string
  message: string
}

export interface SecurityPostureReport {
  production: boolean
  passed: boolean
  criticalCount: number
  warningCount: number
  findings: SecurityPostureFinding[]
}

export function evaluateProductionSecurityPosture(input: SecurityPostureInput): SecurityPostureReport {
  const production = input.nodeEnv === 'production' || input.nodeEnv === 'prod'
  const findings: SecurityPostureFinding[] = []

  const debugOn = input.appDebug === true || String(input.appDebug ?? '').toLowerCase() === 'true'

  if (production && debugOn) {
    findings.push({
      severity: 'critical',
      code: 'debug_enabled_in_prod',
      message: 'APP_DEBUG is enabled in production; disable it immediately to prevent stack-trace leakage.',
    })
  }

  const keyLen = (input.appKey ?? '').trim().length

  if (production && keyLen < 32) {
    findings.push({
      severity: 'critical',
      code: 'weak_or_missing_app_key',
      message: 'APP_KEY is missing or shorter than 32 characters in production.',
    })
  }

  if (production && input.firewallEnabled === false) {
    findings.push({
      severity: 'critical',
      code: 'firewall_disabled',
      message: 'Application firewall / IP rate ceiling is disabled in production.',
    })
  }

  if (production && input.hstsEnabled === false) {
    findings.push({
      severity: 'warning',
      code: 'hsts_disabled',
      message: 'HSTS is disabled in production.',
    })
  }

  const hasWildcard = (input.corsOrigins ?? []).some(o => o.trim() === '*')

  if (input.corsAllowCredentials && hasWildcard) {
    findings.push({
      severity: 'critical',
      code: 'cors_wildcard_with_credentials',
      message: 'CORS allows wildcard origin (*) together with credentials.',
    })
  }

  if (production && String(input.cspMode ?? '').toLowerCase() === 'off') {
    findings.push({
      severity: 'warning',
      code: 'csp_disabled',
      message: 'Content-Security-Policy is completely disabled.',
    })
  }

  const criticalCount = findings.filter(f => f.severity === 'critical').length
  const warningCount = findings.filter(f => f.severity === 'warning').length
  return {
    production,
    passed: criticalCount === 0,
    criticalCount,
    warningCount,
    findings,
  }
}

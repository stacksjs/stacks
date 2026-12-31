import { scrubSecretsFromString } from './secret-scanner'

/**
 * Hardened CSP Level 2 & Reporting API v1 Violation Parser and Aggregator.
 *
 * Strips query parameters and fragments from document/blocked URIs to avoid
 * capturing capability tokens or PII, clamps string lengths, and summarizes
 * violations by directive + origin so teams can graduate CSP from report-only
 * to enforced mode safely.
 */

export interface NormalizedCspViolation {
  documentUri: string
  blockedUri: string
  effectiveDirective: string
  disposition: 'enforce' | 'report'
  statusCode: number
  sourceFile: string | null
  lineNumber: number | null
  receivedAt: string
}

export interface CspViolationSummaryBucket {
  effectiveDirective: string
  blockedUri: string
  count: number
  lastSeenAt: string
}

function sanitizeUri(raw: unknown): string {
  if (typeof raw !== 'string')
    return ''

  const trimmed = raw.trim().slice(0, 300)
  if (!trimmed)
    return ''
  if (/^(?:inline|eval|data|blob|about|wasm-eval|self)$/i.test(trimmed))
    return trimmed.toLowerCase()

  try {
    const u = new URL(trimmed)
    return `${u.origin}${u.pathname}`.slice(0, 200)
  }
  catch {
    return scrubSecretsFromString(trimmed.replace(/[?#].*$/s, '')).slice(0, 200)
  }
}

function cleanDirective(raw: unknown): string {
  if (typeof raw !== 'string')
    return 'unknown'

  const clean = raw.trim().toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 48)
  return clean || 'unknown'
}

export function parseCspViolationReports(
  payload: unknown,
  nowIso: string = new Date().toISOString(),
): NormalizedCspViolation[] {
  const results: NormalizedCspViolation[] = []

  const extractOne = (rawBody: Record<string, unknown>): NormalizedCspViolation | null => {
    const directive = cleanDirective(
      rawBody['effective-directive']
      ?? rawBody.effectiveDirective
      ?? rawBody['violated-directive']
      ?? rawBody.violatedDirective,
    )
    const blockedUri = sanitizeUri(rawBody['blocked-uri'] ?? rawBody.blockedURL ?? rawBody.blockedUri)
    const documentUri = sanitizeUri(rawBody['document-uri'] ?? rawBody.documentURL ?? rawBody.documentUri)
    if (!directive && !blockedUri)
      return null

    const dispRaw = String(rawBody.disposition ?? 'report').toLowerCase()
    const disposition: 'enforce' | 'report' = dispRaw === 'enforce' ? 'enforce' : 'report'
    const statusCode = Number(rawBody['status-code'] ?? rawBody.statusCode ?? 0)
    const sourceFile = sanitizeUri(rawBody['source-file'] ?? rawBody.sourceFile) || null
    const lineRaw = Number(rawBody['line-number'] ?? rawBody.lineNumber)

    return {
      documentUri,
      blockedUri: blockedUri || 'unknown',
      effectiveDirective: directive,
      disposition,
      statusCode: Number.isFinite(statusCode) ? Math.max(0, Math.min(599, Math.floor(statusCode))) : 0,
      sourceFile,
      lineNumber: Number.isFinite(lineRaw) && lineRaw > 0 ? Math.floor(lineRaw) : null,
      receivedAt: nowIso,
    }
  }

  if (Array.isArray(payload)) {
    // Reporting API v1 array: [{ type: 'csp-violation', body: { ... } }]
    for (const item of payload.slice(0, 25)) {
      if (!item || typeof item !== 'object')
        continue

      const rec = item as Record<string, unknown>
      if (rec.type && rec.type !== 'csp-violation')
        continue

      const body = (rec.body && typeof rec.body === 'object' ? rec.body : rec) as Record<string, unknown>
      const parsed = extractOne(body)
      if (parsed)
        results.push(parsed)
    }
  }
  else if (payload && typeof payload === 'object') {
    const rec = payload as Record<string, unknown>
    const body = (rec['csp-report'] && typeof rec['csp-report'] === 'object'
      ? rec['csp-report']
      : rec) as Record<string, unknown>
    const parsed = extractOne(body)
    if (parsed)
      results.push(parsed)
  }

  return results
}

export function aggregateCspViolations(reports: NormalizedCspViolation[]): CspViolationSummaryBucket[] {
  const buckets = new Map<string, CspViolationSummaryBucket>()

  for (const r of reports) {
    const key = `${r.effectiveDirective}::${r.blockedUri}`
    const existing = buckets.get(key)

    if (existing) {
      existing.count += 1
      if (r.receivedAt > existing.lastSeenAt)
        existing.lastSeenAt = r.receivedAt
    }
    else {
      buckets.set(key, {
        effectiveDirective: r.effectiveDirective,
        blockedUri: r.blockedUri,
        count: 1,
        lastSeenAt: r.receivedAt,
      })
    }
  }

  return [...buckets.values()].sort((a, b) => b.count - a.count)
}

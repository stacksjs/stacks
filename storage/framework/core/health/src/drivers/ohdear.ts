import { createHash, timingSafeEqual } from 'node:crypto'
import type { HealthReport, HealthStatus } from '../types'

/**
 * HTTP header Oh Dear sends to authenticate application health check requests.
 */
export const OHDEAR_SECRET_HEADER = 'oh-dear-health-check-secret'

export type OhDearCheckStatus = HealthStatus | 'crashed' | 'skipped'

export interface OhDearCheckResult {
  name: string
  label: string
  notificationMessage: string
  shortSummary: string
  status: OhDearCheckStatus
  meta: Record<string, unknown>
}

export interface OhDearHealthReport {
  finishedAt: number
  checkResults: OhDearCheckResult[]
}

export type OhDearHeaderSource =
  | Request
  | { headers: Headers | Readonly<Record<string, string | readonly string[] | undefined>> }

export interface OhDearResponseOptions {
  /** Shared secret configured in Oh Dear's application health check settings. */
  secret?: string
  /** Incoming request whose `oh-dear-health-check-secret` header should be verified. */
  request?: OhDearHeaderSource
}

function readHeaderValue(source: OhDearHeaderSource, headerName: string): string | null {
  const headers = source.headers
  if (!headers)
    return null

  if (typeof (headers as Headers).get === 'function') {
    return (headers as Headers).get(headerName)
  }

  const target = headerName.toLowerCase()

  for (const [key, value] of Object.entries(headers as Record<string, string | string[] | undefined>)) {
    if (key.toLowerCase() === target) {
      if (Array.isArray(value))
        return value[0] ?? null

      return typeof value === 'string' ? value : null
    }
  }

  return null
}

/**
 * Format a Stacks {@link HealthReport} into the exact JSON schema expected by
 * Oh Dear Application Health monitoring (`finishedAt` + `checkResults`).
 */
export function formatOhDearHealthReport(report: HealthReport): OhDearHealthReport {
  const parsedTs = Date.parse(report.timestamp)
  const finishedAt = Number.isFinite(parsedTs)
    ? Math.floor(parsedTs / 1000)
    : Math.floor(Date.now() / 1000)

  return {
    finishedAt,
    checkResults: report.checks.map(check => ({
      name: check.name,
      label: check.label || check.name,
      notificationMessage: check.notificationMessage ?? (check.status === 'ok' ? '' : check.shortSummary),
      shortSummary: check.shortSummary,
      status: check.status,
      meta: check.meta ? { ...check.meta } : {},
    })),
  }
}

/**
 * Verify the `oh-dear-health-check-secret` header against the configured secret
 * using constant-time comparison to prevent timing attacks.
 */
export function verifyOhDearSecret(request: OhDearHeaderSource, secret: string): boolean {
  if (!secret || typeof secret !== 'string' || secret.trim() === '')
    return false

  const provided = readHeaderValue(request, OHDEAR_SECRET_HEADER)
  if (!provided)
    return false

  // Compare SHA-256 digests so timingSafeEqual always operates on equal-length
  // buffers without leaking secret length via an early-return length check.
  const expectedDigest = createHash('sha256').update(secret, 'utf8').digest()
  const providedDigest = createHash('sha256').update(provided, 'utf8').digest()
  return timingSafeEqual(expectedDigest, providedDigest)
}

/**
 * Build an HTTP `Response` serving the Oh Dear health check JSON payload.
 * When `secret` is configured, verifies `oh-dear-health-check-secret` on `request`
 * and responds with `401 Unauthorized` if missing or invalid.
 */
export function createOhDearHealthResponse(
  report: HealthReport,
  options: OhDearResponseOptions = {},
): Response {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  }

  // Fail closed whenever `secret` is provided in options — including empty string `''`
  // or `undefined` when passed as `{ secret: process.env.OH_DEAR_SECRET }` — so an
  // unset environment variable never silently opens the Oh Dear endpoint.
  if ('secret' in options) {
    if (!options.secret || !options.request || !verifyOhDearSecret(options.request, options.secret)) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), {
        status: 401,
        headers,
      })
    }
  }

  return new Response(JSON.stringify(formatOhDearHealthReport(report)), {
    status: 200,
    headers,
  })
}

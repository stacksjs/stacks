import process from 'node:process'
import type { HealthCheckResult, HealthReport, HealthStatus } from './types'

export type HealthResponseFormat = 'json' | 'html' | 'auto'

export interface HealthResponseOptions {
  /** Output format: `'json'` (default), `'html'`, or `'auto'` (negotiates via `request` Accept header). */
  format?: HealthResponseFormat
  /** Optional incoming request used when `format: 'auto'`. */
  request?: Request
  /**
   * Include full check `meta`, `notificationMessage`, and raw error/URL details.
   * Defaults to `false` in production (`APP_ENV`/`NODE_ENV` === `'production'`)
   * and `true` in non-production environments.
   */
  detailed?: boolean
}

function isProductionEnv(): boolean {
  const env = (process.env.APP_ENV || process.env.NODE_ENV || '').trim().toLowerCase()
  return env === 'production' || env === 'prod' || env === 'live' || env === 'staging' || env === 'stage'
}

function redactCheckResult(check: HealthCheckResult): HealthCheckResult {
  const safeLabel = /https?:\/\//i.test(check.label) ? check.name : check.label
  const safeSummary = check.status === 'ok'
    ? 'OK'
    : check.status === 'warning'
      ? 'Warning'
      : 'Failed'

  return {
    name: check.name,
    label: safeLabel,
    status: check.status,
    shortSummary: safeSummary,
    durationMs: check.durationMs,
    checkedAt: check.checkedAt,
  }
}

function redactHealthReport(report: HealthReport): HealthReport {
  const checks = report.checks.map(redactCheckResult)

  if (report.status === 'failed') {
    return {
      ok: false,
      status: 'failed',
      timestamp: report.timestamp,
      durationMs: report.durationMs,
      checks,
    }
  }

  return {
    ok: true,
    status: report.status,
    timestamp: report.timestamp,
    durationMs: report.durationMs,
    checks,
  }
}

export interface UpResponseOptions {
  app?: string
  version?: string
}

function escapeHtml(input: string): string {
  return input
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll('\'', '&#39;')
}

function badgeColor(status: HealthStatus): { bg: string, fg: string } {
  if (status === 'ok') return { bg: '#dcfce7', fg: '#166534' }
  if (status === 'warning') return { bg: '#fef9c3', fg: '#854d0e' }

  return { bg: '#fee2e2', fg: '#991b1b' }
}

function renderHealthHtml(report: HealthReport): string {
  const overall = badgeColor(report.status)
  const rows = report.checks.map((check) => {
    const color = badgeColor(check.status)
    return `<tr>
      <td style="padding:10px 14px;font-weight:600;">${escapeHtml(check.label)}</td>
      <td style="padding:10px 14px;"><span style="background:${color.bg};color:${color.fg};padding:2px 8px;border-radius:9999px;font-size:12px;font-weight:600;text-transform:uppercase;">${escapeHtml(check.status)}</span></td>
      <td style="padding:10px 14px;color:#334155;">${escapeHtml(check.shortSummary)}</td>
      <td style="padding:10px 14px;color:#64748b;text-align:right;">${check.durationMs}ms</td>
    </tr>`
  }).join('\n')

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Application Health - ${escapeHtml(report.status.toUpperCase())}</title>
</head>
<body style="font-family:system-ui,-apple-system,sans-serif;background:#f8fafc;color:#0f172a;margin:0;padding:32px;">
  <main style="max-width:760px;margin:0 auto;background:#fff;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden;">
    <header style="padding:20px 24px;border-bottom:1px solid #e2e8f0;display:flex;justify-content:space-between;align-items:center;">
      <div>
        <h1 style="margin:0;font-size:20px;">Application Health</h1>
        <p style="margin:4px 0 0;font-size:13px;color:#64748b;">Checked at ${escapeHtml(report.timestamp)} (${report.durationMs}ms)</p>
      </div>
      <span style="background:${overall.bg};color:${overall.fg};padding:4px 12px;border-radius:9999px;font-size:13px;font-weight:700;text-transform:uppercase;">${escapeHtml(report.status)}</span>
    </header>
    <table style="width:100%;border-collapse:collapse;font-size:14px;">
      <thead>
        <tr style="background:#f8fafc;border-bottom:1px solid #e2e8f0;text-align:left;color:#475569;">
          <th style="padding:10px 14px;">Check</th>
          <th style="padding:10px 14px;">Status</th>
          <th style="padding:10px 14px;">Summary</th>
          <th style="padding:10px 14px;text-align:right;">Duration</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>
  </main>
</body>
</html>`
}

function prefersHtml(request?: Request): boolean {
  if (!request) return false

  const accept = (request.headers.get('accept') || '').toLowerCase()
  return accept.includes('text/html') && !accept.includes('application/json')
}

/**
 * Create an HTTP `Response` from a {@link HealthReport}.
 * Returns HTTP `200` on `'ok'` or `'warning'`, and HTTP `503` on `'failed'`.
 */
export function createHealthResponse(
  report: HealthReport,
  options: HealthResponseOptions = {},
): Response {
  const status = report.status === 'failed' ? 503 : 200
  const format = options.format ?? 'json'
  const detailed = options.detailed ?? !isProductionEnv()
  const payload = detailed ? report : redactHealthReport(report)
  const asHtml = format === 'html' || (format === 'auto' && prefersHtml(options.request))

  if (asHtml) {
    return new Response(renderHealthHtml(payload), {
      status,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store, no-cache, must-revalidate',
      },
    })
  }

  return Response.json(payload, {
    status,
    headers: {
      'Cache-Control': 'no-store, no-cache, must-revalidate',
    },
  })
}

/**
 * Create a fast `/up` liveness probe HTTP `Response` returning `200` with timestamp and uptime.
 */
export function createUpResponse(options: UpResponseOptions = {}): Response {
  return Response.json(
    {
      ok: true,
      status: 'up',
      timestamp: new Date().toISOString(),
      uptimeSeconds: Math.floor(process.uptime()),
      ...(options.app ? { app: options.app } : {}),
      ...(options.version ? { version: options.version } : {}),
    },
    {
      status: 200,
      headers: {
        'Cache-Control': 'no-store, no-cache, must-revalidate',
      },
    },
  )
}

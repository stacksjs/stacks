import { AsyncLocalStorage } from 'node:async_hooks'
import { Buffer } from 'node:buffer'
import { log } from '@stacksjs/logging/runtime'

/** Process-global symbol anchoring the per-request CSP nonce AsyncLocalStorage. */
export const CSP_NONCE_STORAGE_KEY: unique symbol = Symbol.for('stacks.router.cspNonce')

export type CspPresetName = 'stx' | 'stripe' | 'turnstile' | 'analytics'

export type CspDirectives = Record<string, readonly string[] | string | boolean | undefined>

export interface CspBuilderOptions {
  /** Composable framework/third-party CSP presets merged in order. */
  presets?: readonly CspPresetName[]
  /** Custom directives merged on top of any presets. Supports `'nonce'` token substitution. */
  directives?: CspDirectives
  /** Emit `Content-Security-Policy-Report-Only` instead of enforcing. Default: `false`. */
  reportOnly?: boolean
  /** Legacy `report-uri` endpoint (e.g. `'/_csp-report'`). */
  reportUri?: string
  /** Modern Reporting API `report-to` group name (e.g. `'csp'`). */
  reportTo?: string
  /** Include `upgrade-insecure-requests` directive. Default: `false`. */
  upgradeInsecureRequests?: boolean
  /** Automatically inject `nonce="..."` into inline `<script>` / `<style>` tags on HTML responses. Default: `true`. */
  stampHtmlNonces?: boolean
}

export interface CspViolationReport {
  type: 'csp-report' | 'reporting-api'
  documentUri?: string
  blockedUri?: string
  violatedDirective?: string
  effectiveDirective?: string
  originalPolicy?: string
  disposition?: string
  sourceFile?: string
  lineNumber?: number
  columnNumber?: number
  raw: unknown
}

export interface CspReportHandlerOptions {
  /** Maximum accepted report body size in bytes. Default: `65536` (64 KiB). */
  maxBytes?: number
  /** Optional hook called for each parsed violation report. */
  onReport?: (report: CspViolationReport, request: Request) => void | Promise<void>
}

export const CSP_PRESETS: Readonly<Record<CspPresetName, Readonly<Record<string, readonly string[]>>>> = {
  stx: {
    'default-src': ['\'self\''],
    'script-src': ['\'self\'', '\'nonce\''],
    // Do not combine `'nonce'` with `'unsafe-inline'` in `style-src` — per CSP
    // Level 2/3, browsers ignore `'unsafe-inline'` whenever a nonce is present,
    // breaking inline `style="..."` attributes used by stx and ts-css.
    'style-src': ['\'self\'', '\'unsafe-inline\''],
    'img-src': ['\'self\'', 'data:', 'blob:'],
    'font-src': ['\'self\'', 'data:'],
    'connect-src': ['\'self\'', 'ws:', 'wss:'],
    'base-uri': ['\'self\''],
    'form-action': ['\'self\''],
    'frame-ancestors': ['\'self\''],
    'object-src': ['\'none\''],
  },
  stripe: {
    'script-src': ['https://js.stripe.com'],
    'frame-src': ['https://js.stripe.com', 'https://hooks.stripe.com', 'https://checkout.stripe.com'],
    'connect-src': ['https://api.stripe.com', 'https://errors.stripe.com'],
    'img-src': ['https://*.stripe.com'],
  },
  turnstile: {
    'script-src': ['https://challenges.cloudflare.com'],
    'frame-src': ['https://challenges.cloudflare.com'],
    'connect-src': ['https://challenges.cloudflare.com'],
  },
  analytics: {
    'script-src': ['https://www.googletagmanager.com', 'https://plausible.io', 'https://cdn.usefathom.com'],
    'connect-src': ['https://www.google-analytics.com', 'https://plausible.io', 'https://cdn.usefathom.com'],
    'img-src': ['https://www.google-analytics.com'],
  },
}

function getCspNonceStorage(): AsyncLocalStorage<string> {
  const g = globalThis as Record<symbol, unknown>
  let storage = g[CSP_NONCE_STORAGE_KEY] as AsyncLocalStorage<string> | undefined
  if (!storage) {
    storage = new AsyncLocalStorage<string>()
    g[CSP_NONCE_STORAGE_KEY] = storage
  }
  return storage
}

/** Generate a cryptographically random 128-bit base64url CSP nonce. */
export function generateCspNonce(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64url')
}

/**
 * Run `fn` inside a request-scoped `AsyncLocalStorage` bound to a fresh 128-bit
 * base64url CSP nonce (or `explicitNonce` when supplied).
 */
export function runWithCspNonce<T>(fn: () => T, explicitNonce?: string): T {
  const nonce = explicitNonce && explicitNonce.length > 0 ? explicitNonce : generateCspNonce()
  return getCspNonceStorage().run(nonce, fn)
}

/** Read the active request's CSP nonce, or `undefined` outside a CSP nonce scope. */
export function getCspNonce(): string | undefined {
  return getCspNonceStorage().getStore()
}

/** Read the active request's CSP nonce (or `''` outside a CSP nonce scope) for templates. */
export function cspNonce(): string {
  return getCspNonce() ?? ''
}

function escapeHtmlAttr(value: string): string {
  return value.replace(/["&<>']/g, ch =>
    ch === '"' ? '&quot;' : ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : '&#39;')
}

/**
 * Inject `nonce="<nonce>"` onto real HTML `<script>` and `<style>` opening tags
 * that do not already declare a `nonce` attribute, while skipping HTML comments,
 * `<textarea>` contents, and the bodies of `<script>`/`<style>` blocks so string
 * literals containing `<script>` are never mutated.
 */
export function stampHtmlCspNonces(html: string, nonce: string | undefined = getCspNonce()): string {
  if (!nonce || !html)
    return html

  const safeNonce = escapeHtmlAttr(nonce)
  // Match HTML comments, raw-text elements (textarea, script, style) as atomic units
  // so inner JS/CSS strings and comments are never touched by tag matching.
  return html.replace(
    /<!--[\s\S]*?-->|<textarea\b[^>]*>[\s\S]*?<\/textarea>|<(script|style)(?=[\s>])((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?<\/\1\s*>)?/gi,
    (full, tag?: string, attrs?: string, bodyAndClose?: string) => {
      if (!tag)
        return full
      const rawAttrs = attrs ?? ''
      if (/(?:^|\s)nonce\s*=/i.test(rawAttrs))
        return full
      return `<${tag} nonce="${safeNonce}"${rawAttrs}>${bodyAndClose ?? ''}`
    },
  )
}

/** Check whether a CSP builder configuration references the `'nonce'` token. */
export function cspOptionsUseNonce(options: CspBuilderOptions): boolean {
  if (options.presets) {
    for (const presetName of options.presets) {
      const preset = CSP_PRESETS[presetName]
      if (!preset)
        continue
      for (const values of Object.values(preset)) {
        if (values.includes('\'nonce\'') || values.includes('nonce'))
          return true
      }
    }
  }
  if (options.directives) {
    for (const raw of Object.values(options.directives)) {
      if (typeof raw === 'string' && (raw === '\'nonce\'' || raw.includes('\'nonce\'')))
        return true
      if (Array.isArray(raw) && raw.some(v => v === '\'nonce\'' || v === 'nonce'))
        return true
    }
  }
  return false
}

/**
 * Compose presets + custom directives into a Content-Security-Policy header string,
 * substituting any `'nonce'` token with `'nonce-<nonce>'`.
 */
function sanitizeCspToken(value: string): string {
  // Reject any token containing CR/LF, NUL, or `;` so a hostile value cannot
  // inject new CSP directives, HTTP headers, or wildcard source tokens.
  // eslint-disable-next-line no-control-regex
  if (/[\r\n\0;]/.test(value))
    return ''
  return value.trim()
}

export function buildCspHeader(options: CspBuilderOptions, nonce: string | undefined = getCspNonce()): string {
  const merged = new Map<string, string[]>()
  const safeNonce = nonce ? sanitizeCspToken(nonce).replace(/['\s]/g, '') : undefined

  const appendValues = (directive: string, values: readonly string[]) => {
    const key = sanitizeCspToken(directive).toLowerCase()
    if (!key || !/^[a-z0-9-]+$/.test(key))
      return
    let list = merged.get(key)
    if (!list) {
      list = []
      merged.set(key, list)
    }
    for (const raw of values) {
      const trimmed = sanitizeCspToken(raw)
      if (!trimmed)
        continue
      let resolved: string | null = trimmed
      if (trimmed === '\'nonce\'' || trimmed === 'nonce') {
        resolved = safeNonce ? `'nonce-${safeNonce}'` : null
      }
      if (resolved && !list.includes(resolved))
        list.push(resolved)
    }
  }

  if (options.presets) {
    for (const presetName of options.presets) {
      const preset = CSP_PRESETS[presetName]
      if (!preset)
        continue
      for (const [directive, values] of Object.entries(preset))
        appendValues(directive, values)
    }
  }

  if (options.directives) {
    for (const [directive, raw] of Object.entries(options.directives)) {
      if (raw === undefined || raw === false)
        continue
      if (raw === true) {
        const key = sanitizeCspToken(directive).toLowerCase()
        if (key && /^[a-z0-9-]+$/.test(key) && !merged.has(key))
          merged.set(key, [])
        continue
      }
      const list = typeof raw === 'string' ? raw.split(/\s+/).filter(Boolean) : raw
      appendValues(directive, list)
    }
  }

  if (options.upgradeInsecureRequests) {
    if (!merged.has('upgrade-insecure-requests'))
      merged.set('upgrade-insecure-requests', [])
  }
  if (options.reportUri) {
    appendValues('report-uri', [options.reportUri])
  }
  if (options.reportTo) {
    appendValues('report-to', [options.reportTo])
  }

  const parts: string[] = []
  for (const [directive, values] of merged) {
    parts.push(values.length > 0 ? `${directive} ${values.join(' ')}` : directive)
  }
  return parts.join('; ')
}

function normalizeViolationReports(parsed: unknown): CspViolationReport[] {
  if (!parsed || typeof parsed !== 'object')
    return []

  // Reporting API v1 (`application/reports+json`): array of `{ type: 'csp-violation', body: {...} }`
  if (Array.isArray(parsed)) {
    const reports: CspViolationReport[] = []
    for (const item of parsed) {
      if (!item || typeof item !== 'object')
        continue
      const rec = item as Record<string, unknown>
      const body = (rec.body && typeof rec.body === 'object' ? rec.body : rec) as Record<string, unknown>
      reports.push({
        type: 'reporting-api',
        documentUri: typeof body.documentURL === 'string' ? body.documentURL : typeof body['document-uri'] === 'string' ? body['document-uri'] : undefined,
        blockedUri: typeof body.blockedURL === 'string' ? body.blockedURL : typeof body['blocked-uri'] === 'string' ? body['blocked-uri'] : undefined,
        violatedDirective: typeof body.effectiveDirective === 'string' ? body.effectiveDirective : typeof body['violated-directive'] === 'string' ? body['violated-directive'] : undefined,
        effectiveDirective: typeof body.effectiveDirective === 'string' ? body.effectiveDirective : typeof body['effective-directive'] === 'string' ? body['effective-directive'] : undefined,
        originalPolicy: typeof body.originalPolicy === 'string' ? body.originalPolicy : typeof body['original-policy'] === 'string' ? body['original-policy'] : undefined,
        disposition: typeof body.disposition === 'string' ? body.disposition : undefined,
        sourceFile: typeof body.sourceFile === 'string' ? body.sourceFile : typeof body['source-file'] === 'string' ? body['source-file'] : undefined,
        lineNumber: typeof body.lineNumber === 'number' ? body.lineNumber : typeof body['line-number'] === 'number' ? body['line-number'] : undefined,
        columnNumber: typeof body.columnNumber === 'number' ? body.columnNumber : typeof body['column-number'] === 'number' ? body['column-number'] : undefined,
        raw: item,
      })
    }
    return reports
  }

  // Legacy `application/csp-report`: `{ 'csp-report': { ... } }`
  const obj = parsed as Record<string, unknown>
  const inner = (obj['csp-report'] && typeof obj['csp-report'] === 'object'
    ? obj['csp-report']
    : obj) as Record<string, unknown>

  return [{
    type: 'csp-report',
    documentUri: typeof inner['document-uri'] === 'string' ? inner['document-uri'] : typeof inner.documentURL === 'string' ? inner.documentURL : undefined,
    blockedUri: typeof inner['blocked-uri'] === 'string' ? inner['blocked-uri'] : typeof inner.blockedURL === 'string' ? inner.blockedURL : undefined,
    violatedDirective: typeof inner['violated-directive'] === 'string' ? inner['violated-directive'] : typeof inner.effectiveDirective === 'string' ? inner.effectiveDirective : undefined,
    effectiveDirective: typeof inner['effective-directive'] === 'string' ? inner['effective-directive'] : typeof inner.effectiveDirective === 'string' ? inner.effectiveDirective : undefined,
    originalPolicy: typeof inner['original-policy'] === 'string' ? inner['original-policy'] : typeof inner.originalPolicy === 'string' ? inner.originalPolicy : undefined,
    disposition: typeof inner.disposition === 'string' ? inner.disposition : undefined,
    sourceFile: typeof inner['source-file'] === 'string' ? inner['source-file'] : typeof inner.sourceFile === 'string' ? inner.sourceFile : undefined,
    lineNumber: typeof inner['line-number'] === 'number' ? inner['line-number'] : typeof inner.lineNumber === 'number' ? inner.lineNumber : undefined,
    columnNumber: typeof inner['column-number'] === 'number' ? inner['column-number'] : typeof inner.columnNumber === 'number' ? inner.columnNumber : undefined,
    raw: parsed,
  }]
}

async function readBoundedText(request: Request, maxBytes: number): Promise<{ ok: true, text: string } | { ok: false, reason: 'too-large' | 'read-error' }> {
  const contentLength = request.headers.get('content-length')
  if (contentLength) {
    const parsedLength = Number(contentLength)
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes)
      return { ok: false, reason: 'too-large' }
  }

  if (!request.body)
    return { ok: true, text: '' }

  try {
    const reader = request.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done)
        break
      if (value) {
        total += value.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => {})
          return { ok: false, reason: 'too-large' }
        }
        chunks.push(value)
      }
    }
    const merged = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      merged.set(chunk, offset)
      offset += chunk.byteLength
    }
    return { ok: true, text: new TextDecoder().decode(merged) }
  }
  catch {
    return { ok: false, reason: 'read-error' }
  }
}

/**
 * Built-in handler for `POST /_csp-report` that safely ingests both legacy
 * `application/csp-report` and Reporting API `application/reports+json` payloads,
 * enforces a bounded body ceiling, logs structured warnings, and never throws.
 */
const MAX_CSP_REPORTS_PER_REQUEST = 10
const MAX_CSP_FIELD_LENGTH = 512
const CSP_REPORT_RATE_WINDOW_MS = 60_000
const CSP_REPORT_RATE_LIMIT = 60
const CSP_REPORT_MAX_TRACKED_KEYS = 4096

function clampCspField(value: string | undefined): string | undefined {
  if (typeof value !== 'string')
    return undefined
  return value.length > MAX_CSP_FIELD_LENGTH ? `${value.slice(0, MAX_CSP_FIELD_LENGTH)}…` : value
}

export function createCspReportHandler(options: CspReportHandlerOptions = {}): (request: Request) => Promise<Response> {
  const maxBytes = Math.max(256, Math.floor(options.maxBytes ?? 64 * 1024))
  const rateCounters = new Map<string, { count: number, resetAt: number }>()

  return async (request: Request): Promise<Response> => {
    try {
      const rateKey = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
        || request.headers.get('x-real-ip')?.trim()
        || 'unknown'
      const now = Date.now()
      const bucket = rateCounters.get(rateKey)
      if (bucket && bucket.resetAt > now) {
        if (bucket.count >= CSP_REPORT_RATE_LIMIT)
          return new Response(null, { status: 429, headers: { 'Retry-After': '60' } })
        bucket.count++
      }
      else {
        if (rateCounters.size >= CSP_REPORT_MAX_TRACKED_KEYS) {
          const oldest = rateCounters.keys().next().value
          if (oldest !== undefined) rateCounters.delete(oldest)
        }
        rateCounters.set(rateKey, { count: 1, resetAt: now + CSP_REPORT_RATE_WINDOW_MS })
      }

      const bodyResult = await readBoundedText(request, maxBytes)
      if (!bodyResult.ok) {
        if (bodyResult.reason === 'too-large')
          return new Response(null, { status: 413 })
        return new Response(null, { status: 400 })
      }

      const trimmed = bodyResult.text.trim()
      if (!trimmed)
        return new Response(null, { status: 204 })

      let parsed: unknown
      try {
        parsed = JSON.parse(trimmed)
      }
      catch {
        return new Response(null, { status: 400 })
      }

      const allReports = normalizeViolationReports(parsed)
      const reports = allReports.slice(0, MAX_CSP_REPORTS_PER_REQUEST)
      for (const report of reports) {
        try {
          await log.warn('[csp] violation report', {
            type: report.type,
            documentUri: clampCspField(report.documentUri),
            blockedUri: clampCspField(report.blockedUri),
            violatedDirective: clampCspField(report.violatedDirective),
            effectiveDirective: clampCspField(report.effectiveDirective),
            disposition: clampCspField(report.disposition),
            sourceFile: clampCspField(report.sourceFile),
            lineNumber: report.lineNumber,
            columnNumber: report.columnNumber,
          })
        }
        catch { /* logging must not throw */ }

        if (options.onReport) {
          try {
            await options.onReport(report, request)
          }
          catch { /* user hook error must not throw */ }
        }
      }

      return new Response(null, { status: 204 })
    }
    catch {
      return new Response(null, { status: 204 })
    }
  }
}

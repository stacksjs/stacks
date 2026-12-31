/**
 * Native browser BugHQ error reporting for stx pages (stacksjs/stacks#3727).
 *
 * Configured opt-in under `monitoring.browser.bughq` in `config/monitoring.ts`.
 *
 * Design guarantees:
 * - **Deferred & non-blocking**: injects a single same-origin ES module tag
 *   (`<script type="module" src="/_stacks/monitoring/bughq.js?v=..." ...>`)
 *   before `</head>`. Module scripts are always deferred by the HTML spec, add
 *   zero inline script hashes/nonces, stay compatible with `script-src 'self'`
 *   and shared CDN caches, and need only `connect-src` widened to BugHQ's
 *   ingest origin.
 * - **Public key only**: reads ONLY `monitoring.browser.bughq.key` / `.dsn`.
 *   Never falls back to `monitoring.bughq`, `BUGHQ_KEY`, `BUGHQ_DSN`,
 *   `BUGHQ_READ_KEY`, or `BUGHQ_UPLOAD_TOKEN`, and actively refuses to expose
 *   private tokens if accidentally supplied.
 * - **Tags**: attaches the deployed release (explicit config, `BUGHQ_RELEASE`,
 *   `APP_RELEASE`, or `.stacks-release`) and the page `route` (updated on SPA
 *   navigations as well).
 * - **Noise & privacy**: ships sane defaults for extension/aborted-fetch noise
 *   filters, URL query masking, sensitive-key scrubbing, and form-input
 *   redaction, with hooks for custom `ignoreErrors`, `denyUrls`, `allowUrls`,
 *   `scrubKeys`, and `scrubForms`.
 * - **Source maps**: blocks public `.map` requests in production and uploads
 *   built `.map` files to BugHQ at deploy time when `BUGHQ_UPLOAD_TOKEN` is
 *   present.
 */

import type { BrowserBugHqMonitoringOptions, MonitoringConfig } from '@stacksjs/types'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { brotliCompress, brotliDecompress, constants as zlibConstants, deflate, gunzip, gzip, gzipSync, inflate } from 'node:zlib'
import { parseDsn } from '@bughq/sdk'

const brotliCompressAsync = promisify(brotliCompress)
const brotliDecompressAsync = promisify(brotliDecompress)
const gzipAsync = promisify(gzip)
const gunzipAsync = promisify(gunzip)
const deflateAsync = promisify(deflate)
const inflateAsync = promisify(inflate)

const DEFAULT_MAX_INJECT_BYTES = 5 * 1024 * 1024
const DYNAMIC_BROTLI_OPTIONS = {
  params: {
    [zlibConstants.BROTLI_PARAM_QUALITY]: 4,
  },
}
const textDecoder = new TextDecoder()
const textEncoder = new TextEncoder()

/** Same-origin endpoint serving the deferred browser BugHQ bootstrap module. */
export const BROWSER_BUGHQ_SCRIPT_PATH = '/_stacks/monitoring/bughq.js'

const DEFAULT_BUGHQ_HOST = 'https://bughq.org'
const DEFAULT_REMOTE_ENVIRONMENTS: readonly string[] = ['production', 'staging']
const APP_RELEASE_FILE = '.stacks-release'

/** Built-in browser noise patterns dropped unless `defaultNoiseFilters: false`. */
export const DEFAULT_BROWSER_IGNORE_ERRORS: ReadonlyArray<RegExp> = [
  /\bAbortError\b/i,
  /The (?:user aborted a request|operation was aborted)/i,
  /ResizeObserver loop (?:limit exceeded|completed with undelivered notifications)/i,
  /Non-Error promise rejection captured/i,
  /^Script error\.?$/i,
]

/** Built-in browser extension script URLs dropped unless `defaultNoiseFilters: false`. */
export const DEFAULT_BROWSER_DENY_URLS: ReadonlyArray<RegExp> = [
  /chrome-extension:\/\//i,
  /moz-extension:\/\//i,
  /safari-web-extension:\/\//i,
  /safari-extension:\/\//i,
  /ms-browser-extension:\/\//i,
  /(?:^|[\s(@])extension:\/\//i,
]

/** Built-in sensitive key names scrubbed from browser events and breadcrumbs. */
export const DEFAULT_BROWSER_SCRUB_KEYS: readonly string[] = [
  'password',
  'passwd',
  'pwd',
  'passphrase',
  'secret',
  'token',
  'access_token',
  'refresh_token',
  'api_key',
  'apikey',
  'authorization',
  'cookie',
  'set-cookie',
  'session_id',
  'csrf',
  'xsrf',
  'jwt',
  'signature',
  'otp',
  'totp',
  'hotp',
  'pin',
  'ssn',
  'credit_card',
  'card_number',
  'cvv',
  'cvc',
  'private_key',
]

export type SerializedPattern = string | { source: string, flags: string }

export interface ResolvedBrowserBugHqConfig {
  key: string
  host: string
  project?: string
  release?: string
  environment: string
  except: readonly string[]
  sampleRate?: number
  dedupeMs?: number
  maxBreadcrumbs?: number
  captureConsole: boolean
  autoInstrument: boolean | {
    console?: boolean
    fetch?: boolean
    xhr?: boolean
    dom?: boolean
    navigation?: boolean
  }
  ignoreErrors: SerializedPattern[]
  denyUrls: SerializedPattern[]
  allowUrls: SerializedPattern[]
  scrubKeys: SerializedPattern[]
  scrubForms: boolean
  heartbeat: boolean
  offline: boolean | { maxEvents?: number, maxAgeHours?: number }
  tags: Record<string, string>
  uploadSourceMaps: boolean
  versionHash: string
}

export interface ResolveBrowserBugHqOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
  onWarning?: (message: string) => void
}

function normalizeEnvironmentName(value: string | undefined | null): string | undefined {
  if (typeof value !== 'string')
    return undefined

  const normalized = value.trim().toLowerCase()
  if (!/^[a-z0-9_-]+$/.test(normalized))
    return undefined
  if (normalized === 'prod')
    return 'production'
  if (normalized === 'stage')
    return 'staging'
  if (normalized === 'dev')
    return 'development'

  return normalized
}

function isEnvironmentAllowed(
  options: Pick<BrowserBugHqMonitoringOptions, 'enabled' | 'environments'>,
  env: NodeJS.ProcessEnv,
): { allowed: boolean, environment: string | undefined } {
  const environment = normalizeEnvironmentName(env.APP_ENV)
  if (options.enabled === false)
    return { allowed: false, environment }

  const allowlist = options.environments ?? DEFAULT_REMOTE_ENVIRONMENTS
  if (allowlist.length === 0 || !environment)
    return { allowed: false, environment }

  const permitted = new Set(
    allowlist.map(entry => normalizeEnvironmentName(entry)).filter((v): v is string => v !== undefined),
  )
  return { allowed: permitted.has(environment), environment }
}

/** Read deployed release SHA or release id from `.stacks-release`, matching `@stacksjs/env/app-release`. */
export function readStacksRelease(cwd: string = process.cwd()): string | undefined {
  try {
    const content = readFileSync(join(cwd, APP_RELEASE_FILE), 'utf8')
    const [commit, releaseId] = content.trimEnd().split('\n')
    if (commit && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(commit))
      return commit
    if (releaseId && /^[a-z0-9._-]+$/i.test(releaseId))
      return releaseId

    return undefined
  }
  catch {
    return undefined
  }
}

function serializePatterns(patterns: ReadonlyArray<string | RegExp>): SerializedPattern[] {
  const out: SerializedPattern[] = []

  for (const pattern of patterns) {
    if (pattern instanceof RegExp)
      out.push({ source: pattern.source, flags: pattern.flags })
    else if (typeof pattern === 'string' && pattern.length > 0)
      out.push(pattern)
  }

  return out
}

function normalizeHttpOriginUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
      return null

    return parsed.origin + parsed.pathname.replace(/\/+$/, '')
  }
  catch {
    return null
  }
}

/**
 * Resolve browser BugHQ configuration from `config/monitoring.ts`, applying
 * the shared environment gate, `.stacks-release` fallback, and public-key-only
 * security checks. Returns `null` when browser BugHQ should not load.
 */
export function resolveBrowserBugHqConfig(
  config: MonitoringConfig | undefined,
  options: ResolveBrowserBugHqOptions = {},
): ResolvedBrowserBugHqConfig | null {
  if (config?.enabled === false)
    return null

  const browser = config?.browser?.bughq
  if (!browser)
    return null

  const env = options.env ?? process.env
  const gate = isEnvironmentAllowed(browser, env)
  if (!gate.allowed || !gate.environment)
    return null

  // Strictly read ONLY `monitoring.browser.bughq` credentials — never inherit
  // server-side `monitoring.bughq.key` / `BUGHQ_KEY` or private tokens.
  const rawDsn = browser.dsn?.trim()
  const parsedDsn = rawDsn ? parseDsn(rawDsn) : null
  const key = browser.key?.trim() || parsedDsn?.key?.trim() || ''
  if (!key)
    return null

  const privateTokens = [env.BUGHQ_READ_KEY?.trim(), env.BUGHQ_UPLOAD_TOKEN?.trim()].filter(Boolean)

  if (privateTokens.includes(key)) {
    const warn = options.onWarning ?? (message => console.warn(message))
    warn('[monitoring] Refusing to expose a private BugHQ token (BUGHQ_READ_KEY / BUGHQ_UPLOAD_TOKEN) to browser pages; configure a public browser ingest key under monitoring.browser.bughq.')
    return null
  }

  const rawHost = browser.host?.trim() || parsedDsn?.host?.trim() || DEFAULT_BUGHQ_HOST
  const host = normalizeHttpOriginUrl(rawHost)
  if (!host)
    return null

  const project = browser.project?.trim() || parsedDsn?.project?.trim() || undefined
  const release = browser.release?.trim()
    || env.BUGHQ_RELEASE?.trim()
    || env.APP_RELEASE?.trim()
    || readStacksRelease(options.cwd)

  const useDefaultNoise = browser.defaultNoiseFilters !== false
  const ignoreErrors = serializePatterns([
    ...(useDefaultNoise ? DEFAULT_BROWSER_IGNORE_ERRORS : []),
    ...(browser.ignoreErrors ?? []),
  ])
  const denyUrls = serializePatterns([
    ...(useDefaultNoise ? DEFAULT_BROWSER_DENY_URLS : []),
    ...(browser.denyUrls ?? []),
  ])
  const allowUrls = serializePatterns(browser.allowUrls ?? [])
  const scrubKeys = serializePatterns([
    ...DEFAULT_BROWSER_SCRUB_KEYS,
    ...(browser.scrubKeys ?? []),
  ])

  const payloadForHash = {
    key,
    host,
    project,
    release,
    environment: gate.environment,
    sampleRate: browser.sampleRate,
    dedupeMs: browser.dedupeMs,
    maxBreadcrumbs: browser.maxBreadcrumbs,
    captureConsole: browser.captureConsole === true,
    autoInstrument: browser.autoInstrument ?? { fetch: true, xhr: true, navigation: true },
    ignoreErrors,
    denyUrls,
    allowUrls,
    scrubKeys,
    scrubForms: browser.scrubForms !== false,
    heartbeat: browser.heartbeat !== false,
    offline: browser.offline ?? true,
    tags: browser.tags ?? {},
  }
  const versionHash = createHash('sha256')
    .update(JSON.stringify(payloadForHash))
    .digest('hex')
    .slice(0, 10)

  return {
    ...payloadForHash,
    except: browser.except ?? [],
    uploadSourceMaps: browser.uploadSourceMaps !== false,
    versionHash,
  }
}

type GlobToken = { kind: 'lit', ch: string } | { kind: 'seg' } | { kind: 'any' }

function tokenizeGlob(pattern: string): GlobToken[] {
  const tokens: GlobToken[] = []
  let i = 0

  while (i < pattern.length) {
    const ch = pattern[i]!

    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        while (i < pattern.length && pattern[i] === '*')
          i++
        const prev = tokens[tokens.length - 1]
        if (prev?.kind === 'seg')
          tokens[tokens.length - 1] = { kind: 'any' }
        else if (prev?.kind !== 'any')
          tokens.push({ kind: 'any' })
      }
      else {
        i++
        const prev = tokens[tokens.length - 1]
        if (prev?.kind !== 'any' && prev?.kind !== 'seg')
          tokens.push({ kind: 'seg' })
      }
    }
    else {
      tokens.push({ kind: 'lit', ch })
      i++
    }
  }

  return tokens
}

function matchesPathPattern(pattern: string, pathname: string): boolean {
  if (pattern.endsWith('/**') && pathname === pattern.slice(0, -3))
    return true

  const tokens = tokenizeGlob(pattern)
  const tokenCount = tokens.length
  let dp = new Uint8Array(tokenCount + 1)
  dp[0] = 1

  for (let j = 1; j <= tokenCount; j++) {
    const tok = tokens[j - 1]!
    if (dp[j - 1] && (tok.kind === 'any' || tok.kind === 'seg'))
      dp[j] = 1
  }

  for (let i = 0; i < pathname.length; i++) {
    const ch = pathname[i]!
    const next = new Uint8Array(tokenCount + 1)

    for (let j = 1; j <= tokenCount; j++) {
      const tok = tokens[j - 1]!

      if (tok.kind === 'lit') {
        if (dp[j - 1] && tok.ch === ch)
          next[j] = 1
      }
      else if (tok.kind === 'seg') {
        if (next[j - 1] || (ch !== '/' && dp[j]))
          next[j] = 1
      }
      else if (next[j - 1] || dp[j]) {
        next[j] = 1
      }
    }

    dp = next
  }

  return dp[tokenCount] === 1
}

/** Whether automatic browser BugHQ injection applies to `pathname`. */
export function injectsBrowserMonitoringHead(
  config: MonitoringConfig | undefined,
  pathname: string,
  options: ResolveBrowserBugHqOptions = {},
): boolean {
  const resolved = resolveBrowserBugHqConfig(config, options)
  if (!resolved)
    return false

  return !resolved.except.some(pattern => matchesPathPattern(pattern, pathname))
}

/**
 * CSP directives the injected browser BugHQ script needs.
 *
 * The script itself is served from the page's own origin (`/_stacks/monitoring/bughq.js`)
 * with no inline bootstrap, so `script-src 'self'` already permits it and only
 * `connect-src` needs BugHQ's ingest origin.
 */
export function browserMonitoringCspSources(
  config: MonitoringConfig | undefined,
  options: ResolveBrowserBugHqOptions = {},
): Record<string, string[]> {
  const resolved = resolveBrowserBugHqConfig(config, options)
  if (!resolved)
    return {}

  try {
    const origin = new URL(resolved.host).origin
    return { 'connect-src': [origin] }
  }
  catch {
    return {}
  }
}

let cachedSdkSource: { body: string, bindings: Record<string, string>, exportClause: string } | null = null

function loadBugHqSdkEsm(): { body: string, bindings: Record<string, string>, exportClause: string } {
  if (cachedSdkSource)
    return cachedSdkSource

  // Resolved as an import: the SDK publishes no CommonJS entry, so from an
  // installed app `require.resolve` finds nothing and the page has no reporter.
  const esmSource = readFileSync(fileURLToPath(import.meta.resolve('@bughq/sdk')), 'utf8')
  const match = /export\s*\{([^}]+)\}\s*;?\s*$/.exec(esmSource)
  if (!match)
    throw new Error('Unexpected @bughq/sdk ESM export format')

  const bindings: Record<string, string> = {}

  for (const part of match[1]!.split(',')) {
    const trimmed = part.trim()
    if (!trimmed)
      continue

    const asMatch = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(trimmed)
    if (asMatch)
      bindings[asMatch[2]!] = asMatch[1]!
    else if (/^[A-Za-z_$][\w$]*$/.test(trimmed))
      bindings[trimmed] = trimmed
  }

  cachedSdkSource = {
    body: esmSource.slice(0, match.index),
    bindings,
    exportClause: match[0],
  }
  return cachedSdkSource
}

const compiledModuleCache = new Map<string, Uint8Array<ArrayBuffer>>()

/**
 * Render the self-contained deferred browser ES module served at
 * `/_stacks/monitoring/bughq.js`, bundling `@bughq/sdk` with Stacks' noise
 * filters, key/form scrubbing, release tagging, and dynamic route tagging.
 *
 * A page adds tags of its own with `<meta name="monitoring:tag:<name>" content="…">`,
 * for example the signed-in team. They override the configured `tags`; `route`
 * is always the page's path.
 */
export function renderBrowserBugHqModule(resolved: ResolvedBrowserBugHqConfig): string {
  const { body, bindings, exportClause } = loadBugHqSdkEsm()
  const initFn = bindings.init
  const maskUrlFn = bindings.maskUrl
  const scrubValueFn = bindings.scrubValue
  if (!initFn || !maskUrlFn || !scrubValueFn)
    throw new Error('@bughq/sdk is missing required exports (init, maskUrl, scrubValue)')

  const serializedConfig = JSON.stringify({
    key: resolved.key,
    host: resolved.host,
    ...(resolved.project ? { project: resolved.project } : {}),
    ...(resolved.release ? { release: resolved.release } : {}),
    environment: resolved.environment,
    ...(resolved.sampleRate !== undefined ? { sampleRate: resolved.sampleRate } : {}),
    ...(resolved.dedupeMs !== undefined ? { dedupeMs: resolved.dedupeMs } : {}),
    ...(resolved.maxBreadcrumbs !== undefined ? { maxBreadcrumbs: resolved.maxBreadcrumbs } : {}),
    captureConsole: resolved.captureConsole,
    autoInstrument: resolved.autoInstrument,
    ignoreErrors: resolved.ignoreErrors,
    denyUrls: resolved.denyUrls,
    allowUrls: resolved.allowUrls,
    scrubKeys: resolved.scrubKeys,
    scrubForms: resolved.scrubForms,
    heartbeat: resolved.heartbeat,
    offline: resolved.offline,
    tags: resolved.tags,
  })

  const bootstrap = `
;(() => {
  try {
    const g = typeof globalThis !== 'undefined' ? globalThis : {}
    if (g.__stacksBugHqClient) return
    const cfg = ${serializedConfig}
    const toPattern = (p) => typeof p === 'string' ? p : new RegExp(p.source, p.flags)
    const ignoreErrors = (cfg.ignoreErrors || []).map(toPattern)
    const denyUrls = (cfg.denyUrls || []).map(toPattern)
    const allowUrls = (cfg.allowUrls || []).map(toPattern)
    const scrubMatchers = (cfg.scrubKeys || []).map((p) => typeof p === 'string' ? p.toLowerCase().replace(/[-\\s]+/g, '_') : new RegExp(p.source, p.flags))
    const FORM_SELECTOR = /(?:^|[\\s>+~])(?:input|textarea|select|option|form)(?:$|[.#\\[:\\s])/i
    const FORM_DATA_KEYS = new Set(['formdata', 'form_data', 'body', 'value', 'inputvalue', 'input_value'])

    const normalizeKey = (k) => String(k).replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[-\\s]+/g, '_').toLowerCase()
    const isSensitive = (key) => {
      const norm = normalizeKey(key)
      for (const m of scrubMatchers) {
        if (typeof m === 'string') {
          if (norm === m || norm.includes(m)) return true
        }
        else {
          m.lastIndex = 0
          if (m.test(key) || m.test(norm)) return true
        }
      }
      return false
    }

    const scrubDeep = (val, depth = 0, seen = new WeakSet()) => {
      if (typeof val === 'string') return ${scrubValueFn}(val)
      if (!val || typeof val !== 'object' || depth > 8) return val
      if (seen.has(val)) return '[Circular]'
      seen.add(val)
      if (Array.isArray(val)) return val.map(item => scrubDeep(item, depth + 1, seen))
      const out = {}
      for (const [k, v] of Object.entries(val)) {
        const norm = normalizeKey(k)
        if (isSensitive(k) || (cfg.scrubForms && FORM_DATA_KEYS.has(norm))) {
          out[k] = '[REDACTED]'
        }
        else {
          out[k] = scrubDeep(v, depth + 1, seen)
        }
      }
      return out
    }

    const TAG_META_PREFIX = 'monitoring:tag:'
    // Read when an event is sent, not once at load: a client-side navigation
    // changes the page, and with it whom the page was rendered for.
    const pageTags = () => {
      const tags = {}
      try {
        if (!g.document || typeof g.document.querySelectorAll !== 'function') return tags
        for (const el of g.document.querySelectorAll('meta[name^="' + TAG_META_PREFIX + '"]')) {
          const name = (el.getAttribute('name') || '').slice(TAG_META_PREFIX.length).trim()
          const content = (el.getAttribute('content') || '').trim()
          if (name && name !== 'route' && content) tags[name] = content
        }
      }
      catch {}
      return tags
    }

    const scriptEl = g.document && typeof g.document.querySelector === 'function'
      ? g.document.querySelector('script[data-stacks-monitoring="bughq"]')
      : null
    const initialRoute = (scriptEl && scriptEl.getAttribute && scriptEl.getAttribute('data-route'))
      || (g.location && g.location.pathname)
      || '/'

    const client = ${initFn}({
      key: cfg.key,
      host: cfg.host,
      project: cfg.project,
      release: cfg.release,
      environment: cfg.environment,
      framework: 'stacks-stx',
      sdkName: 'bughq.stacks.browser',
      captureUnhandled: true,
      captureConsole: cfg.captureConsole,
      autoInstrument: cfg.autoInstrument,
      sampleRate: cfg.sampleRate,
      dedupeMs: cfg.dedupeMs,
      maxBreadcrumbs: cfg.maxBreadcrumbs,
      heartbeat: cfg.heartbeat,
      offline: cfg.offline,
      ignoreErrors,
      denyUrls,
      allowUrls,
      initialTags: { ...(cfg.tags || {}), route: initialRoute },
      beforeBreadcrumb(crumb) {
        if (!crumb || typeof crumb !== 'object') return crumb
        const next = { ...crumb }
        if (typeof next.message === 'string') next.message = ${scrubValueFn}(next.message)
        if (next.data && typeof next.data === 'object') {
          const data = { ...next.data }
          if (typeof data.url === 'string') data.url = ${maskUrlFn}(data.url)
          if (typeof data.to === 'string') data.to = ${maskUrlFn}(data.to)
          if (cfg.scrubForms && next.type === 'ui' && typeof next.message === 'string' && FORM_SELECTOR.test(next.message)) {
            delete data.text
          }
          next.data = scrubDeep(data)
        }
        return next
      },
      beforeSend(event) {
        if (!event || typeof event !== 'object') return event
        const next = { ...event }
        if (typeof next.message === 'string') next.message = ${scrubValueFn}(next.message)
        if (typeof next.stack === 'string') next.stack = ${scrubValueFn}(next.stack)
        if (typeof next.url === 'string') next.url = ${maskUrlFn}(next.url)
        if (next.extra && typeof next.extra === 'object') next.extra = scrubDeep(next.extra)
        next.tags = scrubDeep({ ...(next.tags || {}), ...pageTags() })
        if (next.user && typeof next.user === 'object') next.user = scrubDeep(next.user)
        if (next.contexts && typeof next.contexts === 'object') {
          const contexts = scrubDeep(next.contexts)
          if (contexts.page && typeof contexts.page === 'object') {
            if (typeof contexts.page.url === 'string') contexts.page.url = ${maskUrlFn}(contexts.page.url)
            if (typeof contexts.page.referrer === 'string') contexts.page.referrer = ${maskUrlFn}(contexts.page.referrer)
          }
          next.contexts = contexts
        }
        return next
      },
    })

    g.__stacksBugHqClient = client

    const syncRoute = () => {
      try {
        const path = g.location && g.location.pathname
        if (path) client.setTag('route', path)
      }
      catch {}
    }

    if (g.window && typeof g.window.addEventListener === 'function') {
      g.window.addEventListener('popstate', syncRoute)
      g.window.addEventListener('hashchange', syncRoute)
    }
    if (g.history && typeof g.history.pushState === 'function') {
      const origPush = g.history.pushState
      const origReplace = g.history.replaceState
      g.history.pushState = function (...args) {
        const res = origPush.apply(this, args)
        syncRoute()
        return res
      }
      if (typeof origReplace === 'function') {
        g.history.replaceState = function (...args) {
          const res = origReplace.apply(this, args)
          syncRoute()
          return res
        }
      }
    }
  }
  catch {}
})();
`

  return `${body}\n${bootstrap}\n${exportClause}\n`
}

/**
 * Serve `/_stacks/monitoring/bughq.js` when browser BugHQ is active, or return
 * `null` for any other path (or when browser BugHQ is disabled).
 */
export function handleBrowserBugHqScriptRequest(
  request: Request,
  config: MonitoringConfig | undefined,
  options: ResolveBrowserBugHqOptions = {},
): Response | null {
  const method = request.method.toUpperCase()
  if (method !== 'GET' && method !== 'HEAD')
    return null

  const pathname = new URL(request.url).pathname
  if (pathname !== BROWSER_BUGHQ_SCRIPT_PATH)
    return null

  const resolved = resolveBrowserBugHqConfig(config, options)
  if (!resolved)
    return null

  let bytes = compiledModuleCache.get(resolved.versionHash)

  if (!bytes) {
    bytes = textEncoder.encode(renderBrowserBugHqModule(resolved))

    if (compiledModuleCache.size >= 16) {
      const oldest = compiledModuleCache.keys().next().value
      if (oldest !== undefined)
        compiledModuleCache.delete(oldest)
    }

    compiledModuleCache.set(resolved.versionHash, bytes)
  }

  const etag = `"bughq-${resolved.versionHash}"`
  const headers: Record<string, string> = {
    'Content-Type': 'application/javascript; charset=utf-8',
    'Cache-Control': 'public, max-age=3600',
    'ETag': etag,
    'X-Content-Type-Options': 'nosniff',
  }
  if (request.headers.get('if-none-match') === etag)
    return new Response(null, { status: 304, headers })

  return new Response(method === 'HEAD' ? null : bytes, { status: 200, headers })
}

function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

/** Build the deferred `<script type="module">` tag injected before `</head>`. */
export function renderBrowserMonitoringTag(resolved: ResolvedBrowserBugHqConfig, route: string): string {
  const safeRoute = escapeAttribute(route.split('?')[0] || '/')
  const src = `${BROWSER_BUGHQ_SCRIPT_PATH}?v=${resolved.versionHash}`
  return `<script type="module" src="${src}" data-stacks-monitoring="bughq" data-route="${safeRoute}"></script>`
}

const RAW_TEXT_TAGS = new Set(['script', 'style', 'title', 'textarea'])

function skipTagAttributes(html: string, start: number): number {
  let i = start
  const len = html.length

  while (i < len) {
    const ch = html[i]!

    if (ch === '"' || ch === '\'') {
      const quote = ch
      i++
      while (i < len && html[i] !== quote)
        i++
      if (i < len)
        i++
      continue
    }

    if (ch === '>')
      return i + 1

    i++
  }

  return len
}

function findHeadCloseIndex(html: string): number {
  const len = html.length
  let i = 0

  while (i < len) {
    const lt = html.indexOf('<', i)
    if (lt === -1)
      return -1

    if (html.startsWith('<!--', lt)) {
      const endComment = html.indexOf('-->', lt + 4)
      if (endComment === -1)
        return -1

      i = endComment + 3
      continue
    }

    if (html[lt + 1] === '/') {
      const closeMatch = /^<\/([a-z][a-z0-9-]*)\s*>/i.exec(html.slice(lt, lt + 32))

      if (closeMatch) {
        if (closeMatch[1]!.toLowerCase() === 'head')
          return lt

        i = lt + closeMatch[0].length
        continue
      }

      i = lt + 2
      continue
    }

    const openMatch = /^<([a-z][a-z0-9-]*)(?=[\s/>]|$)/i.exec(html.slice(lt, lt + 32))

    if (openMatch) {
      const tagName = openMatch[1]!.toLowerCase()
      const afterOpen = skipTagAttributes(html, lt + openMatch[0].length)

      if (RAW_TEXT_TAGS.has(tagName)) {
        const endRe = new RegExp(`</${tagName}\\s*>`, 'gi')
        endRe.lastIndex = afterOpen
        const endMatch = endRe.exec(html)
        if (!endMatch)
          return -1

        i = endMatch.index + endMatch[0].length
        continue
      }

      i = afterOpen
      continue
    }

    i = lt + 1
  }

  return -1
}

export type BrowserMonitoringHeadInsertion =
  | { outcome: 'injected', html: string }
  | { outcome: 'duplicate' | 'no-head', html: string }

/** Insert the browser BugHQ module script tag before the document's `</head>`. */
export function insertBrowserMonitoringHead(html: string, tag: string): BrowserMonitoringHeadInsertion {
  if (html.includes('data-stacks-monitoring="bughq"') || html.includes("data-stacks-monitoring='bughq'"))
    return { outcome: 'duplicate', html }

  const close = findHeadCloseIndex(html)
  if (close < 0)
    return { outcome: 'no-head', html }

  return { outcome: 'injected', html: `${html.slice(0, close)}${tag}\n${html.slice(close)}` }
}

type Encoding = 'gzip' | 'br' | 'deflate'

function encodingOf(response: Response): Encoding | null | undefined {
  const raw = response.headers.get('content-encoding')?.trim().toLowerCase()
  if (!raw || raw === 'identity')
    return null

  return raw === 'gzip' || raw === 'br' || raw === 'deflate' ? raw : undefined
}

async function readBoundedBytes(response: Response, maxBytes: number): Promise<Uint8Array | null> {
  const declared = Number(response.headers.get('content-length') ?? Number.NaN)
  if (Number.isFinite(declared) && declared > maxBytes)
    return null

  const clone = response.clone()

  if (!clone.body || typeof clone.body.getReader !== 'function') {
    const buf = new Uint8Array(await clone.arrayBuffer())
    return buf.byteLength > maxBytes ? null : buf
  }

  const reader = clone.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done)
        break
      if (!value || value.byteLength === 0)
        continue

      total += value.byteLength

      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        return null
      }

      chunks.push(value)
    }
  }
  finally {
    reader.releaseLock()
  }

  if (chunks.length === 1)
    return chunks[0]!

  const merged = new Uint8Array(total)
  let offset = 0

  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }

  return merged
}

async function decode(bytes: Uint8Array, encoding: Encoding | null, maxBytes: number): Promise<string> {
  let raw: Uint8Array
  if (encoding === 'gzip')
    raw = new Uint8Array(await gunzipAsync(bytes, { maxOutputLength: maxBytes }))
  else if (encoding === 'br')
    raw = new Uint8Array(await brotliDecompressAsync(bytes, { maxOutputLength: maxBytes }))
  else if (encoding === 'deflate')
    raw = new Uint8Array(await inflateAsync(bytes, { maxOutputLength: maxBytes }))
  else
    raw = bytes
  return textDecoder.decode(raw)
}

async function encode(html: string, encoding: Encoding | null): Promise<Uint8Array<ArrayBuffer>> {
  const bytes = textEncoder.encode(html)
  if (encoding === null)
    return bytes

  const compressed = encoding === 'gzip'
    ? await gzipAsync(bytes)
    : encoding === 'br'
      ? await brotliCompressAsync(bytes, DYNAMIC_BROTLI_OPTIONS)
      : await deflateAsync(bytes)
  return new Uint8Array(compressed)
}

function isFullHtmlDocument(request: Request, response: Response): boolean {
  const method = request.method.toUpperCase()
  return (method === 'GET' || method === 'HEAD')
    && response.status === 200
    && Boolean(response.body)
    && response.headers.get('x-stx-fragment') !== 'true'
    && response.headers.get('content-type')?.toLowerCase().startsWith('text/html') === true
}

export interface InjectBrowserMonitoringHeadOptions extends ResolveBrowserBugHqOptions {
  /** Maximum HTML response size (compressed or decompressed) to buffer. Default 5 MiB. */
  maxBodyBytes?: number
}

/**
 * Inject the deferred browser BugHQ `<script type="module">` tag before
 * `</head>` on full HTML stx responses, or return `undefined` when untouched.
 */
export async function injectBrowserMonitoringHead(
  request: Request,
  response: Response,
  config: MonitoringConfig | undefined,
  options: InjectBrowserMonitoringHeadOptions = {},
): Promise<Response | undefined> {
  const pathname = new URL(request.url).pathname
  const resolved = resolveBrowserBugHqConfig(config, options)
  if (!resolved || resolved.except.some(pattern => matchesPathPattern(pattern, pathname)))
    return undefined
  if (!isFullHtmlDocument(request, response))
    return undefined

  const encoding = encodingOf(response)
  if (encoding === undefined)
    return undefined

  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_INJECT_BYTES
  const rawMaxBytes = Number.isFinite(maxBodyBytes) && maxBodyBytes > 0 ? Math.floor(maxBodyBytes) : DEFAULT_MAX_INJECT_BYTES

  let html: string

  try {
    const rawBytes = await readBoundedBytes(response, rawMaxBytes)
    if (!rawBytes)
      return undefined

    html = await decode(rawBytes, encoding, rawMaxBytes)
  }
  catch {
    return undefined
  }

  const tag = renderBrowserMonitoringTag(resolved, pathname)
  const inserted = insertBrowserMonitoringHead(html, tag)
  if (inserted.outcome !== 'injected')
    return undefined

  const headers = new Headers(response.headers)
  headers.delete('content-length')
  headers.delete('etag')
  return new Response(await encode(inserted.html, encoding), {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

/**
 * Whether `pathname` asks for a source map file that must never be served
 * publicly in production (stacksjs/stacks#3727).
 */
export function isBlockedSourceMapPath(pathname: string): boolean {
  const clean = pathname.split('?')[0] ?? ''
  return /\.map$/i.test(clean)
}

const DEFAULT_SOURCEMAP_DIRS: readonly string[] = [
  'public',
  'dist',
  'storage/framework/stx',
]

/** Collect `.map` files under the project's built browser asset directories. */
export function collectSourceMapFiles(root: string, dirs: readonly string[] = DEFAULT_SOURCEMAP_DIRS): string[] {
  const found: string[] = []

  const walk = (dir: string): void => {
    let entries: string[]

    try {
      entries = readdirSync(dir)
    }
    catch {
      return
    }

    for (const entry of entries) {
      if (entry === 'node_modules' || entry === '.git')
        continue

      const full = join(dir, entry)
      let stats

      try {
        stats = statSync(full)
      }
      catch {
        continue
      }

      if (stats.isDirectory())
        walk(full)
      else if (stats.isFile() && /\.map$/i.test(entry))
        found.push(full)
    }
  }

  for (const rel of dirs) {
    const abs = join(root, rel)
    if (existsSync(abs))
      walk(abs)
  }

  return found.sort()
}

/**
 * The script a map belongs to, named the way a stack frame names it.
 *
 * BugHQ matches a map to a frame whose URL path ends with this name. The
 * directory a build writes to is not part of that URL: `public/assets/app.js`
 * is served as `/assets/app.js`.
 */
export function sourceMapScriptName(root: string, mapPath: string, dirs: readonly string[] = DEFAULT_SOURCEMAP_DIRS): string {
  const file = relative(root, mapPath).replace(/\\/g, '/')
  const dir = dirs.map(d => `${d.replace(/\\/g, '/').replace(/\/+$/, '')}/`).find(d => file.startsWith(d))
  return (dir ? file.slice(dir.length) : file).replace(/\.map$/i, '')
}

export interface UploadBrowserSourceMapsOptions {
  root: string
  config?: MonitoringConfig
  release?: string
  token?: string
  dirs?: readonly string[]
  env?: NodeJS.ProcessEnv
  fetch?: typeof fetch
}

export interface UploadBrowserSourceMapsResult {
  uploaded: number
  failed: number
  skipped: boolean
  message: string
}

/** Sends one script's source map to BugHQ. Answers what went wrong, or null. */
export async function sendSourceMap(
  upload: { host: string, release: string, token: string, file: string, map: string | Uint8Array },
  send: typeof fetch = fetch,
): Promise<string | null> {
  try {
    const response = await send(`${upload.host}/api/debug-files?kind=sourcemap&release=${encodeURIComponent(upload.release)}&file=${encodeURIComponent(upload.file)}`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${upload.token}`,
        'Content-Type': 'application/octet-stream',
        'Content-Encoding': 'gzip',
      },
      body: gzipSync(upload.map),
      signal: AbortSignal.timeout(60_000),
    })
    return response.ok ? null : `HTTP ${response.status}`
  }
  catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

/**
 * Upload built JavaScript source maps to BugHQ during `buddy deploy`.
 *
 * Uses `BUGHQ_UPLOAD_TOKEN` (a deploy-only secret that never ships to the
 * browser or runtime env). Never throws: a missing token or transient upload
 * failure reports a clear message without aborting a deploy.
 */
export async function uploadBrowserSourceMaps(
  options: UploadBrowserSourceMapsOptions,
): Promise<UploadBrowserSourceMapsResult> {
  const browser = options.config?.browser?.bughq
  if (!browser || browser.uploadSourceMaps === false) {
    return { uploaded: 0, failed: 0, skipped: true, message: 'Browser BugHQ source-map upload is not enabled.' }
  }

  const env = options.env ?? process.env
  const rawDsn = browser.dsn?.trim()
  const parsedDsn = rawDsn ? parseDsn(rawDsn) : null
  const hasPublicKey = Boolean(browser.key?.trim() || parsedDsn?.key?.trim())
  if (!hasPublicKey) {
    return { uploaded: 0, failed: 0, skipped: true, message: 'Browser BugHQ has no public ingest key or DSN configured.' }
  }

  const files = collectSourceMapFiles(options.root, options.dirs)
  if (files.length === 0) {
    return { uploaded: 0, failed: 0, skipped: true, message: 'No browser source map (.map) files found to upload.' }
  }

  const token = (options.token ?? env.BUGHQ_UPLOAD_TOKEN)?.trim()
  if (!token) {
    return {
      uploaded: 0,
      failed: 0,
      skipped: true,
      message: `BUGHQ_UPLOAD_TOKEN is not set, so ${files.length} browser source map${files.length === 1 ? '' : 's'} could not be uploaded to BugHQ.`,
    }
  }

  const rawHost = browser.host?.trim() || parsedDsn?.host?.trim() || env.BUGHQ_HOST?.trim() || DEFAULT_BUGHQ_HOST
  const host = normalizeHttpOriginUrl(rawHost)
  if (!host) {
    return { uploaded: 0, failed: files.length, skipped: false, message: `Invalid BugHQ host URL for source-map upload: ${rawHost}` }
  }

  const release = options.release?.trim()
    || browser.release?.trim()
    || env.BUGHQ_RELEASE?.trim()
    || env.APP_RELEASE?.trim()
    || readStacksRelease(options.root)
    || 'unknown'

  const send = options.fetch ?? fetch
  let uploaded = 0
  let failed = 0
  let lastError = ''

  for (const filePath of files) {
    const filename = sourceMapScriptName(options.root, filePath, options.dirs)
    let error: string | null

    try {
      error = await sendSourceMap({ host, release, token, file: filename, map: readFileSync(filePath) }, send)
    }
    catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause)
    }

    if (error === null) {
      uploaded++
    }
    else {
      failed++
      lastError = `${filename}: ${error}`
    }
  }

  const message = failed === 0
    ? `Uploaded ${uploaded} browser source map${uploaded === 1 ? '' : 's'} for release ${release} to BugHQ.`
    : `Uploaded ${uploaded}/${files.length} browser source map(s) for release ${release} to BugHQ (${failed} failed; last error: ${lastError}).`

  return { uploaded, failed, skipped: false, message }
}

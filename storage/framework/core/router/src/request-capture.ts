import process from 'node:process'

const CONFIG_OVERRIDES_KEY = Symbol.for('@stacksjs/config:overrides')
type CaptureSettingValue = boolean | { enabled?: boolean, exclude?: string[] } | undefined
let cachedConfigRuntime: typeof import('@stacksjs/config/runtime') | null | undefined
let runtimeCaptureSetting: CaptureSettingValue

/**
 * Supply the request-capture setting loaded for a programmatic router without
 * pulling the full `@stacksjs/config` graph into memory.
 */
export function setRuntimeCaptureSetting(setting: CaptureSettingValue): void {
  runtimeCaptureSetting = setting
}

// Importing request helpers must also work in a copied native Action, without
// reading the application's config files. Only read `@stacksjs/config/runtime`
// when config is already initialized in this process; otherwise rely on the
// targeted value passed from `serve()`.
function captureSetting(): CaptureSettingValue {
  if ((globalThis as Record<symbol, unknown>)[CONFIG_OVERRIDES_KEY] !== undefined) {
    if (cachedConfigRuntime === undefined) {
      try {
        // eslint-disable-next-line ts/no-require-imports
        cachedConfigRuntime = require('@stacksjs/config/runtime') as typeof import('@stacksjs/config/runtime')
      }
      catch {
        cachedConfigRuntime = null
      }
    }

    return cachedConfigRuntime?.config?.server?.captureRequests as CaptureSettingValue
  }

  return runtimeCaptureSetting
}

// Sample heap usage periodically (~250ms) instead of walking the JS heap on every HTTP response.
const MEMORY_SAMPLE_INTERVAL_MS = 250
let lastMemorySampleAt = 0
let cachedMemoryMb = 0

function sampledMemoryUsageMb(): number {
  const now = performance.now()

  if (lastMemorySampleAt === 0 || (now - lastMemorySampleAt) >= MEMORY_SAMPLE_INTERVAL_MS) {
    lastMemorySampleAt = now
    cachedMemoryMb = Math.round(process.memoryUsage().heapUsed / 1024 / 1024)
  }

  return cachedMemoryMb
}

export interface CapturedRequest {
  method: string
  path: string
  status_code: number
  duration_ms: number
  memory_usage: number
  ip_address: string
  user_agent: string
  error_message: string
  occurredAt: Date
}

function extractFastPathname(url: string): string {
  const schemeIdx = url.indexOf('://')

  if (schemeIdx === -1) {
    const endIdx = url.search(/[?#]/)
    return endIdx === -1 ? url : url.slice(0, endIdx)
  }

  const slashIdx = url.indexOf('/', schemeIdx + 3)
  if (slashIdx === -1)
    return '/'

  const qIdx = url.indexOf('?', slashIdx)
  const hIdx = url.indexOf('#', slashIdx)
  let end = url.length
  if (qIdx !== -1 && qIdx < end) end = qIdx
  if (hIdx !== -1 && hIdx < end) end = hIdx
  return url.slice(slashIdx, end)
}

/** Only metadata: never read a body, credentials, headers, or query parameters. */
export function capturedRequestPath(url: string): string {
  let redact = false
  return extractFastPathname(url).split('/').map((part) => {
    if (redact || part.length > 64) return '[redacted]'

    let label = part

    if (part.includes('%')) {
      try { label = decodeURIComponent(part) }
      catch {}
    }

    if (/^(?:tokens?|reset|verify|verification|magic-link|password|invitations?)$/i.test(label)) redact = true
    return part
  }).join('/').slice(0, 255)
}

export function requestCaptureEnabled(): boolean {
  const setting = captureSetting()
  return process.env.STACKS_DASHBOARD_WORKER !== '1'
    && (setting === true || (typeof setting === 'object' && setting !== null && setting.enabled !== false))
}

function matchesExclusionPattern(path: string, pattern: string): boolean {
  if (!pattern.includes('*'))
    return path === pattern
  if (pattern.endsWith('/*') && !pattern.slice(0, -2).includes('*'))
    return path === pattern.slice(0, -2) || path.startsWith(pattern.slice(0, -1))
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
  return new RegExp(`^${escaped}$`).test(path)
}

function capturePathAllowed(path: string): boolean {
  if (/^\/(?:api\/dashboard(?:\/|$)|_stx(?:\/|$)|__deps(?:\/|$)|__hmr(?:\/|$)|favicon\.)/.test(path)) return false

  const setting = captureSetting()
  const exclusions = typeof setting === 'object' && setting !== null ? setting.exclude ?? [] : []
  return !exclusions.some(pattern => matchesExclusionPattern(path, pattern))
}

export interface RequestCapture {
  begin: (request: Request) => boolean
  finish: (request: Request, response: Pick<Response, 'status'>) => void
  skip: (request: Request) => void
  observe: <T>(request: Request, run: () => T) => T
  flush: () => Promise<void>
  stats: () => { pending: number, dropped: number }
}

export function createRequestCapture(options: {
  enabled: () => boolean
  allowed?: (path: string) => boolean
  store: (row: CapturedRequest) => Promise<void>
  maxPending?: number
  warn?: () => void
}): RequestCapture {

  const starts = new WeakMap<Request, { time: number, path: string }>()
  const ignored = new WeakSet<Request>()
  let pending = 0
  let dropped = 0
  let warned = false
  let writing = Promise.resolve()
  const warn = () => {
    if (warned) return

    warned = true
    try { options.warn?.() }
    catch { /* diagnostics cannot replace a response */ }
  }

  function begin(request: Request): boolean {
    if (!options.enabled() || starts.has(request) || ignored.has(request)) return false

    const rawPath = extractFastPathname(request.url)
    if (options.allowed && !options.allowed(rawPath)) return false

    const path = capturedRequestPath(request.url)
    if (options.allowed && path !== rawPath && !options.allowed(path)) return false

    starts.set(request, { time: performance.now(), path })
    return true
  }

  function finish(request: Request, response: Pick<Response, 'status'>): void {
    const start = starts.get(request)
    if (!start) return

    starts.delete(request)
    if (pending >= (options.maxPending ?? 100)) { dropped++; warn(); return }
    const row: CapturedRequest = {
      method: request.method.slice(0, 255), path: start.path,
      status_code: response.status,
      duration_ms: Math.min(2147483647, Math.max(0, Math.round(performance.now() - start.time))),
      memory_usage: sampledMemoryUsageMb(),
      ip_address: '', user_agent: '',
      error_message: response.status >= 500 ? `HTTP ${response.status}` : '',
      occurredAt: new Date(),
    }
    pending++
    writing = writing.then(() => options.store(row)).catch(() => { dropped++; warn() }).finally(() => { pending-- })
  }

  return {
    begin, finish,
    /** A views proxy delegates recording to the API process, avoiding double counts. */
    skip(request: Request) { if (starts.delete(request)) ignored.add(request) },
    observe<T>(request: Request, run: () => T): T {
      if (!begin(request)) return run()
      try {
        const result = run()
        if (result instanceof Promise) {
          return result.then((response) => {
            if (response instanceof Response) finish(request, response)
            return response
          }, (error) => { finish(request, { status: 500 }); throw error }) as T
        }

        if (result instanceof Response) finish(request, result)
        return result
      }
      catch (error) { finish(request, { status: 500 }); throw error }
    },
    async flush() { while (pending > 0) await writing },
    stats() { return { pending, dropped } },
  }
}

let cachedDbRuntimePromise: Promise<typeof import('@stacksjs/database/runtime')> | undefined

const capture: RequestCapture = createRequestCapture({
  enabled: requestCaptureEnabled,
  allowed: capturePathAllowed,
  async store({ occurredAt, ...row }) {
    const { db, sqlDateTime } = await (cachedDbRuntimePromise ??= import('@stacksjs/database/runtime'))
    const timestamp = sqlDateTime(occurredAt)
    await db.insertInto('requests').values({ ...row, created_at: timestamp, updated_at: timestamp }).execute()
  },
  warn() { process.stderr.write('[http-capture] Request metadata storage unavailable or buffer full; some observations were dropped.\n') },
})

export const beginRequestCapture: RequestCapture['begin'] = capture.begin
export const finishRequestCapture: RequestCapture['finish'] = capture.finish
export const skipRequestCapture: RequestCapture['skip'] = capture.skip
export const observeHttpRequest: RequestCapture['observe'] = capture.observe
export const flushRequestCaptures: RequestCapture['flush'] = capture.flush

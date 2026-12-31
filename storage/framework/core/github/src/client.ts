export const GITHUB_API = 'https://api.github.com'

/**
 * `X-GitHub-Api-Version`.
 *
 * GitHub dates its REST API versions and keeps a version serving for at least
 * 24 months after its successor ships, so this is a value to review rather than
 * one that breaks without notice. It was written at both header builders below
 * (stacksjs/stacks#2859).
 */
export const GITHUB_API_VERSION = '2022-11-28'

export const DEFAULT_TIMEOUT_MS = 30_000

export interface GitHubClientOptions {
  token?: string
  /** Public-only requests, without reading environment credentials. */
  anonymous?: boolean
  /** Cancel a request, including desktop searches that have been superseded. */
  signal?: AbortSignal
  /** Per-request fetch timeout in milliseconds. Defaults to 30,000ms. */
  timeoutMs?: number
  /** Set false for interactive clients that show rate-limit errors immediately. */
  retry?: boolean
  apiUrl?: string
  fetch?: typeof globalThis.fetch
}

function getToken(): string {
  const token = process.env.GITHUB_TOKEN
  if (!token)
    throw new Error('GITHUB_TOKEN environment variable is required')

  return token
}

function resolveToken(token?: string): string {
  if (token)
    return token

  return getToken()
}

export function ghHeaders(): Record<string, string> {
  // Identical to `githubHeaders()` with no argument, because
  // `resolveToken(undefined)` is `getToken()`. It was a second copy of the same
  // object, which is how the API version came to be written twice.
  return githubHeaders()
}

export function githubHeaders(token?: string, anonymous = false): Record<string, string> {
  return {
    ...(anonymous ? {} : { Authorization: `Bearer ${resolveToken(token)}` }),
    'Accept': 'application/vnd.github+json',
    'X-GitHub-Api-Version': GITHUB_API_VERSION,
  }
}

function parseRetryAfterMs(header: string | null): number | null {
  if (!header)
    return null

  const seconds = Number(header)
  if (Number.isFinite(seconds) && seconds >= 0)
    return seconds * 1000

  const dateMs = Date.parse(header)
  if (Number.isFinite(dateMs))
    return Math.max(0, dateMs - Date.now())

  return null
}

function assertAllowedGitHubOrigin(url: string, apiBase: string): void {
  const target = new URL(url)
  const allowed = new URL(apiBase)
  if (target.origin !== allowed.origin)
    throw new Error(`Refusing to send GitHub request to unexpected origin: ${target.origin}`)
}

function resolveTimeoutMs(timeoutMs?: number): number {
  if (timeoutMs === undefined)
    return DEFAULT_TIMEOUT_MS
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
    throw new Error(`GitHub client timeoutMs must be a positive finite number, got: ${timeoutMs}`)

  return timeoutMs
}

function buildRequestSignal(
  callerSignal: AbortSignal | null | undefined,
  explicitTimeoutMs?: number,
): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(resolveTimeoutMs(explicitTimeoutMs))
  if (!callerSignal)
    return timeoutSignal

  return AbortSignal.any([callerSignal, timeoutSignal])
}

async function sleepWithAbort(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (!signal) {
    await new Promise(resolve => setTimeout(resolve, ms))
    return
  }

  if (signal.aborted)
    throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')

  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

// Return the rate-limit response instead of retrying before GitHub permits it.
const MAX_RETRY_DELAY_MS = 30_000

function retryDelay(res: Response, attempt: number): number | null {
  const isRateLimit = res.status === 429
    || (res.status === 403 && (res.headers.get('x-ratelimit-remaining') === '0' || !!res.headers.get('retry-after')))
  if (!isRateLimit)
    return null

  const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'))
  if (retryAfterMs !== null)
    return retryAfterMs

  const resetHeader = res.headers.get('x-ratelimit-reset')

  if (resetHeader) {
    const resetSec = Number(resetHeader)
    if (Number.isFinite(resetSec))
      return Math.max(0, resetSec * 1000 - Date.now()) + 500
  }

  return 1000 * 2 ** attempt
}

/** Provider-neutral GitHub request helper for both reads and writes. */
export async function githubRequest(
  path: string,
  init: RequestInit = {},
  options: GitHubClientOptions = {},
  attempt = 0,
): Promise<Response> {
  const fetcher = options.fetch ?? globalThis.fetch
  const apiBase = (options.apiUrl ?? GITHUB_API).replace(/\/+$/, '')
  const url = path.startsWith('http://') || path.startsWith('https://')
    ? path
    : `${apiBase}${path.startsWith('/') ? path : `/${path}`}`
  // Always enforce origin containment, even for anonymous requests, to prevent SSRF.
  assertAllowedGitHubOrigin(url, apiBase)

  const callerSignal = init.signal ?? options.signal
  const requestSignal = buildRequestSignal(callerSignal, options.timeoutMs)

  const mergedHeaders = new Headers(githubHeaders(options.token, options.anonymous))

  if (init.headers) {
    const extra = new Headers(init.headers)
    extra.forEach((value, key) => mergedHeaders.set(key, value))
  }

  const response = await fetcher(url, {
    ...init,
    redirect: 'error',
    signal: requestSignal,
    headers: mergedHeaders,
  })
  if (response.ok || attempt >= 3 || options.retry === false)
    return response

  const waitMs = retryDelay(response, attempt)
  if (waitMs === null || waitMs > MAX_RETRY_DELAY_MS)
    return response

  await response.body?.cancel().catch(() => {})
  await sleepWithAbort(waitMs, callerSignal)
  return githubRequest(path, init, options, attempt + 1)
}

export async function githubJson<T>(
  path: string,
  init: RequestInit = {},
  options: GitHubClientOptions = {},
): Promise<T> {
  const response = await githubRequest(path, init, options)

  if (!response.ok) {
    const payload = await response.text()
    let message = payload

    try {
      message = (JSON.parse(payload) as { message?: string }).message || payload
    }
    catch {}
    throw new Error(`GitHub API ${response.status}: ${message || response.statusText}`)
  }

  if (response.status === 204)
    return undefined as T

  return await response.json() as T
}

/**
 * `fetch` against the GitHub API that retries on secondary rate limits.
 *
 * GitHub signals back-off via either a `Retry-After` header (preferred) or
 * an `x-ratelimit-reset` epoch second. The retry budget is bounded so a
 * permanently rate-limited token doesn't hang callers indefinitely.
 */
export async function ghFetch(url: string, attempt: number = 0, timeoutMs: number = DEFAULT_TIMEOUT_MS): Promise<Response> {
  assertAllowedGitHubOrigin(url, GITHUB_API)
  const resolvedTimeoutMs = resolveTimeoutMs(timeoutMs)
  const res = await fetch(url, {
    headers: ghHeaders(),
    redirect: 'error',
    signal: AbortSignal.timeout(resolvedTimeoutMs),
  })
  if (res.ok || attempt >= 3)
    return res

  const waitMs = retryDelay(res, attempt)
  if (waitMs === null || waitMs > MAX_RETRY_DELAY_MS)
    return res

  await res.body?.cancel().catch(() => {})
  await new Promise(r => setTimeout(r, waitMs))
  return ghFetch(url, attempt + 1, resolvedTimeoutMs)
}

/**
 * Run `fn` over `items` with at most `limit` concurrent invocations.
 * Result indices match input indices.
 */
export async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  if (items.length === 0)
    return []

  const concurrency = Number.isFinite(limit)
    ? Math.max(1, Math.floor(limit))
    : limit === Number.POSITIVE_INFINITY
      ? items.length
      : 1
  const results: R[] = Array.from({ length: items.length })
  let next = 0

  async function worker(): Promise<void> {
    while (true) {
      const i = next++
      if (i >= items.length)
        return

      results[i] = await fn(items[i]!)
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()))
  return results
}

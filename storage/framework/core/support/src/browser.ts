import type { SupportAttributes } from './types'

export type SupportNativeErrorCode = 'unavailable'

export interface SupportBrowserUpdateOptions {
  sessionToken?: string
  locale?: string
}

/** The compiled stx messenger supplies this interface; no page globals are used. */
export interface SupportWidget {
  boot: (options: { url: string, project: string, token?: string, locale?: string }) => Promise<void>
  open: () => void
  close: () => void
  update: (options: { token?: string, locale?: string }) => void | Promise<void>
  track: (input: { event: string, attributes?: SupportAttributes }) => Promise<unknown>
  shutdown: () => void
}

export interface BrowserBootOptions {
  endpoint?: string
  project: string
  sessionToken?: string
  locale?: string
}

export interface SupportBrowser {
  boot: (options: BrowserBootOptions) => Promise<void>
  open: () => void
  close: () => void
  update: (options: SupportBrowserUpdateOptions) => Promise<void>
  track: (event: string, attributes?: SupportAttributes) => Promise<void>
  shutdown: () => void
}

/** Customer credentials remain properties, never reflected into HTML attributes. */
export function createSupportBrowser(widget: SupportWidget): SupportBrowser {
  let booted = false
  let generation = 0
  let booting = false
  let cleanupPending = false

  function teardown(): void {
    cleanupPending = true
    widget.shutdown()
    cleanupPending = false
  }

  function requireBoot(): void {
    if (!booted) throw new Error('HQ.support messenger is not booted.')
  }

  return {
    async boot(options) {
      if (!options.project?.trim()) throw new Error('HQ.support project is required.')
      if (booting) throw new Error('HQ.support messenger is already booting.')

      cleanupPending ||= booted
      booted = false
      booting = true
      const current = ++generation

      try {
        if (cleanupPending) teardown()
        if (current !== generation) return

        await widget.boot({ url: options.endpoint ?? 'https://hq.support', project: options.project, token: options.sessionToken, locale: options.locale })
        if (current === generation) booted = true
        else if (!booting && !booted) teardown()
      }
      catch (error) {
        if (current === generation && !cleanupPending) teardown()
        throw error
      }
      finally {
        if (current === generation) booting = false
      }
    },
    open() { requireBoot(); widget.open() },
    close() { requireBoot(); widget.close() },
    async update(options) {
      requireBoot()
      await widget.update({ token: options.sessionToken, locale: options.locale })
    },
    async track(event, attributes) {
      requireBoot()
      if (!event.trim()) throw new Error('HQ.support event is required.')

      await widget.track({ event, attributes })
    },
    shutdown() {
      if (!booted && !booting && !cleanupPending) return

      generation++
      booted = false
      booting = false
      teardown()
    },
  }
}

export const DEFAULT_ALLOWED_LOADER_ORIGINS = [
  'https://hq.support',
  'https://cdn.hq.support',
] as const satisfies readonly string[]

function normalizeAllowedOrigin(origin: string): string | null {
  try {
    const parsed = new URL(origin)
    if (parsed.username || parsed.password)
      return null

    const isLocal = parsed.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)
    if (parsed.protocol !== 'https:' && !isLocal)
      return null

    return parsed.origin
  }
  catch {
    return null
  }
}

/**
 * Validate a support loader module URL against an explicit origin allowlist
 * before passing it to dynamic `import()`. Rejects `javascript:`, `data:`,
 * `blob:`, credentials, query strings, fragments, and any untrusted origin.
 */
export function validateSupportLoaderUrl(
  rawUrl: string,
  allowedOrigins: readonly string[] = DEFAULT_ALLOWED_LOADER_ORIGINS,
): string {
  if (typeof rawUrl !== 'string' || !rawUrl.trim())
    throw new Error('Invalid support loader URL')

  let url: URL

  try {
    url = new URL(rawUrl)
  }
  catch {
    throw new Error('Invalid support loader URL')
  }

  if (url.username || url.password || url.hash || url.search || rawUrl.includes('?') || rawUrl.includes('#'))
    throw new Error('Invalid support loader URL')

  const isLocalHttp = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !isLocalHttp)
    throw new Error('Untrusted support loader protocol')

  const allowSet = new Set<string>()

  for (const entry of allowedOrigins) {
    const normalized = normalizeAllowedOrigin(entry)
    if (normalized)
      allowSet.add(normalized)
  }

  if (!allowSet.has(url.origin))
    throw new Error(`Untrusted support loader origin: ${url.origin}`)

  return url.toString()
}

export interface NativeSupportMount {
  refresh: () => Promise<void>
  shutdown: () => void
}
export interface NativeSupportMountOptions {
  /** The native app access token, if it uses bearer auth rather than HttpOnly cookies. */
  getToken?: () => string | null | undefined
  /** Read the native CSRF token already issued to the page. */
  getCsrfToken?: () => string | null | undefined
  fetch?: (input: string, init?: RequestInit) => Promise<Response>
  load?: (url: string) => Promise<{ createSupport: (options: { container: HTMLElement, inline?: boolean }) => SupportBrowser }>
  /** Explicit origin allowlist permitted for dynamic `loaderUrl` imports. Defaults to `DEFAULT_ALLOWED_LOADER_ORIGINS`. */
  allowedLoaderOrigins?: readonly string[]
  events?: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>
  onError?: (code: SupportNativeErrorCode) => void
}

/** Opt-in native layout bridge. Every refresh clears the previous customer's state first. */
export function mountNativeSupport(container: HTMLElement, options: NativeSupportMountOptions = {}): NativeSupportMount {
  const fetcher = options.fetch ?? globalThis.fetch
  const load = options.load ?? (async (url: string) => await import(/* @vite-ignore */ url))
  const allowedLoaderOrigins = options.allowedLoaderOrigins ?? DEFAULT_ALLOWED_LOADER_ORIGINS
  const events = options.events ?? (typeof globalThis.addEventListener === 'function' ? globalThis : undefined)
  let active: SupportBrowser | undefined, epoch = 0, disposed = false, abort: AbortController | undefined, inFlight = false
  function clear() { epoch++; inFlight = false; abort?.abort(); active?.shutdown(); active = undefined }
  const controller: NativeSupportMount = {
    async refresh() {
      if (disposed) return

      clear()
      const current = epoch
      inFlight = true
      abort = new AbortController()
      const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(10000)])
      const init: RequestInit = { credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal }

      try {
        const response = await fetcher('/api/support/config', init)
        if (!response.ok) return

        const config: unknown = await response.json()
        signal.throwIfAborted()
        if (!config || typeof config !== 'object') throw new Error('Configuration unavailable')

        const value = config as Record<string, unknown>
        if (value.enabled !== true) return
        if (typeof value.project !== 'string' || !value.project || value.sessionEndpoint !== '/api/support/session' || typeof value.endpoint !== 'string' || typeof value.loaderUrl !== 'string') throw new Error('Configuration unavailable')

        const endpointUrl = new URL(value.endpoint)
        if (endpointUrl.username || endpointUrl.password || endpointUrl.hash || endpointUrl.search || (endpointUrl.protocol !== 'https:' && !(endpointUrl.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(endpointUrl.hostname)))) throw new Error('Invalid support origin')

        const validatedLoaderUrl = validateSupportLoaderUrl(value.loaderUrl, allowedLoaderOrigins)
        let csrfToken = options.getCsrfToken?.()

        if (!csrfToken) {
          const csrfResponse = await fetcher('/api/csrf-token', init)
          if (!csrfResponse.ok) throw new Error('Session unavailable')

          const csrf = await csrfResponse.json() as { token?: unknown }
          if (typeof csrf.token !== 'string' || !csrf.token) throw new Error('Session unavailable')

          csrfToken = csrf.token
        }

        signal.throwIfAborted()
        const token = options.getToken?.()
        const sessionResponse = await fetcher('/api/support/session', { ...init, method: 'POST', headers: { Accept: 'application/json', 'x-csrf-token': csrfToken, ...(token ? { Authorization: `Bearer ${token}` } : {}) } })
        if (sessionResponse.status === 401 || sessionResponse.status === 403) return
        if (!sessionResponse.ok) throw new Error('Session unavailable')

        const session = await sessionResponse.json() as { token?: unknown }
        signal.throwIfAborted()
        if (typeof session.token !== 'string' || !session.token) throw new Error('Session unavailable')
        if (disposed || current !== epoch) return

        const module = await load(validatedLoaderUrl)
        if (disposed || current !== epoch) return

        const next = module.createSupport({ container, inline: false })
        active = next
        await next.boot({ project: value.project, endpoint: value.endpoint, sessionToken: session.token, locale: typeof value.locale === 'string' ? value.locale : 'en' })
        if (disposed || current !== epoch) next.shutdown()
      }
      catch {
        if (!disposed && current === epoch) { clear(); options.onError?.('unavailable') }
      }
      finally {
        if (current === epoch) inFlight = false
      }
    },
    shutdown() {
      disposed = true
      clear()
      events?.removeEventListener('stx:navigate', navigate)
      events?.removeEventListener('stacks:auth-changed', refresh)
      events?.removeEventListener('storage', storage)
      events?.removeEventListener('pagehide', clear)
      events?.removeEventListener('pageshow', restore)
      events?.removeEventListener('stacks:auth-changing', clear)
    },
  }
  const refresh = () => { void controller.refresh() }
  const navigate = () => { if (!active && !inFlight) refresh() }
  const restore = (event: Event) => {
    if ((event as PageTransitionEvent).persisted) refresh()
  }
  const storage = (event: Event) => { const key = (event as StorageEvent).key; if (key === null || /auth|token|session/i.test(key)) refresh() }
  events?.addEventListener('stx:navigate', navigate)
  events?.addEventListener('stacks:auth-changed', refresh)
  events?.addEventListener('storage', storage)
  events?.addEventListener('pagehide', clear)
  events?.addEventListener('pageshow', restore)
  events?.addEventListener('stacks:auth-changing', clear)
  return controller
}

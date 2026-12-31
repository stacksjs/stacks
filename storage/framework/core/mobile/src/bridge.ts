/**
 * Reaching Craft's bridge at the right moment.
 *
 * Craft's iOS shell injects `window.craft` at document start, but an older
 * shell installs it once the page has finished loading. A call made before
 * then used to find no bridge and quietly take the web path: a secure-storage
 * read answered from localStorage, a confirm drew the browser's own dialog.
 * Inside a native host, a call now waits for the bridge (briefly: a host that
 * never installs one gets the web fallback after `BRIDGE_WAIT_MS`), and only a
 * browser takes the fallback at once.
 */

/** How long a call waits for a native host's bridge before using the web fallback. */
export const BRIDGE_WAIT_MS = 2500

export interface CraftHost extends EventTarget {
  craft?: unknown
  CraftAndroid?: unknown
  webkit?: { messageHandlers?: Record<string, unknown> }
  document?: Document
  navigator?: Navigator
}

/** The active host object (`window` in browsers/webviews, or `globalThis` in non-DOM native runtimes). */
export function craftHost(): CraftHost | undefined {
  if (typeof window !== 'undefined')
    return window as unknown as CraftHost

  const g = globalThis as unknown as CraftHost
  if (g && (g.craft !== undefined || g.CraftAndroid !== undefined || g.webkit?.messageHandlers?.craft !== undefined))
    return g

  return undefined
}

export interface CraftBridgeRoot {
  platform?: 'ios' | 'android' | 'macos' | string
  capabilities?: Record<string, boolean | undefined>
  [key: string]: unknown
}

/** `window.craft`, the bridge object, once installed. */
export function craftRoot(): CraftBridgeRoot | undefined {
  const bridge = craftHost()?.craft
  return bridge && typeof bridge === 'object' ? bridge as CraftBridgeRoot : undefined
}

/** Detect iOS/iPadOS, including iPadOS 13+ desktop-class Safari (`Macintosh` + touch). */
export function isIosUserAgent(
  nav?: { userAgent: string, platform: string, maxTouchPoints: number },
  host: CraftHost | undefined = craftHost(),
): boolean {
  const n = nav ?? host?.navigator ?? (typeof navigator === 'undefined' ? undefined : navigator)
  const ua = n?.userAgent || ''
  if (/iPhone|iPad|iPod/.test(ua)) return true
  if (!(/Macintosh/.test(ua) || n?.platform === 'MacIntel')) return false

  return (n?.maxTouchPoints ?? 0) > 1
    || Boolean(host && 'ontouchend' in host)
    || Boolean(host?.document && 'ontouchend' in host.document)
    || (typeof document !== 'undefined' && 'ontouchend' in document)
}

/** Whether this page runs inside Craft's mobile shell, before the bridge exists. */
export function hasNativeMobileHost(): boolean {
  const host = craftHost()
  if (!host) return false
  if (host.CraftAndroid) return true

  const platform = (craftRoot() as { platform?: unknown } | undefined)?.platform
  if (platform === 'ios' || platform === 'android') return true

  return Boolean(host.webkit?.messageHandlers?.craft) && isIosUserAgent(host.navigator, host)
}

/** Whether this runtime runs inside any Craft native host (`ios`, `android`, or `macos`). */
export function hasNativeHost(): boolean {
  const host = craftHost()
  if (!host) return false
  if (host.CraftAndroid) return true

  const platform = (craftRoot() as { platform?: unknown } | undefined)?.platform
  if (platform === 'ios' || platform === 'android' || platform === 'macos') return true

  return Boolean(host.webkit?.messageHandlers?.craft)
}

/** A native host whose bridge object is not installed yet: worth waiting for. */
export function bridgePending(): boolean {
  const host = craftHost()
  if (!host || host.craft) return false

  return Boolean(host.CraftAndroid || host.webkit?.messageHandlers?.craft)
}

/**
 * Resolves once the bridge object (`window.craft`) is installed: `true` then,
 * `false` in a browser at once, or after `timeoutMs` in a host that never
 * installs it.
 *
 * Not whenNativeMobile(), which answers `true` as soon as the phone shell is
 * recognisable, before the bridge exists and before anything can be asked of it.
 */
export function whenBridgeReady(timeoutMs = 15_000): Promise<boolean> {
  const current = craftHost()
  if (current?.craft) return Promise.resolve(true)
  if (!current || !bridgePending() || typeof current.addEventListener !== 'function') return Promise.resolve(false)

  return new Promise<boolean>((resolve) => {
    listenForBridge(current, timeoutMs, () => resolve(Boolean(current.craft)))
  })
}

function listenForBridge(current: CraftHost, timeoutMs: number, ready: () => void): () => void {
  const done = (): void => {
    cancel()
    ready()
  }
  const timer = setTimeout(done, timeoutMs)
  const cancel = (): void => {
    clearTimeout(timer)
    current.removeEventListener('craftReady', done)
  }
  current.addEventListener('craftReady', done)
  return cancel
}

const BLOCKED_LOOKUP_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function lookup(root: Record<string, unknown> | undefined, path: string): ((...args: unknown[]) => unknown) | null {
  if (!root || !path) return null

  const parts = path.split('.')
  if (parts.some(part => !part || BLOCKED_LOOKUP_KEYS.has(part))) return null

  let owner: unknown = root

  for (const part of parts.slice(0, -1)) {
    owner = (owner as Record<string, unknown>)?.[part]
    if (!owner || (typeof owner !== 'object' && typeof owner !== 'function')) return null
  }

  const leaf = parts[parts.length - 1] as string
  const fn = (owner as Record<string, unknown>)?.[leaf]
  if (typeof fn !== 'function' || fn === (Object.prototype as Record<string, unknown>)[leaf])
    return null

  return (fn as (...args: unknown[]) => unknown).bind(owner)
}

/**
 * The bridge function at `path` (`'dialog.confirm'`), or null when this host
 * has none. Synchronous: no waiting for a bridge still on its way.
 */
export function nativeFunctionNow(path: string): ((...args: unknown[]) => unknown) | null {
  return lookup(craftRoot(), path)
}

/**
 * The bridge function at `path`, waiting for a native host's bridge to arrive
 * first. Null in a browser, on a shell that predates the API, or when the
 * bridge did not come within `timeoutMs`.
 */
export async function nativeFunction(path: string, timeoutMs: number = BRIDGE_WAIT_MS): Promise<((...args: unknown[]) => unknown) | null> {
  const now = nativeFunctionNow(path)
  if (now || !bridgePending()) return now

  await whenBridgeReady(timeoutMs)
  return nativeFunctionNow(path)
}

export interface CallNativeOptions {
  /** Take the fallback when the native call fails, rather than rethrowing. */
  fallbackOnError?: boolean
  timeoutMs?: number
}

/**
 * Calls the bridge function at `path`, or `fallback` where there is none.
 *
 * Inside a native host whose bridge is still loading, the call is held until
 * it arrives, so an early call reaches the native implementation rather than
 * the web one.
 */
export async function callNative<T>(
  path: string,
  args: unknown[],
  fallback: () => T | Promise<T>,
  options: CallNativeOptions = {},
): Promise<T> {
  const fn = await nativeFunction(path, options.timeoutMs)
  if (!fn) return fallback()

  try {
    return await fn(...args) as T
  }
  catch (error) {
    if (options.fallbackOnError) return fallback()

    throw error
  }
}

/**
 * Runs `run` once a native host's bridge is installed: at once when it is
 * there or in a browser, after it arrives (or `BRIDGE_WAIT_MS` passes) in a
 * host still loading it.
 *
 * craft-native's services read `window.craft` at call time and take their web
 * path when it is missing, which during an older shell's launch it is. The
 * services this package exports call through here, as plain object literals
 * rather than wrapped at import: a bundler drops an object literal nobody
 * imports, and could not drop a call made at module scope once minified.
 */
export async function afterBridge<T>(run: () => T | Promise<T>, timeoutMs: number = BRIDGE_WAIT_MS): Promise<T> {
  if (bridgePending()) await whenBridgeReady(timeoutMs)
  return run()
}

/**
 * Subscribes once the bridge can take the subscription: at once when it is
 * there or in a browser, otherwise when it arrives. The returned function
 * unsubscribes either way, including before the subscription was made.
 */
export function subscribeWhenReady(subscribe: () => (() => void) | void, timeoutMs: number = BRIDGE_WAIT_MS): () => void {
  let stop: (() => void) | void
  let cancelled = false
  const current = craftHost()

  if (!bridgePending() || !current || typeof current.addEventListener !== 'function') {
    stop = subscribe()
  }
  else {
    stop = listenForBridge(current, timeoutMs, () => {
      stop = undefined
      queueMicrotask(() => {
        if (cancelled) return

        const unsubscribe = subscribe()
        if (cancelled) unsubscribe?.()
        else stop = unsubscribe
      })
    })
  }

  return () => {
    if (cancelled) return

    cancelled = true
    if (typeof stop === 'function') stop()
  }
}

/** Listens for a Craft DOM event on the host; the detail is passed through. */
export function onCraftEvent<T = Record<string, unknown>>(name: string, callback: (detail: T) => void): () => void {
  const host = craftHost()
  if (!host || typeof host.addEventListener !== 'function') return () => {}

  const listener = (event: Event): void => callback(((event as CustomEvent).detail ?? {}) as T)
  host.addEventListener(name, listener)
  return () => host.removeEventListener?.(name, listener)
}

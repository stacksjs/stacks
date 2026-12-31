/**
 * Headless Chrome over the DevTools Protocol, for browser tests and audits.
 *
 * No browser package: the Chrome already on the machine and Bun's own
 * WebSocket client. `launch()` returns a `Cdp` session on a page in its own
 * browser context of a headless Chrome the process shares; `auditPage()` loads one URL and reports the
 * duplicate API requests, failed same-origin requests and console errors it
 * cost.
 *
 * ```ts
 * import { auditPage, launch, settle } from '@stacksjs/testing/browser'
 *
 * const { cdp, close } = await launch()
 * try {
 *   await cdp.send('Page.navigate', { url: 'http://localhost:3000/' })
 *   await settle(cdp)
 *   expect(await cdp.evaluate('document.title')).toBe('Home')
 *   expect(cdp.errors).toEqual([])
 * }
 * finally { await close() }
 * ```
 *
 * ## The installed Chrome on macOS quits itself
 *
 * Google Chrome's updater (GoogleUpdater) sends SIGTERM to every running
 * process with Chrome's bundle id when it wakes, about 30 seconds into a run
 * while an update is pending. To a test that looks like a hung page: CDP
 * commands time out, even `Debugger.pause`. Renaming or copying the app does
 * not help, because the updater finds it by bundle id. What works is a private
 * clone with the updater's keys removed and its own bundle id. The shared
 * `prepareMacChrome()` helper signs every framework version with a consistent
 * designated requirement, then strictly verifies the complete app. Signing
 * only the current version leaves updated Chromes with invalid older versions.
 * Use that helper rather than assembling a copy by hand. It also validates
 * cached signatures and retains invalid copies while publishing a replacement
 * generation, so a running browser's bundle is never removed.
 *
 * Strict verification reads the whole bundle, so it is not repeated for a
 * copy nothing has touched: the helper leaves the updater's superseded
 * framework versions out of the copy, and remembers a verified copy by every
 * file's size and modification time. Reuse is then a tenth of a second where
 * it was 20 to 28 with two updates pending (stacksjs/stacks#3302).
 *
 * Launch it with `--use-mock-keychain` (`launch()` always does): to the
 * Keychain the clone is a new app, so its first cookie read raises a "Chrome
 * Safe Storage" prompt nobody sees, and every http page hangs behind it.
 *
 * `cp -c` clones on APFS, so it takes no space and a second. `launch()` does
 * this itself (`prepareMacChrome()`, cached per Chrome version in the temp
 * directory) when `CHROME_PATH` is not set and the Chrome it found carries
 * the updater's keys. `Cdp.closed` is still set if Chrome goes away for
 * another reason, and every pending command fails at once.
 */
import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readSync, rmSync, statSync } from 'node:fs'
import { availableParallelism, freemem, loadavg, tmpdir, totalmem } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { spawnOwnedProcess } from '@stacksjs/cli/owned-process'
import { chromeHasUpdater as hasChromeUpdater, findChrome as discoverChrome, prepareMacChrome as prepareChrome } from './chrome'
import type { A11yAuditOptions, A11yAuditResult } from './a11y'
import type { LinuxDiskstatDelta, LinuxDiskstatEntry, LinuxProcessIo } from './linux-io'
import { auditDomAccessibilityScript, formatA11yViolations } from './a11y'
import { diffLinuxDiskstats, readLinuxDiskstats, readLinuxProcessIo } from './linux-io'

export type { LinuxDiskstatDelta, LinuxDiskstatEntry, LinuxProcessIo } from './linux-io'

// ---------------------------------------------------------------------------
// Waiting
// ---------------------------------------------------------------------------

/**
 * Brands an error whose message is built only from what the caller wrote (a
 * selector, a label, a limit), never from text typed into the page or read
 * back from it. A public report, such as the one `buddy docs:stories` writes,
 * may print a branded message; anything else it keeps to the trusted
 * `onError` hook. A registered symbol, so the brand survives two bundled
 * copies of this module.
 */
const reportableError = Symbol.for('stacks.reportable-error')

/** Brand `error` as safe to print in a public report. */
export function reportable<E extends Error>(error: E): E {
  Object.defineProperty(error, reportableError, { value: true })
  return error
}

/** Whether `error` was branded by {@link reportable}. */
export function isReportable(error: unknown): error is Error {
  return error instanceof Error && Reflect.get(error, reportableError) === true
}

/**
 * Poll `read` until it returns something truthy, and return that. Throws
 * after `timeoutMs` (default 12 s) with `label` in the message.
 */
export async function waitFor<T>(read: () => Promise<T> | T, timeoutMs: number = 12_000, options: { intervalMs?: number, label?: string } = {}): Promise<NonNullable<T>> {
  const started = Date.now()
  let value = await read()

  while (!value && Date.now() - started < timeoutMs) {
    await Bun.sleep(options.intervalMs ?? 100)
    value = await read()
  }

  if (!value) throw reportable(new Error(`Timed out after ${timeoutMs}ms${options.label ? ` waiting for ${options.label}` : ''}`))

  return value as NonNullable<T>
}

/** Scroll, wait for actionability, and guard the target through trusted input delivery. */
export async function click(cdp: Cdp, target: string | { selector: string, text?: string }, options: { timeoutMs?: number } = {}): Promise<void> {
  const selector = typeof target === 'string' ? target : target.selector
  const text = typeof target === 'string' ? undefined : target.text
  const timeoutMs = options.timeoutMs ?? 12_000
  const label = `an enabled, unobscured ${selector}${text === undefined ? '' : ` named ${JSON.stringify(text)}`}`
  const deadline = Date.now() + timeoutMs
  const binding = `__stacksTestingClick${randomUUID().replaceAll('-', '')}`
  const cleanup = `${binding}Stop`
  type Receipt = { attempt: number, accepted: number, clicked: boolean, blocked: boolean }
  let attempt = 0
  let receipt: Receipt | undefined
  // CDP events update this between awaits, outside TypeScript's local flow.
  const latestReceipt = (): Receipt | undefined => receipt
  let finish: ((value: Receipt) => void) | undefined
  const off = cdp.on('Runtime.bindingCalled', (event) => {
    if (event.name !== binding) return

    const value = JSON.parse(event.payload) as Receipt
    if (value.attempt !== attempt) return

    receipt = value
    if (value.clicked || value.blocked) finish?.(value)
  })
  const stop = (cancel = false) => cdp.evaluate(`window[${JSON.stringify(cleanup)}]?.(${cancel})`)

  try {
    let registered = false
    await waitFor(async () => {
      if (!registered) {
        await cdp.send('Runtime.addBinding', { name: binding })
        registered = true
      }

      attempt++
      receipt = undefined
      const point = await cdp.evaluate<{ x: number, y: number } | null>(`(async () => {
    const matches = [...document.querySelectorAll(${JSON.stringify(selector)})].filter(node => ${text === undefined ? 'true' : `node.textContent.trim() === ${JSON.stringify(text)}`})
    if (matches.length > 1) throw new Error('Ambiguous click target: ' + ${JSON.stringify(selector)})
    const node = matches[0]
    if (!node || node.matches(':disabled') || node.closest('[aria-disabled="true"], [inert]')) return null
    node.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
    // Waiting for frames alone does not establish stability: a reactive
    // editor's pending scroll or an animated control can still move between
    // measurement and real input. Observe two unchanged frame intervals.
    let previous = null
    let rect = null
    for (let frame = 0; frame < 3; frame++) {
      await new Promise(requestAnimationFrame)
      if (!node.isConnected || node.matches(':disabled') || node.closest('[aria-disabled="true"], [inert]')) return null
      rect = node.getBoundingClientRect()
      const current = [rect.x, rect.y, rect.width, rect.height, scrollX, scrollY]
      if (previous && current.some((value, index) => value !== previous[index])) return null
      previous = current
    }
    if (!rect.width || !rect.height || rect.bottom <= 0 || rect.right <= 0 || rect.top >= innerHeight || rect.left >= innerWidth) return null
    const x = Math.max(0, Math.min(innerWidth - 1, rect.x + rect.width / 2))
    const y = Math.max(0, Math.min(innerHeight - 1, rect.y + rect.height / 2))
    const hit = document.elementFromPoint(x, y)
    if (!hit || !node.contains(hit)) return null
    const state = { attempt: ${attempt}, accepted: 0, clicked: false, blocked: false }
    const events = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']
    const detach = () => events.forEach(type => window.removeEventListener(type, intercept, true))
    const report = () => window[${JSON.stringify(binding)}](JSON.stringify(state))
    const intercept = event => {
      if (!event.isTrusted) return
      const currentHit = document.elementFromPoint(event.clientX, event.clientY)
      const intended = node.isConnected && !node.matches(':disabled') && !node.closest('[aria-disabled="true"], [inert]')
        && (event.composedPath().includes(node) || node.contains(event.target)) && currentHit && node.contains(currentHit)
      if (state.blocked || !intended) {
        state.blocked = true
        event.preventDefault()
        event.stopImmediatePropagation()
      }
      else {
        state.accepted++
        if (event.type === 'click') {
          state.clicked = true
          // Default actions, including a label forwarding to its input, belong
          // to this accepted click and must not be intercepted afterwards.
          detach()
        }
      }
      report()
    }
    Object.defineProperty(window, ${JSON.stringify(cleanup)}, { configurable: true, value: cancel => {
      if (cancel) { state.blocked = true; return }
      detach()
      delete window[${JSON.stringify(cleanup)}]
    } })
    events.forEach(type => window.addEventListener(type, intercept, { capture: true, passive: false }))
    return { x, y }
  })()`)
      if (!point) return null

      let released = false
      let timer: ReturnType<typeof setTimeout> | undefined

      try {
        await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 })
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 })
        released = true
        const delivered = latestReceipt()
        const outcome = delivered && (delivered.clicked || delivered.blocked) ? delivered : await new Promise<Receipt>((resolve, reject) => {
          finish = resolve
          timer = setTimeout(() => reject(reportable(new Error(`Timed out after ${timeoutMs}ms waiting for ${label}: input delivery was not verified`))), Math.max(0, deadline - Date.now()))
        })
        if (outcome.clicked) return true
        if (outcome.accepted) throw reportable(new Error(`Click target changed after input delivery began: ${selector}`))
        // The entire stale gesture was suppressed before application/default
        // effects. Re-resolve it under the same deadline; never replay input
        // that was already accepted by the application.
        return null
      }
      catch (error) {
        if (!released && !latestReceipt()?.clicked) {
          await stop(true).catch(() => {})
          await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 }).catch(() => {})
        }

        throw error
      }
      finally {
        clearTimeout(timer)
        finish = undefined
        // A successful click can immediately navigate or open a native dialog.
        // Its listeners are already detached; do not stall that action's return.
        if (latestReceipt()?.clicked) void stop().catch(() => {})
        else await stop()
      }
    }, timeoutMs, { label })
  }
  finally {
    off()
    void stop().catch(() => {})
    await cdp.send('Runtime.removeBinding', { name: binding }).catch(() => {})
    void cdp.evaluate(`delete window[${JSON.stringify(binding)}]`).catch(() => {})
  }
}

// ---------------------------------------------------------------------------
// The protocol session
// ---------------------------------------------------------------------------

type Listener = (params: never) => void

interface Pending {
  resolve: (value: never) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

interface CdpMessage {
  id?: number
  method?: string
  params?: Record<string, unknown>
  result?: unknown
  error?: { message?: string }
}

/** What made Chrome send a request: a parser, a script (with its stack), a preload, and so on. */
export interface CdpInitiator {
  type: string
  url?: string
  lineNumber?: number
  columnNumber?: number
  stack?: CdpStackTrace
}

/** A JavaScript stack as the protocol reports it; `parent` holds the async frames that led here. */
export interface CdpStackTrace {
  description?: string
  callFrames: Array<{ functionName: string, url: string, lineNumber: number, columnNumber: number, scriptId?: string }>
  parent?: CdpStackTrace
}

/** Typed Chrome DevTools Protocol event payloads for `Cdp.on` / `Cdp.once`. */
export interface CdpEventMap {
  'Fetch.requestPaused': PausedRequest
  'Fetch.authRequired': {
    requestId: string
    request: { url: string, method: string, headers: Record<string, string> }
    authChallenge: { source: string, origin: string, scheme: string, realm?: string }
  }
  'Runtime.bindingCalled': { name: string, payload: string, executionContextId?: number }
  // The Runtime, Log and Network events below carry the fields the protocol
  // always sends (timestamps, `entry`, `exceptionDetails.text`, `errorText`)
  // as required, so a listener can read them without a guard.
  'Runtime.exceptionThrown': { timestamp: number, exceptionDetails: { text: string, url?: string, exception?: { description?: string } } }
  'Runtime.consoleAPICalled': { type: string, args?: Array<{ value?: unknown, description?: string }> }
  'Log.entryAdded': {
    entry: { source: string, level: string, text: string, timestamp: number, url?: string, networkRequestId?: string }
  }
  'Network.requestWillBeSent': {
    requestId: string
    frameId?: string
    loaderId?: string
    type?: string
    /** Monotonic seconds, the clock every other Network event's `timestamp` uses. */
    timestamp: number
    /** Seconds since the epoch, for lining a request up with other logs. */
    wallTime: number
    initiator: CdpInitiator
    request: { url: string, method: string, headers: Record<string, string>, postData?: string }
  }
  'Network.responseReceived': {
    requestId: string
    frameId?: string
    type?: string
    timestamp: number
    response: { url: string, status: number, mimeType?: string, headers?: Record<string, string> }
  }
  'Network.dataReceived': { requestId: string, timestamp: number, dataLength: number, encodedDataLength: number }
  'Network.loadingFinished': { requestId: string, timestamp: number, encodedDataLength?: number }
  'Network.loadingFailed': { requestId: string, timestamp: number, type?: string, errorText: string, canceled?: boolean, blockedReason?: string }
  'Page.frameNavigated': { frame: { id: string, parentId?: string, loaderId?: string, url: string, urlFragment?: string, unreachableUrl?: string } }
  'Page.frameDetached': { frameId: string, reason?: string }
  'Page.navigatedWithinDocument': { frameId: string, url: string }
  'Page.loadEventFired': { timestamp: number }
  'Page.screencastFrame': { data: string, metadata: Record<string, unknown>, sessionId: number }
}

/** Typed Chrome DevTools Protocol command result shapes for `Cdp.send`. */
export interface CdpCommandResultMap {
  'Browser.getVersion': {
    protocolVersion: string
    product: string
    revision: string
    userAgent: string
    jsVersion: string
  }
  'Runtime.evaluate': {
    result?: { type?: string, value?: unknown, description?: string }
    exceptionDetails?: { text?: string, exception?: { description?: string } }
  }
  'Page.navigate': { frameId: string, loaderId?: string, errorText?: string }
  'Page.getFrameTree': { frameTree: { frame: { id: string, url: string, parentId?: string, loaderId?: string } } }
  'Page.captureScreenshot': { data: string }
  'Target.createBrowserContext': { browserContextId: string }
  'Target.createTarget': { targetId: string }
}

interface CdpTransportFailure {
  message: string
  extensions: string
  error: unknown
}

interface CdpRemoteCloseCause {
  origin: 'remote'
  code: number
  reason: string
  wasClean: boolean
  transportError?: CdpTransportFailure
}

export interface CdpOptions {
  /** How long one command may take. Default 30 s: on a loaded machine `Page.navigate` alone has taken over 15. */
  commandTimeoutMs?: number
  /** How long the DevTools WebSocket may take to open. Default 30 s. */
  connectTimeoutMs?: number
}

/** One `Fetch.enable` pattern, as the protocol spells it. */
export interface FetchPattern {
  /** Wildcards: `*` is any run of characters, `?` exactly one, `\` escapes. Default `*`. */
  urlPattern?: string
  /** `Document`, `XHR`, `Fetch`, `EventSource`, ... Default any. */
  resourceType?: string
  /** Pause before the request is sent, or when its response headers arrive. Default `'Request'`. */
  requestStage?: 'Request' | 'Response'
}

/** The parts of a `Fetch.requestPaused` event a handler usually reads. */
export interface PausedRequest {
  requestId: string
  request: { url: string, method: string, headers: Record<string, string>, postData?: string }
  resourceType?: string
  /** Set (with `responseHeaders`) when paused at the response stage. */
  responseStatusCode?: number
  responseErrorReason?: string
  networkId?: string
  [key: string]: unknown
}

/** Answers a paused request with `cdp.send('Fetch.continueRequest' | 'Fetch.fulfillRequest' | ...)`. */
export type FetchHandler = (request: PausedRequest, cdp: Cdp) => void | Promise<void>

interface Interceptor {
  patterns: FetchPattern[]
  handler: FetchHandler
}

/** The commands that answer a paused request. */
const FETCH_ANSWERS = new Set(['Fetch.continueRequest', 'Fetch.fulfillRequest', 'Fetch.failRequest', 'Fetch.continueResponse'])

/**
 * Whether `url` matches a `Fetch.enable` URL pattern the way Chrome matches
 * it: the whole URL, `*` any run of characters (none included), `?` exactly
 * one, a backslash makes the next character literal.
 */
export function matchesUrlPattern(pattern: string, url: string): boolean {
  let source = ''

  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index]!
    if (char === '\\' && index + 1 < pattern.length) source += escapeRegExp(pattern[++index]!)
    else if (char === '*') source += '[\\s\\S]*'
    else if (char === '?') source += '[\\s\\S]'
    else source += escapeRegExp(char)
  }

  return new RegExp(`^${source}$`).test(url)
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
}

/** Whether a `Fetch.requestPaused` event is one `pattern` would have paused. */
export function pausedRequestMatches(pattern: FetchPattern, paused: Pick<PausedRequest, 'request' | 'resourceType' | 'responseStatusCode' | 'responseErrorReason'>): boolean {
  const stage = paused.responseStatusCode != null || paused.responseErrorReason != null ? 'Response' : 'Request'
  if ((pattern.requestStage ?? 'Request') !== stage) return false
  if (pattern.resourceType && pattern.resourceType !== paused.resourceType) return false

  return matchesUrlPattern(pattern.urlPattern ?? '*', paused.request?.url ?? '')
}

/**
 * One DevTools Protocol session.
 *
 * Besides commands and events it keeps two things a test usually wants:
 *
 * - `errors`: uncaught exceptions, `console.error` calls, error log entries
 *   (favicon misses excluded) and failed requests (cancellations excluded);
 * - `inFlight`: the requests still loading, so a stalled page can say what it
 *   is waiting on. An event stream (`text/event-stream`: messages,
 *   notifications, live reload) stays open for the life of the page, so it
 *   leaves `inFlight` as soon as its response starts; counting it would keep
 *   every wait for a quiet network running to its timeout. A `blob:` or
 *   `data:` URL is never counted: it is read from memory, and a worker
 *   started from one never reports that it finished loading.
 *   A committed frame navigation also retires that frame's previous document
 *   requests, whose terminal events Chrome may omit. Requests of the incoming
 *   document, other frames and workers continue to count.
 *
 * Enable the `Page`, `Network`, `Runtime` and `Log` domains for those to fill;
 * `launch()` does.
 *
 * ## Several Fetch handlers on one session
 *
 * Chrome keeps one set of `Fetch.enable` patterns per session: a second
 * `Fetch.enable` replaces the first, `Fetch.disable` drops them all, and every
 * paused request goes to every `Fetch.requestPaused` listener. So the session
 * layers them:
 *
 * - `intercept(patterns, handler)` registers a handler that is given only the
 *   paused requests its own patterns match (`launch()` quiets live reload
 *   this way);
 * - `send('Fetch.enable', { patterns })` and `send('Fetch.disable')` set and
 *   clear one more layer, for code that drives Fetch itself, and the session
 *   enables the union of every layer. `on('Fetch.requestPaused')` listeners
 *   are given the requests that layer's patterns match, and not those only an
 *   `intercept()` handler asked for;
 * - the first answer to a paused request wins: a second
 *   `Fetch.continueRequest` / `fulfillRequest` / `failRequest` /
 *   `continueResponse` for it resolves without reaching Chrome (which would
 *   reject it), until the same request pauses again at its response stage;
 * - a paused request nothing would answer is continued.
 */
export class Cdp {
  private id = 0
  private pending = new Map<number, Pending>()
  private listeners = new Map<string, Set<Listener>>()
  private readonly commandTimeoutMs: number
  private interceptors: Interceptor[] = []
  /** What the caller last passed to `Fetch.enable` through `send`, or null after `Fetch.disable`. */
  private ownFetch: { patterns: FetchPattern[], params: Record<string, unknown> } | null = null
  /** Paused request ids: true once answered, false while waiting for an answer. */
  private answered = new Map<string, boolean>()
  private frameLoaders = new Map<string, string>()
  private requestLoaders = new Map<string, { frameId: string, loaderId: string }>()
  private speculativeRequests = new Set<string>()

  /** What went wrong on the page, in order. */
  errors: string[] = []
  /** Requests still loading: request id to `METHOD url`. */
  inFlight: Map<string, string> = new Map()
  /** In-flight work excluding requests explicitly declared as speculative prefetches. */
  get foregroundInFlight(): ReadonlyMap<string, string> {
    return new Map([...this.inFlight].filter(([id]) => !this.speculativeRequests.has(id)))
  }
  /** Chrome went away; every later command fails at once. */
  closed: boolean = false
  private closeCause: Error | CdpRemoteCloseCause | undefined
  private socketFailure: CdpTransportFailure | undefined
  private readonly deferInbound: boolean
  private inbound: Array<{ kind: 'message', raw: string } | { kind: 'close', cause: CdpRemoteCloseCause }> = []
  private drainHandle: ReturnType<typeof setImmediate> | undefined

  constructor(private socket: WebSocket, options: CdpOptions = {}) {
    this.commandTimeoutMs = options.commandTimeoutMs ?? 30_000
    // Real WebSocket frames are queued onto a macrotask (setImmediate) so
    // Bun's native handle_data_loop exits and commits its receive cursor before
    // promise continuations or listeners run (oven-sh/bun#48524, #3344).
    // In-memory test doubles stay synchronous.
    this.deferInbound = typeof WebSocket !== 'undefined' && socket instanceof WebSocket
    // Keep the handshake result even if the socket clears it during a failure.
    const extensions = socket.extensions
    // Fail what is waiting at once rather than after each command's timeout.
    socket.addEventListener('close', (event) => {
      const cause: CdpRemoteCloseCause = {
        origin: 'remote', code: event.code, reason: event.reason, wasClean: event.wasClean, transportError: this.socketFailure,
      }
      if (this.deferInbound) this.enqueue({ kind: 'close', cause })
      else this.markClosed(cause)
    })
    socket.addEventListener('error', (event) => {
      const failure = event as ErrorEvent
      this.socketFailure ??= { message: failure.message, extensions, error: failure.error }
    })
    socket.addEventListener('message', (event) => {
      const raw = String(event.data)
      if (this.deferInbound) this.enqueue({ kind: 'message', raw })
      else this.receive(raw)
    })
  }

  private enqueue(item: { kind: 'message', raw: string } | { kind: 'close', cause: CdpRemoteCloseCause }): void {
    if (this.closed) return

    this.inbound.push(item)

    if (this.drainHandle === undefined) {
      this.drainHandle = setImmediate(() => this.drainInbound())
    }
  }

  private drainInbound(): void {
    this.drainHandle = undefined

    while (!this.closed && this.inbound.length > 0) {
      const next = this.inbound.shift()!
      if (next.kind === 'message') this.receive(next.raw)
      else this.markClosed(next.cause)
    }
  }

  private closedError(): Error {
    const cause = this.closeCause
    let detail: string | undefined

    if (cause instanceof Error) {
      detail = cause.message
    }
    else if (cause) {
      // The transport's error is opaque and may be cyclic or run user code.
      detail = JSON.stringify({
        origin: cause.origin, code: cause.code, reason: cause.reason, wasClean: cause.wasClean,
        transportError: cause.transportError
          ? { message: cause.transportError.message, extensions: cause.transportError.extensions }
          : undefined,
      })
    }

    return new Error(`Chrome closed the connection${detail ? `: ${detail}` : ''}`, { cause })
  }

  private markClosed(cause: Error | CdpRemoteCloseCause): void {
    // A caller's disconnect is followed by a socket close event. Preserve the
    // initiating cause so a late transport event cannot erase its call stack.
    if (this.closed) return

    this.closed = true
    this.closeCause = cause

    if (this.drainHandle !== undefined) {
      clearImmediate(this.drainHandle)
      this.drainHandle = undefined
    }

    this.inbound.length = 0
    this.frameLoaders.clear()
    this.requestLoaders.clear()

    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer)
      pending.reject(this.closedError())
      this.pending.delete(id)
    }

    for (const listener of this.closeListeners) {
      try { listener() } catch {}
    }

    this.closeListeners.clear()
  }

  private receive(raw: string): void {
    let message: CdpMessage

    try {
      message = JSON.parse(raw) as CdpMessage
    }
    catch {
      return
    }

    if (message.id) {
      const pending = this.pending.get(message.id)
      if (!pending) return

      this.pending.delete(message.id)
      clearTimeout(pending.timer)
      if (message.error) pending.reject(new Error(message.error.message))
      else pending.resolve(message.result as never)
      return
    }

    if (!message.method) return

    const params = message.params ?? {}
    this.track(message.method, params)
    if (message.method === 'Fetch.requestPaused' && !this.routePaused(params as PausedRequest)) return

    this.dispatch(message.method, params)
  }

  private dispatch(method: string, params: Record<string, unknown>): void {
    for (const listener of [...(this.listeners.get(method) ?? [])]) {
      try {
        listener(params as never)
      }
      catch (error) {
        this.errors.push(`Listener for ${method} threw: ${(error as Error)?.message ?? String(error)}`)
      }
    }
  }

  /**
   * Give a paused request to the `intercept()` handlers whose patterns match
   * it. Returns whether the `Fetch.requestPaused` listeners should see it too.
   */
  private routePaused(paused: PausedRequest): boolean {
    this.remember(paused.requestId, false)
    const claimed = this.interceptors.filter(interceptor => interceptor.patterns.some(pattern => pausedRequestMatches(pattern, paused)))

    for (const interceptor of claimed) {
      try {
        const result = interceptor.handler(paused, this)
        if (result && typeof (result as Promise<void>).catch === 'function')
          (result as Promise<void>).catch(error => this.errors.push(`Fetch handler threw: ${(error as Error)?.message ?? String(error)}`))
      }
      catch (error) {
        this.errors.push(`Fetch handler threw: ${(error as Error)?.message ?? String(error)}`)
      }
    }

    const listening = (this.listeners.get('Fetch.requestPaused')?.size ?? 0) > 0
    // Patterns this matcher reads differently from Chrome still reach the
    // listeners: only a request an interceptor claimed is kept from them.
    const own = this.ownFetch ? this.ownFetch.patterns.some(pattern => pausedRequestMatches(pattern, paused)) : false
    // Nobody asked for this one (a pattern was removed while it was paused):
    // let it go. A request the caller's own patterns hold with no listener is
    // left held, which is how a test keeps a request hanging on purpose.
    if (!claimed.length && !own && !listening)
      this.send('Fetch.continueRequest', { requestId: paused.requestId }).catch(() => {})
    return listening && (own || !claimed.length)
  }

  private remember(requestId: string, answered: boolean): void {
    this.answered.delete(requestId)
    this.answered.set(requestId, answered)
    // Answered ids only matter until a stray second answer arrives.
    if (this.answered.size > 2000) {
      for (const [id] of this.answered) {
        this.answered.delete(id)
        if (this.answered.size <= 1000) break
      }
    }
  }

  /** The patterns Chrome should pause on: every `intercept()` layer and the caller's own. */
  private async applyFetch(): Promise<Record<string, unknown>> {
    const patterns = [...this.interceptors.flatMap(interceptor => interceptor.patterns), ...(this.ownFetch?.patterns ?? [])]
    if (!patterns.length) return await this.command('Fetch.disable')

    return await this.command('Fetch.enable', { ...this.ownFetch?.params, patterns })
  }

  /**
   * Pause requests matching `patterns` and hand each to `handler`, which must
   * answer it (`Fetch.continueRequest`, `fulfillRequest`, `failRequest`).
   * Other handlers and the caller's own `Fetch.enable` keep working (see the
   * class docs). Resolves, once Chrome is pausing them, with a function that
   * removes this handler.
   *
   * @example
   * const stop = await cdp.intercept([{ urlPattern: '*\/api/slow*' }], (paused, cdp) => {
   *   setTimeout(() => cdp.send('Fetch.continueRequest', { requestId: paused.requestId }), 2000)
   * })
   */
  async intercept(patterns: FetchPattern[], handler: FetchHandler): Promise<() => Promise<void>> {
    if (!patterns.length) throw new TypeError('intercept needs at least one pattern')
    const interceptor: Interceptor = { patterns: patterns.map(pattern => ({ ...pattern })), handler }
    this.interceptors.push(interceptor)
    try {
      await this.applyFetch()
    }
    catch (error) {
      this.interceptors = this.interceptors.filter(item => item !== interceptor)
      throw error
    }
    let removed = false
    return async () => {
      if (removed) return

      removed = true
      this.interceptors = this.interceptors.filter(item => item !== interceptor)
      if (!this.closed) await this.applyFetch()
    }
  }

  private finishRequest(requestId: string): void {
    this.inFlight.delete(requestId)
    this.requestLoaders.delete(requestId)
    this.speculativeRequests.delete(requestId)
  }

  private retireFrameRequests(frameId: string, previousLoader?: string): void {
    for (const [requestId, document] of this.requestLoaders) {
      if (document.frameId === frameId && (previousLoader === undefined || document.loaderId === previousLoader)) {
        this.finishRequest(requestId)
      }
    }
  }

  private track(method: string, rawParams: Record<string, unknown>): void {
    if (method === 'Network.requestWillBeSent') {
      const params = rawParams as Partial<CdpEventMap['Network.requestWillBeSent']>
      const { requestId, frameId, loaderId } = params
      if (!requestId) return
      // Chrome can omit terminal events for requests of a replaced document.
      // A started navigation is insufficient: retire only on a frame commit.
      this.requestLoaders.delete(requestId)
      this.speculativeRequests.delete(requestId)
      const speculative = params.type === 'Prefetch' || Object.entries(params.request?.headers ?? {}).some(([name, value]) =>
        /^(?:sec-)?purpose$/i.test(name) && String(value).split(/[\s;,]+/).some(token => token.toLowerCase() === 'prefetch'),
      )
      if (speculative) this.speculativeRequests.add(requestId)
      if (frameId && loaderId) this.requestLoaders.set(requestId, { frameId, loaderId })
      // A `blob:` or `data:` URL is read out of memory, not fetched: a worker
      // started from a blob (a map's tile workers, an editor's language
      // server) announces the request and Chrome never reports that it
      // finished. Counting it left every page with such a worker unable to
      // settle, so a story could not open a page with a map on it at all.
      if (!/^(?:blob|data):/i.test(String(params.request?.url ?? '')))
        this.inFlight.set(requestId, `${params.request?.method} ${params.request?.url}`)
    }
    else if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
      const params = rawParams as Partial<CdpEventMap['Network.loadingFailed']>
      if (params.requestId) this.finishRequest(params.requestId)
    }
    else if (method === 'Network.responseReceived') {
      const params = rawParams as Partial<CdpEventMap['Network.responseReceived']>
      if (params.response?.mimeType === 'text/event-stream' && params.requestId)
        this.finishRequest(params.requestId)
    }
    else if (method === 'Page.frameNavigated') {
      const params = rawParams as Partial<CdpEventMap['Page.frameNavigated']>

      if (params.frame?.id && params.frame?.loaderId) {
        const { id, loaderId } = params.frame
        const previous = this.frameLoaders.get(id)
        if (previous && previous !== loaderId) this.retireFrameRequests(id, previous)
        this.frameLoaders.set(id, loaderId)
      }
    }
    else if (method === 'Page.frameDetached') {
      const params = rawParams as Partial<CdpEventMap['Page.frameDetached']>

      if (params.reason === 'remove' && params.frameId) {
        this.frameLoaders.delete(params.frameId)
        this.retireFrameRequests(params.frameId)
      }
    }

    if (method === 'Runtime.exceptionThrown') {
      const params = rawParams as Partial<CdpEventMap['Runtime.exceptionThrown']>
      this.errors.push(params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || 'Runtime exception')
    }
    else if (method === 'Runtime.consoleAPICalled') {
      const params = rawParams as Partial<CdpEventMap['Runtime.consoleAPICalled']>
      if (params.type === 'error')
        this.errors.push((params.args || []).map(item => item.value ?? item.description ?? '').join(' '))
    }
    else if (method === 'Log.entryAdded') {
      const params = rawParams as Partial<CdpEventMap['Log.entryAdded']>
      if (params.entry?.level === 'error' && params.entry.text && !String(params.entry.text).includes('favicon'))
        this.errors.push(params.entry.text)
    }
    else if (method === 'Network.loadingFailed') {
      const params = rawParams as Partial<CdpEventMap['Network.loadingFailed']>
      if (!params.canceled)
        this.errors.push(`Network: ${params.errorText || 'request failed'}`)
    }
  }

  /**
   * Listen for an event. Any number of listeners per method, called in the
   * order they were added; returns a function that removes this one.
   */
  on<K extends keyof CdpEventMap>(method: K, listener: (params: CdpEventMap[K]) => void): () => void
  on<T = Record<string, unknown>>(method: string, listener: (params: T) => void): () => void
  on(method: string, listener: Listener): () => void {
    let set = this.listeners.get(method)
    if (!set) this.listeners.set(method, set = new Set())
    set.add(listener)
    return () => this.off(method, listener)
  }

  off<K extends keyof CdpEventMap>(method: K, listener: (params: CdpEventMap[K]) => void): void
  off<T = Record<string, unknown>>(method: string, listener: (params: T) => void): void
  off(method: string, listener: Listener): void {
    this.listeners.get(method)?.delete(listener)
  }

  private closeListeners = new Set<() => void>()

  /**
   * The next `method` event whose params pass `match` (any, by default).
   * Rejects after `timeoutMs`, or immediately when Chrome closes (event-driven, no polling timer).
   */
  once<K extends keyof CdpEventMap>(method: K, match?: (params: CdpEventMap[K]) => boolean, timeoutMs?: number): Promise<CdpEventMap[K]>
  once<T = Record<string, unknown>>(method: string, match?: (params: T) => boolean, timeoutMs?: number): Promise<T>
  once<T = Record<string, unknown>>(method: string, match: (params: T) => boolean = () => true, timeoutMs: number = this.commandTimeoutMs): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (this.closed) return reject(this.closedError())

      const cleanup = () => {
        clearTimeout(timer)
        this.closeListeners.delete(onClose)
        off()
      }

      const onClose = () => {
        cleanup()
        reject(this.closedError())
      }

      const timer = setTimeout(() => {
        cleanup()
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${method}`))
      }, timeoutMs)

      timer.unref?.()
      const off = this.on<T>(method, (params: T) => {
        if (!match(params)) return

        cleanup()
        resolve(params)
      })
      this.closeListeners.add(onClose)
    })
  }

  /**
   * Send a command and resolve with its result. `Fetch.enable` and
   * `Fetch.disable` are layered with `intercept()` handlers, and a second
   * answer to one paused request resolves without being sent (see the class
   * docs).
   */
  send<K extends keyof CdpCommandResultMap>(method: K, params?: Record<string, unknown>): Promise<CdpCommandResultMap[K]>
  send<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>): Promise<T>
  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (method === 'Fetch.enable') {
      const { patterns, ...rest } = params as { patterns?: FetchPattern[] }
      // No patterns means every request at the request stage.
      this.ownFetch = { patterns: patterns?.length ? patterns.map(pattern => ({ ...pattern })) : [{ urlPattern: '*' }], params: rest }
      return (this.closed ? this.command<T>(method, params) : this.applyFetch()) as Promise<T>
    }
    if (method === 'Fetch.disable') {
      this.ownFetch = null
      return (this.closed ? this.command<T>(method, params) : this.applyFetch()) as Promise<T>
    }
    if (FETCH_ANSWERS.has(method) && typeof params.requestId === 'string') {
      if (this.answered.get(params.requestId) === true) return Promise.resolve({} as T)

      if (this.answered.has(params.requestId)) this.remember(params.requestId, true)
    }
    return this.command<T>(method, params)
  }

  private command<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = ++this.id
    return new Promise<T>((resolve, reject) => {
      if (this.closed) return reject(this.closedError())

      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`Chrome command timed out: ${method}`))
      }, this.commandTimeoutMs)

      timer.unref?.()
      this.pending.set(id, { resolve, reject, timer })

      try {
        this.socket.send(JSON.stringify({ id, method, params }))
      }
      catch (err) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  /** Evaluate `expression` in the page (awaiting a promise) and return its value. */
  async evaluate<T = unknown>(expression: string): Promise<T> {
    const result = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text)

    return result.result?.value as T
  }

  /** Close the socket (Chrome keeps running; `launch()`'s `close` stops it). */
  disconnect(): void {
    this.markClosed(new Error('CDP session disconnected by caller'))

    try {
      this.socket.close()
    }
    catch {}
  }
}

/**
 * Bun's WebSocket constructor, which takes options. bun-types steps aside for
 * the DOM declaration whenever lib.dom is loaded, as it is here, and the DOM
 * one only knows a protocol list.
 */
type BunWebSocketConstructor = new (url: string | URL, options?: Bun.WebSocketOptions) => WebSocket

/** Open a session on a DevTools WebSocket URL (`ws://127.0.0.1:9222/devtools/page/...`). */
export async function connect(url: string, options: CdpOptions = {}): Promise<Cdp> {
  // No permessage-deflate: loopback gains nothing from compression, which is
  // why Puppeteer and Playwright open DevTools uncompressed too. `Cdp` also
  // defers inbound WebSocket delivery to `setImmediate` so Bun's native
  // `handle_data_loop` commits its receive cursor before promise continuations
  // or listeners run (oven-sh/bun#48524, stacksjs/stacks#3344).
  const socket = new (WebSocket as BunWebSocketConstructor)(url, { perMessageDeflate: false })
  await new Promise<void>((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timer)
      socket.removeEventListener('open', opened)
      socket.removeEventListener('error', failed)
      socket.removeEventListener('close', failed)

      if (error) {
        try { socket.close() }
        catch {}
        reject(error)
      }
      else resolve()
    }
    const opened = () => finish()
    const failed = () => finish(new Error(`Could not connect to Chrome at ${url}`))
    const timer = setTimeout(() => finish(new Error(`Timed out connecting to Chrome at ${url}`)), options.connectTimeoutMs ?? 30_000)
    socket.addEventListener('open', opened, { once: true })
    socket.addEventListener('error', failed, { once: true })
    socket.addEventListener('close', failed, { once: true })
  })
  return new Cdp(socket, options)
}

// ---------------------------------------------------------------------------
// Finding and preparing Chrome
// ---------------------------------------------------------------------------

/** Discover Chrome through the same source used by the standalone browser skill. */
export function findChrome(): string | null { return discoverChrome() }

/** Whether this executable carries the macOS updater registration. */
export function chromeHasUpdater(executable: string): boolean { return hasChromeUpdater(executable) }

export interface PreparedChrome {
  /** The executable to launch. */
  executable: string
  /** The cloned `.app`. */
  app: string
  /** Reused from an earlier run rather than cloned now. */
  reused: boolean
}

/** Prepare the framework's private automation executable without modifying the installed app. */
export function prepareMacChrome(options: { source?: string, directory?: string } = {}): PreparedChrome { return prepareChrome(options) }

// ---------------------------------------------------------------------------
// Launching
// ---------------------------------------------------------------------------

export interface Viewport {
  width: number
  height: number
  deviceScaleFactor?: number
  mobile?: boolean
}

export interface LaunchOptions extends CdpOptions {
  /** The Chrome executable. Default `findChrome()`. */
  chromePath?: string
  /**
   * On macOS, run a private clone that GoogleUpdater leaves alone
   * (`prepareMacChrome`). Default true when neither `chromePath` nor
   * `CHROME_PATH` names a Chrome and the found one carries the updater's keys.
   */
  stableMacChrome?: boolean
  /**
   * Keep this profile directory across launches (its storage, caches and
   * service workers), for a run that must start Chrome again part-way. The
   * caller removes it. Default a fresh temporary profile, removed on close.
   */
  profile?: string
  /** Default true. */
  headless?: boolean
  /** Default 1440 x 1000 at scale 1. Pass false to leave Chrome's own. */
  viewport?: Viewport | false
  /** More Chrome flags. */
  args?: string[]
  /**
   * URL patterns of live-reload streams to answer with one that asks to retry
   * in a day, so a file saved mid-run cannot reload the page under a check.
   * (Blocking the stream does not work: the client reloads when it closes.)
   * Only requests these patterns match are answered, so a test can still
   * pause its own requests with `cdp.intercept()` or `Fetch.enable`.
   * Default `['*\/_stx/hmr*']`; false leaves them alone.
   */
  quietLiveReload?: string[] | false
  /**
   * Accept every JavaScript dialog (alert, confirm, "Leave site?") and record
   * it in `cdp.errors`, since a dialog blocks the page and every command sent
   * to it until answered. Default true.
   */
  acceptDialogs?: boolean
  /**
   * Remove "HeadlessChrome" from the user agent (some players, Vimeo's for
   * one, never become ready for it), or set your own. Default true.
   */
  userAgent?: boolean | string
  /** This call's deadline for acquiring/starting Chrome, target discovery and session setup. Default 30 s. */
  startTimeoutMs?: number
  /**
   * Share one Chrome per process and give this launch its own browser context
   * (see `launch()`). Default true; a `profile` always gets a Chrome of its own.
   */
  shared?: boolean
}

export type ChromeStartupPhase = 'process-acquire' | 'process-start' | 'devtools-port' | 'browser-connect' | 'context-create' | 'target-create' | 'target-discovery' | 'page-connect' | 'page-prepare'

interface StartupProgress {
  started: number
  phase: ChromeStartupPhase
  phaseStartedMs: Partial<Record<ChromeStartupPhase, number>>
  diskstatsAtStart?: ReadonlyMap<string, LinuxDiskstatEntry> | null
}

function startupPhase(progress: StartupProgress, phase: ChromeStartupPhase): void {
  progress.phase = phase
  progress.phaseStartedMs[phase] = Date.now() - progress.started
}

export interface ChromeHostResources {
  cpuCount: number
  loadAverage: number[]
  freeMemory: number
  totalMemory: number
  /** Bounded kernel counters; unavailable off Linux or without permission. */
  linux?: Record<string, string | null>
}

function chromeHostResources(processIoRaw?: string | null): ChromeHostResources {
  return {
    cpuCount: availableParallelism(), loadAverage: loadavg(), freeMemory: freemem(), totalMemory: totalmem(),
    ...(process.platform === 'linux'
      ? {
          linux: {
            ...Object.fromEntries(Object.entries({
              cpuPressure: '/proc/pressure/cpu', memoryPressure: '/proc/pressure/memory', ioPressure: '/proc/pressure/io',
              cpuQuota: '/sys/fs/cgroup/cpu.max', cpuStat: '/sys/fs/cgroup/cpu.stat', memoryEvents: '/sys/fs/cgroup/memory.events',
            }).map(([name, path]) => [name, portEvidence(path)])),
            ...(processIoRaw !== undefined ? { processIo: processIoRaw } : {}),
          },
        }
      : {}),
  }
}

export interface ChromeLaunchDiagnostics {
  pid: number | null
  chromePath: string
  profile: string
  temporaryProfile: boolean
  elapsedMs: number
  /** The operation still pending when launch failed, before cleanup. */
  phase?: ChromeStartupPhase
  /** Milliseconds from this launch's start when each reached phase began. */
  phaseStartedMs?: Partial<Record<ChromeStartupPhase, number>>
  /** File modification time relative to startup, independent of the observer's event loop. */
  portFileModifiedAfterStartMs?: number | null
  /** When the observer first read a complete DevTools endpoint. */
  portFileObservedMs?: number | null
  /** Largest observed gap between port polls (normally 100ms). */
  maxPortPollGapMs?: number
  resourcesAtStart?: ChromeHostResources
  resourcesAtFailure?: ChromeHostResources
  /** Chrome's own `/proc/<pid>/io` counters on Linux, captured before cleanup (stacksjs/stacks#2986). */
  linuxProcessIo?: LinuxProcessIo | null
  /** Active-device `/proc/diskstats` delta between launch start and failure on Linux (stacksjs/stacks#2986). */
  linuxDiskstatsDelta?: LinuxDiskstatDelta[] | null
  exitCodeBeforeCleanup: number | null
  signalCodeBeforeCleanup: string | number | null
  exitCode: number | null
  signalCode: string | number | null
  portFileExisted: boolean
  portFileContents: string | null
  stderrTail: string
  stderrTruncated: boolean
  cleanupError: string | null
}

export class ChromeLaunchError extends Error {
  constructor(cause: unknown, public readonly diagnostics: ChromeLaunchDiagnostics) {
    super(`${cause instanceof Error ? cause.message : String(cause)}\nChrome startup: ${JSON.stringify(diagnostics)}`, { cause })
    this.name = 'ChromeLaunchError'
  }
}

async function finishesWithin(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined

  try {
    return await Promise.race([promise.then(() => true), new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), timeoutMs) })])
  }
  finally { clearTimeout(timer) }
}

/** Only a small prefix belongs in a startup diagnostic, even for a corrupt file. */
function portEvidence(path: string): string | null {
  let fd: number | undefined

  try {
    fd = openSync(path, 'r')
    const buffer = Buffer.alloc(1024)
    return buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0)).toString('utf8')
  }
  catch { return null }
  finally {
    if (fd !== undefined) {
      try { closeSync(fd) }
      catch {}
    }
  }
}

export interface LaunchedChrome {
  cdp: Cdp
  /**
   * End this session: dispose its browser context on a shared Chrome, or stop
   * a Chrome of its own and remove a temporary profile. Safe to call twice.
   */
  close: () => Promise<void>
  /** The page's DevTools WebSocket URL, to connect a second session. */
  target: string
  /** The DevTools HTTP port. */
  port: number
  /** The executable that was started. */
  chromePath: string
}

/** Answer a Basic challenge only for the chosen origin, without global headers. */
export async function installBasicAuth(cdp: Cdp, origin: string, username: string, password: string): Promise<void> {
  const attempted = new Set<string>()
  cdp.on('Fetch.authRequired', (event) => {
    const challenge = event.authChallenge
    const allowed = challenge.source === 'Server' && challenge.scheme.toLowerCase() === 'basic'
      && challenge.origin === origin && new URL(event.request.url).origin === origin
      && !attempted.has(event.requestId)
    if (allowed) attempted.add(event.requestId)
    void cdp.send('Fetch.continueWithAuth', {
      requestId: event.requestId,
      authChallengeResponse: allowed ? { response: 'ProvideCredentials', username, password } : { response: 'CancelAuth' },
    }).catch(() => {})
  })
  cdp.on('Fetch.requestPaused', ({ requestId }) => {
    void cdp.send('Fetch.continueRequest', { requestId }).catch(() => {})
  })
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: `${origin}/*` }], handleAuthRequests: true })
}

/** stx's live-reload stream. */
export const LIVE_RELOAD_PATTERNS: readonly string[] = ['*/_stx/hmr*']

/**
 * Answer live-reload streams matching `patterns` (default stx's) with one that
 * asks to retry in a day, so a file saved mid-run cannot reload the page.
 * Only those requests: every other paused request is left to the session's
 * other Fetch handlers (`Cdp.intercept`, or your own `Fetch.enable`).
 * `launch()` calls this unless `quietLiveReload` is false. Resolves with a
 * function that stops it.
 */
export async function quietLiveReload(cdp: Cdp, patterns: readonly string[] = LIVE_RELOAD_PATTERNS): Promise<() => Promise<void>> {
  if (!patterns.length) return async () => {}

  return await cdp.intercept(patterns.map(urlPattern => ({ urlPattern })), (paused, session) => {
    session.send('Fetch.fulfillRequest', {
      requestId: paused.requestId,
      responseCode: 200,
      responseHeaders: [{ name: 'Content-Type', value: 'text/event-stream' }],
      body: Buffer.from('retry: 86400000\n\n').toString('base64'),
    }).catch(() => {})
  })
}

const preparedMacExecutables = new Map<string, string>()

function resolveChrome(options: LaunchOptions): string {
  const named = options.chromePath ?? process.env.CHROME_PATH
  if (named) return named

  const found = findChrome()
  if (!found) throw new Error('No Chrome found: install Google Chrome or Chromium, or set CHROME_PATH')

  const stable = options.stableMacChrome ?? true

  if (stable && process.platform === 'darwin' && chromeHasUpdater(found)) {
    const prepared = preparedMacExecutables.get(found)
    // A live shared process already owns its validated, immutable generation.
    // Additional browsers and contexts can use that same bundle until its
    // owner stops; preparing it again would reverify gigabytes of live code.
    if (prepared && [...sharedProcesses.values()].some(chrome => chrome.chromePath === prepared && !chrome.exited())) return prepared

    const executable = prepareMacChrome({ source: found }).executable
    preparedMacExecutables.set(found, executable)
    return executable
  }

  return found
}

/** A Chrome process this module started, up to the point a DevTools port is known. */
interface StartedChrome {
  readonly pid: number | null
  readonly chromePath: string
  readonly profile: string
  readonly port: number
  /** The browser-wide DevTools endpoint, from DevToolsActivePort's second line. */
  readonly browserPath: string
  /** Throws once the startup deadline has passed or the process has exited. */
  remaining: () => number
  /** Stop the process and remove a temporary profile. Safe to call twice. */
  close: () => Promise<void>
  /** The evidence for a failed launch; `cleanup` stops the process first. */
  failure: (error: unknown, cleanup: boolean, observation?: StartupProgress) => Promise<ChromeLaunchError>
  readonly exited: () => boolean
}

/** Spawn Chrome and wait for its DevTools port. Throws a `ChromeLaunchError` with the startup evidence. */
async function startChrome(options: LaunchOptions, chromePath: string, started: number, timeoutMs: number, progress: StartupProgress): Promise<StartedChrome> {
  startupPhase(progress, 'process-start')
  const resourcesAtStart = chromeHostResources()
  if (!existsSync(chromePath)) throw new Error(`Chrome was not found at ${chromePath}`)

  const profile = options.profile || mkdtempSync(join(tmpdir(), 'stacks-browser-'))
  // A kept profile still names the last launch's port.
  rmSync(join(profile, 'DevToolsActivePort'), { force: true })
  const portFile = join(profile, 'DevToolsActivePort')
  let owner: ReturnType<typeof spawnOwnedProcess> | undefined
  let pid: number | null = null
  let commandExit: { code: number, signal: string | null } | undefined
  let ownerFailure: unknown

  try {
    owner = spawnOwnedProcess([
      chromePath,
      ...(options.headless === false ? [] : ['--headless=new']),
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-default-apps',
      '--disable-extensions',
      '--disable-sync',
      '--metrics-recording-only',
      '--disable-breakpad',
      '--disable-crash-reporter',
      '--no-service-autorun',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      // Ephemeral test profiles need no persistent GPU shader disk cache (keeps
      // WebGL working while cutting ~75% of cold-profile disk writes under
      // runner I/O pressure, stacksjs/stacks#3166 / #2986) and must avoid
      // Linux `/dev/shm` contention and D-Bus Secret Service / KWallet probes.
      '--disable-gpu-shader-disk-cache',
      '--disable-dev-shm-usage',
      '--password-store=basic',
      '--hide-scrollbars',
      // A re-signed clone (prepareMacChrome) is a new app to the Keychain, so
      // its first cookie read asks the user for "Chrome Safe Storage" and every
      // http page hangs behind that invisible prompt. A test profile needs no
      // real Keychain.
      '--use-mock-keychain',
      ...(options.args ?? []),
      'about:blank',
    ], { stdin: 'ignore', stdout: 'ignore', stderr: 'pipe', stopGraceMs: 2000 })
    void owner.exited.then(exit => { commandExit = exit }, error => { ownerFailure = error })
    pid = await within(owner.started, Math.max(1, timeoutMs - (Date.now() - started)), 'starting Chrome owner')
  }
  catch (error) {
    let cleanupError: string | null = null

    try {
      await owner?.stop()
      if (!options.profile) rmSync(profile, { recursive: true, force: true })
    }
    catch (failure) { cleanupError = String(failure) }
    const resourcesAtFailure = chromeHostResources()
    const linuxIo = process.platform === 'linux'
      ? { linuxProcessIo: null, linuxDiskstatsDelta: diffLinuxDiskstats(progress.diskstatsAtStart ?? null, readLinuxDiskstats()) }
      : {}
    throw new ChromeLaunchError(error, { pid, chromePath, profile, temporaryProfile: !options.profile, elapsedMs: Date.now() - started, phase: progress.phase, phaseStartedMs: { ...progress.phaseStartedMs }, resourcesAtStart, resourcesAtFailure, ...linuxIo, exitCodeBeforeCleanup: null, signalCodeBeforeCleanup: null, exitCode: null, signalCode: null, portFileExisted: false, portFileContents: null, stderrTail: '', stderrTruncated: false, cleanupError })
  }

  const chrome = owner

  let stderrTail = ''
  let stderrTruncated = false
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  let stderrDone: Promise<void> = Promise.resolve()

  let closing: Promise<void> | undefined
  const close = (): Promise<void> => closing ??= (async () => {
    let processOff = false
    const failures: string[] = []

    try {
      await chrome.stop()
      processOff = true
    }
    catch (error) {
      failures.push(String(error))
      // A failed native ownership proof must preserve the profile.
      processOff = false
    }
    finally {
      try {
        if (!await finishesWithin(stderrDone, 100) && reader) {
          if (!await finishesWithin(reader.cancel(), 100)) throw new Error('Chrome stderr cancellation did not finish')
        }

        if (!await finishesWithin(stderrDone, 100)) throw new Error('Chrome stderr reader did not finish')
      }
      catch (error) { failures.push(String(error)) }
      finally {
        // Never retire a profile while an unconfirmed process may still use it.
        if (processOff && !options.profile) {
          try { rmSync(profile, { recursive: true, force: true }) }
          catch (error) { failures.push(String(error)) }
        }
      }
    }

    if (failures.length) throw new Error(`Chrome cleanup failed: ${failures.join('; ')}`)
  })()
  let portFileObservedMs: number | null = null
  let maxPortPollGapMs = 0
  const exited = () => commandExit !== undefined || ownerFailure !== undefined
  const remaining = () => {
    const value = timeoutMs - (Date.now() - started)
    if (value <= 0) throw new Error(`Timed out after ${timeoutMs}ms starting Chrome`)
    if (exited()) throw new Error('Chrome exited during startup')

    return value
  }
  const failure = async (error: unknown, cleanup: boolean, observation = progress): Promise<ChromeLaunchError> => {
    const elapsedMs = Date.now() - observation.started
    const phase = observation.phase, phaseStartedMs = { ...observation.phaseStartedMs }
    const exitCodeBeforeCleanup = commandExit?.code ?? null
    const signalCodeBeforeCleanup = commandExit?.signal ?? null
    const portFileExisted = existsSync(portFile)
    const portFileContents = portEvidence(portFile)
    let portFileModifiedAfterStartMs: number | null = null
    try { portFileModifiedAfterStartMs = statSync(portFile).mtimeMs - observation.started }
    catch { /* No readable port file is itself retained evidence. */ }
    const processIo = process.platform === 'linux' ? readLinuxProcessIo(pid) : null
    const diskstatsAtFailure = process.platform === 'linux' ? readLinuxDiskstats() : null
    const resourcesAtFailure = chromeHostResources(processIo ? processIo.raw : undefined)
    const linuxIo = process.platform === 'linux'
      ? { linuxProcessIo: processIo?.parsed ?? null, linuxDiskstatsDelta: diffLinuxDiskstats(observation.diskstatsAtStart ?? null, diskstatsAtFailure) }
      : {}
    let cleanupError: string | null = null

    if (cleanup) {
      try { await close() }
      catch (failed) { cleanupError = failed instanceof Error ? failed.message : String(failed) }
    }

    return new ChromeLaunchError(error, { pid, chromePath, profile, temporaryProfile: !options.profile, elapsedMs, phase, phaseStartedMs, exitCodeBeforeCleanup, signalCodeBeforeCleanup, exitCode: commandExit?.code ?? null, signalCode: commandExit?.signal ?? null, portFileExisted, portFileContents, portFileModifiedAfterStartMs, portFileObservedMs, maxPortPollGapMs, resourcesAtStart, resourcesAtFailure, ...linuxIo, stderrTail, stderrTruncated, cleanupError })
  }

  try {
    reader = chrome.stderr!.getReader()
    const stderrReader = reader
    stderrDone = (async () => {
      const decoder = new TextDecoder()

      for (;;) {
        const { value, done } = await stderrReader.read()
        const text = decoder.decode(value, { stream: !done })
        stderrTruncated ||= stderrTail.length + text.length > 16_384
        stderrTail = (stderrTail + text).slice(-16_384)
        if (done) return
      }
    })().catch((error) => { stderrTail = `${stderrTail}\n[stderr read failed: ${String(error)}]`.slice(-16_384) })
    // A loaded machine can take a while to bring Chrome up; 10 s was too tight.
    startupPhase(progress, 'devtools-port')
    let lastPortPoll = Date.now()
    await waitFor(() => {
      const now = Date.now()
      maxPortPollGapMs = Math.max(maxPortPollGapMs, now - lastPortPoll)
      lastPortPoll = now
      remaining()
      const complete = portEvidence(portFile)?.includes('\n')
      if (complete && portFileObservedMs === null) portFileObservedMs = now - progress.started
      return complete
    }, remaining(), { label: 'Chrome to start' })
    const [portLine, browserPath = ''] = (portEvidence(portFile) ?? '').split('\n')
    const port = Number(portLine)
    if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('Chrome wrote an invalid DevToolsActivePort')

    return { pid, chromePath, profile, port, browserPath: browserPath.trim(), remaining, close, failure, exited }
  }
  catch (error) {
    throw await failure(error, true)
  }
}

/** Reject with `label` unless `promise` settles within `ms`. */
async function within<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined

  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms ${label}`)), ms) })])
  }
  finally { clearTimeout(timer) }
}

/** The domains, viewport, user agent and handlers every launched page starts with. */
async function prepareSession(session: Cdp, options: LaunchOptions): Promise<void> {
  await Promise.all([
    session.send('Page.enable'),
    session.send('Runtime.enable'),
    session.send('Network.enable'),
    session.send('Log.enable'),
    ...(options.viewport === false ? [] : [session.send('Emulation.setDeviceMetricsOverride', { deviceScaleFactor: 1, mobile: false, width: 1440, height: 1000, ...options.viewport })]),
  ])

  if (options.userAgent !== false) {
    const agent = typeof options.userAgent === 'string'
      ? options.userAgent
      : String((await session.send('Browser.getVersion')).userAgent || '').replace('HeadlessChrome', 'Chrome')
    if (agent) await session.send('Network.setUserAgentOverride', { userAgent: agent })
  }

  if (options.quietLiveReload !== false)
    await quietLiveReload(session, options.quietLiveReload)

  if (options.acceptDialogs !== false) {
    session.on('Page.javascriptDialogOpening', (params) => {
      session.errors.push(`Dialog (${params.type}) on ${params.url}: ${params.message || '(no message)'}`)
      session.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {})
    })
  }
}

/**
 * How long a shared Chrome outlives its last session, for the next `launch()`
 * to reuse. Long enough for a suite that closes one journey and opens the
 * next; short enough that a finished script exits promptly.
 */
export const SHARED_CHROME_LINGER_MS: number = 1_500

interface SharedChrome {
  chrome: StartedChrome
  browser: Cdp
  sessions: number
  linger?: ReturnType<typeof setTimeout>
}

const sharedChromes = new Map<string, Promise<SharedChrome>>()
/** Shared Chromes still running, by pid, with the temporary profile to remove. */
const sharedProcesses = new Map<number, { profile: string, chromePath: string, exited: () => boolean }>()
// Native ownership also disposes inherited descendants when the caller exits.
// Do not remove profiles in an exit hook before that disposal is confirmed.

/** Stop every shared Chrome now, instead of after it lingers. */
export async function closeSharedBrowsers(): Promise<void> {
  const entries = [...sharedChromes.values()]
  sharedChromes.clear()
  await Promise.allSettled(entries.map(async (pending) => {
    const shared = await pending
    clearTimeout(shared.linger)
    shared.browser.disconnect()
    await shared.chrome.close()
    if (shared.chrome.pid !== null) sharedProcesses.delete(shared.chrome.pid)
  }))
}

async function acquireShared(key: string, options: LaunchOptions, chromePath: string, started: number, timeoutMs: number, progress: StartupProgress): Promise<SharedChrome> {
  const existing = sharedChromes.get(key)

  if (existing) {
    const remainingMs = timeoutMs - (Date.now() - started)
    if (remainingMs <= 0) throw new Error(`Timed out after ${timeoutMs}ms starting Chrome`)
    // A caller with a short budget must not inherit another caller's longer
    // cold start. Timing out this wait does not stop the process it borrows.
    const shared = await within(existing.catch(() => null), remainingMs, 'waiting for shared Chrome')

    if (shared && !shared.browser.closed && !shared.chrome.exited()) {
      clearTimeout(shared.linger)
      shared.sessions++
      return shared
    }

    if (sharedChromes.get(key) === existing) sharedChromes.delete(key)
  }

  const starting = (async (): Promise<SharedChrome> => {
    const chrome = await startChrome(options, chromePath, started, timeoutMs, progress)
    if (chrome.pid !== null) sharedProcesses.set(chrome.pid, { profile: chrome.profile, chromePath: chrome.chromePath, exited: chrome.exited })

    try {
      if (!chrome.browserPath.startsWith('/devtools/browser/')) throw new Error('Chrome wrote no browser endpoint in DevToolsActivePort')

      startupPhase(progress, 'browser-connect')
      const browser = await connect(`ws://127.0.0.1:${chrome.port}${chrome.browserPath}`, { ...options, connectTimeoutMs: Math.min(options.connectTimeoutMs ?? 30_000, chrome.remaining()) })
      return { chrome, browser, sessions: 0 }
    }
    catch (error) {
      if (chrome.pid !== null) sharedProcesses.delete(chrome.pid)
      throw await chrome.failure(error, true)
    }
  })()

  sharedChromes.set(key, starting)

  try {
    const shared = await starting
    shared.sessions++
    return shared
  }
  catch (error) {
    if (sharedChromes.get(key) === starting) sharedChromes.delete(key)
    throw error
  }
}

/** One session fewer; the last one lets Chrome linger, then stops it. */
function releaseShared(key: string, shared: SharedChrome, immediately = false): Promise<void> {
  shared.sessions = Math.max(0, shared.sessions - 1)
  if (shared.sessions > 0) return Promise.resolve()

  const stop = async () => {
    if (shared.sessions > 0) return

    const entry = sharedChromes.get(key)
    const registered = entry && await entry.catch(() => null)
    // Clearing a timer cannot cancel a retirement already suspended above.
    // A borrower may have acquired a lease while that promise was resolving.
    if (shared.sessions > 0) return

    if (registered === shared && sharedChromes.get(key) === entry) sharedChromes.delete(key)
    shared.browser.disconnect()
    await shared.chrome.close()
    if (shared.chrome.pid !== null) sharedProcesses.delete(shared.chrome.pid)
  }
  if (immediately) return stop()

  clearTimeout(shared.linger)
  shared.linger = setTimeout(() => { stop().catch(() => {}) }, SHARED_CHROME_LINGER_MS)
  return Promise.resolve()
}

/** A page in its own browser context on the shared Chrome for these options. */
async function launchShared(options: LaunchOptions, chromePath: string, started: number, timeoutMs: number, progress: StartupProgress): Promise<LaunchedChrome> {
  const key = JSON.stringify([chromePath, options.headless !== false, options.args ?? []])
  const shared = await acquireShared(key, options, chromePath, started, timeoutMs, progress)
  const left = () => {
    const value = timeoutMs - (Date.now() - started)
    if (value <= 0) throw new Error(`Timed out after ${timeoutMs}ms starting Chrome`)

    return value
  }
  let contextId: string | undefined
  let cdp: Cdp | undefined
  const dispose = async () => {
    if (contextId && !shared.browser.closed)
      await shared.browser.send('Target.disposeBrowserContext', { browserContextId: contextId }).catch(() => {})
  }

  try {
    // Its own cookies, storage, cache and service workers: nothing a journey
    // signs in to or stores reaches the next one, or one running beside it.
    startupPhase(progress, 'context-create')
    contextId = (await within(shared.browser.send('Target.createBrowserContext', { disposeOnDetach: false }), left(), 'creating a browser context')).browserContextId
    startupPhase(progress, 'target-create')
    const { targetId } = await within(shared.browser.send('Target.createTarget', { url: 'about:blank', browserContextId: contextId }), left(), 'opening a page')
    const target = `ws://127.0.0.1:${shared.chrome.port}/devtools/page/${targetId}`
    startupPhase(progress, 'page-connect')
    const session = cdp = await connect(target, { ...options, connectTimeoutMs: Math.min(options.connectTimeoutMs ?? 30_000, left()) })
    startupPhase(progress, 'page-prepare')
    await within(prepareSession(session, options), left(), 'preparing the page')
    left()
    let closing: Promise<void> | undefined
    const close = (): Promise<void> => closing ??= (async () => {
      session.disconnect()
      await dispose()
      await releaseShared(key, shared)
    })()
    return { cdp: session, close, target, port: shared.chrome.port, chromePath }
  }
  catch (error) {
    cdp?.disconnect()
    await dispose()
    const alone = shared.sessions <= 1
    const failure = await shared.chrome.failure(error, false, progress)
    // The Chrome this launch started for itself goes with it; one others are
    // using stays up for them.
    await releaseShared(key, shared, alone).catch((failed) => { failure.diagnostics.cleanupError = failed instanceof Error ? failed.message : String(failed) })
    throw failure
  }
}

/** A Chrome of its own, for a launch that keeps a profile or asked not to share. */
async function launchDedicated(options: LaunchOptions, chromePath: string, started: number, timeoutMs: number, progress: StartupProgress): Promise<LaunchedChrome> {
  const chrome = await startChrome(options, chromePath, started, timeoutMs, progress)
  let cdp: Cdp | undefined
  let closing: Promise<void> | undefined
  const close = (): Promise<void> => closing ??= (async () => {
    cdp?.disconnect()
    await chrome.close()
  })()
  const startupTimer = setTimeout(() => cdp?.disconnect(), Math.max(1, timeoutMs - (Date.now() - started)))

  try {
    const port = chrome.port
    startupPhase(progress, 'target-discovery')
    const targets = await waitFor(async () => {
      const list = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(Math.min(1_000, chrome.remaining())) }).then(response => response.json()).catch(() => [])
      return Array.isArray(list) && list.length ? list : null
    }, Math.min(12_000, chrome.remaining()), { label: 'a page target' })
    const page = targets.find(target => target.type === 'page' && target.url === 'about:blank') || targets.find(target => target.type === 'page')
    if (!page) throw new Error('Chrome did not expose a page target')

    startupPhase(progress, 'page-connect')
    cdp = await connect(page.webSocketDebuggerUrl, { ...options, connectTimeoutMs: Math.min(options.connectTimeoutMs ?? 30_000, chrome.remaining()) })
    chrome.remaining()
    startupPhase(progress, 'page-prepare')
    await prepareSession(cdp, options)
    chrome.remaining()
    clearTimeout(startupTimer)
    return { cdp, close, target: page.webSocketDebuggerUrl, port, chromePath }
  }
  catch (error) {
    clearTimeout(startupTimer)
    cdp?.disconnect()
    throw await chrome.failure(error, true)
  }
}

/**
 * Open a session on a page of a headless Chrome, with the `Page`, `Runtime`,
 * `Network` and `Log` domains enabled.
 *
 * **One Chrome per process, a fresh browser context per launch.** Starting
 * Chrome is the slow part (seconds, more on a loaded machine), so launches
 * with the same executable, headless mode and flags share one process, and
 * each gets its own browser context: separate cookies, storage, cache and
 * service workers, so a journey signed in as one person and another signed in
 * beside it never see each other's session. `close()` disposes the context; the
 * Chrome lingers briefly ({@link SHARED_CHROME_LINGER_MS}) for the next launch,
 * then stops, and `closeSharedBrowsers()` stops it at once.
 *
 * A launch that keeps a `profile`, passes `shared: false`, or runs with
 * `STACKS_BROWSER_SHARED=0` gets a Chrome of its own, stopped by `close()`.
 */
export async function launch(options: LaunchOptions = {}): Promise<LaunchedChrome> {
  const timeoutMs = options.startTimeoutMs ?? 30_000
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new RangeError('startTimeoutMs must be positive and finite')

  const chromePath = resolveChrome(options)
  const started = Date.now()
  const progress: StartupProgress = {
    started,
    phase: 'process-acquire',
    phaseStartedMs: { 'process-acquire': 0 },
    diskstatsAtStart: process.platform === 'linux' ? readLinuxDiskstats() : undefined,
  }
  const shared = !options.profile && options.shared !== false && process.env.STACKS_BROWSER_SHARED !== '0'
  return shared
    ? await launchShared(options, chromePath, started, timeoutMs, progress)
    : await launchDedicated(options, chromePath, started, timeoutMs, progress)
}

// ---------------------------------------------------------------------------
// Settling and navigating
// ---------------------------------------------------------------------------

export interface SettleOptions {
  /** Include declared speculative prefetches in network readiness. Default true. Errors are always retained. */
  includeSpeculative?: boolean
  /** How long the page must stay quiet. Default 1000 ms. */
  quietMs?: number
  /** Give up after this long. Default 15 s. */
  timeoutMs?: number
}

/**
 * Wait until the document has loaded and no request has been in flight for
 * `quietMs` (event streams excluded, see `Cdp`). Resolves true once settled,
 * false at the timeout (a page that never goes quiet is often the finding);
 * rejects only if Chrome goes away.
 */
export async function settle(cdp: Cdp, options: SettleOptions = {}): Promise<boolean> {
  const quietMs = options.quietMs ?? 1000
  const timeoutMs = options.timeoutMs ?? 15_000
  const started = Date.now()
  let quietSince = 0

  while (Date.now() - started < timeoutMs) {
    if (cdp.closed) throw new Error('Chrome closed the connection')

    const requests = options.includeSpeculative === false ? cdp.foregroundInFlight : cdp.inFlight
    const busy = requests.size > 0 || await cdp.evaluate<boolean>(`document.readyState !== 'complete'`).catch(() => true)
    if (busy) quietSince = 0
    else if (!quietSince) quietSince = Date.now()
    else if (Date.now() - quietSince >= quietMs) return true
    await Bun.sleep(100)
  }

  return false
}

/** Navigate and wait for the page to settle. Resolves with whether it settled. */
export async function navigate(cdp: Cdp, url: string, options: SettleOptions = {}): Promise<boolean> {
  const result = await cdp.send('Page.navigate', { url })
  if (result?.errorText) throw new Error(`Could not open ${url}: ${result.errorText}`)

  return await settle(cdp, options)
}

// ---------------------------------------------------------------------------
// Page audit
// ---------------------------------------------------------------------------

export interface PageAuditOptions extends SettleOptions {
  /** Use this session instead of launching Chrome (it is left open). */
  cdp?: Cdp
  /** Options for the Chrome `auditPage` launches when no `cdp` is given. */
  launch?: LaunchOptions
  /** Viewport for this page; default the launch's. */
  viewport?: Viewport
  /**
   * Which same-origin requests count as API calls for duplicate detection.
   * Default: paths under `/api/`. Actual text/event-stream responses are
   * excluded by MIME type, so JSON endpoints named `/events` still count.
   */
  isApiRequest?: (url: URL, method: string) => boolean
  /** Run before navigating: sign in, seed storage (`Page.addScriptToEvaluateOnNewDocument`), block a URL. */
  beforeNavigate?: (cdp: Cdp) => Promise<void> | void
  /**
   * What counts as one page load when looking for duplicates.
   *
   * - `'navigation'` (default): a page that sends you on is two loads. A new
   *   load starts with each new main-frame document after the first, and with
   *   each same-document (history API) navigation to a different path, which
   *   is how a client-side router moves (`/today` replacing itself with
   *   `/home`). A query or hash change stays in the same load.
   * - `'visit'`: the whole visit is one load, however often the page moved.
   */
  pageLoads?: 'navigation' | 'visit'
}

/** The requests one page load made. */
export interface PageLoad {
  /** Where this load was (its last URL, when it changed only its query or hash). */
  url: string
  /** API calls made during this load, as `METHOD /path?query`, in order. */
  apiRequests: string[]
  /** The API calls this load made more than once. */
  duplicates: Record<string, number>
}

export interface PageAuditReport {
  url: string
  /**
   * Where the page ended up (`location.href` once it settled): differs from
   * `url` when it redirected, on the server or in the client. Absent only on
   * reports built before this field existed.
   */
  finalUrl?: string
  /** API calls the page made, as `METHOD /path?query`, in order, over every load. */
  apiRequests: string[]
  /**
   * The API calls made more than once within one page load, with the highest
   * count any load reached. A request repeated only because the page moved on
   * (see `PageAuditOptions.pageLoads`) is not a duplicate.
   */
  duplicates: Record<string, number>
  /** Each page load in order: one, unless the page sent you on. */
  loads?: PageLoad[]
  /** Same-origin responses with status 400 or above, as `STATUS /path`. */
  failed: string[]
  /** `cdp.errors` raised while the page loaded. */
  errors: string[]
  /** The page went quiet before the timeout. */
  settled: boolean
  /**
   * The requests still loading when the audit stopped waiting, as
   * `METHOD url`: what a page that never settled was waiting on. Empty when
   * it settled.
   */
  stalled: string[]
  durationMs: number
}

const defaultIsApi = (url: URL): boolean => url.pathname.startsWith('/api/')

/** Count how often each entry appears, keeping those seen more than once. */
export function duplicateRequests(requests: readonly string[]): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const request of requests) counts[request] = (counts[request] || 0) + 1
  return Object.fromEntries(Object.entries(counts).filter(([, count]) => count > 1))
}

/** What happened during a visit, in order, for `splitPageLoads`. */
export type PageAuditEvent =
  | { type: 'request', request: string }
  /** `sameDocument`: a history API or fragment navigation (`Page.navigatedWithinDocument`), not a new document. */
  | { type: 'navigated', url: string, sameDocument: boolean }

function pathOf(url: string): string {
  try {
    const parsed = new URL(url)
    return `${parsed.origin}${parsed.pathname}`
  }
  catch {
    return url.replace(/[?#].*$/, '')
  }
}

/**
 * Split a visit's requests into page loads (see `PageAuditOptions.pageLoads`).
 * The first new document is the page itself; each later one, and each
 * same-document navigation to another path, starts the next load.
 */
export function splitPageLoads(url: string, events: readonly PageAuditEvent[], mode: 'navigation' | 'visit' = 'navigation'): PageLoad[] {
  const loads: Array<{ url: string, apiRequests: string[] }> = [{ url, apiRequests: [] }]
  let committed = false

  for (const event of events) {
    const current = loads.at(-1)!

    if (event.type === 'request') {
      current.apiRequests.push(event.request)
      continue
    }

    const opensLoad = mode === 'navigation' && committed
      && (event.sameDocument ? pathOf(event.url) !== pathOf(current.url) : true)
    committed = true
    if (opensLoad) loads.push({ url: event.url, apiRequests: [] })
    else current.url = event.url
  }

  return loads.map(load => ({ ...load, duplicates: duplicateRequests(load.apiRequests) }))
}

/** The highest count each request reached in any one load. */
export function loadDuplicates(loads: readonly PageLoad[]): Record<string, number> {
  const duplicates: Record<string, number> = {}

  for (const load of loads) {
    for (const [request, count] of Object.entries(load.duplicates))
      duplicates[request] = Math.max(duplicates[request] ?? 0, count)
  }

  return duplicates
}

/**
 * Load `url` once and report what it cost and what went wrong: the same API
 * request made more than once in one page load, failed same-origin requests,
 * and console errors, and where the page landed. A page that sends you on
 * (`/today` to `/home`) is counted as two loads (`pageLoads`). Never throws
 * for a page problem: a launch or navigation failure is reported in `errors`.
 *
 * @example
 * const report = await auditPage('http://localhost:3000/dashboard', {
 *   beforeNavigate: cdp => cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('token', ${JSON.stringify(token)})` }),
 * })
 * expect(report.duplicates).toEqual({})
 * expect(report.failed).toEqual([])
 */
export async function auditPage(url: string, options: PageAuditOptions = {}): Promise<PageAuditReport> {
  const started = Date.now()
  const origin = new URL(url).origin
  const isApi = options.isApiRequest ?? defaultIsApi
  const events: PageAuditEvent[] = []
  const apiEvents = new Map<string, PageAuditEvent>()
  const failed: string[] = []
  let launched: LaunchedChrome | null = null
  let cdp = options.cdp
  const removers: Array<() => void> = []
  const errorsBefore = cdp?.errors.length ?? 0
  let mainFrame: string | undefined
  let lastUrl = url

  const finish = async (settled: boolean, extraErrors: string[] = []): Promise<PageAuditReport> => {
    const loads = splitPageLoads(url, events, options.pageLoads)
    let finalUrl = lastUrl

    if (cdp && !cdp.closed) {
      const here = await cdp.evaluate<string>('location.href').catch(() => null)
      // A failed navigation leaves Chrome's own error page, which is nowhere.
      if (here && here !== 'about:blank' && !here.startsWith('chrome-error:')) finalUrl = here
    }

    return {
      url,
      finalUrl,
      apiRequests: events.flatMap(event => event.type === 'request' ? [event.request] : []),
      duplicates: loadDuplicates(loads),
      loads,
      failed,
      errors: [...(cdp?.errors.slice(errorsBefore) ?? []), ...extraErrors],
      settled,
      stalled: settled || !cdp ? [] : [...(options.includeSpeculative === false ? cdp.foregroundInFlight : cdp.inFlight).values()],
      durationMs: Date.now() - started,
    }
  }

  try {
    if (!cdp) {
      launched = await launch(options.launch)
      cdp = launched.cdp
    }

    const session = cdp
    removers.push(session.on('Network.requestWillBeSent', (params) => {
      const request = new URL(params.request.url)

      if (request.origin === origin && isApi(request, params.request.method)) {
        const entry = `${params.request.method} ${request.pathname}${request.search}`
        const event: PageAuditEvent = { type: 'request', request: entry }
        events.push(event)
        apiEvents.set(params.requestId, event)
      }
    }))
    removers.push(session.on('Network.responseReceived', (params) => {
      const response = new URL(params.response.url)

      if (params.response.mimeType === 'text/event-stream') {
        const event = apiEvents.get(params.requestId)
        if (event) events.splice(events.indexOf(event), 1)
        apiEvents.delete(params.requestId)
      }

      if (response.origin === origin && params.response.status >= 400)
        failed.push(`${params.response.status} ${response.pathname}`)
    }))
    removers.push(session.on('Page.frameNavigated', (params) => {
      if (params.frame?.parentId) return

      mainFrame = params.frame?.id ?? mainFrame
      // A page that failed to load commits Chrome's error page; `unreachableUrl` is the one asked for.
      lastUrl = params.frame?.unreachableUrl || `${params.frame?.url ?? lastUrl}${params.frame?.urlFragment ?? ''}`
      events.push({ type: 'navigated', url: lastUrl, sameDocument: false })
    }))
    removers.push(session.on('Page.navigatedWithinDocument', (params) => {
      if (mainFrame && params.frameId !== mainFrame) return

      lastUrl = params.url
      events.push({ type: 'navigated', url: params.url, sameDocument: true })
    }))
    // For the navigation events (`launch()` has it on; a caller's session may not).
    await session.send('Page.enable')
    mainFrame = (await session.send('Page.getFrameTree').catch(() => null))?.frameTree?.frame?.id
    if (options.viewport)
      await session.send('Emulation.setDeviceMetricsOverride', { deviceScaleFactor: 1, mobile: false, ...options.viewport })
    await options.beforeNavigate?.(session)
    const settled = await navigate(session, url, options)
    return await finish(settled)
  }
  catch (error) {
    return await finish(false, [`audit: ${(error as Error)?.message ?? String(error)}`])
  }
  finally {
    for (const remove of removers) remove()
    await launched?.close().catch(() => {})
  }
}

/** The path and query of a URL, or the text itself when it is not one. */
function shortUrl(url: string): string {
  try {
    const parsed = new URL(url)
    return `${parsed.pathname}${parsed.search}`
  }
  catch {
    return url
  }
}

/** `GET http://x/api/me?a=1` as `GET /api/me?a=1`. */
function shortRequest(request: string): string {
  const space = request.indexOf(' ')
  return space < 0 ? shortUrl(request) : `${request.slice(0, space)} ${shortUrl(request.slice(space + 1))}`
}

/** One line per page: `/today -> /home: 12 api | dup 2x GET /api/me | failed 404 /api/x | errors ...`. */
export function formatPageAudit(report: PageAuditReport): string {
  const path = shortUrl(report.url)
  const landed = report.finalUrl ? shortUrl(report.finalUrl) : path
  const dup = Object.entries(report.duplicates).map(([request, count]) => `${count}x ${request}`)
  return `${path}${landed !== path ? ` -> ${landed}` : ''}: ${report.apiRequests.length} api`
    + `${dup.length ? ` | dup ${dup.join(', ')}` : ''}`
    + `${report.failed.length ? ` | failed ${report.failed.join(', ')}` : ''}`
    + `${report.errors.length ? ` | errors ${report.errors.slice(0, 3).join(' ; ')}` : ''}`
    + `${report.settled ? '' : ` | never settled${report.stalled.length ? `, waiting on ${report.stalled.map(shortRequest).join(', ')}` : ''}`}`
}

/** True when the report found nothing: no duplicates, failures or errors, and the page settled. */
export function pageAuditClean(report: PageAuditReport): boolean {
  return report.settled && !Object.keys(report.duplicates).length && !report.failed.length && !report.errors.length
}

// ---------------------------------------------------------------------------
// Dusk-style Browser E2E DSL
// ---------------------------------------------------------------------------

/**
 * Low-level page operations consumed by {@link Browser}.
 *
 * The production implementation wraps a {@link Cdp} session via
 * {@link createCdpBrowserDriver}; unit tests can inject an in-memory driver to
 * exercise every DSL method without launching Chrome.
 */
export interface BrowserDriver {
  navigate: (url: string) => Promise<void>
  evaluate: <T = string>(expression: string) => Promise<T>
  click: (selector: string, text?: string) => Promise<void>
  press: (buttonTextOrSelector: string) => Promise<void>
  clickLink: (text: string) => Promise<void>
  type: (selector: string, text: string) => Promise<void>
  clear: (selector: string) => Promise<void>
  select: (selector: string, value: string) => Promise<void>
  check: (selector: string, checked: boolean) => Promise<void>
  attach: (selector: string, filePath: string) => Promise<void>
  keys: (selector: string, keys: readonly string[]) => Promise<void>
  screenshot: (filePath: string) => Promise<void>
  getUrl: () => Promise<string>
  getTitle: () => Promise<string>
  getBodyText: () => Promise<string>
  getElementText: (selector: string) => Promise<string | null>
  isVisible: (selector: string) => Promise<boolean>
  exists: (selector: string) => Promise<boolean>
  getInputValue: (selector: string) => Promise<string | null>
  isChecked: (selector: string) => Promise<boolean | null>
  close?: () => Promise<void>
}

export interface BrowserOptions {
  /** Base URL used to resolve relative paths passed to `visit('/login')`. */
  baseUrl?: string
  /** Default timeout in milliseconds for `waitFor*` methods. Default 5000ms. */
  defaultTimeoutMs?: number
  /** Polling interval in milliseconds for `waitFor*` methods. Default 50ms. */
  pollIntervalMs?: number
  /** Optional teardown callback invoked by `browser.close()`. */
  close?: () => Promise<void>
}

const KEY_CODES: Record<string, { code: string, keyCode: number, text?: string }> = {
  Enter: { code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { code: 'Tab', keyCode: 9 },
  Escape: { code: 'Escape', keyCode: 27 },
  Backspace: { code: 'Backspace', keyCode: 8 },
  Delete: { code: 'Delete', keyCode: 46 },
  Space: { code: 'Space', keyCode: 32, text: ' ' },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  Home: { code: 'Home', keyCode: 36 },
  End: { code: 'End', keyCode: 35 },
}

/**
 * Wrap a {@link Cdp} DevTools session as a {@link BrowserDriver} for {@link Browser}.
 */
export function createCdpBrowserDriver(cdp: Cdp, onClose?: () => Promise<void>): BrowserDriver {
  const focusElement = async (selector: string): Promise<void> => {
    const found = await cdp.evaluate<boolean>(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)})
      if (!el) return false
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
      if (typeof el.focus === 'function') el.focus()
      return true
    })()`)
    if (!found)
      throw new Error(`Browser element not found: ${selector}`)
  }

  return {
    async navigate(url: string): Promise<void> {
      await navigate(cdp, url)
    },

    async evaluate<T = string>(expression: string): Promise<T> {
      return await cdp.evaluate<T>(expression)
    },

    async click(selector: string, text?: string): Promise<void> {
      await click(cdp, text !== undefined ? { selector, text } : selector)
    },

    async press(buttonTextOrSelector: string): Promise<void> {
      const buttonSelector = await cdp.evaluate<string | null>(`(() => {
        const target = ${JSON.stringify(buttonTextOrSelector)}
        const candidates = [...document.querySelectorAll('button, input[type="submit"], input[type="button"], [role="button"]')]
        const byText = candidates.find(el => {
          const label = (el.tagName === 'INPUT' ? el.value : el.textContent) || ''
          return label.trim() === target
        })
        if (byText) {
          byText.click()
          return '__clicked__'
        }
        try {
          const direct = document.querySelector(target)
          if (direct) {
            direct.click()
            return '__clicked__'
          }
        }
        catch {}
        return null
      })()`)
      if (!buttonSelector)
        throw new Error(`Unable to locate button or control: ${JSON.stringify(buttonTextOrSelector)}`)
    },

    async clickLink(text: string): Promise<void> {
      const clicked = await cdp.evaluate<boolean>(`(() => {
        const target = ${JSON.stringify(text)}
        const links = [...document.querySelectorAll('a')]
        const match = links.find(a => (a.textContent || '').trim() === target)
          || links.find(a => (a.textContent || '').includes(target))
        if (!match) return false
        match.click()
        return true
      })()`)
      if (!clicked)
        throw new Error(`Unable to locate link with text: ${JSON.stringify(text)}`)
    },

    async type(selector: string, text: string): Promise<void> {
      await focusElement(selector)
      await cdp.evaluate<void>(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)})
        if (!el) return
        if ('value' in el) {
          el.value = String(el.value || '') + ${JSON.stringify(text)}
          el.dispatchEvent(new Event('input', { bubbles: true }))
          el.dispatchEvent(new Event('change', { bubbles: true }))
        }
        else if (el.isContentEditable) {
          el.textContent = (el.textContent || '') + ${JSON.stringify(text)}
          el.dispatchEvent(new Event('input', { bubbles: true }))
        }
      })()`)
    },

    async clear(selector: string): Promise<void> {
      await focusElement(selector)
      await cdp.evaluate<void>(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)})
        if (!el) return
        if ('value' in el) {
          el.value = ''
          el.dispatchEvent(new Event('input', { bubbles: true }))
          el.dispatchEvent(new Event('change', { bubbles: true }))
        }
        else if (el.isContentEditable) {
          el.textContent = ''
          el.dispatchEvent(new Event('input', { bubbles: true }))
        }
      })()`)
    },

    async select(selector: string, value: string): Promise<void> {
      const selected = await cdp.evaluate<boolean>(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)})
        if (!el || el.tagName !== 'SELECT') return false
        const val = ${JSON.stringify(value)}
        const opt = [...el.options].find(o => o.value === val || o.text.trim() === val)
        if (!opt) return false
        el.value = opt.value
        el.dispatchEvent(new Event('input', { bubbles: true }))
        el.dispatchEvent(new Event('change', { bubbles: true }))
        return true
      })()`)
      if (!selected)
        throw new Error(`Unable to select option ${JSON.stringify(value)} on ${selector}`)
    },

    async check(selector: string, checked: boolean): Promise<void> {
      const updated = await cdp.evaluate<boolean>(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)})
        if (!el) return false
        if (el.checked !== ${JSON.stringify(checked)}) {
          el.checked = ${JSON.stringify(checked)}
          el.dispatchEvent(new Event('input', { bubbles: true }))
          el.dispatchEvent(new Event('change', { bubbles: true }))
        }
        return true
      })()`)
      if (!updated)
        throw new Error(`Unable to locate checkbox/radio: ${selector}`)
    },

    async attach(selector: string, filePath: string): Promise<void> {
      const doc = await cdp.send<{ root: { nodeId: number } }>('DOM.getDocument', { depth: 1 })
      const queried = await cdp.send<{ nodeId: number }>('DOM.querySelector', {
        nodeId: doc.root.nodeId,
        selector,
      })
      if (!queried?.nodeId)
        throw new Error(`Unable to locate file input: ${selector}`)

      await cdp.send('DOM.setFileInputFiles', {
        nodeId: queried.nodeId,
        files: [resolve(filePath)],
      })
    },

    async keys(selector: string, keyList: readonly string[]): Promise<void> {
      await focusElement(selector)

      for (const rawKey of keyList) {
        const mapped = KEY_CODES[rawKey]

        if (mapped) {
          await cdp.send('Input.dispatchKeyEvent', {
            type: 'keyDown',
            key: rawKey === 'Space' ? ' ' : rawKey,
            code: mapped.code,
            windowsVirtualKeyCode: mapped.keyCode,
            nativeVirtualKeyCode: mapped.keyCode,
            ...(mapped.text ? { text: mapped.text } : {}),
          })
          await cdp.send('Input.dispatchKeyEvent', {
            type: 'keyUp',
            key: rawKey === 'Space' ? ' ' : rawKey,
            code: mapped.code,
            windowsVirtualKeyCode: mapped.keyCode,
            nativeVirtualKeyCode: mapped.keyCode,
          })
        }
        else {
          for (const char of rawKey) {
            await cdp.send('Input.dispatchKeyEvent', {
              type: 'keyDown',
              key: char,
              text: char,
            })
            await cdp.send('Input.dispatchKeyEvent', {
              type: 'keyUp',
              key: char,
            })
          }
        }
      }
    },

    async screenshot(filePath: string): Promise<void> {
      const result = await cdp.send<{ data: string }>('Page.captureScreenshot', { format: 'png' })
      const bytes = Uint8Array.from(atob(result.data), c => c.charCodeAt(0))
      const dir = dirname(filePath)
      if (dir && dir !== '.')
        mkdirSync(dir, { recursive: true })
      await Bun.write(filePath, bytes)
    },

    async getUrl(): Promise<string> {
      return await cdp.evaluate<string>('location.href')
    },

    async getTitle(): Promise<string> {
      return await cdp.evaluate<string>('document.title')
    },

    async getBodyText(): Promise<string> {
      return await cdp.evaluate<string>('(document.body && (document.body.innerText || document.body.textContent)) || ""')
    },

    async getElementText(selector: string): Promise<string | null> {
      return await cdp.evaluate<string | null>(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)})
        if (!el) return null
        return el.innerText ?? el.textContent ?? ''
      })()`)
    },

    async isVisible(selector: string): Promise<boolean> {
      return await cdp.evaluate<boolean>(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)})
        if (!el) return false
        const style = getComputedStyle(el)
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false
        const rect = el.getBoundingClientRect()
        return rect.width > 0 && rect.height > 0
      })()`)
    },

    async exists(selector: string): Promise<boolean> {
      return await cdp.evaluate<boolean>(`Boolean(document.querySelector(${JSON.stringify(selector)}))`)
    },

    async getInputValue(selector: string): Promise<string | null> {
      return await cdp.evaluate<string | null>(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)})
        if (!el) return null
        return 'value' in el ? String(el.value ?? '') : (el.textContent ?? '')
      })()`)
    },

    async isChecked(selector: string): Promise<boolean | null> {
      return await cdp.evaluate<boolean | null>(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)})
        if (!el || !('checked' in el)) return null
        return Boolean(el.checked)
      })()`)
    },

    close: onClose,
  }
}

function normalizeBrowserPath(raw: string): string {
  if (!raw.startsWith('/'))
    return `/${raw}`

  return raw
}

function parseBrowserUrl(rawUrl: string): URL {
  try {
    return new URL(rawUrl)
  }
  catch {
    return new URL(rawUrl.startsWith('/') ? `http://localhost${rawUrl}` : `http://localhost/${rawUrl}`)
  }
}

/**
 * Dusk-style high-level browser E2E testing DSL built on top of {@link Cdp}
 * (or any injectable {@link BrowserDriver}).
 */
export class Browser {
  private readonly driver: BrowserDriver
  private readonly baseUrl: string
  private readonly defaultTimeoutMs: number
  private readonly pollIntervalMs: number
  private readonly onClose?: () => Promise<void>

  constructor(target: Cdp | BrowserDriver, options: BrowserOptions = {}) {
    this.driver = target instanceof Cdp
      ? createCdpBrowserDriver(target, options.close)
      : target
    this.baseUrl = (options.baseUrl ?? '').replace(/\/$/, '')
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 5000
    this.pollIntervalMs = options.pollIntervalMs ?? 50
    this.onClose = options.close
  }

  /** Launch a headless Chrome session and wrap it in a {@link Browser}. */
  static async launch(options: LaunchOptions & BrowserOptions = {}): Promise<Browser> {
    const launched = await launch(options)
    return new Browser(launched.cdp, {
      baseUrl: options.baseUrl,
      defaultTimeoutMs: options.defaultTimeoutMs,
      pollIntervalMs: options.pollIntervalMs,
      close: launched.close,
    })
  }

  private resolveUrl(url: string): string {
    if (/^https?:\/\//i.test(url) || url.startsWith('data:') || url.startsWith('about:'))
      return url
    if (!this.baseUrl)
      return url

    return `${this.baseUrl}${url.startsWith('/') ? url : `/${url}`}`
  }

  // --- Navigation & Input ---

  async visit(url: string): Promise<this> {
    await this.driver.navigate(this.resolveUrl(url))
    return this
  }

  async type(selector: string, text: string): Promise<this> {
    await this.driver.type(selector, text)
    return this
  }

  async clear(selector: string): Promise<this> {
    await this.driver.clear(selector)
    return this
  }

  async press(buttonTextOrSelector: string): Promise<this> {
    await this.driver.press(buttonTextOrSelector)
    return this
  }

  async click(selector: string): Promise<this> {
    await this.driver.click(selector)
    return this
  }

  async clickLink(text: string): Promise<this> {
    await this.driver.clickLink(text)
    return this
  }

  async select(selector: string, value: string): Promise<this> {
    await this.driver.select(selector, value)
    return this
  }

  async check(selector: string): Promise<this> {
    await this.driver.check(selector, true)
    return this
  }

  async uncheck(selector: string): Promise<this> {
    await this.driver.check(selector, false)
    return this
  }

  async attach(selector: string, filePath: string): Promise<this> {
    await this.driver.attach(selector, filePath)
    return this
  }

  async keys(selector: string, ...keyList: string[]): Promise<this> {
    await this.driver.keys(selector, keyList)
    return this
  }

  // --- Waiting ---

  async waitFor(selector: string, timeoutMs: number = this.defaultTimeoutMs): Promise<this> {
    await waitFor(() => this.driver.isVisible(selector), timeoutMs, {
      intervalMs: this.pollIntervalMs,
      label: `selector "${selector}" to become visible`,
    })
    return this
  }

  async waitForText(text: string, timeoutMs: number = this.defaultTimeoutMs): Promise<this> {
    await waitFor(async () => {
      const body = await this.driver.getBodyText()
      return body.includes(text)
    }, timeoutMs, {
      intervalMs: this.pollIntervalMs,
      label: `text ${JSON.stringify(text)}`,
    })
    return this
  }

  async waitUntilMissing(selector: string, timeoutMs: number = this.defaultTimeoutMs): Promise<this> {
    await waitFor(async () => !(await this.driver.isVisible(selector)), timeoutMs, {
      intervalMs: this.pollIntervalMs,
      label: `selector "${selector}" to disappear`,
    })
    return this
  }

  async pause(ms: number): Promise<this> {
    if (ms > 0)
      await Bun.sleep(ms)
    return this
  }

  // --- Assertions ---

  async assertSee(text: string): Promise<this> {
    const body = await this.driver.getBodyText()
    if (!body.includes(text)) {
      throw new Error(`Did not see expected text ${JSON.stringify(text)} on the page.`)
    }

    return this
  }

  async assertDontSee(text: string): Promise<this> {
    const body = await this.driver.getBodyText()
    if (body.includes(text)) {
      throw new Error(`Saw unexpected text ${JSON.stringify(text)} on the page.`)
    }

    return this
  }

  async assertSeeIn(selector: string, text: string): Promise<this> {
    const content = await this.driver.getElementText(selector)
    if (content === null) {
      throw new Error(`Element "${selector}" was not found on the page.`)
    }

    if (!content.includes(text)) {
      throw new Error(`Did not see expected text ${JSON.stringify(text)} within "${selector}" (found ${JSON.stringify(content)}).`)
    }

    return this
  }

  async assertPathIs(expectedPath: string): Promise<this> {
    const current = parseBrowserUrl(await this.driver.getUrl()).pathname
    const normalized = normalizeBrowserPath(expectedPath)
    const matched = normalized.includes('*')
      ? matchesUrlPattern(normalized, current)
      : current === normalized

    if (!matched) {
      throw new Error(`Expected current path to be "${normalized}", got "${current}".`)
    }

    return this
  }

  async assertPathBeginsWith(prefix: string): Promise<this> {
    const current = parseBrowserUrl(await this.driver.getUrl()).pathname
    const normalized = normalizeBrowserPath(prefix)
    if (!current.startsWith(normalized)) {
      throw new Error(`Expected current path "${current}" to begin with "${normalized}".`)
    }

    return this
  }

  async assertQueryStringHas(key: string, value?: string): Promise<this> {
    const parsed = parseBrowserUrl(await this.driver.getUrl())
    if (!parsed.searchParams.has(key)) {
      throw new Error(`Expected query string to contain key "${key}", got "${parsed.search}".`)
    }

    if (value !== undefined) {
      const actual = parsed.searchParams.get(key)
      if (actual !== value) {
        throw new Error(`Expected query parameter "${key}" to equal ${JSON.stringify(value)}, got ${JSON.stringify(actual)}.`)
      }
    }

    return this
  }

  async assertQueryStringMissing(key: string): Promise<this> {
    const parsed = parseBrowserUrl(await this.driver.getUrl())
    if (parsed.searchParams.has(key)) {
      throw new Error(`Expected query string not to contain key "${key}", but found ${JSON.stringify(parsed.searchParams.get(key))}.`)
    }

    return this
  }

  async assertTitle(expectedTitle: string): Promise<this> {
    const actual = await this.driver.getTitle()
    if (actual !== expectedTitle) {
      throw new Error(`Expected page title to be ${JSON.stringify(expectedTitle)}, got ${JSON.stringify(actual)}.`)
    }

    return this
  }

  async assertTitleContains(text: string): Promise<this> {
    const actual = await this.driver.getTitle()
    if (!actual.includes(text)) {
      throw new Error(`Expected page title ${JSON.stringify(actual)} to contain ${JSON.stringify(text)}.`)
    }

    return this
  }

  async assertVisible(selector: string): Promise<this> {
    if (!(await this.driver.isVisible(selector))) {
      throw new Error(`Expected element "${selector}" to be visible, but it was not.`)
    }

    return this
  }

  async assertMissing(selector: string): Promise<this> {
    if (await this.driver.isVisible(selector)) {
      throw new Error(`Expected element "${selector}" to be missing, but it was visible.`)
    }

    return this
  }

  async assertInputValue(selector: string, expectedValue: string): Promise<this> {
    const actual = await this.driver.getInputValue(selector)
    if (actual === null) {
      throw new Error(`Input element "${selector}" was not found on the page.`)
    }

    if (actual !== expectedValue) {
      throw new Error(`Expected input "${selector}" to have value ${JSON.stringify(expectedValue)}, got ${JSON.stringify(actual)}.`)
    }

    return this
  }

  async assertChecked(selector: string): Promise<this> {
    const checked = await this.driver.isChecked(selector)
    if (checked === null) {
      throw new Error(`Checkbox/radio element "${selector}" was not found on the page.`)
    }

    if (!checked) {
      throw new Error(`Expected "${selector}" to be checked, but it was not.`)
    }

    return this
  }

  async assertNotChecked(selector: string): Promise<this> {
    const checked = await this.driver.isChecked(selector)
    if (checked === null) {
      throw new Error(`Checkbox/radio element "${selector}" was not found on the page.`)
    }

    if (checked) {
      throw new Error(`Expected "${selector}" not to be checked, but it was.`)
    }

    return this
  }

  // --- Accessibility ---

  async auditAccessibility(options: A11yAuditOptions = {}): Promise<A11yAuditResult> {
    return await this.driver.evaluate<A11yAuditResult>(auditDomAccessibilityScript(options))
  }

  async assertAccessible(options: A11yAuditOptions = {}): Promise<this> {
    const result = await this.auditAccessibility(options)
    if (!result.passed) {
      throw new Error(formatA11yViolations(result.violations))
    }

    return this
  }

  // --- Capture & Lifecycle ---

  async screenshot(filePath: string): Promise<this> {
    await this.driver.screenshot(filePath)
    return this
  }

  async close(): Promise<void> {
    if (this.onClose) {
      await this.onClose()
      return
    }

    if (this.driver.close)
      await this.driver.close()
  }
}

/**
 * Launch a {@link Browser}, execute `callback(browser)`, and always close the
 * session in `finally`.
 */
export async function browse<T>(
  callback: (browser: Browser) => Promise<T>,
  options: LaunchOptions & BrowserOptions = {},
): Promise<T> {
  const browser = await Browser.launch(options)

  try {
    return await callback(browser)
  }
  finally {
    await browser.close()
  }
}

import type {
  BrowserSessionHold,
  BrowserSessionHoldStore,
  ChallengeRule,
} from './browser-session'
import {
  assertValidBrowserProfileName,
  BrowserSessionChallengeError,
  DEFAULT_CHALLENGE_RULES,
} from './browser-session'

/**
 * Network-neutral webview automation primitive for isolated browser sessions
 * (stacksjs/stacks#3372).
 *
 * Built around Craft's named WebKit `dataStore` + `untrustedContent: true` external
 * child window API (`craft-native >= 0.0.548`), while remaining host-agnostic via
 * {@link WebviewAutomationHost} so unit tests, CDP harnesses, and desktop hosts share
 * one exact contract.
 *
 * Every injected script runs as a synchronous IIFE so it works consistently on both
 * macOS WKWebView (`evaluateJavaScript`) and Chromium CDP (`Runtime.evaluate`).
 */

const DEFAULT_TIMEOUT_MS = 10_000
const DEFAULT_POLL_MS = 100
const DEFAULT_MAX_FILE_BYTES = 50 * 1024 * 1024
const DEFAULT_CAPTURE_LIMIT = 100
const DEFAULT_CAPTURE_MAX_BODY_BYTES = 256 * 1024
const DEFAULT_CHALLENGE_TEXT_LIMIT = 8_192

const SENSITIVE_HEADER_NAMES = [
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-csrf-token',
  'x-xsrf-token',
] as const

/** Minimal control handle for a single isolated webview window. */
export interface WebviewWindowHandle {
  readonly id: string
  loadURL: (url: string) => Promise<void>
  reload?: () => Promise<void>
  show: () => Promise<void>
  hide?: () => Promise<void>
  focus: () => Promise<void>
  close: () => Promise<void>
  destroy?: () => Promise<void>
  executeJavaScript: <T = unknown>(code: string) => Promise<T>
}

/** Options passed to a host when opening an isolated external webview window. */
export interface WebviewOpenOptions {
  id?: string
  url: string
  /** Named persistent isolated storage profile (Craft `dataStore`). */
  profile: string
  title?: string
  width?: number
  height?: number
  headless?: boolean
  /** Always `true` for external web content so the native bridge is disabled in the child page. */
  readonly untrustedContent: true
}

/** Host adapter that creates isolated webview windows and erases named profiles. */
export interface WebviewAutomationHost {
  openWindow: (options: WebviewOpenOptions) => Promise<WebviewWindowHandle>
  /** Permanently delete a named profile's storage after destroying all windows using it. */
  removeDataStore?: (profile: string) => Promise<void>
}

/** Structural subset of `craft-native`'s `Window` class. */
export interface CraftWindowLike {
  readonly id: string
  loadURL: (url: string) => Promise<void>
  reload: () => Promise<void>
  show: () => Promise<void>
  hide: () => Promise<void>
  focus: () => Promise<void>
  close: () => Promise<void>
  destroy: () => Promise<void>
  executeJavaScript: <T = unknown>(code: string) => Promise<T>
}

/** Structural subset of `craft-native`'s `windowManager`. */
export interface CraftWindowManagerLike {
  create: (options: {
    id?: string
    url?: string
    title?: string
    width?: number
    height?: number
    dataStore?: string
    untrustedContent?: boolean
    headless?: boolean
  }) => Promise<CraftWindowLike>
  removeDataStore: (name: string) => Promise<void>
}

/**
 * Adapt `craft-native`'s `windowManager` into a {@link WebviewAutomationHost}.
 *
 * Enforces `untrustedContent: true` and `dataStore: profile` on every opened window,
 * and tracks live windows per profile so {@link removeWebviewProfile} destroys every
 * window referencing the profile before calling `removeDataStore(profile)`.
 */
export function createCraftWebviewHost(windowManager: CraftWindowManagerLike): WebviewAutomationHost {
  const trackedByProfile = new Map<string, Set<CraftWindowLike>>()

  return {
    async openWindow(options) {
      const profile = assertValidBrowserProfileName(options.profile)
      assertHttpUrl(options.url)

      const win = await windowManager.create({
        ...(options.id ? { id: options.id } : {}),
        url: options.url,
        ...(options.title ? { title: options.title } : {}),
        ...(options.width !== undefined ? { width: options.width } : {}),
        ...(options.height !== undefined ? { height: options.height } : {}),
        dataStore: profile,
        untrustedContent: true,
        headless: options.headless ?? true,
      })

      let set = trackedByProfile.get(profile)

      if (!set) {
        set = new Set()
        trackedByProfile.set(profile, set)
      }

      set.add(win)

      const untrack = () => {
        set?.delete(win)
        if (set && set.size === 0)
          trackedByProfile.delete(profile)
      }

      return {
        get id() { return win.id },
        loadURL: url => win.loadURL(url),
        reload: () => win.reload(),
        show: () => win.show(),
        hide: () => win.hide(),
        focus: () => win.focus(),
        async close() {
          try {
            await win.close()
          }
          finally {
            untrack()
          }
        },
        async destroy() {
          try {
            await win.destroy()
          }
          finally {
            untrack()
          }
        },
        executeJavaScript: <T = unknown>(code: string) => win.executeJavaScript<T>(code),
      }
    },

    async removeDataStore(profile) {
      const valid = assertValidBrowserProfileName(profile)
      const active = trackedByProfile.get(valid)

      if (active && active.size > 0) {
        const list = [...active]
        trackedByProfile.delete(valid)
        for (const win of list)
          await win.destroy().catch(() => {})
      }

      await windowManager.removeDataStore(valid)
    },
  }
}

export interface WebviewFileInput {
  name: string
  bytes: Uint8Array
  mimeType: string
}

export interface CapturedWebviewResponse {
  url: string
  method: string
  status: number
  ok: boolean
  headers: Record<string, string>
  body: string
  truncated: boolean
  timestamp: number
  source: 'fetch' | 'xhr'
}

export interface WebviewResponseFilter {
  /** Substring or RegExp matched against the response URL. */
  url?: string | RegExp
  /** Case-insensitive HTTP method (e.g. `'POST'`). */
  method?: string
  /** Single status code or allowed status codes. */
  status?: number | readonly number[]
}

export interface WebviewWaitOptions {
  timeoutMs?: number
  pollMs?: number
  signal?: AbortSignal
  /** Set `false` to skip automatic challenge checks during this wait. */
  checkChallenge?: boolean
}

export interface WebviewNavigateOptions extends WebviewWaitOptions {
  waitUntil?: 'interactive' | 'complete'
}

export type WebviewAction
  = | { type: 'navigate', url: string, options?: WebviewNavigateOptions }
    | { type: 'waitForSelector', selector: string, visible?: boolean, options?: WebviewWaitOptions }
    | { type: 'waitForUrl', matcher: string | RegExp, options?: WebviewWaitOptions }
    | { type: 'click', selector: string, options?: WebviewWaitOptions }
    | { type: 'fill', selector: string, value: string, options?: WebviewWaitOptions }
    | { type: 'press', key: string, selector?: string, options?: WebviewWaitOptions }
    | { type: 'setFiles', selector: string, files: readonly WebviewFileInput[], options?: WebviewWaitOptions }

export interface WebviewSessionOptions {
  host: WebviewAutomationHost
  /** Isolated persistent profile name (`1..64` chars of `[A-Za-z0-9._-]`). */
  profile: string
  /** Initial `http:` or `https:` URL to load. */
  url: string
  /** Optional explicit window identifier. */
  windowId?: string
  /** Optional origin allowlist (e.g. `['https://x.com']`). Refuses navigation outside it. */
  allowedOrigins?: readonly string[]
  title?: string
  width?: number
  height?: number
  /** Start hidden by default; set `false` when opening interactively for a person. */
  headless?: boolean
  /** Replace the default challenge rules completely. */
  challengeRules?: readonly ChallengeRule[]
  /** Append network-specific challenge or session-loss rules to the defaults. */
  extraChallengeRules?: readonly ChallengeRule[]
  /** Optional persistence store for challenge/session-loss holds. */
  holdStore?: BrowserSessionHoldStore
  /** Automatically `show()` and `focus()` the window when a challenge stops a run (default `true`). */
  handoffOnChallenge?: boolean
  /** Maximum total bytes accepted by {@link WebviewSession.setFileInput} (default 50 MiB). */
  maxFileBytes?: number
  /** Maximum captured responses retained in the ring buffer (default 100). */
  responseCaptureLimit?: number
  /** Maximum body bytes stored per captured response (default 256 KiB). */
  responseMaxBodyBytes?: number
  /** Initial navigation readiness timeout (default 10s). */
  timeoutMs?: number
}

interface SerializedPattern {
  kind: 'substring' | 'regex'
  value: string
  flags?: string
}

interface ChallengeSnapshot {
  url: string
  matchedSelectors: string[]
  bodyText: string
}

function assertHttpUrl(raw: string, allowedOrigins?: readonly string[]): URL {
  let parsed: URL

  try {
    parsed = new URL(raw)
  }
  catch {
    throw new Error(`Invalid webview URL: ${JSON.stringify(raw)}`)
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    throw new Error(`Webview URLs must use http: or https:, got ${JSON.stringify(parsed.protocol)}`)

  if (allowedOrigins && allowedOrigins.length > 0) {
    const normalized = new Set(allowedOrigins.map(origin => new URL(origin).origin))
    if (!normalized.has(parsed.origin))
      throw new Error(`Webview navigation to disallowed origin ${JSON.stringify(parsed.origin)} was blocked`)
  }

  return parsed
}

function serializePattern(pattern: string | RegExp): SerializedPattern {
  return pattern instanceof RegExp
    ? { kind: 'regex', value: pattern.source, flags: pattern.flags.replace(/[gy]/g, '') }
    : { kind: 'substring', value: pattern }
}

function matchesPattern(value: string, pattern: string | RegExp): boolean {
  if (typeof pattern === 'string')
    return value.includes(pattern)

  const re = new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ''))
  return re.test(value)
}

function matchesResponseFilter(res: CapturedWebviewResponse, filter?: WebviewResponseFilter): boolean {
  if (!filter)
    return true
  if (filter.url !== undefined && !matchesPattern(res.url, filter.url))
    return false
  if (filter.method && res.method.toUpperCase() !== filter.method.toUpperCase())
    return false

  if (filter.status !== undefined) {
    const statuses = Array.isArray(filter.status) ? filter.status : [filter.status]
    if (!statuses.includes(res.status))
      return false
  }

  return true
}

function uint8ToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined')
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')

  const chunkSize = 0x2000
  let binary = ''

  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length))
    binary += String.fromCharCode(...slice)
  }

  return btoa(binary)
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted)
    return Promise.reject(signal.reason ?? new Error('Webview operation aborted'))

  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason ?? new Error('Webview operation aborted'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Isolated webview automation session bound to one persistent profile.
 *
 * Provides navigate, wait, DOM actions, file input assignment, network response
 * capture, and challenge detection with automatic hold persistence and human handoff.
 */
export class WebviewSession {
  readonly profile: string
  readonly handle: WebviewWindowHandle

  private readonly allowedOrigins?: readonly string[]
  private readonly challengeRules: readonly ChallengeRule[]
  private readonly holdStore?: BrowserSessionHoldStore
  private readonly handoffOnChallenge: boolean
  private readonly maxFileBytes: number
  private readonly responseCaptureLimit: number
  private readonly responseMaxBodyBytes: number
  private _closed = false

  constructor(handle: WebviewWindowHandle, options: WebviewSessionOptions) {
    this.handle = handle
    this.profile = options.profile
    this.allowedOrigins = options.allowedOrigins
    this.challengeRules = options.challengeRules
      ? [...options.challengeRules, ...(options.extraChallengeRules ?? [])]
      : [...DEFAULT_CHALLENGE_RULES, ...(options.extraChallengeRules ?? [])]
    this.holdStore = options.holdStore
    this.handoffOnChallenge = options.handoffOnChallenge ?? true
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
    this.responseCaptureLimit = options.responseCaptureLimit ?? DEFAULT_CAPTURE_LIMIT
    this.responseMaxBodyBytes = options.responseMaxBodyBytes ?? DEFAULT_CAPTURE_MAX_BODY_BYTES
  }

  get closed(): boolean {
    return this._closed
  }

  private assertOpen(): void {
    if (this._closed)
      throw new Error(`Webview session '${this.profile}' is closed`)
  }

  /** Read any persisted hold on this profile. */
  async getHold(): Promise<BrowserSessionHold | null> {
    if (!this.holdStore)
      return null

    return await this.holdStore.get(this.profile)
  }

  /** Clear a persisted hold after a person has resolved sign-in or verification. */
  async clearHold(): Promise<void> {
    if (this.holdStore)
      await this.holdStore.clear(this.profile)
  }

  /** Reveal and focus the window so a person can interact directly. */
  async handoff(): Promise<void> {
    this.assertOpen()
    await this.handle.show()
    await this.handle.focus()
  }

  /** Return the current `location.href` of the child window. */
  async currentUrl(): Promise<string> {
    this.assertOpen()
    return await this.handle.executeJavaScript<string>(`(() => String(location.href || ''))()`)
  }

  /**
   * Inspect the current page (and any captured responses) against the active challenge rules.
   * Never mutates page state or attempts to bypass anything.
   */
  async detectChallenge(extraRules?: readonly ChallengeRule[]): Promise<BrowserSessionHold | null> {
    this.assertOpen()
    const rules = extraRules?.length ? [...this.challengeRules, ...extraRules] : this.challengeRules
    if (rules.length === 0)
      return null

    const allSelectors = [...new Set(rules.flatMap(rule => rule.selectors ?? []))]
    const snapshot = await this.handle.executeJavaScript<ChallengeSnapshot>(`(() => {
      const selectors = ${JSON.stringify(allSelectors)};
      const matchedSelectors = [];
      for (const sel of selectors) {
        try {
          if (document.querySelector(sel)) matchedSelectors.push(sel);
        } catch {}
      }
      const rawText = (document.body && (document.body.innerText || document.body.textContent)) || '';
      return {
        url: String(location.href || ''),
        matchedSelectors,
        bodyText: rawText.slice(0, ${DEFAULT_CHALLENGE_TEXT_LIMIT}),
      };
    })()`)

    const matchedSelectorSet = new Set(snapshot?.matchedSelectors ?? [])
    const url = snapshot?.url ?? ''
    const bodyText = snapshot?.bodyText ?? ''

    let captured: CapturedWebviewResponse[] | undefined

    for (const rule of rules) {
      let matched = false

      if (rule.selectors?.some(sel => matchedSelectorSet.has(sel)))
        matched = true

      if (!matched && rule.urlPatterns?.length && !rule.responseStatuses?.length) {
        if (rule.urlPatterns.some(pattern => matchesPattern(url, pattern)))
          matched = true
      }

      if (!matched && rule.textPatterns?.length) {
        if (rule.textPatterns.some(pattern => matchesPattern(bodyText, pattern)))
          matched = true
      }

      if (!matched && rule.responseStatuses?.length) {
        captured ??= await this.readCapturedResponsesRaw()
        const statusSet = new Set(rule.responseStatuses)

        if (captured.some(entry =>
          statusSet.has(entry.status)
          && (!rule.urlPatterns?.length || rule.urlPatterns.some(pattern => matchesPattern(entry.url, pattern))),
        )) {
          matched = true
        }
      }

      if (matched) {
        return {
          reason: rule.reason,
          detectedAt: new Date().toISOString(),
          url,
          ruleId: rule.id,
          detail: rule.detail,
        }
      }
    }

    return null
  }

  /**
   * Refuse to continue if this profile has a persisted hold or currently shows a challenge.
   * On live detection: persists the hold, reveals the window for human handoff, and throws
   * {@link BrowserSessionChallengeError}.
   */
  async assertNoChallenge(extraRules?: readonly ChallengeRule[]): Promise<void> {
    this.assertOpen()
    const existingHold = await this.getHold()
    if (existingHold)
      throw new BrowserSessionChallengeError(this.profile, existingHold, false)

    const detected = await this.detectChallenge(extraRules)
    if (!detected)
      return

    if (this.holdStore)
      await this.holdStore.set(this.profile, detected)

    let handedOff = false

    if (this.handoffOnChallenge) {
      await this.handoff()
      handedOff = true
    }

    throw new BrowserSessionChallengeError(this.profile, detected, handedOff)
  }

  private async assertNotHeld(): Promise<void> {
    this.assertOpen()
    const existingHold = await this.getHold()
    if (existingHold)
      throw new BrowserSessionChallengeError(this.profile, existingHold, false)
  }

  /** Navigate the isolated window to `url`, wait for readiness, and check for challenges. */
  async navigate(url: string, options: WebviewNavigateOptions = {}): Promise<void> {
    await this.assertNotHeld()
    const parsed = assertHttpUrl(url, this.allowedOrigins)
    await this.handle.loadURL(parsed.href)

    const waitUntil = options.waitUntil ?? 'complete'
    await this.waitFor(async () => {
      const state = await this.handle.executeJavaScript<string>(`(() => document.readyState || '')()`)
      if (waitUntil === 'interactive')
        return state === 'interactive' || state === 'complete' ? state : false

      return state === 'complete' ? state : false
    }, { ...options, checkChallenge: false })

    if (options.checkChallenge !== false)
      await this.assertNoChallenge()
  }

  /** Poll `predicate` until it returns a truthy value, aborting immediately on a challenge. */
  async waitFor<T>(
    predicate: () => Promise<T | false | null | undefined> | T | false | null | undefined,
    options: WebviewWaitOptions = {},
  ): Promise<T> {
    this.assertOpen()
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const pollMs = Math.max(10, options.pollMs ?? DEFAULT_POLL_MS)
    const deadline = Date.now() + timeoutMs

    while (true) {
      if (options.signal?.aborted)
        throw options.signal.reason ?? new Error('Webview wait aborted')

      if (options.checkChallenge !== false)
        await this.assertNoChallenge()

      const result = await predicate()
      if (result)
        return result

      const remaining = deadline - Date.now()
      if (remaining <= 0)
        throw new Error(`Timed out after ${timeoutMs}ms waiting in webview session '${this.profile}'`)

      await sleep(Math.min(pollMs, remaining), options.signal)
    }
  }

  /** Wait until `selector` matches a node in the document (and is visible when requested). */
  async waitForSelector(
    selector: string,
    options: WebviewWaitOptions & { visible?: boolean } = {},
  ): Promise<void> {
    const requireVisible = options.visible ?? true
    await this.waitFor(async () => {
      return await this.handle.executeJavaScript<boolean>(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false;
        if (!${JSON.stringify(requireVisible)}) return true;
        const style = getComputedStyle(el);
        if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0) return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      })()`)
    }, options)
  }

  /** Wait until `location.href` matches `matcher`. */
  async waitForUrl(matcher: string | RegExp, options: WebviewWaitOptions = {}): Promise<string> {
    return await this.waitFor(async () => {
      const url = await this.currentUrl()
      return matchesPattern(url, matcher) ? url : false
    }, options)
  }

  /** Click an enabled, visible element matching `selector`. */
  async click(selector: string, options: WebviewWaitOptions = {}): Promise<void> {
    await this.waitForSelector(selector, { ...options, visible: true })
    const outcome = await this.handle.executeJavaScript<{ ok: boolean, reason?: string }>(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return { ok: false, reason: 'Element not found' };
      if (el.matches && el.matches(':disabled')) return { ok: false, reason: 'Element is disabled' };
      if (typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      if (typeof el.focus === 'function') el.focus();
      el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, composed: true }));
      el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, composed: true }));
      if (typeof el.click === 'function') el.click();
      else el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true }));
      return { ok: true };
    })()`)
    if (!outcome?.ok)
      throw new Error(`Webview click failed for ${JSON.stringify(selector)}: ${outcome?.reason ?? 'unknown error'}`)
  }

  /** Fill an `<input>`, `<textarea>`, or `contenteditable` element and dispatch `input` + `change`. */
  async fill(selector: string, value: string, options: WebviewWaitOptions = {}): Promise<void> {
    await this.waitForSelector(selector, { ...options, visible: true })
    const outcome = await this.handle.executeJavaScript<{ ok: boolean, reason?: string }>(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return { ok: false, reason: 'Element not found' };
      if (el.matches && el.matches(':disabled')) return { ok: false, reason: 'Element is disabled' };
      if (typeof el.focus === 'function') el.focus();
      const next = ${JSON.stringify(value)};
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
        const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(el, next);
        else el.value = next;
        el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
        return { ok: true };
      }
      if (el.isContentEditable) {
        el.textContent = next;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: next, inputType: 'insertText' }));
        el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
        return { ok: true };
      }
      return { ok: false, reason: 'Element is not an input, textarea, or contenteditable target' };
    })()`)
    if (!outcome?.ok)
      throw new Error(`Webview fill failed for ${JSON.stringify(selector)}: ${outcome?.reason ?? 'unknown error'}`)
  }

  /** Dispatch a keydown + keyup pair on `selector` or the active element. */
  async pressKey(key: string, options: WebviewWaitOptions & { selector?: string } = {}): Promise<void> {
    if (options.selector)
      await this.waitForSelector(options.selector, { ...options, visible: true })
    else
      await this.assertNoChallenge()

    const outcome = await this.handle.executeJavaScript<{ ok: boolean, reason?: string }>(`(() => {
      const target = ${options.selector ? `document.querySelector(${JSON.stringify(options.selector)})` : 'document.activeElement || document.body'};
      if (!target) return { ok: false, reason: 'Key target not found' };
      if (typeof target.focus === 'function') target.focus();
      const key = ${JSON.stringify(key)};
      target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, composed: true }));
      target.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true, cancelable: true, composed: true }));
      return { ok: true };
    })()`)
    if (!outcome?.ok)
      throw new Error(`Webview pressKey(${JSON.stringify(key)}) failed: ${outcome?.reason ?? 'unknown error'}`)
  }

  /**
   * Populate an `<input type="file">` with caller-supplied file bytes via `DataTransfer`
   * and dispatch `input` + `change` events.
   */
  async setFileInput(
    selector: string,
    files: readonly WebviewFileInput[],
    options: WebviewWaitOptions = {},
  ): Promise<void> {
    if (!files.length)
      throw new Error('setFileInput requires at least one file')

    let totalBytes = 0

    for (const file of files) {
      if (!file.name.trim())
        throw new Error('setFileInput file name must be non-empty')
      if (!file.mimeType.trim())
        throw new Error(`setFileInput mimeType for "${file.name}" must be non-empty`)

      totalBytes += file.bytes.byteLength
    }

    if (totalBytes > this.maxFileBytes)
      throw new Error(`setFileInput total payload (${totalBytes} bytes) exceeds maxFileBytes (${this.maxFileBytes})`)

    await this.waitForSelector(selector, { ...options, visible: false })

    const encoded = files.map(file => ({
      name: file.name,
      mimeType: file.mimeType,
      base64: uint8ToBase64(file.bytes),
    }))

    const outcome = await this.handle.executeJavaScript<{ ok: boolean, reason?: string, count?: number }>(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!(el instanceof HTMLInputElement) || el.type !== 'file')
        return { ok: false, reason: 'Target is not an <input type="file">' };
      const items = ${JSON.stringify(encoded)};
      if (items.length > 1 && !el.multiple)
        return { ok: false, reason: 'File input does not accept multiple files' };
      const dt = new DataTransfer();
      for (const item of items) {
        const binary = atob(item.base64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        dt.items.add(new File([bytes], item.name, { type: item.mimeType }));
      }
      el.files = dt.files;
      el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      return { ok: true, count: el.files ? el.files.length : 0 };
    })()`)

    if (!outcome?.ok)
      throw new Error(`Webview setFileInput failed for ${JSON.stringify(selector)}: ${outcome?.reason ?? 'unknown error'}`)
  }

  /** Execute one structured {@link WebviewAction}. */
  async act(action: WebviewAction): Promise<void> {
    switch (action.type) {
      case 'navigate':
        await this.navigate(action.url, action.options)
        return
      case 'waitForSelector':
        await this.waitForSelector(action.selector, { ...action.options, visible: action.visible })
        return
      case 'waitForUrl':
        await this.waitForUrl(action.matcher, action.options)
        return
      case 'click':
        await this.click(action.selector, action.options)
        return
      case 'fill':
        await this.fill(action.selector, action.value, action.options)
        return
      case 'press':
        await this.pressKey(action.key, { ...action.options, selector: action.selector })
        return
      case 'setFiles':
        await this.setFileInput(action.selector, action.files, action.options)
        return
    }
  }

  /** Execute a sequence of structured actions in order. */
  async run(actions: readonly WebviewAction[]): Promise<void> {
    for (const action of actions)
      await this.act(action)
  }

  /**
   * Observe matching `fetch` and `XMLHttpRequest` responses in the child page.
   * Non-invasive: leaves page requests/responses untouched and strips sensitive headers.
   */
  async startResponseCapture(filter?: WebviewResponseFilter): Promise<void> {
    await this.assertNotHeld()
    const serialized = {
      url: filter?.url !== undefined ? serializePattern(filter.url) : null,
      method: filter?.method ? filter.method.toUpperCase() : null,
      statuses: filter?.status !== undefined
        ? (Array.isArray(filter.status) ? [...filter.status] : [filter.status])
        : null,
      maxEntries: this.responseCaptureLimit,
      maxBodyBytes: this.responseMaxBodyBytes,
      sensitiveHeaders: [...SENSITIVE_HEADER_NAMES],
    }

    await this.handle.executeJavaScript<void>(`(() => {
      const cfg = ${JSON.stringify(serialized)};
      const sensitive = new Set(cfg.sensitiveHeaders);
      const key = '__stacksWebviewCapture';
      const matches = (url, method, status) => {
        if (cfg.url) {
          if (cfg.url.kind === 'substring' && !url.includes(cfg.url.value)) return false;
          if (cfg.url.kind === 'regex' && !new RegExp(cfg.url.value, cfg.url.flags || '').test(url)) return false;
        }
        if (cfg.method && String(method || 'GET').toUpperCase() !== cfg.method) return false;
        if (cfg.statuses && !cfg.statuses.includes(status)) return false;
        return true;
      };
      const existing = window[key];
      if (existing && typeof existing.stop === 'function') existing.stop();

      const entries = [];
      const push = (entry) => {
        entries.push(entry);
        while (entries.length > cfg.maxEntries) entries.shift();
      };
      const clip = (raw) => {
        const text = typeof raw === 'string' ? raw : '';
        if (text.length <= cfg.maxBodyBytes) return { body: text, truncated: false };
        return { body: text.slice(0, cfg.maxBodyBytes), truncated: true };
      };

      const origFetch = window.fetch ? window.fetch.bind(window) : null;
      const origOpen = XMLHttpRequest.prototype.open;
      const origSend = XMLHttpRequest.prototype.send;

      if (origFetch) {
        window.fetch = function(input, init) {
          const reqUrl = typeof input === 'string'
            ? new URL(input, location.href).href
            : (input && typeof input === 'object' && 'url' in input ? String(input.url) : String(input));
          const reqMethod = (init && init.method)
            || (input && typeof input === 'object' && 'method' in input && input.method)
            || 'GET';
          return origFetch(input, init).then((res) => {
            try {
              const resUrl = res.url || reqUrl;
              const method = String(reqMethod).toUpperCase();
              if (matches(resUrl, method, res.status)) {
                const headers = {};
                res.headers.forEach((value, name) => {
                  const lower = name.toLowerCase();
                  if (!sensitive.has(lower)) headers[lower] = value;
                });
                const cloned = res.clone();
                cloned.text().catch(() => '').then((text) => {
                  const clipped = clip(text);
                  push({
                    url: resUrl,
                    method,
                    status: res.status,
                    ok: res.ok,
                    headers,
                    body: clipped.body,
                    truncated: clipped.truncated,
                    timestamp: Date.now(),
                    source: 'fetch',
                  });
                });
              }
            } catch {}
            return res;
          });
        };
      }

      XMLHttpRequest.prototype.open = function(method, url) {
        this.__stacksCaptureMethod = String(method || 'GET').toUpperCase();
        try {
          this.__stacksCaptureUrl = new URL(String(url), location.href).href;
        } catch {
          this.__stacksCaptureUrl = String(url || '');
        }
        return origOpen.apply(this, arguments);
      };
      XMLHttpRequest.prototype.send = function() {
        const xhr = this;
        const onLoadEnd = () => {
          xhr.removeEventListener('loadend', onLoadEnd);
          try {
            const resUrl = xhr.responseURL || xhr.__stacksCaptureUrl || '';
            const method = xhr.__stacksCaptureMethod || 'GET';
            if (!matches(resUrl, method, xhr.status)) return;
            const headers = {};
            const rawHeaders = xhr.getAllResponseHeaders() || '';
            for (const line of rawHeaders.split(/\\r?\\n/)) {
              const sep = line.indexOf(':');
              if (sep <= 0) continue;
              const lower = line.slice(0, sep).trim().toLowerCase();
              if (lower && !sensitive.has(lower)) headers[lower] = line.slice(sep + 1).trim();
            }
            const rawBody = typeof xhr.responseText === 'string' ? xhr.responseText : '';
            const clipped = clip(rawBody);
            push({
              url: resUrl,
              method,
              status: xhr.status,
              ok: xhr.status >= 200 && xhr.status < 300,
              headers,
              body: clipped.body,
              truncated: clipped.truncated,
              timestamp: Date.now(),
              source: 'xhr',
            });
          } catch {}
        };
        xhr.addEventListener('loadend', onLoadEnd);
        return origSend.apply(this, arguments);
      };

      window[key] = {
        entries,
        stop() {
          if (origFetch) window.fetch = origFetch;
          XMLHttpRequest.prototype.open = origOpen;
          XMLHttpRequest.prototype.send = origSend;
          delete window[key];
        },
      };
    })()`)
  }

  private async readCapturedResponsesRaw(clear = false): Promise<CapturedWebviewResponse[]> {
    const entries = await this.handle.executeJavaScript<CapturedWebviewResponse[]>(`(() => {
      const state = window.__stacksWebviewCapture;
      if (!state || !Array.isArray(state.entries)) return [];
      const copy = state.entries.slice();
      if (${JSON.stringify(clear)}) state.entries.length = 0;
      return copy;
    })()`)
    return Array.isArray(entries) ? entries : []
  }

  /** Read captured network responses (optionally draining the buffer and/or filtering). */
  async readCapturedResponses(
    options: { clear?: boolean, filter?: WebviewResponseFilter } = {},
  ): Promise<CapturedWebviewResponse[]> {
    this.assertOpen()
    const all = await this.readCapturedResponsesRaw(options.clear ?? false)
    return options.filter ? all.filter(entry => matchesResponseFilter(entry, options.filter)) : all
  }

  /** Wait until a captured response matches `filter`. */
  async waitForResponse(
    filter: WebviewResponseFilter,
    options: WebviewWaitOptions = {},
  ): Promise<CapturedWebviewResponse> {
    return await this.waitFor(async () => {
      const entries = await this.readCapturedResponses({ filter })
      return entries.length > 0 ? entries[entries.length - 1] : false
    }, options)
  }

  /** Restore original `fetch` and `XMLHttpRequest` in the child page. */
  async stopResponseCapture(): Promise<void> {
    this.assertOpen()
    await this.handle.executeJavaScript<void>(`(() => {
      const state = window.__stacksWebviewCapture;
      if (state && typeof state.stop === 'function') state.stop();
    })()`)
  }

  /** Run a JavaScript expression in the isolated child window (refuses if held or closed). */
  async evaluate<T = unknown>(code: string): Promise<T> {
    await this.assertNotHeld()
    return await this.handle.executeJavaScript<T>(code)
  }

  /** Close the window (leaving its persistent profile intact). */
  async close(): Promise<void> {
    if (this._closed)
      return

    this._closed = true
    await this.handle.close()
  }

  /** Force-destroy the window (use before {@link removeWebviewProfile}). */
  async destroy(): Promise<void> {
    if (this._closed)
      return

    this._closed = true
    if (this.handle.destroy)
      await this.handle.destroy()
    else
      await this.handle.close()
  }
}

/**
 * Open an isolated, bridge-free webview automation session bound to `options.profile`.
 *
 * Refuses immediately if a hold is already persisted in `options.holdStore` (when `headless`
 * is true), validates profile name and URL, loads the initial URL, and runs challenge detection.
 */
export async function openWebviewSession(options: WebviewSessionOptions): Promise<WebviewSession> {
  const profile = assertValidBrowserProfileName(options.profile)
  const parsedUrl = assertHttpUrl(options.url, options.allowedOrigins)
  const headless = options.headless ?? true

  if (headless && options.holdStore) {
    const existingHold = await options.holdStore.get(profile)
    if (existingHold)
      throw new BrowserSessionChallengeError(profile, existingHold, false)
  }

  const handle = await options.host.openWindow({
    id: options.windowId,
    url: parsedUrl.href,
    profile,
    title: options.title,
    width: options.width,
    height: options.height,
    headless,
    untrustedContent: true,
  })

  const session = new WebviewSession(handle, { ...options, profile })

  try {
    await session.waitFor(async () => {
      const state = await handle.executeJavaScript<string>(`(() => document.readyState || '')()`)
      return state === 'complete' || state === 'interactive' ? state : false
    }, { timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS, checkChallenge: false })

    if (headless)
      await session.assertNoChallenge()
  }
  catch (error) {
    if (!(error instanceof BrowserSessionChallengeError))
      await session.destroy().catch(() => {})
    throw error
  }

  return session
}

/**
 * Permanently remove a named profile's storage and clear any persisted hold for it.
 *
 * When `host` was created via {@link createCraftWebviewHost}, all tracked windows for
 * `profile` are destroyed automatically before `removeDataStore` runs.
 */
export async function removeWebviewProfile(
  host: WebviewAutomationHost,
  profile: string,
  holdStore?: BrowserSessionHoldStore,
): Promise<void> {
  const valid = assertValidBrowserProfileName(profile)
  if (host.removeDataStore)
    await host.removeDataStore(valid)
  if (holdStore)
    await holdStore.clear(valid)
}

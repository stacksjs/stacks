#!/usr/bin/env bun
/**
 * Dependency-free headless browser driver for the /stacks-browse QA skill.
 *
 * No Playwright, no Puppeteer, no npm packages. It launches a Chromium-family
 * browser already on the machine and drives it over the Chrome DevTools
 * Protocol using only Bun's native `Bun.spawn`, `fetch`, and `WebSocket`.
 *
 * Commands:
 *   bun browse.ts navigate   <url>
 *   bun browse.ts screenshot <url> [--viewport WxH] [--full | --element SEL | --scroll-y N] [--scale N] [--out PATH]
 *   bun browse.ts responsive <url> [--out-dir DIR]
 *   bun browse.ts monitor    <url> [--ms 5000]
 *   bun browse.ts snapshot   <url>
 *   bun browse.ts scenario   <url> --step '{"action":"click","selector":"button"}'
 *   bun browse.ts crawl      <url> [--viewport 1280x900] [--max 500] [--path /extra] [--progress]
 *
 * Browser discovery order: $BROWSE_BROWSER → PATH (chromium, google-chrome, …)
 * → common macOS app bundles → a Playwright-cached chromium as last resort.
 */

import { spawn } from 'bun'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromeHasUpdater, findChrome, prepareMacChrome } from './chrome'

// ── Browser discovery ──────────────────────────────────────────────────────

function which(bin: string): string | null {
  try {
    const r = Bun.spawnSync(['which', bin])
    const out = r.stdout.toString().trim()
    return out && existsSync(out) ? out : null
  }
  catch {
    return null
  }
}

/** Ordered list of candidate browser binaries — validated lazily at launch. */
function collectCandidates(): string[] {
  const out: string[] = []
  const add = (p: string | null) => { if (p && existsSync(p) && !out.includes(p)) out.push(p) }

  if (process.env.BROWSE_BROWSER)
    add(process.env.BROWSE_BROWSER)

  // Some distribution Chromium launchers answer --version but cannot open a
  // DevTools target. Prefer an installed Chrome before spending their bounds.
  for (const bin of ['google-chrome-stable', 'google-chrome', 'chromium', 'chromium-browser', 'brave-browser', 'microsoft-edge', 'chrome'])
    add(which(bin))
  add(findChrome())

  for (const p of [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
  ]) add(p)

  // Last resort: a Chromium that Playwright may have cached. We only borrow the
  // binary — we never import or require Playwright itself.
  const cacheRoot = join(process.env.HOME || '', 'Library/Caches/ms-playwright')

  if (existsSync(cacheRoot)) {
    try {
      const hit = Bun.spawnSync(['find', cacheRoot, '-maxdepth', '3', '-name', 'chrome-headless-shell', '-o', '-maxdepth', '3', '-name', 'Chromium'])
      for (const p of hit.stdout.toString().trim().split('\n').filter(Boolean)) add(p)
    }
    catch { /* ignore */ }
  }

  if (!out.length)
    throw new Error('No Chromium-family browser found. Install one (e.g. `brew install --cask chromium`) or set BROWSE_BROWSER=/path/to/chrome.')

  return out
}

/** A candidate is usable only if it actually runs — `--version` weeds out dead
 *  wrappers (e.g. a Homebrew shim pointing at an uninstalled .app). */
function runs(bin: string): boolean {
  try {
    const r = Bun.spawnSync([bin, '--version'], { stdout: 'pipe', stderr: 'pipe' })
    return r.exitCode === 0 && r.stdout.toString().trim().length > 0
  }
  catch {
    return false
  }
}

// ── Minimal CDP client over Bun's native WebSocket ──────────────────────────

interface CdpEvent { method: string, params: any }

class Cdp {
  private ws: WebSocket
  private id = 0
  // `_v` / `_e` are parameter names in a type position, never bound to anything.
  private pending = new Map<number, { resolve: (_v: any) => void, reject: (_e: any) => void }>()
  private listeners: ((_e: CdpEvent) => void)[] = []
  private inbound: Array<{ kind: 'message', raw: string } | { kind: 'reject', reason: string }> = []
  private drainHandle: ReturnType<typeof setImmediate> | undefined

  private constructor(ws: WebSocket) {
    this.ws = ws
    const rejectPending = (message: string): void => {
      const error = new Error(message)
      for (const pending of this.pending.values())
        pending.reject(error)
      this.pending.clear()
    }
    const drain = (): void => {
      this.drainHandle = undefined

      while (this.inbound.length > 0) {
        const next = this.inbound.shift()!

        if (next.kind === 'reject') {
          rejectPending(next.reason)
          continue
        }

        const msg = JSON.parse(next.raw)

        if (msg.id != null && this.pending.has(msg.id)) {
          const { resolve, reject } = this.pending.get(msg.id)!
          this.pending.delete(msg.id)
          msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result)
        }
        else if (msg.method) {
          for (const l of this.listeners) l({ method: msg.method, params: msg.params })
        }
      }
    }
    // Defer inbound delivery to a macrotask so Bun's native WebSocket
    // handle_data_loop commits its receive cursor before promise continuations
    // or listeners run (oven-sh/bun#48524, stacksjs/stacks#3344).
    const enqueue = (item: { kind: 'message', raw: string } | { kind: 'reject', reason: string }): void => {
      this.inbound.push(item)
      if (this.drainHandle === undefined)
        this.drainHandle = setImmediate(drain)
    }
    ws.addEventListener('message', (ev: any) => enqueue({ kind: 'message', raw: String(ev.data) }))
    ws.addEventListener('close', () => enqueue({ kind: 'reject', reason: 'CDP connection closed' }))
    ws.addEventListener('error', () => enqueue({ kind: 'reject', reason: 'CDP connection failed' }))
  }

  static connect(wsUrl: string, timeoutMs = 10_000): Promise<Cdp> {
    return new Promise((resolve, reject) => {
      // Uncompressed: loopback gains nothing from permessage-deflate.
      const ws = new WebSocket(wsUrl, { perMessageDeflate: false })
      const t = setTimeout(() => reject(new Error('CDP connect timeout')), timeoutMs)
      ws.addEventListener('open', () => { clearTimeout(t); resolve(new Cdp(ws)) })
      ws.addEventListener('error', e => { clearTimeout(t); reject(e) })
    })
  }

  send(method: string, params: Record<string, any> = {}): Promise<any> {
    if (this.ws.readyState !== WebSocket.OPEN)
      return Promise.reject(new Error('CDP connection is not open'))

    const id = ++this.id
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  on(fn: (e: CdpEvent) => void): () => void {
    this.listeners.push(fn)
    return () => {
      const index = this.listeners.indexOf(fn)
      if (index !== -1)
        this.listeners.splice(index, 1)
    }
  }

  waitFor(method: string, predicate: (p: any) => boolean = () => true, timeoutMs = 15_000): Promise<any> {
    return new Promise((resolve, reject) => {
      let unsubscribe = () => {}
      const t = setTimeout(() => {
        unsubscribe()
        reject(new Error(`Timed out waiting for ${method}`))
      }, timeoutMs)
      unsubscribe = this.on(e => {
        if (e.method === method && predicate(e.params)) {
          clearTimeout(t)
          unsubscribe()
          resolve(e.params)
        }
      })
    })
  }

  close(): void {
    if (this.drainHandle !== undefined) {
      clearImmediate(this.drainHandle)
      this.drainHandle = undefined
    }

    this.inbound.length = 0
    try { this.ws.close() }
    catch { /* ignore */ }
  }
}

// ── Browser lifecycle ───────────────────────────────────────────────────────

interface Session { proc: ReturnType<typeof spawn>, port: number, userDataDir: string, browser: string }

export async function waitForBrowserPort(proc: { exitCode: number | null }, portFile: string, timeoutMs: number): Promise<number | null> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 30_000)
    throw new TypeError('Browser startup timeout must be an integer between 1 and 30000.')

  const deadline = performance.now() + timeoutMs

  while (performance.now() < deadline && proc.exitCode === null) {
    try {
      const line = readFileSync(portFile, 'utf8').split('\n')[0]?.trim()
      const port = Number(line)

      if (Number.isInteger(port) && port > 0 && port <= 65535) {
        if (performance.now() >= deadline || proc.exitCode !== null) return null

        return port
      }
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }

    const remaining = deadline - performance.now()
    if (remaining > 0) await Bun.sleep(Math.min(50, remaining))
  }

  return null
}

async function tryLaunch(browser: string): Promise<Session | null> {
  const executable = chromeHasUpdater(browser) ? prepareMacChrome({ source: browser }).executable : browser
  const userDataDir = join(tmpdir(), `stacks-browse-${process.pid}-${Math.floor(Number(process.hrtime.bigint() % 1000000n))}`)
  mkdirSync(userDataDir, { recursive: true })

  const isHeadlessShell = /chrome-headless-shell|headless_shell/.test(executable)
  const proc = spawn([
    executable,
    ...(isHeadlessShell ? [] : ['--headless=new']),
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-sync',
    '--metrics-recording-only',
    '--disable-breakpad',
    '--disable-crash-reporter',
    '--no-service-autorun',
    '--disable-gpu-shader-disk-cache',
    '--password-store=basic',
    ...(process.platform === 'darwin' ? ['--use-mock-keychain'] : []),
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--hide-scrollbars',
    '--mute-audio',
    '--force-color-profile=srgb',
    'about:blank',
  ], { stdout: 'ignore', stderr: 'ignore' })

  // Chromium writes the chosen port to <user-data-dir>/DevToolsActivePort.
  const portFile = join(userDataDir, 'DevToolsActivePort')
  let port: number | null = null

  try {
    port = await waitForBrowserPort(proc, portFile, 15_000)
    if (port !== null) return { proc, port, userDataDir, browser: executable }
  }
  finally {
    if (port === null) {
      try { proc.kill() }
      catch { /* ignore */ }
      try { rmSync(userDataDir, { recursive: true, force: true }) }
      catch { /* a failed launch must not mask the next browser candidate */ }
    }
  }

  return null
}

async function launch(): Promise<Session> {
  const tried: string[] = []

  for (const browser of collectCandidates()) {
    if (!runs(browser)) { tried.push(`${browser} (won't run)`); continue }
    const s = await tryLaunch(browser)
    if (s)
      return s

    tried.push(`${browser} (no DevTools port)`)
  }

  throw new Error(`Could not launch any browser. Tried:\n  ${tried.join('\n  ')}\nSet BROWSE_BROWSER=/path/to/chrome to override.`)
}

async function openPage(port: number): Promise<Cdp> {
  // Reuse the current page when it exists. A renderer can terminate its target
  // after a long crawl even while Chromium itself remains healthy, so create a
  // replacement target through CDP's HTTP endpoint when the list is empty.
  for (let i = 0; i < 50; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as any[]
      const page = list.find(t => t.type === 'page')
      if (page?.webSocketDebuggerUrl)
        return Cdp.connect(page.webSocketDebuggerUrl)

      const created = await (await fetch(
        `http://127.0.0.1:${port}/json/new?${encodeURIComponent('about:blank')}`,
        { method: 'PUT' },
      )).json() as any
      if (created?.webSocketDebuggerUrl)
        return Cdp.connect(created.webSocketDebuggerUrl)
    }
    catch { /* not ready yet */ }
    await Bun.sleep(50)
  }

  throw new Error('Could not find a page target to attach to.')
}

interface BrowserPage {
  cdp: Cdp
  targetId: string
}

async function createPage(port: number): Promise<BrowserPage> {
  const created = await (await fetch(
    `http://127.0.0.1:${port}/json/new?${encodeURIComponent('about:blank')}`,
    { method: 'PUT' },
  )).json() as any
  if (!created?.id || !created?.webSocketDebuggerUrl)
    throw new Error('Could not create an isolated page target.')

  return {
    cdp: await Cdp.connect(created.webSocketDebuggerUrl),
    targetId: created.id,
  }
}

async function closePage(port: number, page: BrowserPage): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/close/${encodeURIComponent(page.targetId)}`)

    if (!response.ok) {
      page.cdp.close()
      return false
    }
  }
  catch {
    page.cdp.close()
    return false
  }

  page.cdp.close()

  // Chromium acknowledges target closure before every renderer/helper has
  // actually left the target list. Creating the next target immediately can
  // accumulate closing renderers across a large crawl, eventually dropping
  // Network and Runtime events. Wait for the target to disappear so each route
  // starts with the isolation the command promises.
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as any[]
      if (!targets.some(target => target.id === page.targetId))
        return true
    }
    catch {
      return false
    }

    await Bun.sleep(25)
  }

  return false
}

function kill(s: Session): void {
  try { s.proc.kill() }
  catch { /* ignore */ }
  // Chromium profiles contain caches, service-worker databases, and copied
  // extensions. A full crawl can leave tens of megabytes behind, so every
  // command must reclaim the uniquely owned temporary directory even when a
  // scenario assertion or navigation throws.
  try { rmSync(s.userDataDir, { recursive: true, force: true }) }
  catch { /* process shutdown remains the primary cleanup guarantee */ }
}

// ── Page helpers ────────────────────────────────────────────────────────────

interface PageState {
  consoleErrors: string[]
  console: string[]
  dispose: () => void
  responses: { url: string, status: number, ms: number, type: string }[]
  mainStatus: number | null
}

async function gotoAndInstrument(cdp: Cdp, url: string, opts: { viewport?: { w: number, h: number }, scale?: number, timeoutMs?: number, cookies?: string[], settleMs?: number, scheme?: string, reducedMotion?: boolean } = {}): Promise<PageState> {
  let unsubscribe = () => {}
  const state: PageState = {
    consoleErrors: [],
    console: [],
    dispose: () => unsubscribe(),
    responses: [],
    mainStatus: null,
  }
  const startById = new Map<string, number>()

  await cdp.send('Page.enable')
  await cdp.send('Runtime.enable')
  await cdp.send('Log.enable')
  await cdp.send('Network.enable')

  // Pre-seed cookies (e.g. maintenance/coming-soon bypass tokens) so gated
  // pages can be QA'd headlessly. Each entry is a `name=value` pair scoped
  // to the target origin.
  if (opts.cookies?.length) {
    const origin = new URL(url)

    for (const entry of opts.cookies) {
      const eq = entry.indexOf('=')
      if (eq === -1) continue

      await cdp.send('Network.setCookie', {
        name: entry.slice(0, eq).trim(),
        value: entry.slice(eq + 1).trim(),
        domain: origin.hostname,
        path: '/',
      })
    }
  }

  if (opts.viewport) {
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: opts.viewport.w,
      height: opts.viewport.h,
      deviceScaleFactor: opts.scale ?? 1,
      mobile: opts.viewport.w < 600,
    })
  }

  // Emulate light/dark so prefers-color-scheme pages can be QA'd in both
  // schemes without flipping the host OS setting. `reducedMotion` rides the
  // same call (a second `setEmulatedMedia` would replace this one's features
  // rather than add to them) - it's set for `--full`/`--element` captures,
  // which paint beyond the current viewport via `captureBeyondViewport`.
  // That API paints pixels beyond the viewport WITHOUT moving `scrollY`, so
  // a scroll-driven CSS reveal (`animation-timeline: view()`) never
  // resolves past its initial (typically invisible) keyframe for anything
  // that was never really scrolled past - a `--full` capture would silently
  // screenshot every such section as blank. `prefers-reduced-motion: reduce`
  // sidesteps that instead of fighting it with a scroll trick that would
  // itself misplace `position: sticky`/`fixed` elements: this project's own
  // marketing CSS already turns every scroll/entrance animation off and
  // leaves elements at their plain (opaque) resting state under reduced
  // motion (`@media (prefers-reduced-motion: reduce)`), which is exactly
  // the already-shipped, already-tested fallback a real accessibility user
  // gets - reusing it here means nothing new to prove correct.
  const features: { name: string, value: string }[] = []
  if (opts.scheme === 'light' || opts.scheme === 'dark')
    features.push({ name: 'prefers-color-scheme', value: opts.scheme })
  if (opts.reducedMotion)
    features.push({ name: 'prefers-reduced-motion', value: 'reduce' })
  if (features.length)
    await cdp.send('Emulation.setEmulatedMedia', { features })

  unsubscribe = cdp.on((e) => {
    if (e.method === 'Runtime.consoleAPICalled') {
      const text = (e.params.args || []).map((a: any) => a.value ?? a.description ?? a.type).join(' ')
      state.console.push(`[${e.params.type}] ${text}`)
      if (e.params.type === 'error') state.consoleErrors.push(text)
    }
    else if (e.method === 'Runtime.exceptionThrown') {
      const d = e.params.exceptionDetails
      state.consoleErrors.push(d?.exception?.description || d?.text || 'Uncaught exception')
    }
    else if (e.method === 'Log.entryAdded' && e.params.entry?.level === 'error') {
      state.consoleErrors.push(e.params.entry.text)
    }
    else if (e.method === 'Network.requestWillBeSent') {
      startById.set(e.params.requestId, e.params.timestamp * 1000)
    }
    else if (e.method === 'Network.responseReceived') {
      const r = e.params.response
      const started = startById.get(e.params.requestId) ?? (r.timing?.requestTime ?? 0) * 1000
      const ms = started ? Math.max(0, Math.round(e.params.timestamp * 1000 - started)) : 0
      state.responses.push({ url: r.url, status: r.status, ms, type: e.params.type })
      if (e.params.type === 'Document' && state.mainStatus == null)
        state.mainStatus = r.status
    }
  })

  await cdp.send('Page.navigate', { url })
  try { await cdp.waitFor('Page.loadEventFired', () => true, opts.timeoutMs ?? 15_000) }
  catch { /* SSE/long-poll pages may never fire load; proceed after a settle */ }
  // Settle after load so load-triggered entrance animations finish before a
  // screenshot; pages with longer motion pass --settle to stretch it.
  await Bun.sleep(opts.settleMs ?? 700)
  return state
}

async function title(cdp: Cdp): Promise<string> {
  const r = await cdp.send('Runtime.evaluate', { expression: 'document.title', returnByValue: true })
  return r.result?.value ?? ''
}

/**
 * Scroll the real page to `y` and let two animation-frame round-trips settle
 * before the caller reads pixels back - `behavior: 'instant'` forces the
 * jump synchronously even when the page sets `scroll-behavior: smooth`,
 * which would otherwise animate the scroll and leave a screenshot taken
 * immediately after mid-flight.
 */
async function scrollTo(cdp: Cdp, y: number): Promise<void> {
  const r = await cdp.send('Runtime.evaluate', {
    expression: `(() => {
      window.scrollTo({ top: ${y}, left: 0, behavior: 'instant' })
      return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(window.scrollY))))
    })()`,
    returnByValue: true,
    awaitPromise: true,
  })
  if (r.exceptionDetails)
    throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'scrollTo failed')
}

async function captureScreenshot(cdp: Cdp, opts: { full?: boolean, element?: string, scrollY?: number } = {}): Promise<Buffer> {
  let clip: any
  let captureBeyondViewport = false

  if (opts.element) {
    const r = await cdp.send('Runtime.evaluate', {
      expression: `(() => { const el = document.querySelector(${JSON.stringify(opts.element)}); if (!el) return null; const b = el.getBoundingClientRect(); return { x: b.x + scrollX, y: b.y + scrollY, width: b.width, height: b.height }; })()`,
      returnByValue: true,
    })
    if (!r.result?.value)
      throw new Error(`Element not found: ${opts.element}`)

    clip = { ...r.result.value, scale: 1 }
    captureBeyondViewport = true
  }
  else if (opts.full) {
    const m = await cdp.send('Page.getLayoutMetrics')
    const size = m.cssContentSize || m.contentSize
    clip = { x: 0, y: 0, width: Math.ceil(size.width), height: Math.ceil(size.height), scale: 1 }
    captureBeyondViewport = true
  }
  else if (opts.scrollY != null) {
    await scrollTo(cdp, opts.scrollY)
  }

  const r = await cdp.send('Page.captureScreenshot', { format: 'png', ...(clip ? { clip, captureBeyondViewport } : {}) })
  return Buffer.from(r.data, 'base64')
}

interface CrawlPage {
  consoleErrors: string[]
  failedRequests: Array<{ status: number, url: string }>
  horizontalOverflowPx: number
  layout: {
    bodyScrollWidth: number
    documentScrollWidth: number
    mainClientWidth: number | null
    mainOverflowX: string | null
    mainScrollWidth: number | null
    viewportWidth: number
  }
  overflowingElements: Array<{
    element: string
    left: number
    right: number
    width: number
    overflowContainer?: {
      element: string
      left: number
      right: number
      clientWidth: number
      scrollWidth: number
      overflowX: string
    }
  }>
  path: string
  status: number | null
  title: string
}

function crawlTarget(candidate: string, origin: string): string | null {
  try {
    const url = new URL(candidate, origin)
    if (url.origin !== origin || !['http:', 'https:'].includes(url.protocol))
      return null

    url.hash = ''
    return url.href
  }
  catch {
    return null
  }
}

// ── CLI ─────────────────────────────────────────────────────────────────────

function parseFlags(args: string[]): { positional: string[], flags: Record<string, string | boolean | Array<string | boolean>> } {
  const positional: string[] = []
  const flags: Record<string, string | boolean | Array<string | boolean>> = {}

  for (let i = 0; i < args.length; i++) {
    const a = args.at(i)
    if (a === undefined)
      break

    if (a.startsWith('--')) {
      const key = a.slice(2)
      const next = args[i + 1]
      const value: string | boolean = (next && !next.startsWith('--')) ? next : true
      if (typeof value === 'string') i++
      // Repeated flags (--cookie a=1 --cookie b=2) collect into an array.
      if (key in flags) {
        const prev = flags[key]
        flags[key] = Array.isArray(prev) ? [...prev, value] : [prev as string | boolean, value]
      }
      else {
        flags[key] = value
      }
    }
    else { positional.push(a) }
  }

  return { positional, flags }
}

/** Normalize a (possibly repeated) flag into a flat string list. */
function flagList(value: string | boolean | Array<string | boolean> | undefined): string[] {
  if (value == null || value === false) return []

  const arr = Array.isArray(value) ? value : [value]
  return arr.filter((v): v is string => typeof v === 'string')
}

function parseViewport(value: string | undefined): { w: number, h: number } {
  if (!value)
    return { w: 1280, h: 900 }

  const dimensions = value.split('x')
  const w = Number(dimensions[0])
  const h = Number(dimensions[1])

  if (dimensions.length !== 2 || !Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1)
    throw new TypeError(`Invalid viewport "${value}". Expected WIDTHxHEIGHT, for example 1280x900.`)

  return { w, h }
}

export function parseDeviceScale(value: string | boolean | Array<string | boolean> | undefined): number {
  if (value === undefined) return 1
  if (typeof value !== 'string' || !value.trim()) throw new TypeError('--scale requires one positive finite device-pixel ratio, for example --scale 2.')

  const scale = Number(value)
  if (!Number.isFinite(scale) || scale <= 0) throw new TypeError(`Invalid --scale "${value}". Expected a positive finite device-pixel ratio.`)

  return scale
}

/** `--scroll-y` on `screenshot`: an explicit document Y to jump to before
 *  capturing just the viewport, for content a full-page capture cannot show
 *  (sticky/fixed elements, scroll-linked animation) at a specific fold. */
function parseScrollY(value: string | boolean | Array<string | boolean> | undefined): number | null {
  if (value === undefined)
    return null
  if (typeof value !== 'string')
    throw new TypeError('--scroll-y requires a value, for example --scroll-y 800.')

  const y = Number(value)
  if (!Number.isFinite(y) || y < 0)
    throw new TypeError(`Invalid --scroll-y "${value}". Expected a non-negative number of pixels.`)

  return y
}

type ScenarioAction = 'assert' | 'click' | 'evaluate' | 'fill' | 'focus' | 'press' | 'wait'

interface ScenarioStep {
  action: ScenarioAction
  selector?: string
  text?: string
  absent?: boolean
  focused?: boolean
  expression?: string
  value?: string
  key?: string
  ms?: number
  settle?: number
  timeoutMs?: number
}

class ScenarioAssertionError extends Error {}

export function parseScenarioStep(value: string): ScenarioStep {
  let parsed: unknown

  try {
    parsed = JSON.parse(value)
  }
  catch (error) {
    throw new TypeError(`Invalid scenario step JSON: ${value}`, { cause: error })
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new TypeError('Each scenario step must be a JSON object.')

  const step = parsed as Record<string, unknown>
  if (!['assert', 'click', 'evaluate', 'fill', 'focus', 'press', 'wait'].includes(String(step.action)))
    throw new TypeError(`Unsupported scenario action: ${String(step.action)}`)

  const action = step.action as ScenarioAction
  if (['assert', 'click', 'fill', 'focus'].includes(action) && typeof step.selector !== 'string')
    throw new TypeError(`Scenario action "${action}" requires a selector.`)
  if (action === 'fill' && typeof step.value !== 'string')
    throw new TypeError('Scenario action "fill" requires a string value.')
  if (action === 'evaluate' && typeof step.expression !== 'string')
    throw new TypeError('Scenario action "evaluate" requires an expression.')
  if (step.absent !== undefined && (action !== 'assert' || typeof step.absent !== 'boolean'))
    throw new TypeError('Scenario "absent" is a boolean supported only by assert actions.')
  if (step.focused !== undefined && (action !== 'assert' || typeof step.focused !== 'boolean'))
    throw new TypeError('Scenario "focused" is a boolean supported only by assert actions.')
  if (action === 'press' && typeof step.key !== 'string')
    throw new TypeError('Scenario action "press" requires a key.')
  if (action === 'wait' && (!Number.isFinite(step.ms) || Number(step.ms) < 0 || Number(step.ms) > 30_000))
    throw new TypeError('Scenario action "wait" requires ms between 0 and 30000.')
  if (step.timeoutMs !== undefined && (action !== 'assert' || !Number.isSafeInteger(step.timeoutMs) || Number(step.timeoutMs) < 0 || Number(step.timeoutMs) > 30_000))
    throw new TypeError('Scenario timeoutMs is supported only by assert actions and must be an integer between 0 and 30000.')

  return step as unknown as ScenarioStep
}

export async function runScenarioStep(cdp: Pick<Cdp, 'send'>, step: ScenarioStep): Promise<Record<string, unknown>> {
  if (step.action === 'assert' && step.timeoutMs) {
    const deadline = performance.now() + step.timeoutMs
    let last: ScenarioAssertionError | undefined
    const expired = () => new Error(`${last?.message || `Scenario assert failed (${step.selector || ''})`}; timed out after ${step.timeoutMs}ms`)

    while (true) {
      const budget = deadline - performance.now()
      if (budget <= 0) throw expired()

      let timeout: ReturnType<typeof setTimeout> | undefined

      try {
        const expiry = Promise.withResolvers<never>()
        timeout = setTimeout(() => expiry.reject(expired()), budget)
        const answer = await Promise.race([
          runScenarioStep(cdp, { ...step, timeoutMs: 0 }),
          expiry.promise,
        ])
        if (performance.now() > deadline) throw expired()

        return answer
      }
      catch (error) {
        if (!(error instanceof ScenarioAssertionError)) throw error

        last = error
        const remaining = deadline - performance.now()
        if (remaining <= 0) throw error

        await Bun.sleep(Math.min(50, remaining))
      }
      finally { if (timeout !== undefined) clearTimeout(timeout) }
    }
  }

  if (step.action === 'wait') {
    await Bun.sleep(Number(step.ms))
    return { action: step.action, ms: Number(step.ms), ok: true }
  }

  if (step.action === 'press') {
    const key = step.key || ''
    // CDP's key name alone does not perform native navigation or scrolling.
    // Supply the matching virtual key on both events, as a real keyboard does.
    const letter = /^[a-z]$/i.test(key), digit = /^[0-9]$/.test(key)
    const code = letter ? `Key${key.toUpperCase()}` : digit ? `Digit${key}` : key === ' ' ? 'Space' : key
    const keyCode = key.length === 1 ? (letter ? key.toUpperCase() : key).charCodeAt(0) : ({
      Backspace: 8, Tab: 9, Enter: 13, Escape: 27,
      PageUp: 33, PageDown: 34, End: 35, Home: 36,
      ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40,
      Insert: 45, Delete: 46,
    }[key] || 0)
    if (!keyCode) throw new Error(`Unsupported scenario key: ${JSON.stringify(key)}`)
    // Enter's text generates the keypress that activates native buttons/forms.
    const text = key === 'Enter' ? '\r' : undefined
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: keyCode, text, unmodifiedText: text })
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode })
    return { action: step.action, key, ok: true }
  }

  if (step.action === 'evaluate') {
    const result = await cdp.send('Runtime.evaluate', {
      expression: step.expression,
      returnByValue: true,
      awaitPromise: true,
    })
    if (result.exceptionDetails)
      throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'Evaluation failed')

    return { action: step.action, value: result.result?.value, ok: true }
  }

  const result = await cdp.send('Runtime.evaluate', {
    expression: `(() => {
      const step = ${JSON.stringify(step)}
      const candidates = Array.from(document.querySelectorAll(step.selector))
      const normalizedText = (element) => (element.innerText || element.textContent || '').replace(/\\s+/g, ' ').trim()
      const element = (step.action === 'click' || step.action === 'focus' || step.action === 'assert') && step.text !== undefined
        ? candidates.find(candidate => normalizedText(candidate) === step.text)
          || candidates.find(candidate => normalizedText(candidate).includes(step.text))
        : candidates[0]
      if (!element && step.action === 'assert' && step.absent)
        return { ok: true, action: step.action, selector: step.selector, absent: true }
      if (!element)
        return { ok: false, error: 'Element not found', selector: step.selector }

      if (step.action === 'click' || step.action === 'focus')
        element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
      const rect = element.getBoundingClientRect()
      const style = getComputedStyle(element)
      const visible = rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none'
      if (step.action === 'assert' && step.absent) {
        if (visible)
          return { ok: false, error: 'Expected element to be absent', selector: step.selector }
        return { ok: true, action: step.action, selector: step.selector, absent: true }
      }
      if (!visible)
        return { ok: false, error: 'Element is not visible', selector: step.selector }

      if (step.action === 'click') {
        if (element.disabled || element.getAttribute('aria-disabled') === 'true')
          return { ok: false, error: 'Element is disabled', selector: step.selector }
        if (rect.right <= 0 || rect.bottom <= 0 || rect.left >= innerWidth || rect.top >= innerHeight)
          return { ok: false, error: 'Element could not be scrolled into the viewport', selector: step.selector }
      }
      else if (step.action === 'focus') {
        if (typeof element.focus !== 'function')
          return { ok: false, error: 'Element cannot receive focus', selector: step.selector }
        element.focus()
        if (document.activeElement !== element)
          return { ok: false, error: 'Element did not receive focus', selector: step.selector }
      }
      else if (step.action === 'fill') {
        if (!('value' in element))
          return { ok: false, error: 'Element has no value', selector: step.selector }
        const prototype = Object.getPrototypeOf(element)
        const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set
        if (setter)
          setter.call(element, step.value)
        else
          element.value = step.value
        element.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: step.value }))
        element.dispatchEvent(new Event('change', { bubbles: true }))
      }
      else if (step.action === 'assert' && step.text !== undefined) {
        const content = (element.innerText || element.textContent || '').replace(/\\s+/g, ' ').trim()
        if (!content.includes(step.text))
          return { ok: false, error: 'Expected text was not found', selector: step.selector, expected: step.text, actual: content.slice(0, 240) }
      }

      if (step.action === 'assert' && step.focused !== undefined) {
        const focused = document.activeElement === element
        if (focused !== step.focused)
          return { ok: false, error: step.focused ? 'Expected element to be focused' : 'Expected element not to be focused', selector: step.selector }
      }

      return {
        ok: true,
        action: step.action,
        selector: step.selector,
        tag: element.tagName.toLowerCase(),
        text: normalizedText(element).slice(0, 160),
        clickPoint: step.action === 'click' ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 } : undefined,
      }
    })()`,
    returnByValue: true,
  })
  const value = result.result?.value as Record<string, unknown> | undefined

  if (!value?.ok) {
    if (step.action === 'assert' && value)
      throw new ScenarioAssertionError(`Scenario assert failed: ${String(value.error || 'unknown error')} (${step.selector || ''})`)

    throw new Error(`Scenario ${step.action} failed: ${String(value?.error || 'unknown error')} (${step.selector || step.key || ''})`)
  }

  if (step.action === 'click') {
    const point = value.clickPoint as { x: number, y: number }
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 })
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 })
    delete value.clickPoint
  }

  return value
}

const BREAKPOINTS = [
  { device: 'Mobile S', w: 320, h: 568 },
  { device: 'Mobile L', w: 428, h: 926 },
  { device: 'Tablet', w: 768, h: 1024 },
  { device: 'Desktop', w: 1280, h: 720 },
  { device: 'Wide', w: 1920, h: 1080 },
]

async function main() {
  const [command, ...rest] = process.argv.slice(2)
  const { positional, flags } = parseFlags(rest)
  const url = positional[0]

  if (!command || command === 'help' || !url) {
    console.log('Usage: bun browse.ts <navigate|screenshot|responsive|monitor|snapshot|scenario|crawl> <url> [flags]')
    console.log('  --cookie "name=value"   repeatable; pre-seeds cookies (e.g. coming-soon bypass)')
    console.log('  --settle 1500           ms to wait after load before acting (default 700; stretch for entrance animations)')
    console.log('  --scheme dark           emulate prefers-color-scheme (light|dark); defaults to light when omitted')
    console.log('  --scroll-y 800          screenshot: jump to this document Y first, then capture just the viewport')
    console.log('                          (--full renders beyond-viewport without ever scrolling, so it cannot show a')
    console.log('                          position:sticky/fixed element overlapping content, or a scroll-linked')
    console.log('                          animation mid-transition, at a specific fold - --scroll-y can)')
    process.exit(url ? 0 : 1)
  }

  const scale = parseDeviceScale(flags.scale)
  let session = await launch()
  const cookies = flagList(flags.cookie)
  const settleMs = flags.settle ? Number(flags.settle) : undefined
  // Defaults to 'light' rather than leaving prefers-color-scheme unset:
  // headless Chromium's own default for that media feature isn't
  // documented or guaranteed, and was observed reporting 'dark' matches
  // with nothing here asking for it - every screenshot taken without
  // --scheme would silently show this site's dark theme instead of its
  // actual 'colored' (light) default. Forcing 'light' makes an unflagged
  // capture deterministic and representative of what a visitor with no
  // saved choice and no OS dark-mode preference actually sees.
  if (flags.scheme !== undefined && flags.scheme !== 'light' && flags.scheme !== 'dark')
    throw new TypeError(`Invalid --scheme "${String(flags.scheme)}". Expected "light" or "dark".`)

  const scheme = typeof flags.scheme === 'string' ? flags.scheme : 'light'

  try {
    if (command === 'navigate' || command === 'go') {
      const cdp = await openPage(session.port)
      const t0 = performance.now()
      const state = await gotoAndInstrument(cdp, url, { scale, cookies, settleMs, scheme })
      const loadMs = Math.round(performance.now() - t0)
      console.log(JSON.stringify({
        browser: session.browser,
        url,
        title: await title(cdp),
        status: state.mainStatus,
        loadMs,
        consoleErrors: state.consoleErrors,
        requests: state.responses.length,
      }, null, 2))
      state.dispose()
      cdp.close()
    }

    else if (command === 'screenshot') {
      const cdp = await openPage(session.port)
      const viewport = parseViewport(typeof flags.viewport === 'string' ? flags.viewport : undefined)
      const scrollY = parseScrollY(flags['scroll-y'])
      const modes = [flags.full && 'full', flags.element && 'element', scrollY != null && 'scroll-y'].filter(Boolean)
      if (modes.length > 1)
        throw new TypeError(`--full, --element, and --scroll-y are mutually exclusive; got ${modes.join(', ')}.`)

      const out = (flags.out as string) || `storage/framework/runtime/shots/${new URL(url).pathname.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '') || 'home'}.png`
      mkdirSync(out.split('/').slice(0, -1).join('/') || '.', { recursive: true })
      const state = await gotoAndInstrument(cdp, url, { viewport, scale, cookies, settleMs, scheme, reducedMotion: !!flags.full || !!flags.element })
      const png = await captureScreenshot(cdp, { full: !!flags.full, element: flags.element as string | undefined, scrollY: scrollY ?? undefined })
      await Bun.write(out, png)
      console.log(JSON.stringify({ url, out, viewport: `${viewport.w}x${viewport.h}`, scale, full: !!flags.full, element: flags.element ?? null, scrollY: scrollY ?? null, bytes: png.length }, null, 2))
      state.dispose()
      cdp.close()
    }

    else if (command === 'responsive') {
      const outDir = (flags['out-dir'] as string) || 'storage/framework/runtime/shots/responsive'
      mkdirSync(outDir, { recursive: true })
      const results: any[] = []

      for (const bp of BREAKPOINTS) {
        const cdp = await openPage(session.port)
        const state = await gotoAndInstrument(cdp, url, { viewport: { w: bp.w, h: bp.h }, scale, cookies, settleMs, scheme, reducedMotion: true })
        const overflow = await cdp.send('Runtime.evaluate', {
          // Mobile Chrome may expand innerWidth to fit overflowing content.
          // Compare the page with the requested device width, not that expansion.
          expression: `Math.max(0, Math.max(document.body.scrollWidth, document.documentElement.scrollWidth) - ${bp.w})`,
          returnByValue: true,
        })
        const out = join(outDir, `${bp.device.toLowerCase().replace(/\s+/g, '-')}.png`)
        await Bun.write(out, await captureScreenshot(cdp, { full: true }))
        results.push({ device: bp.device, viewport: `${bp.w}x${bp.h}`, out, horizontalOverflowPx: overflow.result?.value ?? 0 })
        state.dispose()
        cdp.close()
      }

      console.log(JSON.stringify({ url, results }, null, 2))
    }

    else if (command === 'monitor') {
      const cdp = await openPage(session.port)
      const ms = flags.ms ? Number(flags.ms) : 5000
      const state = await gotoAndInstrument(cdp, url, { scale, cookies, settleMs, scheme })
      await Bun.sleep(ms)
      const failed = state.responses.filter(r => r.status >= 400)
      const slow = state.responses.filter(r => r.ms > 3000)
      console.log(JSON.stringify({
        url,
        consoleErrors: state.consoleErrors,
        consoleMessages: state.console,
        failedRequests: failed,
        slowRequests: slow,
        totalRequests: state.responses.length,
      }, null, 2))
      state.dispose()
      cdp.close()
    }

    else if (command === 'snapshot') {
      const cdp = await openPage(session.port)
      // Captured, not discarded: the `state.dispose()` at the end of this
      // branch needs it. Without the binding that call resolved to stx's
      // auto-imported `state` signal factory, which has no `dispose`, so
      // `browse snapshot` threw on its last line and left the CDP listeners
      // attached.
      const state = await gotoAndInstrument(cdp, url, { scale, cookies, settleMs, scheme })
      const expr = `(() => {
        const sel = (q) => Array.from(document.querySelectorAll(q));
        const txt = (e) => (e.innerText || e.textContent || '').trim().slice(0, 80);
        return {
          title: document.title,
          headings: sel('h1,h2,h3').map(h => h.tagName + ': ' + txt(h)).slice(0, 40),
          links: sel('a[href]').map(a => txt(a) + ' -> ' + a.getAttribute('href')).slice(0, 60),
          buttons: sel('button, [role=button]').map(txt).filter(Boolean).slice(0, 40),
          forms: sel('form').map(f => ({ action: f.getAttribute('action'), fields: sel.call(null, 'input,select,textarea').length })).slice(0, 10),
          landmarks: sel('[role], nav, main, header, footer, aside').map(e => e.getAttribute('role') || e.tagName.toLowerCase()).slice(0, 20),
        };
      })()`
      const r = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true })
      console.log(JSON.stringify({ url, ...r.result?.value }, null, 2))
      state.dispose()
      cdp.close()
    }

    else if (command === 'scenario') {
      const steps = flagList(flags.step).map(parseScenarioStep)
      if (!steps.length)
        throw new TypeError('Scenario requires at least one --step JSON object.')

      const cdp = await openPage(session.port)
      const viewport = parseViewport(typeof flags.viewport === 'string' ? flags.viewport : undefined)
      const state = await gotoAndInstrument(cdp, url, { viewport, scale, cookies, settleMs, scheme, reducedMotion: !!flags.full })
      const results: Record<string, unknown>[] = []
      await cdp.send('Page.bringToFront')
      await cdp.send('Runtime.evaluate', {
        expression: `(() => {
          window.__browseFocusHistory = []
          const describe = (element) => element ? {
            tag: element.tagName?.toLowerCase() || null,
            role: element.getAttribute?.('role') || null,
            ariaLabel: element.getAttribute?.('aria-label') || null,
            text: (element.innerText || element.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80),
          } : null
          document.addEventListener('focusin', event => window.__browseFocusHistory.push({ event: 'focusin', target: describe(event.target) }), true)
          document.addEventListener('focusout', event => window.__browseFocusHistory.push({ event: 'focusout', target: describe(event.target), related: describe(event.relatedTarget) }), true)
        })()`,
      })

      let scenarioFailed = false

      for (const step of steps) {
        try {
          results.push(await runScenarioStep(cdp, step))
        }
        catch (error) {
          results.push({ action: step.action, ok: false, step: results.length + 1, error: error instanceof Error ? error.message : String(error) })
          scenarioFailed = true
          break
        }

        if (step.action !== 'wait')
          await Bun.sleep(step.settle ?? 250)
      }

      const collectionErrors: { phase: string, error: string }[] = []
      let finalState: unknown = null

      try {
        const collected = await cdp.send('Runtime.evaluate', {
          expression: `({
          url: location.href,
          title: document.title,
          focusHistory: window.__browseFocusHistory || [],
          activeElement: document.activeElement ? {
            tag: document.activeElement.tagName?.toLowerCase() || null,
            id: document.activeElement.id || null,
            role: document.activeElement.getAttribute?.('role') || null,
            ariaLabel: document.activeElement.getAttribute?.('aria-label') || null,
            ref: document.activeElement.getAttribute?.('data-stx-ref') || null,
            text: (document.activeElement.innerText || document.activeElement.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 120),
          } : null,
          bodyText: (document.body.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 500),
        })`,
          returnByValue: true,
        })
        finalState = collected.result?.value ?? null
      }
      catch (error) {
        collectionErrors.push({ phase: 'final-state', error: error instanceof Error ? error.message : String(error) })
      }

      let screenshot: string | null = null

      if (typeof flags.out === 'string') {
        try {
          const output = flags.out
          mkdirSync(output.split('/').slice(0, -1).join('/') || '.', { recursive: true })
          await Bun.write(output, await captureScreenshot(cdp, { full: !!flags.full }))
          screenshot = output
        }
        catch (error) {
          collectionErrors.push({ phase: 'screenshot', error: error instanceof Error ? error.message : String(error) })
        }
      }

      const failedRequests = state.responses.filter(response => response.status >= 400)
      console.log(JSON.stringify({
        url,
        viewport: `${viewport.w}x${viewport.h}`,
        scale,
        steps: results,
        final: finalState,
        screenshot,
        collectionErrors,
        consoleMessages: state.console,
        consoleErrors: state.consoleErrors,
        failedRequests,
      }, null, 2))
      if (scenarioFailed || collectionErrors.length || state.consoleErrors.length || failedRequests.length)
        process.exitCode = 1
      state.dispose()
      cdp.close()
    }

    else if (command === 'crawl') {
      const start = new URL(url)
      const max = flags.max ? Number(flags.max) : 500
      const crawlViewport = parseViewport(typeof flags.viewport === 'string' ? flags.viewport : undefined)
      if (!Number.isInteger(max) || max < 1)
        throw new TypeError(`Invalid crawl max "${String(flags.max)}". Expected a positive integer.`)

      const queue = [
        start.href,
        ...flagList(flags.path)
          .map(path => crawlTarget(path, start.origin))
          .filter((path): path is string => path !== null),
      ]
      const queued = new Set(queue)
      const visited = new Set<string>()
      const pages: CrawlPage[] = []
      const crawlSettleMs = settleMs ?? 350
      let browserPage = await createPage(session.port)
      let cdp = browserPage.cdp
      const createReplacementPage = async (): Promise<BrowserPage> => {
        try {
          return await createPage(session.port)
        }
        catch {
          kill(session)
          session = await launch()
          return createPage(session.port)
        }
      }
      const replacePage = async (): Promise<void> => {
        const closed = await closePage(session.port, browserPage)

        if (!closed) {
          kill(session)
          session = await launch()
        }

        browserPage = await createReplacementPage()
        cdp = browserPage.cdp
      }
      const inspectPage = async (current: string): Promise<{
        state: PageState
        value: {
          links?: string[]
          overflow?: number
          overflowing?: CrawlPage['overflowingElements']
          layout?: CrawlPage['layout']
          title?: string
        }
      }> => {
        let lastError: unknown

        for (let attempt = 0; attempt < 2; attempt++) {
          let state: PageState | undefined

          try {
            state = await gotoAndInstrument(cdp, current, {
              scale,
              cookies,
              settleMs: crawlSettleMs,
              scheme,
              viewport: crawlViewport,
            })
            const inspection = await cdp.send('Runtime.evaluate', {
              expression: `(() => ({
              title: document.title,
              links: Array.from(document.querySelectorAll('a[href]')).map(link => link.href),
              overflow: Math.max(0, Math.max(document.body.scrollWidth, document.documentElement.scrollWidth) - ${crawlViewport.w}),
              layout: (() => {
                const main = document.querySelector('[data-stx-content]')
                return {
                  bodyScrollWidth: document.body.scrollWidth,
                  documentScrollWidth: document.documentElement.scrollWidth,
                  mainClientWidth: main?.clientWidth ?? null,
                  mainOverflowX: main ? getComputedStyle(main).overflowX : null,
                  mainScrollWidth: main?.scrollWidth ?? null,
                  viewportWidth: ${crawlViewport.w},
                }
              })(),
              overflowing: Array.from(document.querySelectorAll('body *'))
                .map((element) => {
                  const rect = element.getBoundingClientRect()
                  const describe = (candidate) => {
                    const candidateClasses = typeof candidate.className === 'string'
                      ? candidate.className.trim().split(/\\s+/).slice(0, 3).join('.')
                      : ''
                    return candidate.tagName.toLowerCase()
                      + (candidate.id ? '#' + candidate.id : '')
                      + (candidateClasses ? '.' + candidateClasses : '')
                  }
                  const classes = typeof element.className === 'string'
                    ? element.className.trim().split(/\\s+/).slice(0, 3).join('.')
                    : ''
                  let ancestor = element.parentElement
                  let overflowContainer
                  while (ancestor && ancestor !== document.body) {
                    const overflowX = getComputedStyle(ancestor).overflowX
                    if (['auto', 'scroll', 'hidden', 'clip'].includes(overflowX)) {
                      const ancestorRect = ancestor.getBoundingClientRect()
                      overflowContainer = {
                        element: describe(ancestor),
                        left: Math.round(ancestorRect.left),
                        right: Math.round(ancestorRect.right),
                        clientWidth: ancestor.clientWidth,
                        scrollWidth: ancestor.scrollWidth,
                        overflowX,
                      }
                      break
                    }
                    ancestor = ancestor.parentElement
                  }
                  return {
                    element: element.tagName.toLowerCase()
                      + (element.id ? '#' + element.id : '')
                      + (classes ? '.' + classes : ''),
                    left: Math.round(rect.left),
                    right: Math.round(rect.right),
                    width: Math.round(rect.width),
                    ...(overflowContainer ? { overflowContainer } : {}),
                  }
                })
                .filter(item => item.width > 0 && (item.left < -1 || item.right > ${crawlViewport.w} + 1))
                .sort((a, b) => Math.max(b.right - ${crawlViewport.w}, -b.left) - Math.max(a.right - ${crawlViewport.w}, -a.left))
                .slice(0, 10),
            }))()`,
              returnByValue: true,
            })
            state.dispose()
            return { state, value: inspection.result?.value || {} }
          }
          catch (error) {
            state?.dispose()
            lastError = error
            if (attempt === 0)
              await replacePage()
          }
        }

        throw lastError
      }

      try {
        while (queue.length > 0 && visited.size < max) {
          const current = queue.shift()!
          if (visited.has(current))
            continue

          visited.add(current)

          const { state, value } = await inspectPage(current)
          const failedRequests = state.responses
            .filter(response => response.status >= 400)
            .map(response => ({ status: response.status, url: response.url }))
          pages.push({
            path: new URL(current).pathname + new URL(current).search,
            title: value.title || '',
            status: state.mainStatus,
            consoleErrors: [...new Set(state.consoleErrors)],
            failedRequests,
            horizontalOverflowPx: Number(value.overflow) || 0,
            layout: value.layout || {
              bodyScrollWidth: 0,
              documentScrollWidth: 0,
              mainClientWidth: null,
              mainOverflowX: null,
              mainScrollWidth: null,
              viewportWidth: 0,
            },
            overflowingElements: value.overflowing || [],
          })

          if (flags.progress) {
            const page = pages.at(-1)!
            console.error(`[crawl] ${pages.length} ${page.status ?? 'none'} ${page.path}`)
          }

          for (const href of value.links || []) {
            const target = crawlTarget(href, start.origin)
            if (!target || queued.has(target) || visited.has(target))
              continue

            queued.add(target)
            queue.push(target)
          }

          if (queue.length > 0 && visited.size < max)
            await replacePage()
        }
      }
      finally {
        await closePage(session.port, browserPage)
      }

      const failures = pages.filter(page =>
        page.status !== 200
        || page.consoleErrors.length > 0
        || page.failedRequests.length > 0
        || page.horizontalOverflowPx > 0)
      const summaryOnly = Boolean(flags.summary)
      const reportedFailures = summaryOnly
        ? failures.map(page => ({
            path: page.path,
            status: page.status,
            consoleErrorCount: page.consoleErrors.length,
            failedRequestCount: page.failedRequests.length,
            horizontalOverflowPx: page.horizontalOverflowPx,
          }))
        : failures
      console.log(JSON.stringify({
        start: start.href,
        browser: session.browser,
        viewport: `${crawlViewport.w}x${crawlViewport.h}`,
        crawled: pages.length,
        remaining: queue.length,
        max,
        failureCount: failures.length,
        ...(!summaryOnly ? { paths: pages.map(page => page.path) } : {}),
        failures: reportedFailures,
      }, null, 2))
      if (failures.length > 0)
        process.exitCode = 1
    }

    else {
      console.error(`Unknown command: ${command}`)
      process.exit(1)
    }
  }
  finally {
    kill(session)
  }
}

if (import.meta.main) main().catch((e) => {
  console.error('browse error:', e?.message || e)
  process.exit(1)
})

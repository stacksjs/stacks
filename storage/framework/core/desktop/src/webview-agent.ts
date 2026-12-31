import type { Server, ServerWebSocket } from 'bun'
import { timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, extname, join, posix, resolve, sep, win32 } from 'node:path'
import process from 'node:process'
import { internalServerErrorBody } from '@stacksjs/router/error-body'
import { isAgentHost, newAgentToken, rememberedPort, sessionCookie, staticContentType, staticFileResponse } from './agent'

/**
 * The agent behind a web view desktop app (`desktop.webview`): a loopback
 * server that serves the app's views and its own request handling, with a
 * Craft web view window as its only caller. The same on macOS, Windows and
 * Linux.
 *
 * Only the app's own window may call it. The launcher opens the window on a
 * URL carrying a one-time token; that request trades it for an HttpOnly,
 * SameSite=Strict cookie and is redirected to the same page without it. Every
 * later request must carry the cookie and name this server in its Host header,
 * so a page in a browser on the same machine cannot reach the agent, and a
 * DNS-rebinding page (whose Host is its own name) cannot pose as the app. The
 * token and the cookie are new on every launch.
 */

/** What a request handler is told about the agent it runs in. */
export interface WebviewAgentContext {
  appName: string
  version: string
  /** `http://127.0.0.1:<port>`. */
  origin: string
  port: number
  /** The app's own folder for data that outlives an update. */
  dataDir: string
}

/** Answers a request the window made. Returning nothing lets the views answer it. */
export type WebviewHandler = (request: Request, context: WebviewAgentContext) => Response | undefined | null | void | Promise<Response | undefined | null | void>

/**
 * Optional loopback WebSocket handler for a web view agent.
 *
 * Every upgrade passes through `createWebviewGate` first (valid loopback `Host`
 * and session cookie, or an explicitly configured `publicPaths` match) before
 * `upgrade` is consulted.
 */
export interface WebviewWebSocketHandler<T = unknown> {
  /**
   * Return `{ data }` or `true` to accept an authenticated upgrade, or
   * `false`/`null`/`undefined` to reject with 404.
   */
  upgrade?(request: Request, context: WebviewAgentContext): { data?: T } | boolean | null | undefined | Promise<{ data?: T } | boolean | null | undefined>
  open?(ws: ServerWebSocket<T>, context: WebviewAgentContext): void | Promise<void>
  message?(ws: ServerWebSocket<T>, message: string | Buffer, context: WebviewAgentContext): void | Promise<void>
  close?(ws: ServerWebSocket<T>, code: number, reason: string, context: WebviewAgentContext): void | Promise<void>
  drain?(ws: ServerWebSocket<T>, context: WebviewAgentContext): void
  idleTimeout?: number
  maxPayloadLength?: number
}

/** A second launch of the app, forwarded to the one already running. */
export interface SecondInstanceLaunch {
  /** The second launch's arguments, less the executable. */
  args: string[]
  /** The link that started it, when one of the app's URL schemes did. */
  url?: string
  cwd: string
}

/** How the views are served. */
export type WebviewViews =
  /** Built pages in a directory (`buddy build:desktop --views-only`, tests). */
  | { kind: 'static', dir: string }
  /** Built pages compiled into the agent: request path to embedded file. */
  | { kind: 'embedded', files: Record<string, string> }
  /** The project's stx views, rendered live (`buddy dev:desktop`). */
  | { kind: 'stx', dir: string, components?: string[], root: string, serve?: StxServe }
  | { kind: 'none' }

/** `serve` from `bun-plugin-stx/serve`, as much of it as the agent uses. */
export type StxServe = (options: {
  patterns: string[]
  port: number
  quiet?: boolean
  componentsDir?: string
  additionalComponentsDirs?: string[]
  fallbackComponentsDir?: string
  layoutsDir?: string
  fallbackLayoutsDir?: string
  partialsDir?: string
  publicDir?: string
  onRequest: (request: Request, server: { stop: (force?: boolean) => unknown }) => Response | undefined | Promise<Response | undefined>
}) => Promise<void>

export interface WebviewAgentOptions<T = unknown> {
  appName: string
  version?: string
  views: WebviewViews
  handler?: WebviewHandler
  /** Optional gate-protected loopback WebSocket handler (supported for static, embedded, and none views). */
  websocket?: WebviewWebSocketHandler<T>
  /** Initialize the workspace after selecting the agent origin, before serving it. */
  initialize?: (context: WebviewAgentContext) => Promise<void>
  /** The port to try first. Default: the one in `portFile`, else any free port. */
  port?: number
  /** Where the port is remembered, so the page's origin (and its local storage) is the same on the next launch. */
  portFile?: string
  dataDir?: string
  /** The session cookie's name. Default `stacks_desktop`. */
  cookieName?: string
  /** Paths answered by `handler` without the session cookie: a prefix ending in `/`, or an exact path. */
  publicPaths?: string[]
  /** Guards `/__desktop/instance`: only a process that can read the lock file knows it. */
  instanceSecret?: string
  onSecondInstance?: (launch: SecondInstanceLaunch) => void | Promise<void>
}

export interface WebviewAgent {
  port: number
  origin: string
  /** A URL for one window: the page plus a token that works once. */
  launchUrl: (path?: string) => string
  /** Resolves when the window has made its first authorized request. */
  windowReady: Promise<void>
  stop: () => void
}

/** A portable filename contained in the workspace's data directory. */
export function validWebviewDatabaseFilename(filename: string): boolean {
  return typeof filename === 'string'
    && filename.length > 0
    && !/[<>:"/\\|?*]|[ .]$/.test(filename)
    && !Array.from(filename).some(character => character.charCodeAt(0) < 32)
    && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(filename)
}

export const INSTANCE_PATH = '/__desktop/instance'
export const INSTANCE_HEADER = 'x-desktop-instance'

/** Framework assets a page loads before its cookie matters; nothing private is served from them. */
const ASSET_PREFIXES = ['/_stx/', '/assets/']

function sameSecret(given: string | null, expected: string): boolean {
  if (!given) return false

  const left = Buffer.from(given)
  const right = Buffer.from(expected)
  return left.length === right.length && timingSafeEqual(left, right)
}

function matchesPath(pathname: string, patterns: readonly string[]): boolean {
  return patterns.some(pattern => pattern.endsWith('/') ? pathname.startsWith(pattern) : pathname === pattern)
}

export interface WebviewGateOptions {
  port: () => number
  cookieName?: string
  publicPaths?: string[]
  instanceSecret?: string
  appName?: string
}

/** What the gate decided about one request. */
export type GateDecision =
  /** Answered here: a refusal, or the token trade's redirect. */
  | { response: Response }
  /** The app's own window. */
  | { allow: 'window' }
  /** A path the app opened to callers without the cookie. */
  | { allow: 'public' }
  /** A framework asset: the views answer it, the app's handler does not see it. */
  | { allow: 'asset' }
  /** A second launch, already authenticated by the instance secret. */
  | { allow: 'instance' }

export interface WebviewGate {
  check: (request: Request) => GateDecision
  /** A one-time token for a window about to open. Unused tokens stop working after a minute. */
  mint: () => string
  readonly cookieName: string
}

const LAUNCH_TOKEN_TTL_MS = 60_000
const MAX_PENDING_LAUNCH_TOKENS = 256

function hasMatchingSessionCookie(cookieHeader: string | null, cookieName: string, expectedSecret: string): boolean {
  if (!cookieHeader) return false

  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=')
    if (eqIdx === -1) continue

    const name = part.slice(0, eqIdx).trim()
    if (name !== cookieName) continue

    const value = part.slice(eqIdx + 1).trim()
    if (sameSecret(value, expectedSecret)) return true
  }

  return false
}

/**
 * The rules every request passes before the app or the views see it. Kept
 * apart from the server so both ways of serving views (the agent's own server
 * and stx's) apply the same ones.
 */
export function createWebviewGate(options: WebviewGateOptions): WebviewGate {
  const cookieName = options.cookieName ?? 'stacks_desktop'
  const session = newAgentToken()
  const pending = new Map<string, number>()
  const refusal = `Open ${options.appName ?? 'the app'} to use this.`

  const prunePending = (now: number): void => {
    for (const [key, exp] of pending) {
      if (exp < now) pending.delete(key)
    }

    while (pending.size >= MAX_PENDING_LAUNCH_TOKENS) {
      const oldest = pending.keys().next().value
      if (oldest === undefined) break

      pending.delete(oldest)
    }
  }

  return {
    cookieName,
    mint() {
      const now = Date.now()
      prunePending(now)
      const token = newAgentToken()
      pending.set(token, now + LAUNCH_TOKEN_TTL_MS)
      return token
    },
    check(request) {
      const url = new URL(request.url)
      if (!isAgentHost(request.headers.get('host'), options.port()))
        return { response: new Response('Forbidden', { status: 403 }) }

      if (url.pathname === INSTANCE_PATH) {
        if (request.method !== 'POST' || !options.instanceSecret || !sameSecret(request.headers.get(INSTANCE_HEADER), options.instanceSecret))
          return { response: new Response('Forbidden', { status: 403 }) }

        return { allow: 'instance' }
      }

      const authorized = hasMatchingSessionCookie(request.headers.get('cookie'), cookieName, session)
      const offered = request.headers.get('x-stacks-launch-token') ?? url.searchParams.get('session')
      const expires = offered === null ? undefined : pending.get(offered)
      if (offered !== null)
        pending.delete(offered)
      // The window that already has the cookie needs no token: `session` may be
      // one it used before (a reload, going back), or the app's own parameter.
      if (offered !== null && !authorized && (request.method !== 'GET' || expires === undefined || expires < Date.now()))
        return { response: new Response(refusal, { status: 401 }) }

      if (request.method === 'GET' && expires !== undefined && expires >= Date.now()) {
        url.searchParams.delete('session')
        // Collapse leading slashes so `//evil.example` can never produce a protocol-relative redirect
        const safePath = `/${url.pathname.replace(/^\/+/, '')}`
        return {
          response: new Response(null, {
            status: 302,
            headers: { 'location': `${safePath}${url.search}`, 'set-cookie': sessionCookie(cookieName, session), 'cache-control': 'no-store' },
          }),
        }
      }

      if (authorized) return { allow: 'window' }
      if (options.publicPaths?.length && matchesPath(url.pathname, options.publicPaths)) return { allow: 'public' }
      if (request.method === 'GET' && matchesPath(url.pathname, ASSET_PREFIXES)) return { allow: 'asset' }

      return { response: new Response(refusal, { status: 401 }) }
    },
  }
}

/** Whether nothing is listening on a loopback port. */
export function portIsFree(port: number): boolean {
  try {
    Bun.listen({ hostname: '127.0.0.1', port, socket: { data() {} } }).stop(true)
    return true
  }
  catch {
    return false
  }
}

/**
 * The port to serve on: the one asked for, else the one remembered from the
 * last launch, when it is still free; otherwise any free port. The choice is
 * written back, so the next launch starts from it.
 */
export function pickAgentPort(options: { port?: number, portFile?: string } = {}): number {
  const wanted = options.port ?? rememberedPort(options.portFile)
  let port = wanted && portIsFree(wanted) ? wanted : 0

  if (!port) {
    const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
    port = probe.port
    probe.stop(true)
  }

  rememberPort(options.portFile, port)
  return port
}

function rememberPort(portFile: string | undefined, port: number): void {
  if (!portFile) return

  try {
    mkdirSync(dirname(portFile), { recursive: true })
    writeFileSync(portFile, String(port))
  }
  catch {}
}

export interface DesktopAppPaths {
  /** Survives updates, which replace the app wholesale. */
  dataDir: string
  portFile: string
  lockFile: string
  logFile: string
  /** Where a downloaded update waits to be installed. */
  updatesDir: string
}

/**
 * Where a desktop app keeps its own files, by platform: Application Support
 * and `~/Library/Logs` on macOS, `%APPDATA%` on Windows, the XDG data and
 * state directories on Linux.
 */
export function desktopAppPaths(appName: string, options: { platform?: string, home?: string, env?: Record<string, string | undefined> } = {}): DesktopAppPaths {
  const platform = options.platform ?? process.platform
  const home = options.home ?? homedir()
  const env = options.env ?? process.env
  const slug = appName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'app'
  let dataDir: string
  let logFile: string
  const path = platform === 'win32' ? win32 : posix

  if (platform === 'darwin') {
    dataDir = path.join(home, 'Library', 'Application Support', appName)
    logFile = path.join(home, 'Library', 'Logs', `${appName}.log`)
  }
  else if (platform === 'win32') {
    dataDir = path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), appName)
    logFile = path.join(dataDir, 'logs', `${appName}.log`)
  }
  else {
    dataDir = path.join(env.XDG_DATA_HOME || path.join(home, '.local', 'share'), slug)
    logFile = path.join(env.XDG_STATE_HOME || path.join(home, '.local', 'state'), slug, `${slug}.log`)
  }

  return {
    dataDir,
    portFile: path.join(dataDir, 'agent.port'),
    lockFile: path.join(dataDir, 'agent.lock'),
    logFile,
    updatesDir: path.join(dataDir, 'updates'),
  }
}

/**
 * The PATH an agent needs to find the tools a person installed.
 *
 * An app started from Finder, Explorer or a `.desktop` file does not get the
 * PATH a terminal has: launchd hands out `/usr/bin:/bin:/usr/sbin:/sbin`, and a
 * desktop session on Linux skips the shell profile where `~/.bun/bin` and its
 * like are added. So `bun`, `git`, `docker` or `ssh` installed by a package
 * manager is invisible to the app on a machine where it works in a terminal.
 * The places installers use come first, and whatever PATH exists is kept last.
 */
export function widenedPath(options: { platform?: string, home?: string, env?: Record<string, string | undefined> } = {}): string {
  const platform = options.platform ?? process.platform
  const home = options.home ?? homedir()
  const env = options.env ?? process.env
  const current = env.PATH ?? env.Path ?? ''
  const path = platform === 'win32' ? win32 : posix
  const delimiter = platform === 'win32' ? ';' : ':'
  const userAdded = platform === 'win32'
    ? [
        path.join(home, '.bun', 'bin'),
        path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Microsoft', 'WinGet', 'Links'),
        path.join(home, 'scoop', 'shims'),
        path.join(env.ProgramFiles || 'C:\\Program Files', 'Git', 'cmd'),
      ]
    : [
        path.join(home, '.local', 'bin'),
        path.join(home, '.bun', 'bin'),
        path.join(home, '.npm-global', 'bin'),
        path.join(home, '.cargo', 'bin'),
        ...(platform === 'darwin' ? ['/opt/homebrew/bin'] : ['/home/linuxbrew/.linuxbrew/bin', '/snap/bin']),
        '/usr/local/bin',
      ]
  const systemFallback = platform === 'win32'
    ? []
    : ['/usr/bin', '/bin', '/usr/sbin', '/sbin']
  const systemSet = new Set(systemFallback)
  const currentEntries = current.split(delimiter).filter(Boolean)
  const customCurrent = currentEntries.filter(entry => !systemSet.has(entry))
  const seen = new Set<string>()
  return [...userAdded, ...customCurrent, ...currentEntries, ...systemFallback].filter((entry) => {
    if (!entry || seen.has(entry)) return false

    seen.add(entry)
    return true
  }).join(delimiter)
}

/** Set this process's PATH (and so its children's) to `widenedPath()`. */
export function applyWidenedPath(): void {
  const path = widenedPath()
  process.env.PATH = path
  if (process.platform === 'win32' && process.env.Path !== undefined) process.env.Path = path
}

function embeddedFileResponse(files: Record<string, string>, pathname: string): Response | null {
  let clean: string
  try { clean = decodeURIComponent(pathname).replace(/\/+$/, '') || '/index' }
  catch { return null }

  for (const candidate of clean === '/index' ? ['/index.html'] : [`${clean}.html`, `${clean}/index.html`, clean]) {
    const file = files[candidate]
    if (!file) continue
    // Typed by what the file is when that is known: a page asks for
    // `/assets/scripts/app.ts` and gets the JavaScript the build made from it
    // (stacksjs/stacks#3368). Typed by the request path, it was
    // application/octet-stream, which a web view refuses to run as a module.
    const ownType = staticContentType(file)
    const headers: Record<string, string> = { 'content-type': ownType === 'application/octet-stream' ? staticContentType(candidate) : ownType }
    if (candidate.endsWith('.html')) headers['cache-control'] = 'no-store'
    return new Response(Bun.file(file), { headers })
  }

  return null
}

function acceptsGzip(header: string | null): boolean {
  let gzip: number | undefined
  let wildcard = 0

  for (const offer of header?.split(',') ?? []) {
    const [coding, weight] = offer.trim().toLowerCase().split(/\s*;\s*/, 2)
    if (coding !== 'gzip' && coding !== '*') continue

    const quality = weight === undefined ? 1 : Number(weight.match(/^q\s*=\s*([01](?:\.\d{0,3})?)$/)?.[1])
    if (quality < 0 || quality > 1 || Number.isNaN(quality)) continue

    if (coding === 'gzip') gzip = quality
    else wildcard = quality
  }

  return (gzip ?? wildcard) > 0
}

/** Fingerprinted STX styles render identically across windows and launches. */
async function staticViewResponse(request: Request, pathname: string, page: Response): Promise<Response> {
  if (!/^\/_stx\/style\.[a-f0-9]{16}\.css$/.test(pathname) || page.headers.get('content-type') !== staticContentType(pathname))
    return page

  page.headers.set('cache-control', 'public, max-age=31536000, immutable')
  page.headers.set('vary', 'Accept-Encoding')
  if (page.headers.get('content-encoding') === 'gzip' || !acceptsGzip(request.headers.get('accept-encoding')))
    return page

  page.headers.set('content-encoding', 'gzip')
  const body = request.method === 'HEAD' ? null : Bun.gzipSync(await page.arrayBuffer())
  return new Response(body, { headers: page.headers })
}

async function readSecondInstance(request: Request): Promise<SecondInstanceLaunch | null> {
  const body = await request.json().catch(() => null) as Partial<SecondInstanceLaunch> | null
  if (!body || !Array.isArray(body.args) || !body.args.every(arg => typeof arg === 'string')) return null

  return { args: body.args, cwd: typeof body.cwd === 'string' ? body.cwd : '', ...(typeof body.url === 'string' ? { url: body.url } : {}) }
}

export async function startWebviewAgent(options: WebviewAgentOptions): Promise<WebviewAgent> {
  let port = 0
  let initialized = !options.initialize
  const gate = createWebviewGate({ port: () => port, cookieName: options.cookieName, publicPaths: options.publicPaths, instanceSecret: options.instanceSecret, appName: options.appName })
  let markReady!: () => void
  const windowReady = new Promise<void>((resolve) => { markReady = resolve })

  const context = (): WebviewAgentContext => ({
    appName: options.appName,
    version: options.version ?? '0.0.0',
    origin: `http://127.0.0.1:${port}`,
    port,
    dataDir: options.dataDir ?? '',
  })

  async function initialize(): Promise<void> {
    await options.initialize?.(context())
    initialized = true
  }

  /** Everything short of the views: a Response, or undefined for the views to answer. */
  async function before(request: Request): Promise<Response | undefined> {
    if (!initialized) return new Response('The desktop workspace is starting.', { status: 503, headers: { 'cache-control': 'no-store' } })

    const decision = gate.check(request)
    if ('response' in decision) return decision.response

    if (decision.allow === 'instance') {
      const launch = await readSecondInstance(request)
      if (!launch) return new Response('Bad request', { status: 400 })

      try { await options.onSecondInstance?.(launch) }
      catch (error) { console.error(`[agent] second instance: ${error instanceof Error ? error.message : String(error)}`) }
      return new Response(null, { status: 204 })
    }

    if (decision.allow === 'asset') return undefined

    if (decision.allow === 'window') markReady()
    if (!options.handler) return decision.allow === 'public' ? new Response('Not found', { status: 404 }) : undefined

    try {
      const answer = await options.handler(request, context())
      if (answer instanceof Response) return answer
    }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.error(`[agent] ${request.method} ${new URL(request.url).pathname}: ${message}`)
      // The cause goes to the log, not to the page (stacksjs/stacks#3361).
      return new Response(JSON.stringify(internalServerErrorBody()), { status: 500, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } })
    }
    // A public path is the app's to answer; the views are the window's.
    return decision.allow === 'public' ? new Response('Not found', { status: 404 }) : undefined
  }

  const launchUrl = (path = '/'): string => {
    const url = new URL(path, `http://127.0.0.1:${port}`)
    url.searchParams.set('session', gate.mint())
    return url.toString()
  }

  const views = options.views

  if (views.kind === 'stx') {
    port = pickAgentPort({ port: options.port, portFile: options.portFile })
    await initialize()
    const serveModule = views.serve
      ? { serve: views.serve }
      : (await import(Bun.resolveSync('bun-plugin-stx/serve', views.root))) as { serve: StxServe, bundleBrowserAsset?: BrowserAssetBundler }
    const serve = serveModule.serve
    let stxServer: { stop: (force?: boolean) => unknown } | undefined
    const serveDirs = webviewStxServeDirs(views)
    let stxStartupError: unknown = null
    // serve() keeps the process alive and does not resolve; attach a rejection
    // handler so startup errors surface immediately instead of hanging silently.
    void Promise.resolve(serve({
      patterns: [views.dir],
      port,
      quiet: true,
      ...serveDirs,
      onRequest: async (request, server) => {
        stxServer = server
        const answered = await before(request)
        if (answered) return answered

        return resolveMovedRootAsset(request, views.root, serveModule.bundleBrowserAsset)
      },
    })).catch((err) => {
      stxStartupError = err
    })
    // serve() binds asynchronously: answer only once it does. A request with no cookie is refused by the gate, which is an answer.
    let bound = false

    for (let attempt = 0; attempt < 200; attempt++) {
      if (stxStartupError)
        throw stxStartupError instanceof Error ? stxStartupError : new Error(String(stxStartupError))

      try {
        await fetch(`http://127.0.0.1:${port}/`, { redirect: 'manual', signal: AbortSignal.timeout(2_000) })
        bound = true
        break
      }
      catch {
        await Bun.sleep(25)
      }
    }

    if (stxStartupError)
      throw stxStartupError instanceof Error ? stxStartupError : new Error(String(stxStartupError))
    if (!bound)
      throw new Error(`Desktop STX view server failed to bind on 127.0.0.1:${port}`)

    return { port, origin: `http://127.0.0.1:${port}`, launchUrl, windowReady, stop: () => { stxServer?.stop(true) } }
  }

  const fetchHandler = async (request: Request, server: Server<unknown>): Promise<Response | undefined> => {
    if (options.websocket && request.headers.get('upgrade')?.toLowerCase() === 'websocket') {
      if (!initialized) return new Response('The desktop workspace is starting.', { status: 503, headers: { 'cache-control': 'no-store' } })

      const decision = gate.check(request)
      if ('response' in decision) return decision.response
      if (decision.allow === 'instance' || decision.allow === 'asset')
        return new Response('Forbidden', { status: 403 })

      if (decision.allow === 'window') markReady()
      let verdict: { data?: unknown } | boolean | null | undefined = true

      try {
        verdict = options.websocket.upgrade ? await options.websocket.upgrade(request, context()) : true
      }
      catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        console.error(`[agent] WS ${new URL(request.url).pathname}: ${message}`)
        return new Response(JSON.stringify(internalServerErrorBody()), { status: 500, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } })
      }

      if (!verdict) return new Response('Not found', { status: 404 })

      const data = typeof verdict === 'object' && verdict !== null && 'data' in verdict ? verdict.data : undefined
      if ((server as Server<unknown>).upgrade(request, { data })) return undefined

      return new Response('WebSocket upgrade failed', { status: 400 })
    }

    const answered = await before(request)
    if (answered) return answered

    const pathname = new URL(request.url).pathname
    const page = request.method !== 'GET' && request.method !== 'HEAD'
      ? null
      : views.kind === 'static'
        ? staticFileResponse(views.dir, pathname, { acceptGzip: acceptsGzip(request.headers.get('accept-encoding')) })
        : views.kind === 'embedded' ? embeddedFileResponse(views.files, pathname) : null
    return page ? staticViewResponse(request, pathname, page) : new Response('Not found', { status: 404 })
  }

  const wsHandlers = options.websocket
    ? {
        ...(options.websocket.idleTimeout !== undefined ? { idleTimeout: options.websocket.idleTimeout } : {}),
        ...(options.websocket.maxPayloadLength !== undefined ? { maxPayloadLength: options.websocket.maxPayloadLength } : {}),
        open: (ws: ServerWebSocket<unknown>) => {
          void Promise.resolve().then(() => options.websocket?.open?.(ws, context())).catch(() => {})
        },
        message: (ws: ServerWebSocket<unknown>, message: string | Buffer) => {
          void Promise.resolve().then(() => options.websocket?.message?.(ws, message, context())).catch(() => {})
        },
        close: (ws: ServerWebSocket<unknown>, code: number, reason: string) => {
          void Promise.resolve().then(() => options.websocket?.close?.(ws, code, reason, context())).catch(() => {})
        },
        drain: (ws: ServerWebSocket<unknown>) => {
          void Promise.resolve().then(() => options.websocket?.drain?.(ws, context())).catch(() => {})
        },
      }
    : undefined
  const listen = (wanted: number) => wsHandlers
    ? Bun.serve({
        hostname: '127.0.0.1',
        port: wanted,
        idleTimeout: 0,
        fetch: fetchHandler,
        websocket: wsHandlers,
      })
    : Bun.serve({
        hostname: '127.0.0.1',
        port: wanted,
        idleTimeout: 0,
        fetch: async (request: Request, srv: Server<undefined>): Promise<Response> =>
          (await fetchHandler(request, srv)) ?? new Response('Not found', { status: 404 }),
      })
  const wanted = options.port ?? rememberedPort(options.portFile)
  let server: ReturnType<typeof listen>

  try {
    server = listen(wanted)
  }
  catch (error) {
    // Taken since the last launch: any free port, at the cost of the origin changing once.
    if (wanted === 0) throw error

    server = listen(0)
  }

  port = server.port ?? 0

  try {
    await initialize()
  }
  catch (error) {
    server.stop(true)
    throw error
  }

  rememberPort(options.portFile, port)
  return { port, origin: `http://127.0.0.1:${port}`, launchUrl, windowReady, stop: () => { server.stop(true) } }
}

/**
 * How stx is told where an app's components are: the first directory is the
 * one it looks in first, the rest follow in order. `buddy dev:desktop`
 * (stx's server) and `buddy build:desktop` (stx's static build) both read
 * the list through here, so a component name defined twice resolves to the
 * same file in the window you develop in and the app you ship.
 */
export function webviewComponentDirs(components: readonly string[] = []): { componentsDir?: string, additionalComponentsDirs?: string[] } {
  const [componentsDir, ...additionalComponentsDirs] = components
  return {
    ...(componentsDir ? { componentsDir } : {}),
    ...(additionalComponentsDirs.length ? { additionalComponentsDirs } : {}),
  }
}

export interface WebviewStxServeDirs {
  componentsDir?: string
  additionalComponentsDirs?: string[]
  fallbackComponentsDir?: string
  layoutsDir?: string
  fallbackLayoutsDir?: string
  partialsDir?: string
  publicDir?: string
}

type BrowserAssetBundler = (entrypoint: string, cacheControl?: string) => Promise<Response>

const BUNDLED_ASSET_EXTENSIONS = new Set(['.ts', '.tsx', '.jsx'])

function firstExistingDirectory(candidates: readonly string[]): string | undefined {
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate) && statSync(candidate).isDirectory())
        return candidate
    }
    catch {
      // Ignore inaccessible candidates.
    }
  }

  return undefined
}

function canonicalDirectory(directory: string): string {
  try {
    return realpathSync(directory)
  }
  catch {
    return resolve(directory)
  }
}

/**
 * Resolve stx template and asset directories against `views.root` rather than
 * `process.cwd()`. An app's `prepare` hook (such as `app/Desktop/Prepare.ts`)
 * may call `process.chdir(dataDir)` before `bun-plugin-stx/serve` starts;
 * handing stx explicit absolute directories keeps layouts, partials,
 * components, and public files under `views.root` both discoverable and
 * accepted by stx's root-containment check (stacksjs/stacks#3767).
 */
export function webviewStxServeDirs(views: { dir: string, root: string, components?: readonly string[] }): WebviewStxServeDirs {
  const root = resolve(views.root)
  const dir = resolve(root, views.dir)
  const configuredComponents = views.components?.length
    ? webviewComponentDirs(views.components.map(componentDir => resolve(root, componentDir)))
    : {}
  const componentsDir = configuredComponents.componentsDir ?? firstExistingDirectory([
    join(root, 'resources/components'),
    join(dir, 'components'),
    join(root, 'components'),
  ])
  const layoutsDir = firstExistingDirectory([
    join(root, 'resources/views/layouts'),
    join(root, 'resources/layouts'),
    join(dir, 'layouts'),
    join(root, 'layouts'),
  ])
  const partialsDir = firstExistingDirectory([
    join(root, 'resources/partials'),
    join(root, 'resources/views/partials'),
    join(dir, 'partials'),
    join(root, 'partials'),
    join(root, 'resources/components'),
  ])
  const publicDir = firstExistingDirectory([
    join(dir, 'public'),
    join(root, 'public'),
  ])
  const fallbackLayoutsDir = firstExistingDirectory([
    join(root, 'storage/framework/defaults/resources/layouts'),
    join(root, 'node_modules/@stacksjs/defaults/resources/layouts'),
  ])
  const fallbackComponentsDir = firstExistingDirectory([
    join(root, 'storage/framework/defaults/resources/components'),
    join(root, 'node_modules/@stacksjs/defaults/resources/components'),
  ])

  return {
    ...(componentsDir ? { componentsDir } : {}),
    ...(configuredComponents.additionalComponentsDirs?.length ? { additionalComponentsDirs: configuredComponents.additionalComponentsDirs } : {}),
    ...(fallbackComponentsDir ? { fallbackComponentsDir } : {}),
    ...(layoutsDir ? { layoutsDir } : {}),
    ...(fallbackLayoutsDir ? { fallbackLayoutsDir } : {}),
    ...(partialsDir ? { partialsDir } : {}),
    ...(publicDir ? { publicDir } : {}),
  }
}

async function resolveMovedRootAsset(
  request: Request,
  viewsRoot: string,
  bundleBrowserAsset?: BrowserAssetBundler,
): Promise<Response | undefined> {
  if (request.method !== 'GET' && request.method !== 'HEAD')
    return undefined
  if (canonicalDirectory(process.cwd()) === canonicalDirectory(viewsRoot))
    return undefined

  const pathname = new URL(request.url).pathname
  if (!pathname.startsWith('/assets/') && !pathname.startsWith('/resources/assets/'))
    return undefined

  let decoded: string

  try {
    decoded = decodeURIComponent(pathname)
  }
  catch {
    return undefined
  }

  if (decoded.includes('\0') || decoded.includes('\\'))
    return undefined

  const relativeAsset = decoded.startsWith('/resources/assets/')
    ? decoded.slice('/resources/assets/'.length)
    : decoded.slice('/assets/'.length)
  if (!relativeAsset || relativeAsset.startsWith('/'))
    return undefined

  const root = resolve(viewsRoot)
  const baseDirs = decoded.startsWith('/resources/assets/')
    ? [join(root, 'resources/assets'), join(root, 'assets')]
    : [join(root, 'assets'), join(root, 'resources/assets')]

  for (const baseDir of baseDirs) {
    const candidate = resolve(baseDir, relativeAsset)
    const inside = candidate === baseDir || candidate.startsWith(`${baseDir}${sep}`)
    if (!inside) continue

    try {
      if (!existsSync(candidate) || statSync(candidate).isDirectory())
        continue
    }
    catch {
      continue
    }

    if (BUNDLED_ASSET_EXTENSIONS.has(extname(candidate).toLowerCase()) && bundleBrowserAsset) {
      const bundled = await bundleBrowserAsset(candidate, 'no-store')
      if (request.method === 'HEAD')
        return new Response(null, { status: bundled.status, headers: bundled.headers })

      return bundled
    }

    return new Response(request.method === 'HEAD' ? null : Bun.file(candidate), {
      headers: {
        'content-type': staticContentType(candidate),
        'cache-control': 'no-store',
      },
    })
  }

  return undefined
}

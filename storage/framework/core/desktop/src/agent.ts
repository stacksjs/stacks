import type { Server, WebSocketHandler } from 'bun'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { dirname, extname, isAbsolute, join, normalize, relative, sep } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { errorBody, internalServerErrorBody } from '@stacksjs/router/error-body'

/**
 * The process behind a desktop app that runs its own API (`macos.agent`): a
 * loopback HTTP server that serves the app's routes in process, with Craft's
 * AppKit host as its window.
 *
 * Only the host the agent started may call it. The host fetches
 * `/native/session` first and gets the session cookie (HttpOnly, so the
 * screens' JavaScript never holds it; SameSite=Strict, so another site's form
 * or fetch never sends it). Every other request must carry that cookie and
 * name this server in its Host header, so a DNS-rebinding page - whose Host
 * is its own name, not 127.0.0.1 - cannot pose as the app. The token is new
 * on every launch, so a cookie from an earlier run is worthless.
 */

export interface AgentHandler<T = unknown> {
  (request: Request, server?: Server<T>): Response | undefined | Promise<Response | undefined>
  websocket?: WebSocketHandler<T>
}

export interface DesktopAgentOptions<T = unknown> {
  /** Answers every authorized request: the app's routes and actions. */
  handler: AgentHandler<T>
  /** Optional WebSocket handler for authenticated loopback WebSocket upgrades (e.g. terminal data plane). */
  websocket?: WebSocketHandler<T>
  /** Shown by `/native/session`, for the host and for diagnostics. */
  name?: string
  version?: string
  /** The port to try first. Default: the one in `portFile`, else any free port. */
  port?: number
  /** Where the port is remembered, so the origin (and what the host keeps per origin) is the same on the next launch. */
  portFile?: string
  /** The session cookie's name. Default `stacks_desktop`. */
  cookieName?: string
  /** Static files served without a session (a web UI); an HTML page sets the session cookie, as `/native/session` does. */
  staticDir?: string
}

export interface DesktopAgent<T = unknown> {
  port: number
  /** `http://127.0.0.1:<port>`, what the host is given as `--api-url`. */
  url: string
  server: Server<T>
  /** The session in force. */
  readonly token: string
  /** Mint a new session; every cookie issued before it stops working. */
  rotateToken: () => string
  /** Mint a one-time launch token required to exchange `/native/session` for a session cookie. */
  mintLaunchToken: () => string
  stop: () => void
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.ts': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.vtt': 'text/vtt; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.map': 'application/json; charset=utf-8',
}

/** A fresh session token: 192 random bits. */
export function newAgentToken(): string {
  return randomBytes(24).toString('hex')
}

/** Whether a Host header names this agent: 127.0.0.1 or localhost, on its port. Nothing else, not even another loopback alias. */
export function isAgentHost(host: string | null, port: number): boolean {
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`
}

export function sessionCookie(name: string, token: string): string {
  return `${name}=${token}; Path=/; HttpOnly; SameSite=Strict`
}

function constantTimeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  if (left.length !== right.length)
    return false

  return timingSafeEqual(left, right)
}

/** Whether the request carries this session's cookie (compared in constant time). */
export function hasSessionCookie(request: Request, name: string, token: string): boolean {
  const cookies = request.headers.get('cookie')
  if (!cookies) return false

  for (const part of cookies.split(';')) {
    const trimmed = part.trim()
    const eq = trimmed.indexOf('=')
    if (eq === -1) continue

    const cookieName = trimmed.slice(0, eq).trim()
    const cookieVal = trimmed.slice(eq + 1).trim()
    if (cookieName === name && constantTimeEquals(cookieVal, token))
      return true
  }

  return false
}

/** The port remembered from the last launch, or 0 (any free port) when there is none worth trying. */
export function rememberedPort(portFile: string | undefined): number {
  if (!portFile) return 0

  try {
    const port = Number(readFileSync(portFile, 'utf8').trim())
    return Number.isInteger(port) && port > 1024 && port < 65536 ? port : 0
  }
  catch {
    return 0
  }
}

/**
 * A file under `root` for a request path, or null: `/about` is `about.html`,
 * then `about/index.html`, then the file itself. Never outside `root`. HTML is
 * not cached, so a rebuilt page is the one the next launch shows.
 */
export function staticFileResponse(root: string, pathname: string, options?: { acceptGzip?: boolean }): Response | null {
  const base = normalize(root)
  let realBase: string
  try { realBase = existsSync(base) ? realpathSync(base) : base }
  catch { return null }
  let clean: string
  try { clean = decodeURIComponent(pathname).replace(/\/+$/, '') || '/index' }
  catch { return null }
  if (clean.includes('\0')) return null

  const candidates = clean === '/index' ? ['index.html'] : [`${clean}.html`, `${clean}/index.html`, clean]

  for (const candidate of candidates) {
    const file = normalize(join(base, candidate))
    // `..` in a path is resolved before this check.
    if (file !== base && !file.startsWith(`${base}${sep}`)) continue

    try {
      const ext = extname(file)

      if (existsSync(file) && statSync(file).isFile()) {
        // Verify the canonical target stays inside `realBase` so symlinks cannot escape.
        const realFile = realpathSync(file)
        const rel = relative(realBase, realFile)
        if (rel.startsWith('..') || isAbsolute(rel)) continue

        const headers: Record<string, string> = { 'content-type': MIME[extname(realFile)] ?? 'application/octet-stream' }
        if (extname(realFile) === '.html') headers['cache-control'] = 'no-store'
        return new Response(Bun.file(realFile), { headers })
      }

      const gzFile = `${file}.gz`

      if (existsSync(gzFile) && statSync(gzFile).isFile()) {
        const realGz = realpathSync(gzFile)
        const rel = relative(realBase, realGz)
        if (rel.startsWith('..') || isAbsolute(rel)) continue

        const headers: Record<string, string> = {
          'content-type': MIME[ext] ?? 'application/octet-stream',
          'vary': 'Accept-Encoding',
        }
        if (ext === '.html') headers['cache-control'] = 'no-store'

        if (options?.acceptGzip) {
          headers['content-encoding'] = 'gzip'
          return new Response(Bun.file(realGz), { headers })
        }

        return new Response(gunzipSync(readFileSync(realGz)), { headers })
      }
    }
    catch {
      continue
    }
  }

  return null
}

/** The content type for a file name, by extension. */
export function staticContentType(file: string): string {
  return MIME[extname(file)] ?? 'application/octet-stream'
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } })
}

/** A refusal in the router's standard error shape (stacksjs/stacks#3361). */
const forbidden = (): Response => json(errorBody({ error: 'Forbidden', message: 'This request is not from the app.', status: 403 }), 403)

const AGENT_LAUNCH_TOKEN_TTL_MS = 60_000

export async function startDesktopAgent<T = unknown>(options: DesktopAgentOptions<T>): Promise<DesktopAgent<T>> {
  const cookieName = options.cookieName ?? 'stacks_desktop'
  let token = newAgentToken()
  let port = 0
  const pendingLaunchTokens = new Map<string, number>()

  function mintLaunchToken(): string {
    const launch = newAgentToken()
    pendingLaunchTokens.set(launch, Date.now() + AGENT_LAUNCH_TOKEN_TTL_MS)
    return launch
  }

  function consumeLaunchToken(offered: string | null): boolean {
    if (!offered) return false

    const now = Date.now()

    for (const [key, exp] of pendingLaunchTokens) {
      if (exp < now) pendingLaunchTokens.delete(key)
    }

    for (const [key, exp] of pendingLaunchTokens) {
      if (constantTimeEquals(key, offered)) {
        pendingLaunchTokens.delete(key)
        return exp >= now
      }
    }

    return false
  }

  function serveStatic(pathname: string, hasAuth: boolean): Response | null {
    if (!options.staticDir) return null

    const response = staticFileResponse(options.staticDir, pathname)
    // Only refresh the session cookie when the caller is already authenticated
    if (hasAuth && response?.headers.get('content-type')?.startsWith('text/html'))
      response.headers.set('set-cookie', sessionCookie(cookieName, token))
    return response
  }

  function hasBearerOrQueryToken(request: Request, url: URL): boolean {
    const authHeader = request.headers.get('authorization') ?? ''
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : ''
    const offered = bearer || (url.searchParams.get('token') ?? '')
    return offered.length > 0 && constantTimeEquals(offered, token)
  }

  async function fetch(request: Request, srv: Server<T>): Promise<Response | undefined> {
    const url = new URL(request.url)
    const host = request.headers.get('host')

    // AppKit's URLSession exchanges a one-time launch token (via header or query)
    // for the HttpOnly session cookie so arbitrary local processes cannot mint a
    // valid desktop session simply by hitting 127.0.0.1:<port>/native/session.
    if (url.pathname === '/native/session') {
      if (request.method !== 'GET') return json(errorBody({ error: 'Method Not Allowed', message: 'Fetch the session with GET.', status: 405 }), 405)
      if (!isAgentHost(host, port)) return forbidden()

      const offered = request.headers.get('x-stacks-launch-token') ?? url.searchParams.get('launch')
      const authorized = hasSessionCookie(request, cookieName, token) || consumeLaunchToken(offered)
      if (!authorized) return forbidden()

      const response = json({ name: options.name ?? null, version: options.version ?? null, renderer: 'appkit' })
      response.headers.set('set-cookie', sessionCookie(cookieName, token))
      return response
    }

    if (url.pathname === '/native/ws-token') {
      if (request.method !== 'GET') return json(errorBody({ error: 'Method Not Allowed', message: 'Fetch the WebSocket token with GET.', status: 405 }), 405)
      if (!isAgentHost(host, port)) return forbidden()
      if (!hasSessionCookie(request, cookieName, token)) return forbidden()

      return json({ token })
    }

    if (!isAgentHost(host, port)) return forbidden()

    const hasCookie = hasSessionCookie(request, cookieName, token)
    const hasAuth = hasCookie || hasBearerOrQueryToken(request, url)

    if (request.method === 'GET' && !url.pathname.startsWith('/api/') && !url.pathname.startsWith('/ws/')) {
      const file = serveStatic(url.pathname, hasCookie)
      if (file) return file
    }

    if (!hasAuth) return forbidden()

    try {
      return await options.handler(request, srv)
    }
    catch (error) {
      // The cause goes to the log, not to the page.
      const message = error instanceof Error ? error.message : String(error)
      console.error(`[agent] ${request.method} ${url.pathname}: ${message}`)
      return json(internalServerErrorBody(), 500)
    }
  }

  const wsHandler = options.websocket ?? options.handler.websocket
  const serve = (wanted: number): Server<T> => wsHandler
    ? Bun.serve<T>({
        hostname: '127.0.0.1',
        port: wanted,
        idleTimeout: 0,
        fetch,
        websocket: wsHandler,
      })
    : Bun.serve({
        hostname: '127.0.0.1',
        port: wanted,
        idleTimeout: 0,
        fetch: async (request, srv) => (await fetch(request, srv as unknown as Server<T>)) ?? new Response(null, { status: 404 }),
      }) as unknown as Server<T>
  const wanted = options.port ?? rememberedPort(options.portFile)
  let server: Server<T>

  try {
    server = serve(wanted)
  }
  catch (error) {
    // Taken by something else since the last launch: any free port will do,
    // at the cost of the origin changing once.
    if (wanted === 0) throw error

    server = serve(0)
  }

  port = server.port ?? 0

  if (options.portFile) {
    try {
      mkdirSync(dirname(options.portFile), { recursive: true })
      writeFileSync(options.portFile, String(port))
    }
    catch {}
  }

  return {
    port,
    url: `http://127.0.0.1:${port}`,
    server,
    get token() { return token },
    rotateToken() {
      token = newAgentToken()
      return token
    },
    mintLaunchToken,
    stop() {
      server.stop(true)
    },
  }
}

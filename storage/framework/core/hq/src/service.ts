import type { ConnectCodeStore } from './connect-codes'
import type { MeterPolicy, MeterPolicyName } from './policy'
import type { UsageReport } from './types'
import { confirmationCode, confirmationMatches } from './confirm'
import { isAnyPeriod, periodOf } from './period'
import { evaluate } from './policy'

export * from './confirm'
export * from './connect-codes'
export type { UsageReport } from './types'

/**
 * The three endpoints every HQ service answers the same way:
 *
 *   POST /api/cli/connect          -> { code, approveUrl, confirmCode }
 *   GET  /api/cli/connect/{code}   -> pending | { project, ingestKey, readKey, dashboardUrl }
 *                                     (or { project, licenseKey, dashboardUrl } from a licence-only service)
 *   GET  /api/v1/usage  (read key) -> { meter, used, limit, period, state, upgradeUrl }[]
 *
 * Nothing here knows a router or a database. A service implements
 * `HqServiceAdapter` over its own users, projects and keys, and mounts the
 * handlers in its own `routes/hq.ts`. Accounts stay the service's: no
 * identity crosses from one service to another.
 */

export interface ConnectProject {
  id: string
  name: string
}

export interface ConnectGrant {
  project: ConnectProject
  /** The key the app's SDK writes with. */
  ingestKey: string
  /** The key the app's dashboard reads with. Server-side only. */
  readKey: string
  dashboardUrl: string
}

/**
 * What a service with no keys hands over instead.
 *
 * Some services take no data from the app at all: the product runs inside the
 * app, and the one thing an account gives it is a licence key. Such a service
 * answers this from `provision`, leaves `authenticateReadKey` and `usage` off
 * its adapter, and has no usage route.
 */
export interface LicenseGrant {
  project: ConnectProject
  /** The licence the app stores. What it means, and whether anything checks it, is the service's own. */
  licenseKey: string
  dashboardUrl: string
}

export type HqGrant = ConnectGrant | LicenseGrant

/** Whether an approved connect carried a licence rather than keys. */
export function isLicenseGrant(grant: HqGrant): grant is LicenseGrant {
  return typeof (grant as LicenseGrant).licenseKey === 'string'
}

export interface ConnectRequest {
  /** The app's name as the CLI sent it; the project is created or reused under it. */
  app: string
}

/** Who a read key speaks for. */
export interface ReadPrincipal {
  /** The account usage is metered against. */
  owner: string
  project?: string
}

export interface MeterReading {
  meter: string
  used: number
  limit: number | null
  /** Defaults to soft ingest. */
  policy?: MeterPolicy | MeterPolicyName
  /** Defaults to the current period. */
  period?: string
}

export interface HqServiceAdapter<User = unknown> {
  /** `bughq`, `loghq`, ... Used in messages only. */
  service: string
  /** The page a signed-in user approves a connect on. It receives the code. */
  approveUrl: (code: string) => string
  /** Where this service sells its plan. */
  upgradeUrl: string | ((principal: ReadPrincipal) => string)
  codes: ConnectCodeStore
  /**
   * Create, or reuse, the project named after the app for this user and
   * answer its keys. Called once per approval, and must be safe to repeat.
   */
  provision: (user: User, request: ConnectRequest) => Promise<ConnectGrant | LicenseGrant>
  /** Resolve a presented read key, or `null`. Compare in constant time. Omit, with `usage`, on a licence-only service. */
  authenticateReadKey?: (readKey: string) => Promise<ReadPrincipal | null>
  /** The principal's standing on every meter this service has. */
  usage?: (principal: ReadPrincipal) => Promise<readonly MeterReading[]>
}

export interface HqServiceOptions {
  /** How long a code may wait for approval and collection. Default ten minutes. */
  codeTtlMs?: number
  /**
   * Maximum failed confirmation attempts per connect code before lockout.
   * Defaults to 5 to block brute-forcing the 6-char confirmation code while
   * allowing a few human typos.
   */
  maxConfirmationAttempts?: number
  /**
   * How long an in-flight `'approving'` claim may stay active before another
   * worker can reclaim it after a crash. Defaults to 30 seconds.
   */
  claimTimeoutMs?: number
  /**
   * Secret key used for HMAC-SHA256 derivation of confirmation codes.
   * Defaults to `HQ_CONNECT_SECRET` / `APP_KEY` or a per-process random secret.
   */
  confirmationSecret?: string
  now?: () => Date
}

/** The request shape the handlers read. A Fetch `Request` and bun-router's `EnhancedRequest` both fit directly. */
export interface HqRequest {
  url: string
  method?: string
  headers: { get: (name: string) => string | null }
  json?: () => Promise<unknown>
  /** Pre-parsed JSON body attached by `@stacksjs/router` after reading the stream. */
  jsonBody?: unknown
  params?: Readonly<Record<string, string | undefined>>
  /** Param accessor on `@stacksjs/router`'s `EnhancedRequest`. */
  getParam?: (name: string) => string | undefined
}

export type ConnectPollResponse
  = | { status: 'pending' }
    | { status: 'expired' }
    | ({ status: 'approved' } & ConnectGrant)
    | ({ status: 'approved' } & LicenseGrant)

export type ApproveFailureReason = 'expired' | 'already_approved' | 'confirmation_mismatch' | 'too_many_attempts'

export type ApproveResult
  = | { ok: true, project: ConnectProject, reason?: undefined }
    | { ok: false, reason: ApproveFailureReason, project?: undefined }

export interface ConnectDescription {
  app: string
  expiresAt: number
}

export interface HqRoute {
  method: 'GET' | 'POST'
  /** Path with `{param}` segments, as bun-router spells them. */
  path: string
  handler: (request: HqRequest) => Promise<Response>
}

export interface HqService<User = unknown> {
  /** `POST /api/cli/connect` */
  startConnect: (request: HqRequest) => Promise<Response>
  /** `GET /api/cli/connect/{code}`. The code is read from `request.params`, else the last path segment. */
  pollConnect: (request: HqRequest, code?: string) => Promise<Response>
  /** What the approve page shows before the user confirms. `null` once expired, approved or unknown. */
  describeConnect: (code: string) => Promise<ConnectDescription | null>
  /**
   * Call from the approve page's action, with the signed-in user and the
   * confirmation code they typed off their terminal. Nothing is provisioned
   * and the code stays pending when it does not match (`confirmation_mismatch`),
   * so the person can try again. Limit the attempts per person in the router.
   */
  approveConnect: (code: string, user: User, confirmation: unknown) => Promise<ApproveResult>
  /** `GET /api/v1/usage`. Answers 404 on a service whose adapter has no `usage`. */
  usage: (request: HqRequest) => Promise<Response>
  /** The routes, to register one by one: three, or the two connect routes on a licence-only service. */
  routes: HqRoute[]
  /** Dispatch a request to whichever route it matches; `null` when none does. */
  handle: (request: HqRequest) => Promise<Response | null>
}

export const CONNECT_PATH = '/api/cli/connect'
export const USAGE_PATH = '/api/v1/usage'

const encoder = new TextEncoder()
const CODE = /^[\w-]{32,128}$/

function base64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes)
    binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'))
  const bytes = new Uint8Array(new ArrayBuffer(binary.length))
  for (let i = 0; i < binary.length; i++)
    bytes[i] = binary.charCodeAt(i)
  return bytes
}

/** SHA-256 of a connect code, hex. This, never the code, is what a store holds. */
export async function hashConnectCode(code: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(`hq-connect-code:${code}`)))
  return [...digest].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

async function grantKey(code: string): Promise<CryptoKey> {
  const material = await crypto.subtle.digest('SHA-256', encoder.encode(`hq-connect-grant:${code}`))
  return crypto.subtle.importKey('raw', material, 'AES-GCM', false, ['encrypt', 'decrypt'])
}

async function sealGrant(code: string, grant: ConnectGrant | LicenseGrant): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)))
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await grantKey(code), encoder.encode(JSON.stringify(grant))))
  return `${base64Url(iv)}.${base64Url(sealed)}`
}

async function openGrant(code: string, sealed: string): Promise<ConnectGrant | LicenseGrant | null> {
  try {
    const [iv, body] = sealed.split('.')
    if (!iv || !body)
      return null

    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64Url(iv) }, await grantKey(code), fromBase64Url(body))
    return JSON.parse(new TextDecoder().decode(plain)) as ConnectGrant | LicenseGrant
  }
  catch {
    return null
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    // Codes and keys travel in these bodies; nothing between here and the CLI may keep one.
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  })
}

function appName(value: unknown): string {
  const name = typeof value === 'string' ? value.replace(/[^\w .-]/g, '').trim().slice(0, 64) : ''
  return name || 'app'
}

function pathOf(request: HqRequest): string {
  try {
    return new URL(request.url, 'http://localhost').pathname.replace(/\/+$/, '') || '/'
  }
  catch {
    return ''
  }
}

function bearer(request: HqRequest): string | null {
  const header = request.headers.get('authorization') ?? ''
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim())
  return match?.[1] ?? null
}

export function createHqService<User = unknown>(adapter: HqServiceAdapter<User>, options: HqServiceOptions = {}): HqService<User> {
  const now = options.now ?? (() => new Date())
  const ttl = options.codeTtlMs ?? 10 * 60 * 1000
  const maxAttempts = Math.max(1, Math.floor(options.maxConfirmationAttempts ?? 5))
  const claimTimeoutMs = Math.max(1000, Math.floor(options.claimTimeoutMs ?? 30_000))
  const confirmSecret = options.confirmationSecret
  const MAX_TRACKED_ATTEMPTS = 10_000
  const failedAttempts = new Map<string, { count: number, expiresAt: number }>()
  const claiming = new Set<string>()

  function pruneFailedAttempts(at: number): void {
    for (const [hash, entry] of failedAttempts) {
      if (entry.expiresAt <= at)
        failedAttempts.delete(hash)
    }

    while (failedAttempts.size > MAX_TRACKED_ATTEMPTS) {
      const oldest = failedAttempts.keys().next().value
      if (oldest === undefined)
        break

      failedAttempts.delete(oldest)
    }
  }

  /** A record that exists and has time left, else null. */
  async function live(code: string) {
    if (!CODE.test(code))
      return null

    const codeHash = await hashConnectCode(code)
    const record = await adapter.codes.find(codeHash)
    return record && record.expiresAt > now().getTime() ? record : null
  }

  async function startConnect(request: HqRequest): Promise<Response> {
    let body: unknown

    if (request.jsonBody !== undefined) {
      body = request.jsonBody
    }
    else {
      try {
        body = await request.json?.()
      }
      catch { /* a connect with no readable body still gets a code */ }
    }

    const code = base64Url(crypto.getRandomValues(new Uint8Array(32)))
    const at = now().getTime()
    pruneFailedAttempts(at)
    await adapter.codes.prune(at).catch(() => {})
    await adapter.codes.create({
      codeHash: await hashConnectCode(code),
      app: appName((body as { app?: unknown } | null | undefined)?.app),
      status: 'pending',
      sealedGrant: null,
      expiresAt: at + ttl,
    })
    // `confirmCode` goes to the caller that asked for the code and to nobody
    // else: the approve page never shows it (see `confirm.ts`).
    return json({ code, approveUrl: adapter.approveUrl(code), confirmCode: await confirmationCode(code, confirmSecret) }, 201)
  }

  async function describeConnect(code: string): Promise<{ app: string, expiresAt: number } | null> {
    const record = await live(code)
    if (!record || record.status !== 'pending')
      return null

    const attempts = failedAttempts.get(record.codeHash)
    if (attempts && attempts.count >= maxAttempts)
      return null

    return { app: record.app, expiresAt: record.expiresAt }
  }

  async function approveConnect(code: string, user: User, confirmation: unknown): Promise<ApproveResult> {
    const at = now().getTime()
    pruneFailedAttempts(at)

    const record = await live(code)
    if (!record)
      return { ok: false, reason: 'expired' }
    if (record.status === 'locked')
      return { ok: false, reason: 'too_many_attempts' }
    if (record.status === 'approved')
      return { ok: false, reason: 'already_approved' }
    if (record.status === 'approving' && !adapter.codes.claim)
      return { ok: false, reason: 'already_approved' }

    const existingAttempts = failedAttempts.get(record.codeHash)
    if (existingAttempts && existingAttempts.count >= maxAttempts)
      return { ok: false, reason: 'too_many_attempts' }

    if (!await confirmationMatches(code, confirmation, confirmSecret)) {
      const nextCount = adapter.codes.recordFailedAttempt
        ? await adapter.codes.recordFailedAttempt(record.codeHash, maxAttempts)
        : (existingAttempts?.count ?? 0) + 1
      failedAttempts.set(record.codeHash, { count: nextCount, expiresAt: record.expiresAt })
      if (nextCount >= maxAttempts)
        return { ok: false, reason: 'too_many_attempts' }

      return { ok: false, reason: 'confirmation_mismatch' }
    }

    // Atomically claim the pending connect code (or reclaim a stale 'approving'
    // claim after a worker crash) BEFORE provisioning resources.
    if (claiming.has(record.codeHash))
      return { ok: false, reason: 'already_approved' }

    claiming.add(record.codeHash)
    let claimToken: string | null = null

    try {
      if (adapter.codes.claim) {
        claimToken = await adapter.codes.claim(record.codeHash, { now: at, staleBefore: at - claimTimeoutMs })
        if (!claimToken)
          return { ok: false, reason: 'already_approved' }
      }

      let grant: ConnectGrant | LicenseGrant

      try {
        grant = await adapter.provision(user, { app: record.app })
      }
      catch (error) {
        if (claimToken && adapter.codes.releaseClaim)
          await adapter.codes.releaseClaim(record.codeHash, claimToken).catch(() => {})
        throw error
      }

      const sealed = await sealGrant(code, grant)
      const approved = claimToken && adapter.codes.completeApproval
        ? await adapter.codes.completeApproval(record.codeHash, claimToken, sealed)
        : await adapter.codes.approve(record.codeHash, sealed)
      if (!approved)
        return { ok: false, reason: 'already_approved' }

      failedAttempts.delete(record.codeHash)
      return { ok: true, project: grant.project }
    }
    finally {
      claiming.delete(record.codeHash)
    }
  }

  function safeDecode(segment: string): string {
    try { return decodeURIComponent(segment) }
    catch { return '' }
  }

  async function pollConnect(request: HqRequest, given?: string): Promise<Response> {
    const code = given ?? request.getParam?.('code') ?? request.params?.code ?? safeDecode(pathOf(request).split('/').pop() ?? '')
    const expired = (): Response => json({ status: 'expired' } satisfies ConnectPollResponse, 404)
    const record = await live(code)
    if (!record || record.status === 'locked')
      return expired()
    if (record.status === 'pending' || record.status === 'approving')
      return json({ status: 'pending' } satisfies ConnectPollResponse)

    // Approved: hand the keys over exactly once. Whoever loses the take, or
    // asks again, is told the code is gone.
    const taken = await adapter.codes.consume(record.codeHash)
    const grant = taken?.sealedGrant ? await openGrant(code, taken.sealedGrant) : null
    if (!grant)
      return expired()

    return json({ status: 'approved', ...grant } satisfies ConnectPollResponse)
  }

  const metered = Boolean(adapter.authenticateReadKey && adapter.usage)

  async function usage(request: HqRequest): Promise<Response> {
    if (!adapter.authenticateReadKey || !adapter.usage)
      return json({ error: 'not found' }, 404)

    const key = bearer(request)
    const principal = key ? await adapter.authenticateReadKey(key) : null
    if (!principal)
      return json({ error: 'unauthorized' }, 401)

    const upgradeUrl = typeof adapter.upgradeUrl === 'function' ? adapter.upgradeUrl(principal) : adapter.upgradeUrl
    const period = periodOf(now())
    const reports: UsageReport[] = (await adapter.usage(principal)).map((reading) => {
      const evaluation = evaluate(reading.used, reading.limit, reading.policy)
      return {
        meter: reading.meter,
        used: evaluation.used,
        limit: evaluation.limit,
        period: isAnyPeriod(reading.period) ? reading.period : period,
        state: evaluation.state,
        upgradeUrl,
      }
    })
    return json(reports)
  }

  const routes: HqRoute[] = [
    { method: 'POST', path: CONNECT_PATH, handler: startConnect },
    { method: 'GET', path: `${CONNECT_PATH}/{code}`, handler: request => pollConnect(request) },
    ...(metered ? [{ method: 'GET' as const, path: USAGE_PATH, handler: usage }] : []),
  ]

  async function handle(request: HqRequest): Promise<Response | null> {
    const method = (request.method ?? 'GET').toUpperCase()
    const path = pathOf(request)
    if (method === 'POST' && path === CONNECT_PATH)
      return startConnect(request)
    if (method === 'GET' && path.startsWith(`${CONNECT_PATH}/`) && !path.slice(CONNECT_PATH.length + 1).includes('/'))
      return pollConnect(request, safeDecode(path.slice(CONNECT_PATH.length + 1)))
    if (metered && method === 'GET' && path === USAGE_PATH)
      return usage(request)

    return null
  }

  return { startConnect, pollConnect, describeConnect, approveConnect, usage, routes, handle }
}

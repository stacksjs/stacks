import type { HqServiceName } from './registry'
import type { UsageReport, UsageState } from './types'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { isAnyPeriod } from './period'
import { HQ_SERVICE_REGISTRY } from './registry'

const NATIVE_FETCH = globalThis.fetch
const DEFAULT_MAX_RESPONSE_BYTES = 5 * 1024 * 1024
const textDecoder = new TextDecoder()
const textEncoder = new TextEncoder()

export type { UsageReport, UsageState } from './types'
export { parseUsageHeader, USAGE_HEADER } from './usage-header'
export type { UsageHeader } from './usage-header'

/**
 * Typed readers an app uses to call the HQ services it connected to, each
 * with that service's own read key.
 *
 * One rule governs everything here: a reader NEVER throws into the caller.
 * These run while an app renders its own dashboard, and a service being slow,
 * down or misconfigured must cost that page a panel, not the page. Every
 * failure is a typed `HqUnavailable` value.
 */

export type { HqServiceName } from './registry'

export interface HqServiceConfig {
  /** The service's origin, e.g. `https://bughq.example`. */
  url: string
  /** That service's read key. Server-side only. */
  readKey: string
  /** The project (or site) id the key was issued for. Needed by project-scoped readers. */
  project?: string
}

export interface HqClientOptions {
  services: Partial<Readonly<Record<HqServiceName, HqServiceConfig | null | undefined>>>
  /** Default 3 seconds. A dashboard panel is not worth waiting longer for. */
  timeoutMs?: number
  /** Maximum JSON response body size in bytes. Default 5 MiB. */
  maxResponseBytes?: number
  /** Allow private/internal/loopback HQ service hosts (disabled by default for SSRF safety). */
  allowPrivateHosts?: boolean
  /** Optional DNS resolver override for deterministic SSRF tests. */
  resolve?: (hostname: string) => Promise<readonly string[]>
  fetch?: (input: string, init?: RequestInit) => Promise<Response>
}

export type HqUnavailableReason
  /** No url or read key (or, for a project reader, no project) is configured. */
  = | 'not_configured'
  /** The read key was refused. */
    | 'unauthorized'
    | 'timeout'
    | 'network'
  /** The service answered with a status that is neither 2xx nor an auth refusal. */
    | 'http'
  /** A 2xx whose body was not the documented shape. */
    | 'bad_response'

export interface HqUnavailable {
  ok: false
  unavailable: true
  service: HqServiceName
  reason: HqUnavailableReason
  status?: number
  message: string
  data?: undefined
}

export type HqResult<T>
  = | { ok: true, data: T, unavailable?: false, reason?: undefined, status?: undefined, message?: undefined }
    | HqUnavailable

/** LogHQ `GET /api/projects/{project}/logs`. */
export interface LogQuery {
  /** One level, or several: `['error', 'critical']`. */
  level?: string | readonly string[]
  channel?: string
  environment?: string
  trace?: string
  request?: string
  /** Case-insensitive substring of the message. */
  search?: string
  /** Keyset cursor: entries older than this timestamp. Pass the previous page's `nextCursor`. */
  before?: string
  /** 1 to 200; the service defaults to 100. */
  limit?: number
}

export interface LogEntry {
  id: string
  level: string
  message: string
  channel: string | null
  environment: string | null
  release: string | null
  framework: string | null
  host: string | null
  timestamp: string
  createdAt: string | null
  traceId: string | null
  requestId: string | null
}

export interface LogPage {
  logs: LogEntry[]
  nextCursor: string | null
}

export interface LogReader {
  list: (query?: LogQuery) => Promise<HqResult<LogPage>>
}

export interface IssueTagFilter {
  readonly key: string
  readonly value: string | number
}

/** BugHQ `GET /api/projects/{project}/issues`. */
export interface IssueQuery {
  /** e.g. `unresolved`, `resolved`. Omit for every status. */
  status?: string
  /**
   * Filter by a `key:value` tag string, multiple tag strings, or an object
   * `{ key: 'team', value: 42 }` matching `setErrorTag('team', 42)`.
   */
  tag?: string | readonly string[] | IssueTagFilter
  /** Only return issues seen since this ISO timestamp or date. */
  since?: string
  /** With `tag`: the window of events, in days (BugHQ takes 1 to 90, 14 by default). */
  sinceDays?: number
  /** Maximum number of issues to return. */
  limit?: number
}

export interface Issue {
  id: string
  title: string
  culprit: string | null
  errorType: string | null
  level: string | null
  status: string
  count: number
  firstSeen: string | null
  lastSeen: string | null
  /** With a `tag` query: how many of the issue's events in the window carried the tag, and the latest. */
  tagCount?: number
  tagLastSeen?: string | null
}

export interface IssueReader {
  list: (query?: IssueQuery) => Promise<HqResult<Issue[]>>
}

/** AnalyticsHQ `GET /api/v1/sites/{site}/summary`. */
export interface AnalyticsQuery {
  /** ISO dates, inclusive. */
  from?: string
  to?: string
}

export interface AnalyticsTopPage {
  path: string
  pageviews: number
}

export interface AnalyticsSummary {
  pageviews: number
  visitors: number
  topPages: AnalyticsTopPage[]
}

export interface AnalyticsReader {
  summary: (query?: AnalyticsQuery) => Promise<HqResult<AnalyticsSummary>>
}

export type UptimeMonitorStatus = 'up' | 'down' | 'paused' | 'unknown'

/** StatusHQ `GET /api/v1/monitors`. */
export interface UptimeMonitor {
  id: string
  name: string
  url: string | null
  /** A degraded monitor is `down` here; `degraded` tells the two apart. */
  status: UptimeMonitorStatus
  /** Only part of what the monitor checks is failing, e.g. 2 of an app's 359 routes. */
  degraded: boolean
  /** Over the service's default window, 0 to 100. */
  uptimePercent: number | null
  lastCheckedAt: string | null
}

export interface UptimeReader {
  monitors: () => Promise<HqResult<UptimeMonitor[]>>
}

/** CommsHQ `GET /api/v1/summary`. */
export interface CommsSummary {
  sent: number
  delivered: number
  bounced: number
  contacts: number
}

export interface CommsReader {
  summary: () => Promise<HqResult<CommsSummary>>
}

/** HQ.support `GET /api/v1/projects/{project}/conversations`. */
export interface SupportConversationQuery {
  status?: string
  cursor?: string
  /** @deprecated Use `cursor` instead. */
  before?: string
  /** 1 to 100. */
  limit?: number
}

/** A summary only. Message bodies and customer details stay in HQ.support. */
export interface SupportConversationSummary {
  id: string
  subject: string
  status: string
  customerId: string | null
  updatedAt: string
  unreadCount: number
}

export interface SupportConversationPage {
  conversations: SupportConversationSummary[]
  nextCursor: string | null
}

export interface SupportReader {
  conversations: (query?: SupportConversationQuery) => Promise<HqResult<SupportConversationPage>>
}

/** MapsHQ `GET /api/v1/projects/{project}/summary` (or `/api/v1/summary`). */
export interface MapsSummaryQuery {
  /** ISO dates, inclusive. */
  from?: string
  to?: string
}

export interface MapsSummary {
  geocodes: number
  reverseGeocodes: number
  suggestions: number
  tiles: number
  requests: number
}

export interface MapsReader {
  summary: (query?: MapsSummaryQuery) => Promise<HqResult<MapsSummary>>
  usage: () => Promise<HqResult<UsageReport[]>>
}

/**
 * Resolve the MapsHQ dashboard/service origin from explicit config or
 * `MAPSHQ_URL`, falling back to the registry default (`https://mapshq.org`).
 * Use `resolveMapsHqApiUrl()` for the geocoding/tiles API host (`ts-maps`).
 */
export function resolveMapsHqUrl(
  explicitUrl?: string,
  env: Readonly<Record<string, string | undefined>> = typeof process !== 'undefined' ? process.env : {},
): string {
  const raw = explicitUrl?.trim()
    || env.MAPSHQ_URL?.trim()
    || HQ_SERVICE_REGISTRY.mapshq.defaultUrl
  return raw.replace(/\/+$/, '')
}

/**
 * Resolve the MapsHQ API origin (for `ts-maps` geocoding, routing, and tiles)
 * from explicit config or `MAPSHQ_API_URL`, falling back to the registry's
 * `apiUrl` (`https://api.mapshq.org`). Keeps `MAPSHQ_URL` strictly for the
 * MapsHQ dashboard (stacksjs/stacks#3758).
 */
export function resolveMapsHqApiUrl(
  explicitUrl?: string,
  env: Readonly<Record<string, string | undefined>> = typeof process !== 'undefined' ? process.env : {},
): string {
  const raw = explicitUrl?.trim()
    || env.MAPSHQ_API_URL?.trim()
    || HQ_SERVICE_REGISTRY.mapshq.apiUrl
    || 'https://api.mapshq.org'
  return raw.replace(/\/+$/, '')
}

export interface HqClient {
  /** `GET /api/v1/usage` on one service. */
  getUsage: (service: HqServiceName) => Promise<HqResult<UsageReport[]>>
  logs: LogReader
  issues: IssueReader
  analytics: AnalyticsReader
  uptime: UptimeReader
  comms: CommsReader
  support: SupportReader
  maps: MapsReader
}

const STATES: ReadonlySet<string> = new Set<UsageState>(['ok', 'warn', 'over', 'sampled'])
const MONITOR_STATUSES: ReadonlySet<string> = new Set<UptimeMonitor['status']>(['up', 'down', 'paused', 'unknown'])

type Row = Record<string, unknown>

function isRow(value: unknown): value is Row {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(value: unknown): string | null {
  if (value instanceof Date)
    return value.toISOString()

  return value === null || value === undefined ? null : String(value)
}

function toUsageReport(value: unknown): UsageReport | null {
  if (!isRow(value) || typeof value.meter !== 'string' || !value.meter.trim()
    || typeof value.used !== 'number' || !Number.isSafeInteger(value.used) || value.used < 0)
    return null
  if (!(value.limit === null || (typeof value.limit === 'number' && Number.isSafeInteger(value.limit) && value.limit >= 0)))
    return null
  if (typeof value.state !== 'string' || !STATES.has(value.state) || !isAnyPeriod(value.period) || typeof value.upgradeUrl !== 'string')
    return null

  return { meter: value.meter, used: value.used, limit: value.limit, period: value.period, state: value.state as UsageState, upgradeUrl: value.upgradeUrl }
}

function toLogEntry(value: unknown): LogEntry | null {
  if (!isRow(value) || value.id == null || value.message == null)
    return null

  return {
    id: String(value.id),
    level: text(value.level) ?? 'info',
    message: String(value.message),
    channel: text(value.channel),
    environment: text(value.environment),
    release: text(value.release),
    framework: text(value.framework),
    host: text(value.host),
    timestamp: text(value.timestamp) ?? '',
    createdAt: text(value.created_at),
    traceId: text(value.trace_id),
    requestId: text(value.request_id),
  }
}

function toIssue(value: unknown): Issue | null {
  if (!isRow(value) || value.id == null)
    return null

  return {
    id: String(value.id),
    title: text(value.title) ?? '',
    culprit: text(value.culprit),
    errorType: text(value.error_type),
    level: text(value.level),
    status: text(value.status) ?? 'unresolved',
    count: Number(value.count ?? 0) || 0,
    firstSeen: text(value.first_seen),
    lastSeen: text(value.last_seen),
    ...(value.tag_count == null ? {} : { tagCount: Number(value.tag_count) || 0, tagLastSeen: text(value.tag_last_seen) }),
  }
}

function toSupportConversation(value: unknown): SupportConversationSummary | null {
  if (!isRow(value) || typeof value.id !== 'string' || !value.id || typeof value.subject !== 'string'
    || typeof value.status !== 'string' || !value.status || typeof value.updated_at !== 'string'
    || !Number.isFinite(Date.parse(value.updated_at)) || !(value.customer_id === null || typeof value.customer_id === 'string')
    || !Number.isSafeInteger(value.unread_count) || (value.unread_count as number) < 0)
    return null

  return {
    id: value.id,
    subject: value.subject,
    status: value.status,
    customerId: value.customer_id as string | null,
    updatedAt: value.updated_at,
    unreadCount: value.unread_count as number,
  }
}

function nonNegativeNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

function toTopPage(value: unknown): { path: string, pageviews: number } | null {
  if (!isRow(value) || typeof value.path !== 'string')
    return null

  const pageviews = nonNegativeNumber(value.pageviews)
  return pageviews === null ? null : { path: value.path, pageviews }
}

function toAnalyticsSummary(value: unknown): AnalyticsSummary | null {
  if (!isRow(value))
    return null

  const pageviews = nonNegativeNumber(value.pageviews)
  const visitors = nonNegativeNumber(value.visitors)
  const topPages = all(value.topPages ?? [], toTopPage)
  if (pageviews === null || visitors === null || topPages === null)
    return null

  return { pageviews, visitors, topPages }
}

function toUptimeMonitor(value: unknown): UptimeMonitor | null {
  if (!isRow(value) || value.id == null || typeof value.name !== 'string')
    return null

  const status = typeof value.status === 'string' && MONITOR_STATUSES.has(value.status)
    ? value.status as UptimeMonitor['status']
    : null
  if (!status)
    return null

  const rawPercent = value.uptimePercent ?? value.uptime_percent
  if (!(rawPercent === null || rawPercent === undefined || (typeof rawPercent === 'number' && Number.isFinite(rawPercent))))
    return null

  return {
    id: String(value.id),
    name: value.name,
    url: text(value.url),
    status,
    degraded: status === 'down' && (value.rawStatus ?? value.raw_status) === 'degraded',
    uptimePercent: rawPercent === undefined ? null : rawPercent,
    lastCheckedAt: text(value.lastCheckedAt ?? value.last_checked_at),
  }
}

function toCommsSummary(value: unknown): CommsSummary | null {
  if (!isRow(value))
    return null

  const sent = nonNegativeNumber(value.sent)
  const delivered = nonNegativeNumber(value.delivered)
  const bounced = nonNegativeNumber(value.bounced)
  const contacts = nonNegativeNumber(value.contacts)
  if (sent === null || delivered === null || bounced === null || contacts === null)
    return null

  return { sent, delivered, bounced, contacts }
}

function toMapsSummary(value: unknown): MapsSummary | null {
  if (!isRow(value))
    return null

  const hasAnyMetric = value.geocodes !== undefined
    || value.geocode_requests !== undefined
    || value.reverseGeocodes !== undefined
    || value.reverse_geocodes !== undefined
    || value.reverse_requests !== undefined
    || value.suggestions !== undefined
    || value.suggest_requests !== undefined
    || value.tiles !== undefined
    || value.tile_requests !== undefined
    || value.requests !== undefined
    || value.total_requests !== undefined
  if (!hasAnyMetric)
    return null

  const geocodes = nonNegativeNumber(value.geocodes ?? value.geocode_requests ?? 0)
  const reverseGeocodes = nonNegativeNumber(value.reverseGeocodes ?? value.reverse_geocodes ?? value.reverse_requests ?? 0)
  const suggestions = nonNegativeNumber(value.suggestions ?? value.suggest_requests ?? 0)
  const tiles = nonNegativeNumber(value.tiles ?? value.tile_requests ?? 0)
  if (geocodes === null || reverseGeocodes === null || suggestions === null || tiles === null)
    return null

  const rawRequests = value.requests ?? value.total_requests
  const requests = rawRequests === undefined
    ? geocodes + reverseGeocodes + suggestions + tiles
    : nonNegativeNumber(rawRequests)
  if (requests === null)
    return null

  return { geocodes, reverseGeocodes, suggestions, tiles, requests }
}

/** Every element must convert, or the whole body is not the documented shape. */
function all<T>(values: unknown, convert: (value: unknown) => T | null): T[] | null {
  if (!Array.isArray(values))
    return null

  const out: T[] = []

  for (const value of values) {
    const converted = convert(value)
    if (converted === null)
      return null

    out.push(converted)
  }

  return out
}

function parseHqIpv4(host: string): [number, number, number, number] | null {
  const parts = host.split('.')
  if (parts.length !== 4)
    return null

  const out: number[] = []

  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part))
      return null

    const n = Number(part)
    if (n < 0 || n > 255)
      return null

    out.push(n)
  }

  return out as [number, number, number, number]
}

function isBlockedHqIpv4([a, b, c]: [number, number, number, number]): boolean {
  return a === 0 || a === 10 || a === 127
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 0 && (c === 0 || c === 2))
    || (a === 192 && b === 88 && c === 99)
    || (a === 192 && b === 168)
    || (a === 198 && (b === 18 || b === 19))
    || (a === 198 && b === 51 && c === 100)
    || (a === 203 && b === 0 && c === 113)
    || a >= 224
}

function parseHqIpv6Groups(address: string): number[] | null {
  let text = address.toLowerCase()
  const zone = text.indexOf('%')
  if (zone !== -1)
    text = text.slice(0, zone)
  const dotted = text.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/)

  if (dotted) {
    const v4 = parseHqIpv4(dotted[2]!)
    if (!v4)
      return null

    text = `${dotted[1]}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`
  }

  const halves = text.split('::')
  if (halves.length > 2)
    return null

  const head = halves[0] ? halves[0].split(':') : []
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const missing = 8 - head.length - tail.length
  if ((halves.length === 1 && missing !== 0) || missing < 0)
    return null

  const groups = [...head, ...Array.from({ length: halves.length === 2 ? missing : 0 }, () => '0'), ...tail]
  if (groups.length !== 8 || groups.some(g => !/^[0-9a-f]{1,4}$/.test(g)))
    return null

  return groups.map(g => Number.parseInt(g, 16))
}

function isBlockedHqIp(ip: string): boolean {
  const unwrapped = ip.trim().replace(/^\[|\]$/g, '')
  const family = isIP(unwrapped.split('%')[0]!)

  if (family === 4) {
    const v4 = parseHqIpv4(unwrapped)
    return v4 ? isBlockedHqIpv4(v4) : true
  }

  if (family === 6) {
    const g = parseHqIpv6Groups(unwrapped)
    if (!g)
      return true

    const embedded: [number, number, number, number] = [(g[6]! >> 8) & 0xFF, g[6]! & 0xFF, (g[7]! >> 8) & 0xFF, g[7]! & 0xFF]
    if (g.slice(0, 6).every(n => n === 0))
      return true
    if (g.slice(0, 5).every(n => n === 0) && g[5] === 0xFFFF)
      return isBlockedHqIpv4(embedded)
    if (g.slice(0, 4).every(n => n === 0) && g[4] === 0xFFFF && g[5] === 0)
      return true
    if (g[0] === 0x64 && g[1] === 0xFF9B && g[2] === 0x0001)
      return true
    if (g[0] === 0x64 && g[1] === 0xFF9B && g.slice(2, 6).every(n => n === 0))
      return isBlockedHqIpv4(embedded)
    if (g[0] === 0x2002)
      return isBlockedHqIpv4([(g[1]! >> 8) & 0xFF, g[1]! & 0xFF, (g[2]! >> 8) & 0xFF, g[2]! & 0xFF])

    return (g[0]! & 0xFE00) === 0xFC00
      || (g[0]! & 0xFFC0) === 0xFE80
      || (g[0]! & 0xFFC0) === 0xFEC0
      || (g[0]! & 0xFF00) === 0xFF00
      || (g[0] === 0x2001 && g[1] === 0x0DB8)
      || (g[0] === 0x2001 && g[1]! < 0x0200)
      || g[0] === 0x0100
  }

  return true
}

function validateHqBaseUrl(rawUrl: string, allowPrivateHosts: boolean): URL | null {
  let parsed: URL

  try {
    parsed = new URL(rawUrl)
  }
  catch {
    return null
  }

  if (parsed.username || parsed.password || parsed.search || parsed.hash)
    return null

  const host = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase()
  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1'
  if (parsed.protocol !== 'https:' && !(allowPrivateHosts && isLoopback && parsed.protocol === 'http:'))
    return null
  if (allowPrivateHosts)
    return parsed

  if (
    !host
    || isLoopback
    || host.endsWith('.localhost')
    || host.endsWith('.local')
    || host.endsWith('.internal')
    || host.endsWith('.localdomain')
    || host.endsWith('.home.arpa')
    || host === 'metadata.google.internal'
    || host === 'metadata.goog'
  ) {
    return null
  }

  if (isIP(host.split('%')[0]!))
    return isBlockedHqIp(host) ? null : parsed
  if (!host.includes('.'))
    return null

  return parsed
}

async function resolveHqSystemDns(hostname: string): Promise<string[]> {
  const records = await lookup(hostname, { all: true, verbatim: true })
  return records.map(r => r.address)
}

function pinHqRequest(parsed: URL, address: string | undefined, init: RequestInit): [string, RequestInit] {
  if (!address)
    return [parsed.href, init]

  const pinned = new URL(parsed.href)
  pinned.hostname = isIP(address) === 6 ? `[${address}]` : address
  const headers = new Headers(init.headers)
  headers.set('Host', parsed.host)
  const withSni: RequestInit & { tls?: { serverName: string } } = { ...init, headers }
  if (parsed.protocol === 'https:')
    withSni.tls = { serverName: parsed.hostname.replace(/^\[|\]$/g, '') }
  return [pinned.href, withSni]
}

async function readBoundedHqJson(response: Response, maxBytes: number): Promise<{ ok: true, value: unknown } | { ok: false, tooLarge: boolean }> {
  const declared = Number(response.headers?.get('content-length') ?? Number.NaN)

  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {})
    return { ok: false, tooLarge: true }
  }

  let text: string

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done)
          break
        if (!value || value.byteLength === 0)
          continue

        total += value.byteLength

        if (total > maxBytes) {
          await reader.cancel().catch(() => {})
          return { ok: false, tooLarge: true }
        }

        chunks.push(value)
      }
    }
    finally {
      reader.releaseLock()
    }

    const merged = new Uint8Array(total)
    let offset = 0

    for (const chunk of chunks) {
      merged.set(chunk, offset)
      offset += chunk.byteLength
    }

    text = textDecoder.decode(merged)
  }
  else if (typeof response.text === 'function') {
    text = await response.text()
    if (textEncoder.encode(text).byteLength > maxBytes)
      return { ok: false, tooLarge: true }
  }
  else {
    const parsed = await response.json()

    try {
      const encoded = textEncoder.encode(JSON.stringify(parsed))
      if (encoded.byteLength > maxBytes)
        return { ok: false, tooLarge: true }
    }
    catch {}
    return { ok: true, value: parsed }
  }

  try {
    return { ok: true, value: JSON.parse(text) }
  }
  catch {
    return { ok: false, tooLarge: false }
  }
}

export function createHqClient(options: HqClientOptions): HqClient {
  const timeoutMs = options?.timeoutMs ?? 3000
  const maxResponseBytes = options?.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES
  const allowPrivateHosts = options?.allowPrivateHosts === true
  const usingNativeFetch = !options?.fetch && globalThis.fetch === NATIVE_FETCH
  const send = options?.fetch ?? ((input: string, init?: RequestInit) => fetch(input, init))

  const unavailable = (service: HqServiceName, reason: HqUnavailableReason, message: string, status?: number): HqUnavailable =>
    ({ ok: false, unavailable: true, service, reason, message, ...(status === undefined ? {} : { status }) })

  async function read<T>(
    service: HqServiceName,
    path: (config: HqServiceConfig) => string | null,
    parse: (body: unknown) => T | null,
  ): Promise<HqResult<T>> {
    // Everything, configuration included, sits inside the try: a reader that
    // can throw at all can throw into somebody's page render.
    try {
      const config = options.services[service]
      const envUrl = service === 'mapshq' && typeof process !== 'undefined'
        ? (process.env.MAPSHQ_URL?.trim() || '')
        : ''
      const baseUrl = (config?.url?.trim() || envUrl).replace(/\/+$/, '')
      if (!baseUrl || !config?.readKey)
        return unavailable(service, 'not_configured', `${service} has no url or read key configured`)

      const validatedBase = validateHqBaseUrl(baseUrl, allowPrivateHosts)
      if (!validatedBase)
        return unavailable(service, 'not_configured', `${service} url must be a safe public https:// origin`)

      const target = path(config)
      if (target === null)
        return unavailable(service, 'not_configured', `${service} has no project configured`)

      const fullUrl = `${baseUrl}${target}`
      const parsedTarget = new URL(fullUrl)
      let pinnedAddress: string | undefined

      if (!allowPrivateHosts && (options.resolve || usingNativeFetch)) {
        const host = parsedTarget.hostname.replace(/^\[|\]$/g, '')

        if (!isIP(host.split('%')[0]!)) {
          let addresses: readonly string[]

          try {
            addresses = await (options.resolve ?? resolveHqSystemDns)(host)
          }
          catch {
            return unavailable(service, 'network', `${service} host could not be resolved`)
          }

          if (!addresses.length || addresses.some(isBlockedHqIp))
            return unavailable(service, 'not_configured', `${service} resolved to a private or non-public address`)

          pinnedAddress = addresses[0]
        }
      }

      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)

      try {
        let response: Response

        try {
          const init: RequestInit = {
            method: 'GET',
            headers: { Authorization: `Bearer ${config.readKey}`, Accept: 'application/json' },
            signal: controller.signal,
            redirect: 'error',
          }
          const [requestUrl, requestInit] = usingNativeFetch
            ? pinHqRequest(parsedTarget, pinnedAddress, init)
            : [fullUrl, init]
          response = await send(requestUrl, requestInit)
        }
        catch (error) {
          return controller.signal.aborted
            ? unavailable(service, 'timeout', `${service} did not answer within ${timeoutMs}ms`)
            : unavailable(service, 'network', error instanceof Error ? error.message : String(error))
        }

        // A service answers 404 rather than 401 for a key that does not open the
        // project, so that a guess cannot tell "wrong key" from "no such project".
        if (response.status === 401 || response.status === 403) {
          await response.body?.cancel().catch(() => {})
          return unavailable(service, 'unauthorized', `${service} refused the read key`, response.status)
        }

        if (!response.ok) {
          await response.body?.cancel().catch(() => {})
          return unavailable(service, 'http', `${service} answered ${response.status}`, response.status)
        }

        let body: unknown

        try {
          const readResult = await readBoundedHqJson(response, maxResponseBytes)

          if (!readResult.ok) {
            if (readResult.tooLarge)
              return unavailable(service, 'bad_response', `${service} response exceeded ${maxResponseBytes} byte limit`, response.status)

            body = undefined
          }
          else {
            body = readResult.value
          }
        }
        catch {
          if (controller.signal.aborted)
            return unavailable(service, 'timeout', `${service} did not answer within ${timeoutMs}ms`)

          body = undefined
        }

        const data = parse(body)
        return data === null
          ? unavailable(service, 'bad_response', `${service} answered a body that is not the documented shape`, response.status)
          : { ok: true, data }
      }
      finally {
        clearTimeout(timer)
      }
    }
    catch (error) {
      return unavailable(service, 'network', error instanceof Error ? error.message : String(error))
    }
  }

  const project = (config: HqServiceConfig, rest: string, query?: URLSearchParams): string | null => {
    if (!config.project)
      return null

    const search = query?.toString()
    return `/api/projects/${encodeURIComponent(config.project)}${rest}${search ? `?${search}` : ''}`
  }

  return {
    getUsage: service => read(service, () => '/api/v1/usage', body => all(body, toUsageReport)),

    logs: {
      list: (query = {}) => {
        const params = new URLSearchParams()
        const level = typeof query.level === 'string' ? query.level : query.level?.join(',')
        const fields: [string, string | number | undefined][] = [
          ['level', level],
          ['channel', query.channel],
          ['environment', query.environment],
          ['trace', query.trace],
          ['request', query.request],
          ['q', query.search],
          ['before', query.before],
          ['limit', query.limit],
        ]

        for (const [name, value] of fields) {
          if (value !== undefined && value !== '')
            params.set(name, String(value))
        }

        return read('loghq', config => project(config, '/logs', params), (body) => {
          const logs = isRow(body) ? all(body.logs, toLogEntry) : null
          return logs === null ? null : { logs, nextCursor: text((body as Row).nextCursor) }
        })
      },
    },

    support: {
      conversations: (query = {}) => {
        const params = new URLSearchParams()
        if (query.status)
          params.set('status', query.status)
        const cursor = query.cursor ?? query.before
        if (cursor)
          params.set('cursor', cursor)
        if (query.limit !== undefined)
          params.set('limit', String(query.limit))
        return read('supporthq', config => config.project
          ? `/api/v1/projects/${encodeURIComponent(config.project)}/conversations${params.size ? `?${params}` : ''}`
          : null, (body) => {
          if (!isRow(body) || !(body.nextCursor === null || typeof body.nextCursor === 'string'))
            return null

          const conversations = all(body.conversations, toSupportConversation)
          return conversations === null ? null : { conversations, nextCursor: body.nextCursor as string | null }
        })
      },
    },

    issues: {
      list: (query = {}) => {
        const params = new URLSearchParams()
        if (query.status)
          params.set('status', query.status)
        let hasTag = false

        if (typeof query.tag === 'string') {
          const trimmed = query.tag.trim()

          if (trimmed) {
            params.set('tag', trimmed)
            hasTag = true
          }
        }
        else if (query.tag && 'key' in query.tag) {
          const key = query.tag.key.trim()

          if (key) {
            params.set('tag', `${key}:${query.tag.value}`)
            hasTag = true
          }
        }
        else if (Array.isArray(query.tag)) {
          for (const entry of query.tag) {
            const trimmed = entry.trim()

            if (trimmed) {
              params.append('tag', trimmed)
              hasTag = true
            }
          }
        }

        if (query.since)
          params.set('since', query.since)
        else if (hasTag && query.sinceDays !== undefined)
          params.set('since', `${Math.round(query.sinceDays)}d`)
        if (query.limit !== undefined)
          params.set('limit', String(query.limit))
        return read('bughq', config => project(config, '/issues', params), body => isRow(body) ? all(body.issues, toIssue) : null)
      },
    },

    analytics: {
      summary: (query = {}) => {
        const params = new URLSearchParams()
        if (query.from)
          params.set('from', query.from)
        if (query.to)
          params.set('to', query.to)
        return read('analyticshq', config => config.project
          ? `/api/v1/sites/${encodeURIComponent(config.project)}/summary${params.size ? `?${params}` : ''}`
          : null, toAnalyticsSummary)
      },
    },

    uptime: {
      monitors: () => read('statushq', () => '/api/v1/monitors', body => isRow(body) ? all(body.monitors, toUptimeMonitor) : null),
    },

    comms: {
      summary: () => read('commshq', () => '/api/v1/summary', toCommsSummary),
    },

    maps: {
      summary: (query = {}) => {
        const params = new URLSearchParams()
        if (query.from)
          params.set('from', query.from)
        if (query.to)
          params.set('to', query.to)
        const qs = params.size ? `?${params}` : ''
        return read('mapshq', config => config.project
          ? `/api/v1/projects/${encodeURIComponent(config.project)}/summary${qs}`
          : `/api/v1/summary${qs}`, toMapsSummary)
      },
      usage: () => read('mapshq', () => '/api/v1/usage', body => all(body, toUsageReport)),
    },
  }
}

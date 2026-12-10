import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { db, parseSqlDateTime, tableExists, verifyAuditChains } from '@stacksjs/database/runtime'
import { response } from '@stacksjs/router'
import { SENSITIVE_MODEL_COLUMNS } from '../../../../resources/functions/dashboard/model-columns'
import { dashboardOperationalError, requireDashboardAdmin } from '../dashboard-response'
import { cachedComputation } from './cached-computation'

const AUDIT_CHAIN_TTL_MS = 60_000
const AUDIT_FORCE_VERIFY_COOLDOWN_MS = 10_000
let lastForcedVerifyAt = 0
const SENSITIVE_KEY_PATTERN = /(?:password|secret|token|private_key|recovery_code|api_key|authorization|cookie|otp|totp|passphrase)/i

const auditChainCache = cachedComputation<AppAuditChainSummary>({
  ttlMs: AUDIT_CHAIN_TTL_MS,
  compute: async () => {
    try {
      const reports = await verifyAuditChains()
      return summarizeAuditChainReports(reports)
    }
    catch (error) {
      console.error('[dashboard/api] AppAuditIndexAction chain verification failed:', error)
      return { healthy: false, chains: [] }
    }
  },
})

export function redactAuditPayload(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined || typeof value !== 'object')
    return value
  if (depth > 6)
    return '[REDACTED_DEPTH_LIMIT]'
  if (Array.isArray(value))
    return value.map(item => redactAuditPayload(item, depth + 1))

  const redacted: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const snake = key.replace(/([a-z\d])([A-Z])/g, '$1_$2').toLowerCase()
    if (SENSITIVE_MODEL_COLUMNS.has(snake) || SENSITIVE_KEY_PATTERN.test(snake)) {
      redacted[key] = '[REDACTED]'
    }
    else {
      redacted[key] = redactAuditPayload(entry, depth + 1)
    }
  }
  return redacted
}

export type AppAuditSource = 'model' | 'auth' | 'security'

export interface AppAuditEntry {
  readonly id: string
  readonly source: AppAuditSource
  readonly event: string
  readonly model: string
  readonly targetId: string
  readonly actorId: string | null
  readonly subjectId: string | null
  readonly occurredAt: string
  readonly oldValues: unknown
  readonly newValues: unknown
  readonly details: unknown
  /** Where a security event came from. Model and auth audits do not record it. */
  readonly ipAddress?: string | null
  readonly userAgent?: string | null
  readonly requestId?: string | null
  readonly chainSeq: number | null
  readonly chainHash: string | null
}

export interface AppAuditChainItem {
  readonly chain: string
  readonly status: string
  readonly checked: number
  readonly headSeq: number
  readonly headHash: string | null
  readonly outside: number
  readonly broken: boolean
}

export interface AppAuditChainSummary {
  readonly healthy: boolean
  readonly chains: readonly AppAuditChainItem[]
}

export interface AppAuditFilterOptions {
  readonly source?: 'all' | AppAuditSource
  readonly q?: string
  readonly model?: string
  readonly event?: string
  readonly page?: number
  readonly perPage?: number
}

export interface AppAuditPaginatedResult {
  readonly entries: readonly AppAuditEntry[]
  readonly total: number
  readonly page: number
  readonly perPage: number
  readonly lastPage: number
  readonly models: readonly string[]
  readonly events: readonly string[]
}

const DEFAULT_PER_PAGE = 25
const MAX_PER_PAGE = 100
const MAX_FETCH_PER_TABLE = 500

function safeParseJson(value: unknown): unknown {
  if (typeof value !== 'string')
    return value ?? null
  const trimmed = value.trim()
  if (!trimmed)
    return null
  try {
    return JSON.parse(trimmed)
  }
  catch {
    return value
  }
}

function normalizeTimestamp(value: unknown): string {
  if (value instanceof Date)
    return Number.isNaN(value.getTime()) ? new Date(0).toISOString() : value.toISOString()
  if (typeof value === 'number' && Number.isFinite(value))
    return new Date(value).toISOString()
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (/^\d+$/.test(trimmed)) {
      const asNum = Number(trimmed)
      if (Number.isFinite(asNum))
        return new Date(asNum).toISOString()
    }
    // Stored without an offset, and meant as UTC: `new Date()` would read it
    // as the server's local time.
    return parseSqlDateTime(trimmed)?.toISOString() ?? trimmed
  }
  return new Date(0).toISOString()
}

function nullableString(value: unknown): string | null {
  if (value === null || value === undefined || value === '')
    return null
  return String(value)
}

function nullableNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '')
    return null
  const num = Number(value)
  return Number.isFinite(num) ? num : null
}

/**
 * Normalize a raw `model_audits` row into a unified `AppAuditEntry`.
 */
export function normalizeModelAuditRow(row: Record<string, unknown>): AppAuditEntry {
  return {
    id: `model:${String(row.id ?? '')}`,
    source: 'model',
    event: String(row.event ?? 'unknown'),
    model: String(row.auditable_type ?? 'Unknown'),
    targetId: String(row.auditable_id ?? ''),
    actorId: nullableString(row.user_id),
    subjectId: null,
    occurredAt: normalizeTimestamp(row.created_at),
    oldValues: redactAuditPayload(safeParseJson(row.old_values)),
    newValues: redactAuditPayload(safeParseJson(row.new_values)),
    details: null,
    ipAddress: nullableString(row.ip_address),
    userAgent: nullableString(row.user_agent),
    requestId: nullableString(row.request_id),
    chainSeq: nullableNumber(row.chain_seq),
    chainHash: nullableString(row.chain_hash),
  }
}

/**
 * Normalize a raw `auth_privileged_audits` row into a unified `AppAuditEntry`.
 */
export function normalizeAuthAuditRow(row: Record<string, unknown>): AppAuditEntry {
  return {
    id: `auth:${String(row.id ?? '')}`,
    source: 'auth',
    event: String(row.event ?? 'privileged'),
    model: 'AuthPrivileged',
    targetId: String(row.session_id ?? row.subject_id ?? ''),
    actorId: nullableString(row.actor_id),
    subjectId: nullableString(row.subject_id),
    occurredAt: normalizeTimestamp(row.occurred_at),
    oldValues: null,
    newValues: null,
    details: redactAuditPayload(safeParseJson(row.details)),
    chainSeq: nullableNumber(row.chain_seq),
    chainHash: nullableString(row.chain_hash),
  }
}

/**
 * Normalize a raw `security_events` row (stacksjs/stacks#3608) into a unified
 * `AppAuditEntry`: a sign-in, a refused one, a sign-out, a password reset, a
 * second-factor, role, permission, token or API key change. It is about the
 * account in `user_id`, when there is one.
 */
export function normalizeSecurityEventRow(row: Record<string, unknown>): AppAuditEntry {
  return {
    id: `security:${String(row.id ?? '')}`,
    source: 'security',
    event: String(row.event ?? 'unknown'),
    model: 'User',
    targetId: String(row.user_id ?? ''),
    actorId: nullableString(row.actor_id),
    subjectId: null,
    occurredAt: normalizeTimestamp(row.created_at),
    oldValues: null,
    newValues: null,
    details: redactAuditPayload(safeParseJson(row.details)),
    ipAddress: nullableString(row.ip_address),
    userAgent: nullableString(row.user_agent),
    requestId: nullableString(row.request_id),
    chainSeq: nullableNumber(row.chain_seq),
    chainHash: nullableString(row.chain_hash),
  }
}

/**
 * Filter, sort (newest-first), and paginate combined model, auth and security audit entries.
 */
export function filterAndPaginateAuditEntries(
  allEntries: readonly AppAuditEntry[],
  options: AppAuditFilterOptions = {},
): AppAuditPaginatedResult {
  const source = options.source ?? 'all'
  const q = (options.q ?? '').trim().toLowerCase()
  const modelFilter = (options.model ?? '').trim().toLowerCase()
  const eventFilter = (options.event ?? '').trim().toLowerCase()
  const perPage = Math.min(MAX_PER_PAGE, Math.max(1, Math.floor(Number(options.perPage ?? DEFAULT_PER_PAGE) || DEFAULT_PER_PAGE)))
  const requestedPage = Math.max(1, Math.floor(Number(options.page ?? 1) || 1))

  const models = [...new Set(allEntries.map(entry => entry.model).filter(Boolean))].sort()
  const events = [...new Set(allEntries.map(entry => entry.event).filter(Boolean))].sort()

  const filtered = allEntries
    .filter((entry) => {
      if (source !== 'all' && entry.source !== source)
        return false
      if (modelFilter && entry.model.toLowerCase() !== modelFilter)
        return false
      if (eventFilter && entry.event.toLowerCase() !== eventFilter)
        return false
      if (q) {
        const haystack = [
          entry.model,
          entry.event,
          entry.targetId,
          entry.actorId ?? '',
          entry.subjectId ?? '',
          entry.oldValues ? JSON.stringify(entry.oldValues) : '',
          entry.newValues ? JSON.stringify(entry.newValues) : '',
          entry.details ? JSON.stringify(entry.details) : '',
          entry.ipAddress ?? '',
          entry.requestId ?? '',
        ].join(' ').toLowerCase()
        if (!haystack.includes(q))
          return false
      }
      return true
    })
    .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt))

  const total = filtered.length
  const lastPage = Math.max(1, Math.ceil(total / perPage))
  const page = Math.min(requestedPage, lastPage)
  const start = (page - 1) * perPage
  const entries = filtered.slice(start, start + perPage)

  return {
    entries,
    total,
    page,
    perPage,
    lastPage,
    models,
    events,
  }
}

/**
 * Summarize `verifyAuditChains()` reports into a dashboard-friendly integrity object.
 */
export function summarizeAuditChainReports(
  reports: ReadonlyArray<{
    chain?: string
    status?: string
    checked?: number
    head?: { seq?: number, hash?: string | null } | null
    outside?: number
    break?: unknown
  }>,
): AppAuditChainSummary {
  const chains: AppAuditChainItem[] = reports.map((report) => {
    const status = String(report.status ?? 'unknown')
    const broken = status === 'broken' || Boolean(report.break) || (Number(report.outside ?? 0) > 0)
    return {
      chain: String(report.chain ?? 'unknown'),
      status,
      checked: Number(report.checked ?? 0),
      headSeq: Number(report.head?.seq ?? 0),
      headHash: report.head?.hash ? String(report.head.hash) : null,
      outside: Number(report.outside ?? 0),
      broken,
    }
  })

  return {
    healthy: chains.every(c => !c.broken),
    chains,
  }
}

function queryParam(request: RequestInstance, key: string, fallback = ''): string {
  const raw = request.get<unknown>(key, fallback)
  if (Array.isArray(raw))
    return raw.length > 0 ? String(raw[0]) : fallback
  return raw == null ? fallback : String(raw)
}

const ORDER_COLUMNS = {
  model_audits: 'id',
  auth_privileged_audits: 'occurred_at',
  security_events: 'created_at',
} as const

async function fetchTableRows(table: keyof typeof ORDER_COLUMNS): Promise<Array<Record<string, unknown>>> {
  if (!await tableExists(table))
    return []

  const orderColumn = ORDER_COLUMNS[table]
  const result = await db
    .unsafe(`SELECT * FROM ${table} ORDER BY ${orderColumn} DESC LIMIT ${MAX_FETCH_PER_TABLE}`)
    .execute()
  return Array.isArray(result) ? (result as Array<Record<string, unknown>>) : []
}

export default new Action({
  name: 'AppAuditIndexAction',
  description: 'Queries model_audits, auth_privileged_audits and security_events with search, filtering, pagination, and chain integrity summary.',
  method: 'GET',
  apiResponse: true,
  async handle(request: RequestInstance) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    try {
      const rawSource = queryParam(request, 'source', 'all').trim().toLowerCase()
      const source: 'all' | AppAuditSource = rawSource === 'model' || rawSource === 'auth' || rawSource === 'security' ? rawSource : 'all'
      const q = queryParam(request, 'q').trim().slice(0, 200)
      const model = queryParam(request, 'model').trim()
      const event = queryParam(request, 'event').trim()
      const page = Math.max(1, Number.parseInt(queryParam(request, 'page', '1'), 10) || 1)
      const perPage = Math.min(MAX_PER_PAGE, Math.max(1, Number.parseInt(queryParam(request, 'per_page', String(DEFAULT_PER_PAGE)), 10) || DEFAULT_PER_PAGE))

      const wantsVerify = queryParam(request, 'verify').trim() === '1'
      const now = Date.now()
      const forceVerify = wantsVerify && (now - lastForcedVerifyAt >= AUDIT_FORCE_VERIFY_COOLDOWN_MS)
      if (forceVerify)
        lastForcedVerifyAt = now

      const [modelRows, authRows, securityRows, chainIntegrity] = await Promise.all([
        fetchTableRows('model_audits'),
        fetchTableRows('auth_privileged_audits'),
        fetchTableRows('security_events'),
        auditChainCache.get({ fresh: forceVerify }),
      ])

      const normalizedModel = modelRows.map(normalizeModelAuditRow)
      const normalizedAuth = authRows.map(normalizeAuthAuditRow)
      const normalizedSecurity = securityRows.map(normalizeSecurityEventRow)
      const combined = [...normalizedModel, ...normalizedAuth, ...normalizedSecurity]

      const paginated = filterAndPaginateAuditEntries(combined, {
        source,
        q,
        model,
        event,
        page,
        perPage,
      })

      return response.json({
        entries: paginated.entries,
        pagination: {
          total: paginated.total,
          page: paginated.page,
          perPage: paginated.perPage,
          lastPage: paginated.lastPage,
        },
        filters: {
          models: paginated.models,
          events: paginated.events,
        },
        summary: {
          total: combined.length,
          modelCount: normalizedModel.length,
          authCount: normalizedAuth.length,
          securityCount: normalizedSecurity.length,
          chainsHealthy: chainIntegrity.healthy,
        },
        chainIntegrity,
      }, {
        headers: { 'Cache-Control': 'private, no-store' },
      })
    }
    catch (error) {
      return dashboardOperationalError(error, 'Application audit trail could not be loaded.', 'AppAuditIndexAction')
    }
  },
})

import { randomUUID } from 'node:crypto'

/**
 * Request correlation ID and tenant-scoping middleware helpers.
 */

const SAFE_REQUEST_ID_RE = /^[a-zA-Z0-9._-]{8,64}$/

export function resolveSafeRequestId(headers?: Headers | Record<string, string | undefined> | null): string {
  let raw = ''

  if (headers) {
    if (typeof (headers as Headers).get === 'function') {
      raw = (headers as Headers).get('x-request-id') ?? (headers as Headers).get('x-correlation-id') ?? ''
    }
    else {
      const rec = headers as Record<string, string | undefined>
      const foundKey = Object.keys(rec).find(k => k.toLowerCase() === 'x-request-id' || k.toLowerCase() === 'x-correlation-id')
      raw = foundKey ? String(rec[foundKey] ?? '') : ''
    }
  }

  const clean = raw.trim()
  return SAFE_REQUEST_ID_RE.test(clean) ? clean : randomUUID()
}

export interface RequestCorrelationHandler {
  name: string
  priority: number
  handle: (request: { headers?: Headers | Record<string, string | undefined> | null, [key: string]: unknown }) => void
}

export function createRequestCorrelationMiddleware(priority = 1): RequestCorrelationHandler {
  return {
    name: 'RequestCorrelation',
    priority,
    handle(request) {
      const reqId = resolveSafeRequestId(request?.headers)
      request.requestId = reqId
    },
  }
}

export interface TenantScopeMiddlewareOptions {
  name?: string
  priority?: number
  queryKeys?: readonly string[]
  bodyKeys?: readonly string[]
  resolveAllowedTenantIds: (request: unknown) => Promise<readonly (string | number)[] | null>
  normalizeTenantId?: (raw: unknown) => string | number | null
  onUnauthorized?: () => never
  onForbidden?: (reason: string) => never
}

function defaultNormalizeTenantId(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw > 0) return raw

  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    const n = Number(raw.trim())
    return Number.isSafeInteger(n) && n > 0 ? n : null
  }

  return null
}

function parseUrlSafely(rawUrl: string): URL | null {
  try {
    return new URL(rawUrl)
  }
  catch {
    try {
      return new URL(rawUrl, 'http://localhost')
    }
    catch {
      return null
    }
  }
}

export function createTenantScopeMiddleware(options: TenantScopeMiddlewareOptions): {
  name: string
  priority: number
  handle: (request: Request & { jsonBody?: unknown, formBody?: unknown, all?: () => unknown }) => Promise<void>
} {
  const queryKeys = options.queryKeys ?? ['farm', 'farm_id', 'farmId', 'tenant_id', 'tenantId']
  const bodyKeys = options.bodyKeys ?? ['farm_id', 'farmId', 'tenant_id', 'tenantId']
  const normalize = options.normalizeTenantId ?? defaultNormalizeTenantId
  const failUnauthorized = options.onUnauthorized ?? (() => {
    const err = new Error('Unauthorized.') as Error & { statusCode?: number }
    err.statusCode = 401
    throw err
  })
  const failForbidden = options.onForbidden ?? ((reason: string) => {
    const err = new Error(reason) as Error & { statusCode?: number }
    err.statusCode = 403
    throw err
  })

  function assertAllowed(raw: unknown, allowedSet: Set<string>): void {
    const id = normalize(raw)

    if (id === null || !allowedSet.has(String(id))) {
      failForbidden('Requested tenant is outside authorized scope.')
    }
  }

  return {
    name: options.name ?? 'TenantScope',
    priority: options.priority ?? 2,
    async handle(request) {
      const allowed = await options.resolveAllowedTenantIds(request)

      if (allowed === null) {
        failUnauthorized()
        return
      }

      if (allowed.length === 0) {
        failForbidden('No authorized tenant scope found.')
        return
      }

      const allowedSet = new Set(allowed.map(id => String(id)))
      const seenNormalized = new Set<string>()

      function trackAndAssert(raw: unknown): void {
        assertAllowed(raw, allowedSet)
        const id = normalize(raw)

        if (id !== null) {
          seenNormalized.add(String(id))

          if (seenNormalized.size > 1) {
            failForbidden('Conflicting tenant selectors across request.')
          }
        }
      }

      const url = typeof request.url === 'string' ? parseUrlSafely(request.url) : null

      if (url) {
        for (const key of queryKeys) {
          for (const v of url.searchParams.getAll(key)) {
            trackAndAssert(v)
          }
        }
      }

      if (request.method !== 'GET' && request.method !== 'HEAD') {
        const contentType = request.headers?.get?.('content-type')?.toLowerCase() ?? ''
        let body: Record<string, unknown> | null = null

        if (contentType.includes('application/json') || contentType.includes('+json') || request.jsonBody !== undefined) {
          const preParsed = request.jsonBody
          const parsed: unknown = preParsed !== undefined
            ? preParsed
            : (typeof request.clone === 'function' ? await request.clone().json().catch(() => null) : null)

          if (Array.isArray(parsed)) {
            for (const item of parsed) {
              if (item && typeof item === 'object' && !Array.isArray(item)) {
                const rec = item as Record<string, unknown>

                for (const key of bodyKeys) {
                  if (key in rec && rec[key] !== undefined && rec[key] !== '') {
                    trackAndAssert(rec[key])
                  }
                }
              }
            }
          }
          else if (parsed && typeof parsed === 'object') {
            body = parsed as Record<string, unknown>
          }
        }
        else if (contentType.includes('application/x-www-form-urlencoded')) {
          const pre = typeof request.all === 'function' ? request.all() : request.formBody

          if (pre && typeof pre === 'object' && !Array.isArray(pre)) {
            body = pre as Record<string, unknown>
          }
          else if (typeof request.clone === 'function') {
            const rawText = await request.clone().text().catch(() => '')

            if (rawText) {
              const params = new URLSearchParams(rawText)

              for (const key of bodyKeys) {
                for (const v of params.getAll(key)) {
                  if (v.trim() !== '') trackAndAssert(v)
                }
              }
            }
          }
        }
        else if (contentType.includes('multipart/form-data')) {
          const pre = typeof request.all === 'function' ? request.all() : request.formBody

          if (pre && typeof pre === 'object' && !Array.isArray(pre)) {
            body = pre as Record<string, unknown>
          }
          else if (typeof request.clone === 'function') {
            const fd = await request.clone().formData().catch(() => null)

            if (fd) {
              for (const key of bodyKeys) {
                for (const v of fd.getAll(key)) {
                  if (typeof v === 'string' && v.trim() !== '') trackAndAssert(v)
                }
              }
            }
          }
        }
        else {
          const all = typeof request.all === 'function' ? request.all() : request.formBody

          if (all && typeof all === 'object' && !Array.isArray(all)) {
            body = all as Record<string, unknown>
          }
          else if (typeof request.clone === 'function') {
            const rawText = await request.clone().text().catch(() => '')
            const trimmed = rawText.trim()

            if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
              try {
                const parsed = JSON.parse(trimmed) as unknown

                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                  body = parsed as Record<string, unknown>
                }
              }
              catch {}
            }
          }
        }

        if (body) {
          for (const key of bodyKeys) {
            if (key in body && body[key] !== undefined && body[key] !== '') {
              trackAndAssert(body[key])
            }
          }
        }
      }
    },
  }
}

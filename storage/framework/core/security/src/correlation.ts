import { randomUUID } from 'node:crypto'
import { scrubSecretsFromObject } from './secret-scanner'

/**
 * Log-injection-safe Request Correlation IDs & Structured Security Audit Emitter.
 *
 * Validates inbound `X-Request-Id` / `X-Correlation-Id` headers against a
 * strict ASCII character allowlist (blocking CRLF log-forging) or generates a
 * fresh UUIDv4 fallback.
 */

const SAFE_REQUEST_ID_RE = /^[a-zA-Z0-9._-]{8,64}$/

export function resolveRequestId(headers?: Headers | Record<string, string | undefined> | null): string {
  let candidate = ''

  if (headers) {
    if (typeof (headers as Headers).get === 'function')
      candidate = (headers as Headers).get('x-request-id') ?? (headers as Headers).get('x-correlation-id') ?? ''
    else
      candidate = String((headers as Record<string, string | undefined>)['x-request-id'] ?? (headers as Record<string, string | undefined>)['x-correlation-id'] ?? '')
  }

  const clean = candidate.trim()
  return SAFE_REQUEST_ID_RE.test(clean) ? clean : randomUUID()
}

export interface SecurityAuditEvent {
  eventId: string
  requestId: string
  category: string
  action: string
  outcome: 'allow' | 'deny' | 'error'
  actorId: string | null
  tenantId: string | null
  metadata: Record<string, unknown>
  recordedAt: string
}

export function createSecurityAuditEvent(input: {
  requestId: string
  category: string
  action: string
  outcome: 'allow' | 'deny' | 'error'
  actorId?: string | number | null
  tenantId?: string | number | null
  metadata?: Record<string, unknown>
  now?: Date
}): SecurityAuditEvent {

  return {
    eventId: randomUUID(),
    requestId: SAFE_REQUEST_ID_RE.test(input.requestId) ? input.requestId : randomUUID(),
    category: input.category.trim().slice(0, 64) || 'security',
    action: input.action.trim().slice(0, 80) || 'event',
    outcome: input.outcome,
    actorId: input.actorId != null ? String(input.actorId) : null,
    tenantId: input.tenantId != null ? String(input.tenantId) : null,
    metadata: scrubSecretsFromObject(input.metadata ?? {}),
    recordedAt: (input.now ?? new Date()).toISOString(),
  }
}

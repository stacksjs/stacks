import type { WebhookDelivery, WebhookEndpoint } from '@stacksjs/notifications/webhooks'
import type { RequestInstance } from '@stacksjs/types'
import { WebhookError } from '@stacksjs/notifications/webhooks'
import { response } from '@stacksjs/router'
import { OutboundUrlError } from '@stacksjs/security'
import { dashboardOperationalError } from '../dashboard-response'
import { dashboardRequestValue } from '../dashboard-request'

/**
 * Shared pieces of the dashboard's webhook actions (stacksjs/stacks#3573).
 * Everything here goes through `@stacksjs/notifications/webhooks`, which owns
 * the URL checks, the secret encryption and the retry state; the actions only
 * translate HTTP.
 */

/** The columns an endpoint listing reads: everything but the two secrets. */
export const ENDPOINT_LIST_COLUMNS = ['id', 'owner_type', 'owner_id', 'url', 'events', 'status', 'failure_count', 'disabled_at', 'disabled_reason', 'previous_secret_expires_at', 'created_at'] as const

/** An endpoint as the dashboard sees it. Never the secret or the previous secret. */
export function serializeWebhookEndpoint(endpoint: Pick<WebhookEndpoint, 'id' | 'ownerType' | 'ownerId' | 'url' | 'events' | 'status' | 'failureCount' | 'disabledAt' | 'disabledReason' | 'previousSecretExpiresAt' | 'createdAt'>): Record<string, unknown> {
  return {
    id: endpoint.id,
    owner_type: endpoint.ownerType,
    owner_id: endpoint.ownerId,
    url: endpoint.url,
    events: endpoint.events,
    status: endpoint.status,
    failure_count: endpoint.failureCount,
    disabled_at: endpoint.disabledAt,
    disabled_reason: endpoint.disabledReason,
    previous_secret_expires_at: endpoint.previousSecretExpiresAt,
    created_at: endpoint.createdAt,
  }
}

/** A listing row (snake_case, `events` as stored JSON) as {@link serializeWebhookEndpoint} answers it. */
export function serializeWebhookEndpointRow(row: Record<string, any>): Record<string, unknown> {
  let events: string[] = []
  try {
    const parsed = JSON.parse(String(row.events ?? '[]'))
    events = Array.isArray(parsed) ? parsed.map(String) : []
  }
  catch {}
  const num = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value))
  return serializeWebhookEndpoint({
    id: String(row.id),
    ownerType: String(row.owner_type),
    ownerId: String(row.owner_id),
    url: String(row.url),
    events,
    status: row.status === 'disabled' ? 'disabled' : 'active',
    failureCount: Number(row.failure_count ?? 0),
    disabledAt: num(row.disabled_at),
    disabledReason: row.disabled_reason ?? null,
    previousSecretExpiresAt: num(row.previous_secret_expires_at),
    createdAt: Number(row.created_at),
  })
}

/** One attempt in the delivery log. The body is included: the dashboard is for operators. */
export function serializeWebhookDelivery(delivery: WebhookDelivery): Record<string, unknown> {
  return {
    id: delivery.id,
    endpoint_id: delivery.endpointId,
    event: delivery.event,
    message_id: delivery.messageId,
    attempt: delivery.attempt,
    status: delivery.status,
    status_code: delivery.statusCode,
    duration_ms: delivery.durationMs,
    response_excerpt: delivery.responseExcerpt,
    payload: delivery.payload,
    payload_hash: delivery.payloadHash,
    scheduled_at: delivery.scheduledAt,
    completed_at: delivery.completedAt,
    created_at: delivery.createdAt,
  }
}

/** A `WebhookError` as the status it means; anything else is an operational failure. */
export function webhookErrorResponse(error: unknown, message: string, action: string): Response {
  if (error instanceof WebhookError) {
    const status = error.code === 'not-found' ? 404 : error.code === 'too-large' ? 413 : 422
    return response.json({ message: error.message }, status)
  }
  // A private, loopback or non-HTTPS URL, or one that does not resolve: the
  // request was wrong, not the server.
  if (error instanceof OutboundUrlError)
    return response.json({ message: `That URL cannot receive webhooks: ${error.message}.` }, 422)
  return dashboardOperationalError(error, message, action)
}

/** A route's endpoint or delivery id: the module's ids are UUIDs. */
export function webhookId(request: RequestInstance, name = 'id'): string | null {
  const id = String(request.getParam(name) ?? '').trim()
  return /^[0-9a-f-]{36}$/i.test(id) ? id : null
}

/** The list of event names a form sent: an array, or one comma-separated string. */
export function eventList(value: unknown): string[] | undefined {
  if (value === undefined || value === null || value === '')
    return undefined
  const list = Array.isArray(value) ? value : String(value).split(',')
  return list.map(item => String(item).trim()).filter(Boolean)
}

/** `owner_type` and `owner_id` from the query or body, when both are given and short enough to be stored. */
export function webhookOwner(request: RequestInstance): { type: string, id: string } | null {
  const type = dashboardRequestValue(request, 'owner_type')
  const id = dashboardRequestValue(request, 'owner_id')
  if (!type || !id || type.length > 64 || id.length > 64)
    return null
  return { type, id }
}

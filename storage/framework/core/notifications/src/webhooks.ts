/**
 * Outbound customer webhooks (stacksjs/stacks#3573): endpoints an owner
 * registers, events fanned out to them through the queue, signed deliveries
 * retried with backoff, every attempt logged, and endpoints that keep failing
 * switched off.
 *
 * ```ts
 * import { createWebhookEndpoint, dispatchWebhook } from '@stacksjs/notifications/webhooks'
 *
 * const { endpoint, secret } = await createWebhookEndpoint({ type: 'team', id: team.id }, {
 *   url: 'https://example.com/hooks/stacks',
 *   events: ['batch.completed', 'usage.threshold'],
 * })
 * // Show `secret` to the customer once.
 *
 * await dispatchWebhook({ type: 'team', id: team.id }, 'batch.completed', { batchId: 42 }, { idempotencyKey: `batch:42` })
 * ```
 *
 * Signing is `signWebhook` from `@stacksjs/security` (the `t=...,v1=...`
 * scheme over `${t}.${body}`), and receivers verify with
 * `verifySignedWebhook(secret, request.headers.get('x-signature'), rawBody)`.
 * Requests go through `fetchPublicUrl`, so private, loopback and link-local
 * addresses are refused at registration and at every delivery, and redirects
 * are not followed.
 */

import type { OutboundWebhookConfig, WebhookEventDefinition } from '@stacksjs/types'
import { createHash, randomUUID } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { config } from '@stacksjs/config'
import { assertPublicOutboundUrl, decrypt, encrypt, generateWebhookSecret, OutboundUrlError, signWebhook } from '@stacksjs/security'
import type { OutboundUrlOptions } from '@stacksjs/security'

/** Who an endpoint belongs to: a team, a user, an account, or a custom owner type. */
// eslint-disable-next-line ts/no-empty-object-type
export type WebhookOwnerType = 'team' | 'user' | 'account' | 'organization' | (string & {})

export interface WebhookOwner {
  type: WebhookOwnerType
  id: string | number
}

export type WebhookEndpointStatus = 'active' | 'disabled'

export interface WebhookEndpoint {
  id: string
  ownerType: WebhookOwnerType
  ownerId: string
  url: string
  /** Event names the endpoint receives; `*` receives every event. */
  events: string[]
  /** The signing secret. Stored encrypted by the database store. */
  secret: string
  /** The secret being rotated out, still signed with until `previousSecretExpiresAt`. */
  previousSecret: string | null
  previousSecretExpiresAt: number | null
  status: WebhookEndpointStatus
  /** Failed attempts in a row; reset by a success. */
  failureCount: number
  disabledAt: number | null
  disabledReason: string | null
  createdAt: number
}

export type WebhookDeliveryStatus = 'pending' | 'delivering' | 'succeeded' | 'failed'

/** One attempt to deliver one event to one endpoint. */
export interface WebhookDelivery {
  id: string
  endpointId: string
  event: string
  /** The same for every attempt and endpoint of one dispatch: the receiver's dedupe key (`X-Webhook-Id`). */
  messageId: string
  /** The exact JSON body that is signed and sent. */
  payload: string
  /** SHA-256 of the body. */
  payloadHash: string
  attempt: number
  status: WebhookDeliveryStatus
  statusCode: number | null
  durationMs: number | null
  /** The first bytes of the receiver's answer, or the error. */
  responseExcerpt: string | null
  /** When this attempt is due (unix ms). */
  scheduledAt: number
  completedAt: number | null
  createdAt: number
}

/* -------------------------------------------------------------------------- */
/* Storage                                                                     */
/* -------------------------------------------------------------------------- */

export interface ClaimPendingDeliveryOptions {
  nowMs?: number
  staleBeforeMs?: number
}

export interface WebhookFailureRecordResult {
  failureCount: number
  disabled: boolean
  disabledReason: string | null
}

export interface WebhookStore {
  insertEndpoint: (endpoint: WebhookEndpoint) => Promise<void>
  getEndpoint: (id: string) => Promise<WebhookEndpoint | null>
  updateEndpoint: (id: string, patch: Partial<WebhookEndpoint>) => Promise<void>
  /** The owner's endpoints, active or not. */
  endpointsOf: (owner: WebhookOwner) => Promise<WebhookEndpoint[]>
  /** Remove an endpoint and its delivery log. */
  deleteEndpoint: (id: string) => Promise<void>
  insertDelivery: (delivery: WebhookDelivery) => Promise<void>
  /**
   * Insert an attempt unless one with its id exists, atomically: answers
   * whether this call inserted it. What makes two dispatches with the same
   * idempotency key, in one process or two, fan out once.
   */
  claimDelivery: (delivery: WebhookDelivery) => Promise<boolean>
  getDelivery: (id: string) => Promise<WebhookDelivery | null>
  updateDelivery: (id: string, patch: Partial<WebhookDelivery>) => Promise<void>
  /** Atomically transition a pending (or stale delivering) attempt to delivering so two workers cannot double-deliver. */
  claimPendingDelivery?: (id: string, options?: ClaimPendingDeliveryOptions) => Promise<boolean>
  /** Remove an unclaimed/un-enqueued attempt so retries are not silently suppressed. */
  deleteDelivery?: (id: string) => Promise<void>
  /** Atomically reset consecutive failure count to 0 after a successful delivery. */
  resetEndpointFailures?: (id: string) => Promise<void>
  /**
   * Atomically increment consecutive failure count and transition `active` -> `disabled`
   * once `disableAfterFailures` is reached. Returns `disabled: true` only for the call
   * that performed the transition.
   */
  recordEndpointFailure?: (
    id: string,
    disableAfterFailures: number,
    disabledAt: number,
  ) => Promise<WebhookFailureRecordResult | null>
  /** An endpoint's attempts, newest first. */
  deliveriesOf: (endpointId: string, limit?: number) => Promise<WebhookDelivery[]>
  /** Whether a dispatch with this message id has queued a delivery. */
  hasMessage: (messageId: string) => Promise<boolean>
  /**
   * When the first delivery of a message was queued (unix ms), or null. Lets a
   * repeated dispatch finish a fan-out that failed part way: without it, one
   * delivery queued counts as all of them.
   */
  messageQueuedAt?: (messageId: string) => Promise<number | null>
  /** Delete attempts finished before `before` (unix ms); answers how many. */
  pruneDeliveries: (before: number) => Promise<number>
}

/** A store in memory, for tests. */
export function memoryWebhookStore(): WebhookStore {
  const endpoints = new Map<string, WebhookEndpoint>()
  const deliveries = new Map<string, WebhookDelivery>()
  return {
    async insertEndpoint(endpoint) { endpoints.set(endpoint.id, { ...endpoint }) },
    async getEndpoint(id) { const found = endpoints.get(id); return found ? { ...found } : null },
    async updateEndpoint(id, patch) { const found = endpoints.get(id); if (found) endpoints.set(id, { ...found, ...patch }) },
    async endpointsOf(owner) { return [...endpoints.values()].filter(e => e.ownerType === owner.type && e.ownerId === String(owner.id)).map(e => ({ ...e })) },
    async deleteEndpoint(id) {
      endpoints.delete(id)

      for (const [deliveryId, delivery] of deliveries) {
        if (delivery.endpointId === id)
          deliveries.delete(deliveryId)
      }
    },
    async insertDelivery(delivery) { deliveries.set(delivery.id, { ...delivery }) },
    async claimDelivery(delivery) {
      if (deliveries.has(delivery.id))
        return false

      deliveries.set(delivery.id, { ...delivery })
      return true
    },
    async getDelivery(id) { const found = deliveries.get(id); return found ? { ...found } : null },
    async updateDelivery(id, patch) { const found = deliveries.get(id); if (found) deliveries.set(id, { ...found, ...patch }) },
    async claimPendingDelivery(id, options) {
      const found = deliveries.get(id)
      if (!found)
        return false

      const isPending = found.status === 'pending'
      const isStaleDelivering = found.status === 'delivering'
        && options?.staleBeforeMs !== undefined
        && found.scheduledAt < options.staleBeforeMs
      if (!isPending && !isStaleDelivering)
        return false

      deliveries.set(id, {
        ...found,
        status: 'delivering',
        ...(options?.nowMs !== undefined ? { scheduledAt: options.nowMs } : {}),
      })
      return true
    },
    async deleteDelivery(id) { deliveries.delete(id) },
    async resetEndpointFailures(id) {
      const found = endpoints.get(id)
      if (found && found.failureCount !== 0)
        endpoints.set(id, { ...found, failureCount: 0 })
    },
    async recordEndpointFailure(id, disableAfterFailures, disabledAt) {
      const found = endpoints.get(id)
      if (!found)
        return null
      if (found.status !== 'active')
        return { failureCount: found.failureCount, disabled: false, disabledReason: null }

      const failureCount = found.failureCount + 1
      const shouldDisable = failureCount >= disableAfterFailures
      const disabledReason = shouldDisable ? `Disabled after ${failureCount} failed deliveries in a row.` : null
      endpoints.set(id, shouldDisable
        ? { ...found, failureCount, status: 'disabled', disabledAt, disabledReason }
        : { ...found, failureCount })
      return { failureCount, disabled: shouldDisable, disabledReason }
    },
    async deliveriesOf(endpointId, limit = 100) { return [...deliveries.values()].filter(d => d.endpointId === endpointId).sort((a, b) => b.createdAt - a.createdAt || b.attempt - a.attempt).slice(0, limit).map(d => ({ ...d })) },
    async hasMessage(messageId) { return [...deliveries.values()].some(d => d.messageId === messageId) },
    async messageQueuedAt(messageId) {
      const queuedAt = [...deliveries.values()].filter(d => d.messageId === messageId).map(d => d.createdAt)
      return queuedAt.length > 0 ? Math.min(...queuedAt) : null
    },
    async pruneDeliveries(before) {
      let removed = 0

      for (const [id, delivery] of deliveries) {
        const isCompletedExpired = delivery.completedAt !== null && delivery.completedAt < before
        const isAbandonedDelivering = delivery.completedAt === null && delivery.status === 'delivering' && delivery.scheduledAt < before

        if (isCompletedExpired || isAbandonedDelivering) {
          deliveries.delete(id)
          removed++
        }
      }

      return removed
    },
  }
}

const ENDPOINTS = 'outbound_webhook_endpoints'
const DELIVERIES = 'outbound_webhook_deliveries'

const endpointColumns: Record<keyof WebhookEndpoint, string> = {
  id: 'id',
  ownerType: 'owner_type',
  ownerId: 'owner_id',
  url: 'url',
  events: 'events',
  secret: 'secret',
  previousSecret: 'previous_secret',
  previousSecretExpiresAt: 'previous_secret_expires_at',
  status: 'status',
  failureCount: 'failure_count',
  disabledAt: 'disabled_at',
  disabledReason: 'disabled_reason',
  createdAt: 'created_at',
}

const deliveryColumns: Record<keyof WebhookDelivery, string> = {
  id: 'id',
  endpointId: 'endpoint_id',
  event: 'event',
  messageId: 'message_id',
  payload: 'payload',
  payloadHash: 'payload_hash',
  attempt: 'attempt',
  status: 'status',
  statusCode: 'status_code',
  durationMs: 'duration_ms',
  responseExcerpt: 'response_excerpt',
  scheduledAt: 'scheduled_at',
  completedAt: 'completed_at',
  createdAt: 'created_at',
}

const num = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value))

/**
 * A store in the app's database: `outbound_webhook_endpoints` and `outbound_webhook_deliveries`,
 * created by `buddy migrate`, or on first use if the app has not migrated.
 * Secrets are encrypted with the app key.
 */
export function databaseWebhookStore(): WebhookStore {
  type RuntimeDatabase = typeof import('@stacksjs/database/runtime').db
  interface WebhookDbContext {
    db: RuntimeDatabase
    mutationCount: (result: unknown) => number
    getDatabaseDialect: () => string
    sqlHelpers: (dialect: string) => { param: (index: number) => string }
  }
  let ready: Promise<WebhookDbContext> | undefined
  const databaseCtx = (): Promise<WebhookDbContext> => ready ??= (async () => {
    const runtime = await import('@stacksjs/database/runtime')
    // One schema, owned by the database package: `buddy migrate` creates the
    // same tables, and the `OutboundWebhookEndpoint`/`OutboundWebhookDelivery` models read them.
    const { migrateWebhookTables } = await import('@stacksjs/database/webhook-tables')
    const prepared = await migrateWebhookTables()
    if (!prepared.success)
      throw new Error(prepared.error || 'Failed to prepare the webhook tables')

    return {
      db: runtime.db,
      mutationCount: runtime.mutationCount,
      getDatabaseDialect: runtime.getDatabaseDialect,
      sqlHelpers: runtime.sqlHelpers,
    }
  })().catch((error) => {
    ready = undefined
    throw error
  })

  const database = async (): Promise<RuntimeDatabase> => (await databaseCtx()).db

  const toEndpointRow = async (patch: Partial<WebhookEndpoint>): Promise<Record<string, unknown>> => {
    const row: Record<string, unknown> = {}

    for (const [key, value] of Object.entries(patch) as Array<[keyof WebhookEndpoint, unknown]>) {
      if (key === 'events')
        row[endpointColumns[key]] = JSON.stringify(value)
      else if ((key === 'secret' || key === 'previousSecret') && typeof value === 'string')
        row[endpointColumns[key]] = await encrypt(value)
      else
        row[endpointColumns[key]] = value
    }

    return row
  }
  const fromEndpointRow = async (row: Record<string, unknown>): Promise<WebhookEndpoint> => ({
    id: String(row.id),
    ownerType: String(row.owner_type),
    ownerId: String(row.owner_id),
    url: String(row.url),
    events: JSON.parse(String(row.events)) as string[],
    secret: await decrypt(String(row.secret)),
    previousSecret: row.previous_secret ? await decrypt(String(row.previous_secret)) : null,
    previousSecretExpiresAt: num(row.previous_secret_expires_at),
    status: row.status as WebhookEndpoint['status'],
    failureCount: Number(row.failure_count),
    disabledAt: num(row.disabled_at),
    disabledReason: row.disabled_reason != null ? String(row.disabled_reason) : null,
    createdAt: Number(row.created_at),
  })
  const toDeliveryRow = (patch: Partial<WebhookDelivery>): Record<string, unknown> =>
    Object.fromEntries(Object.entries(patch).map(([key, value]) => [deliveryColumns[key as keyof WebhookDelivery], value]))
  const fromDeliveryRow = (row: Record<string, unknown>): WebhookDelivery => ({
    id: String(row.id),
    endpointId: String(row.endpoint_id),
    event: String(row.event),
    messageId: String(row.message_id),
    payload: String(row.payload),
    payloadHash: String(row.payload_hash),
    attempt: Number(row.attempt),
    status: row.status as WebhookDelivery['status'],
    statusCode: num(row.status_code),
    durationMs: num(row.duration_ms),
    responseExcerpt: row.response_excerpt != null ? String(row.response_excerpt) : null,
    scheduledAt: Number(row.scheduled_at),
    completedAt: num(row.completed_at),
    createdAt: Number(row.created_at),
  })

  return {
    async insertEndpoint(endpoint) {
      await (await database()).insertInto(ENDPOINTS).values(await toEndpointRow(endpoint)).execute()
    },
    async getEndpoint(id) {
      const row = await (await database()).selectFrom(ENDPOINTS).where('id', '=', id).selectAll().executeTakeFirst()
      return row ? await fromEndpointRow(row as Record<string, unknown>) : null
    },
    async updateEndpoint(id, patch) {
      await (await database()).updateTable(ENDPOINTS).set(await toEndpointRow(patch)).where('id', '=', id).execute()
    },
    async endpointsOf(owner) {
      const rows = await (await database()).selectFrom(ENDPOINTS).where('owner_type', '=', owner.type).where('owner_id', '=', String(owner.id)).selectAll().execute()
      return await Promise.all((rows as Array<Record<string, unknown>>).map(fromEndpointRow))
    },
    async deleteEndpoint(id) {
      const db = await database()
      await db.deleteFrom(DELIVERIES).where('endpoint_id', '=', id).execute()
      await db.deleteFrom(ENDPOINTS).where('id', '=', id).execute()
    },
    async insertDelivery(delivery) {
      await (await database()).insertInto(DELIVERIES).values(toDeliveryRow(delivery)).execute()
    },
    async claimDelivery(delivery) {
      const db = await database()

      try {
        await db.insertInto(DELIVERIES).values(toDeliveryRow(delivery)).execute()
        return true
      }
      catch (error) {
        // The primary key refused it: another dispatch holds the claim. Any
        // other failure leaves no row behind, and is thrown.
        const held = await (db.primary ?? db).selectFrom(DELIVERIES).where('id', '=', delivery.id).select('id').executeTakeFirst()
        if (held)
          return false

        throw error
      }
    },
    async getDelivery(id) {
      const row = await (await database()).selectFrom(DELIVERIES).where('id', '=', id).selectAll().executeTakeFirst()
      return row ? fromDeliveryRow(row as Record<string, unknown>) : null
    },
    async updateDelivery(id, patch) {
      await (await database()).updateTable(DELIVERIES).set(toDeliveryRow(patch)).where('id', '=', id).execute()
    },
    async claimPendingDelivery(id, options) {
      const { db, mutationCount } = await databaseCtx()
      const nextScheduled = options?.nowMs !== undefined ? { scheduled_at: options.nowMs } : {}
      const pendingResult = await db
        .updateTable(DELIVERIES)
        .set({ status: 'delivering', ...nextScheduled })
        .where('id', '=', id)
        .where('status', '=', 'pending')
        .executeTakeFirst()
      if (mutationCount(pendingResult) > 0)
        return true

      if (options?.staleBeforeMs !== undefined) {
        const staleResult = await db
          .updateTable(DELIVERIES)
          .set({ status: 'delivering', ...nextScheduled })
          .where('id', '=', id)
          .where('status', '=', 'delivering')
          .where('scheduled_at', '<', options.staleBeforeMs)
          .executeTakeFirst()
        return mutationCount(staleResult) > 0
      }

      return false
    },
    async deleteDelivery(id) {
      await (await database()).deleteFrom(DELIVERIES).where('id', '=', id).execute()
    },
    async resetEndpointFailures(id) {
      const db = await database()
      await db
        .updateTable(ENDPOINTS)
        .set({ failure_count: 0 })
        .where('id', '=', id)
        .where('failure_count', '>', 0)
        .execute()
    },
    async recordEndpointFailure(id, disableAfterFailures, disabledAt) {
      const { db, mutationCount, getDatabaseDialect, sqlHelpers } = await databaseCtx()
      const p = sqlHelpers(getDatabaseDialect()).param
      const incResult = await db.unsafe(
        `UPDATE ${ENDPOINTS} SET failure_count = failure_count + 1 WHERE id = ${p(1)} AND status = ${p(2)}`,
        [id, 'active'],
      ).execute()
      const row = await (db.primary ?? db).selectFrom(ENDPOINTS).where('id', '=', id).select(['failure_count', 'status']).executeTakeFirst()
      if (!row)
        return null

      const failureCount = Number((row as Record<string, unknown>).failure_count ?? 0)
      if (mutationCount(incResult) === 0 || (row as Record<string, unknown>).status !== 'active')
        return { failureCount, disabled: false, disabledReason: null }
      if (failureCount < disableAfterFailures)
        return { failureCount, disabled: false, disabledReason: null }

      const disabledReason = `Disabled after ${failureCount} failed deliveries in a row.`
      const disableResult = await db
        .updateTable(ENDPOINTS)
        .set({ status: 'disabled', disabled_at: disabledAt, disabled_reason: disabledReason })
        .where('id', '=', id)
        .where('status', '=', 'active')
        .where('failure_count', '>=', disableAfterFailures)
        .executeTakeFirst()
      const disabled = mutationCount(disableResult) > 0
      return { failureCount, disabled, disabledReason: disabled ? disabledReason : null }
    },
    async deliveriesOf(endpointId, limit = 100) {
      const rows = await (await database()).selectFrom(DELIVERIES).where('endpoint_id', '=', endpointId).selectAll().orderBy('created_at', 'desc').orderBy('attempt', 'desc').limit(limit).execute()
      return (rows as Array<Record<string, unknown>>).map(fromDeliveryRow)
    },
    async hasMessage(messageId) {
      return Boolean(await (await database()).selectFrom(DELIVERIES).where('message_id', '=', messageId).select(['id']).executeTakeFirst())
    },
    async messageQueuedAt(messageId) {
      const row = await (await database()).selectFrom(DELIVERIES).where('message_id', '=', messageId).orderBy('created_at', 'asc').select(['created_at']).executeTakeFirst()
      return row ? Number((row as Record<string, unknown>).created_at) : null
    },
    async pruneDeliveries(before) {
      const { db, mutationCount } = await databaseCtx()
      const completedRes = await db.deleteFrom(DELIVERIES).where('completed_at', '<', before).executeTakeFirst()
      const abandonedRes = await db
        .deleteFrom(DELIVERIES)
        .whereNull('completed_at')
        .where('status', '=', 'delivering')
        .where('scheduled_at', '<', before)
        .executeTakeFirst()
      return mutationCount(completedRes) + mutationCount(abandonedRes)
    },
  }
}

/* -------------------------------------------------------------------------- */
/* Settings                                                                    */
/* -------------------------------------------------------------------------- */

export interface WebhookSettings {
  store: WebhookStore
  /** Queue one attempt. Defaults to the `DeliverWebhookJob` job, delayed. */
  enqueue: (deliveryId: string, delaySeconds: number) => Promise<void>
  /** Attempts per event before it is given up on. @default 8 */
  maxAttempts: number
  /** Seconds before retry `n` (1-based): the default is 30s × 4ⁿ⁻¹, capped at 12h. */
  backoff: (retry: number) => number
  /** Failed attempts in a row after which an endpoint is switched off. @default 30 */
  disableAfterFailures: number
  /** Give up on a receiver after this long. @default 10_000 */
  timeoutMs: number
  /** Bytes of the receiver's answer read and kept. @default 2048 */
  responseExcerptBytes: number
  /** Refused larger: the event body. @default 256 KiB */
  maxPayloadBytes: number
  /** Passed to the URL checks; `allowPrivate`/`allowHttp` are for local development only. */
  outbound: OutboundUrlOptions
  /**
   * The events this app sends (`notification.webhooks.events`). When it has
   * any, subscriptions and dispatches are held to it; empty accepts any
   * well-formed name.
   */
  events: Record<string, WebhookEventDefinition>
  /** Days finished attempts are kept (`notification.webhooks.retentionDays`); `false` keeps them. @default 30 */
  retentionDays: number | false
  now: () => number
}

/** The event `sendTestWebhook` sends: allowed whatever the catalogue says. */
export const WEBHOOK_TEST_EVENT = 'webhook.test'

export const defaultWebhookBackoff = (retry: number): number => Math.min(30 * 4 ** (retry - 1), 12 * 60 * 60)

let settings: WebhookSettings | undefined

function configured(): OutboundWebhookConfig {
  return ((config as { notification?: { webhooks?: OutboundWebhookConfig } } | undefined)?.notification?.webhooks) ?? {}
}

function defaults(): WebhookSettings {
  const app = configured()
  return {
    store: databaseWebhookStore(),
    async enqueue(deliveryId, delaySeconds) {
      const { job } = await import('@stacksjs/queue')
      const builder = job('DeliverWebhookJob', { deliveryId })
      await (delaySeconds > 0 ? builder.delay(delaySeconds) : builder).dispatch()
    },
    maxAttempts: app.maxAttempts ?? 8,
    backoff: defaultWebhookBackoff,
    disableAfterFailures: app.disableAfterFailures ?? 30,
    timeoutMs: app.timeoutMs ?? 10_000,
    responseExcerptBytes: 2048,
    maxPayloadBytes: app.maxPayloadBytes ?? 256 * 1024,
    outbound: {},
    events: app.events ?? {},
    retentionDays: app.retentionDays ?? 30,
    now: () => Date.now(),
  }
}

/** Change how webhooks are stored, queued, retried and sent. Unset keys keep their defaults. */
export function configureWebhooks(overrides: Partial<WebhookSettings>): void {
  settings = { ...(settings ?? defaults()), ...overrides }
}

/** Back to the defaults. For tests. */
export function resetWebhooks(): void {
  settings = undefined
}

function current(): WebhookSettings {
  return settings ??= defaults()
}

/* -------------------------------------------------------------------------- */
/* Endpoints                                                                   */
/* -------------------------------------------------------------------------- */

export class WebhookError extends Error {
  constructor(message: string, public readonly code: 'not-found' | 'invalid' | 'too-large') {
    super(message)
    this.name = 'WebhookError'
  }
}

/**
 * The events this app declares it sends, by name, with their descriptions:
 * what a subscription form lists. Empty when the app declares none.
 */
export function webhookEventCatalogue(): Array<{ name: string, description: string }> {
  return Object.entries(current().events).map(([name, definition]) => ({ name, description: definition.description }))
}

function undeclared(names: readonly string[]): string[] {
  const catalogue = current().events
  if (Object.keys(catalogue).length === 0)
    return []

  return names.filter(name => name !== '*' && name !== WEBHOOK_TEST_EVENT && !Object.hasOwn(catalogue, name))
}

function validateEvents(events: readonly string[]): string[] {
  const list = [...new Set(events)]
  if (list.length === 0 || list.some(event => typeof event !== 'string' || !/^(?:\*|[\w.-]{1,128})$/.test(event)))
    throw new WebhookError('An endpoint subscribes to one or more event names (letters, digits, `.`, `_`, `-`), or `*`.', 'invalid')

  const unknown = undeclared(list)
  if (unknown.length > 0)
    throw new WebhookError(`${unknown.map(name => `"${name}"`).join(', ')} ${unknown.length === 1 ? 'is' : 'are'} not in notification.webhooks.events. Declare ${unknown.length === 1 ? 'it' : 'them'} there, or subscribe to one of: ${Object.keys(current().events).join(', ')}.`, 'invalid')

  return list
}

function validateDispatchEvent(event: string): void {
  if (event === '*')
    throw new WebhookError('Dispatch one event by name; `*` is only for subscribing.', 'invalid')

  validateEvents([event])
}

/** A receiver URL that passes the public-HTTPS checks, or an `invalid` WebhookError saying why not. */
async function publicUrl(url: string, outbound: OutboundUrlOptions): Promise<string> {
  try {
    return (await assertPublicOutboundUrl(url, outbound)).href
  }
  catch (error) {
    if (error instanceof OutboundUrlError)
      throw new WebhookError(`That URL cannot receive webhooks: ${error.message.replace(/\.$/, '')}.`, 'invalid')

    throw error
  }
}

/**
 * Register an endpoint for an owner. The URL must be public HTTPS (checked
 * now and again at every delivery). Answers the endpoint and its secret: show
 * the secret to the owner once.
 */
export async function createWebhookEndpoint(owner: WebhookOwner, input: { url: string, events: readonly string[] }): Promise<{ endpoint: WebhookEndpoint, secret: string }> {
  const { store, outbound, now } = current()
  const url = await publicUrl(input.url, outbound)
  const secret = generateWebhookSecret()
  const endpoint: WebhookEndpoint = {
    id: randomUUID(),
    ownerType: owner.type,
    ownerId: String(owner.id),
    url,
    events: validateEvents(input.events),
    secret,
    previousSecret: null,
    previousSecretExpiresAt: null,
    status: 'active',
    failureCount: 0,
    disabledAt: null,
    disabledReason: null,
    createdAt: now(),
  }
  await store.insertEndpoint(endpoint)
  return { endpoint, secret }
}

async function endpointOrThrow(id: string): Promise<WebhookEndpoint> {
  const endpoint = await current().store.getEndpoint(id)
  if (!endpoint)
    throw new WebhookError(`No webhook endpoint "${id}".`, 'not-found')

  return endpoint
}

/**
 * A new secret for an endpoint. Until `overlapSeconds` pass (default a day),
 * deliveries carry a signature from both secrets, so a receiver can switch
 * over at its own pace.
 */
export async function rotateWebhookSecret(endpointId: string, options: { overlapSeconds?: number } = {}): Promise<{ secret: string, previousSecretExpiresAt: number }> {
  const { store, now } = current()
  const overlapSeconds = options.overlapSeconds ?? 86_400
  if (typeof overlapSeconds !== 'number' || !Number.isFinite(overlapSeconds) || overlapSeconds < 0)
    throw new WebhookError(`Webhook secret overlapSeconds must be a finite non-negative number; got ${overlapSeconds}.`, 'invalid')

  const endpoint = await endpointOrThrow(endpointId)
  const secret = generateWebhookSecret()
  const currentTime = now()

  if (overlapSeconds === 0) {
    await store.updateEndpoint(endpointId, { secret, previousSecret: null, previousSecretExpiresAt: null })
    return { secret, previousSecretExpiresAt: currentTime }
  }

  const previousSecretExpiresAt = currentTime + overlapSeconds * 1000
  await store.updateEndpoint(endpointId, { secret, previousSecret: endpoint.secret, previousSecretExpiresAt })
  return { secret, previousSecretExpiresAt }
}

/** The owner's endpoints, active or not, oldest first. */
export async function webhookEndpoints(owner: WebhookOwner): Promise<WebhookEndpoint[]> {
  return (await current().store.endpointsOf(owner)).sort((a, b) => a.createdAt - b.createdAt)
}

/** One endpoint, or `null`. */
export async function findWebhookEndpoint(endpointId: string): Promise<WebhookEndpoint | null> {
  return await current().store.getEndpoint(endpointId)
}

/**
 * Remove an endpoint and its delivery log. Attempts already queued for it
 * find it gone and stop.
 */
export async function deleteWebhookEndpoint(endpointId: string): Promise<void> {
  await endpointOrThrow(endpointId)
  await current().store.deleteEndpoint(endpointId)
}

/**
 * Change where an endpoint points or what it subscribes to. A new URL is
 * checked as at registration; the secret and the failure history stay.
 */
export async function updateWebhookEndpoint(endpointId: string, input: { url?: string, events?: readonly string[] }): Promise<WebhookEndpoint> {
  const { store, outbound } = current()
  const endpoint = await endpointOrThrow(endpointId)
  const patch: Partial<WebhookEndpoint> = {}
  if (input.url !== undefined)
    patch.url = await publicUrl(input.url, outbound)
  if (input.events !== undefined)
    patch.events = validateEvents(input.events)
  if (Object.keys(patch).length > 0)
    await store.updateEndpoint(endpointId, patch)
  return { ...endpoint, ...patch }
}

/** Switch an endpoint back on after it was disabled, with its failure count cleared. */
export async function enableWebhookEndpoint(endpointId: string): Promise<void> {
  await endpointOrThrow(endpointId)
  await current().store.updateEndpoint(endpointId, { status: 'active', failureCount: 0, disabledAt: null, disabledReason: null })
}

/** Switch an endpoint off by hand. */
export async function disableWebhookEndpoint(endpointId: string, reason = 'Disabled by its owner.'): Promise<void> {
  await endpointOrThrow(endpointId)
  await current().store.updateEndpoint(endpointId, { status: 'disabled', disabledAt: current().now(), disabledReason: reason })
}

/** The secrets a delivery is signed with now: the current one, and the previous one inside its overlap. */
export function signingSecrets(endpoint: WebhookEndpoint, at: number = current().now()): string[] {
  return endpoint.previousSecret && endpoint.previousSecretExpiresAt !== null && endpoint.previousSecretExpiresAt > at
    ? [endpoint.secret, endpoint.previousSecret]
    : [endpoint.secret]
}

/* -------------------------------------------------------------------------- */
/* Dispatch and delivery                                                       */
/* -------------------------------------------------------------------------- */

function subscribed(endpoint: WebhookEndpoint, event: string): boolean {
  return endpoint.status === 'active' && (endpoint.events.includes('*') || endpoint.events.includes(event))
}

async function queueAttempt(endpoint: WebhookEndpoint, base: Pick<WebhookDelivery, 'event' | 'messageId' | 'payload' | 'payloadHash'>, attempt: number, delaySeconds: number): Promise<WebhookDelivery>
async function queueAttempt(endpoint: WebhookEndpoint, base: Pick<WebhookDelivery, 'event' | 'messageId' | 'payload' | 'payloadHash'>, attempt: number, delaySeconds: number, claimId: string): Promise<WebhookDelivery | null>

async function queueAttempt(endpoint: WebhookEndpoint, base: Pick<WebhookDelivery, 'event' | 'messageId' | 'payload' | 'payloadHash'>, attempt: number, delaySeconds: number, claimId?: string): Promise<WebhookDelivery | null> {
  const { store, enqueue, now } = current()
  const at = now()
  const delivery: WebhookDelivery = {
    id: claimId ?? randomUUID(),
    endpointId: endpoint.id,
    event: base.event,
    messageId: base.messageId,
    payload: base.payload,
    payloadHash: base.payloadHash,
    attempt,
    status: 'pending',
    statusCode: null,
    durationMs: null,
    responseExcerpt: null,
    scheduledAt: at + delaySeconds * 1000,
    completedAt: null,
    createdAt: at,
  }

  if (claimId) {
    if (!await store.claimDelivery(delivery))
      return null
  }
  else {
    await store.insertDelivery(delivery)
  }

  try {
    await enqueue(delivery.id, delaySeconds)
  }
  catch (error) {
    // Release the row: whoever tries again claims it, and queues it.
    await store.deleteDelivery?.(delivery.id).catch(() => {})
    throw error
  }

  return delivery
}

/** An attempt's id, made from what it is an attempt at: the same in every process, so it can be claimed once. */
function claimIdFor(what: string, endpointId: string): string {
  const hex = createHash('sha256').update(`${what}:${endpointId}`).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${(8 + (Number.parseInt(hex[16]!, 16) & 3)).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

function envelope(event: string, messageId: string, payload: unknown, at: number): string {
  return JSON.stringify({ id: messageId, type: event, created: Math.floor(at / 1000), data: payload ?? null })
}

export interface DispatchWebhookOptions {
  /**
   * Makes a repeated dispatch a no-op: the same key for the same owner and
   * event fans out once. It is also the message id receivers dedupe on.
   */
  idempotencyKey?: string
  /** Only this endpoint (a test event, say), whatever it subscribes to. */
  endpointId?: string
}

/**
 * Send `event` with `payload` to every active endpoint of `owner` that
 * subscribes to it: one queued delivery each. Answers the first attempts, or
 * none when nothing subscribes or the idempotency key was seen.
 *
 * Throws when a delivery could not be queued, after trying them all. With an
 * idempotency key, dispatching again queues just the ones that are missing.
 */
export async function dispatchWebhook(owner: WebhookOwner, event: string, payload: unknown, options: DispatchWebhookOptions = {}): Promise<WebhookDelivery[]> {
  const { store, now, maxPayloadBytes } = current()
  validateDispatchEvent(event)
  const idempotencyScope = options.endpointId
    ? `${owner.type}:${owner.id}:${event}:${options.endpointId}:${options.idempotencyKey}`
    : `${owner.type}:${owner.id}:${event}:${options.idempotencyKey}`
  const messageId = options.idempotencyKey
    ? `msg_${createHash('sha256').update(idempotencyScope).digest('hex').slice(0, 32)}`
    : `msg_${randomUUID().replace(/-/g, '')}`
  let endpoints = (await store.endpointsOf(owner)).filter(endpoint => options.endpointId ? endpoint.id === options.endpointId && endpoint.status === 'active' : subscribed(endpoint, event))

  if (options.idempotencyKey) {
    if (store.messageQueuedAt) {
      // Seen before. An endpoint that has its delivery refuses a second one
      // below; one registered since was never part of this message.
      const queuedAt = await store.messageQueuedAt(messageId)
      if (queuedAt !== null)
        endpoints = endpoints.filter(endpoint => endpoint.createdAt <= queuedAt)
    }
    else if (await store.hasMessage(messageId)) {
      return []
    }
  }

  if (endpoints.length === 0)
    return []

  const body = envelope(event, messageId, payload, now())
  if (Buffer.byteLength(body) > maxPayloadBytes)
    throw new WebhookError(`The ${event} payload is ${Buffer.byteLength(body)} bytes, over the ${maxPayloadBytes} byte limit. Send a reference the receiver can fetch instead.`, 'too-large')

  const base = { event, messageId, payload: body, payloadHash: createHash('sha256').update(body).digest('hex') }
  // Claimed per endpoint under a fixed id, so a dispatch racing this one with
  // the same key queues nothing twice.
  const results = await Promise.allSettled(endpoints.map(endpoint => options.idempotencyKey
    ? queueAttempt(endpoint, base, 1, 0, claimIdFor(messageId, endpoint.id))
    : queueAttempt(endpoint, base, 1, 0)))
  const failures = results.flatMap(result => result.status === 'rejected' ? [result.reason] : [])

  if (failures.length > 0) {
    const [cause] = failures
    throw new Error(`${failures.length} of ${endpoints.length} ${event} webhook deliveries could not be queued: ${cause instanceof Error ? cause.message : String(cause)}`, { cause })
  }

  return results.flatMap(result => result.status === 'fulfilled' && result.value ? [result.value] : [])
}

/** Send a `webhook.test` event to one endpoint, whatever it subscribes to. */
export async function sendTestWebhook(endpointId: string): Promise<WebhookDelivery> {
  const endpoint = await endpointOrThrow(endpointId)
  const [delivery] = await dispatchWebhook({ type: endpoint.ownerType, id: endpoint.ownerId }, WEBHOOK_TEST_EVENT, { message: 'This is a test event.' }, { endpointId })
  if (!delivery)
    throw new WebhookError(`Webhook endpoint "${endpointId}" is disabled; enable it before sending a test event.`, 'invalid')

  return delivery
}

/** Send a past delivery's exact body again, as a new first attempt with the same message id. */
export async function redeliverWebhook(deliveryId: string): Promise<WebhookDelivery> {
  const past = await current().store.getDelivery(deliveryId)
  if (!past)
    throw new WebhookError(`No webhook delivery "${deliveryId}".`, 'not-found')

  const endpoint = await endpointOrThrow(past.endpointId)
  return await queueAttempt(endpoint, past, 1, 0)
}

export type WebhookAttemptOutcome =
  | { outcome: 'succeeded', statusCode: number }
  | { outcome: 'retrying', statusCode: number | null, retryInSeconds: number, nextDeliveryId: string }
  | { outcome: 'failed', statusCode: number | null, endpointDisabled: boolean }
  | { outcome: 'skipped', reason: string }

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

async function systemResolve(hostname: string): Promise<string[]> {
  const records = await lookup(hostname, { all: true, verbatim: true })
  return records.map(record => record.address)
}

async function resolveWithAbort<T>(pending: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  let onAbort: () => void = () => {}
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
  })
  const work = Promise.resolve().then(pending)
  // Attach rejection handler so a late DNS failure after abort/timeout never causes an unhandledRejection
  work.catch(() => {})

  try {
    return await Promise.race([work, aborted])
  }
  finally {
    signal.removeEventListener('abort', onAbort)
  }
}

/**
 * Send a webhook POST with full SSRF validation, DNS-rebinding IP pinning,
 * `redirect: 'manual'` refusal, and bounded timeout, returning the raw streaming
 * `Response` so the caller can read only the first `responseExcerptBytes` and
 * cancel the remainder without ever failing a legitimate 2xx response on body size.
 */
async function postPublicWebhook(
  url: string,
  init: RequestInit,
  outbound: OutboundUrlOptions,
  timeoutMs: number,
): Promise<Response> {
  const signal = AbortSignal.timeout(timeoutMs)
  let resolvedAddresses: string[] = []
  const resolver = outbound.resolve ?? systemResolve
  const parsed = await resolveWithAbort(
    () => assertPublicOutboundUrl(url, {
      ...outbound,
      resolve: async (hostname) => {
        const addresses = await resolver(hostname)
        resolvedAddresses = addresses
        return addresses
      },
    }),
    signal,
  )

  let targetUrl = parsed.href
  let requestInit: RequestInit & { tls?: { serverName: string } } = {
    ...init,
    signal,
    redirect: 'manual',
  }

  const pinnedAddress = resolvedAddresses[0]

  if (pinnedAddress) {
    const pinned = new URL(parsed.href)
    pinned.hostname = isIP(pinnedAddress) === 6 ? `[${pinnedAddress}]` : pinnedAddress
    const headers = new Headers(init.headers)
    headers.set('Host', parsed.host)
    requestInit = { ...requestInit, headers }
    if (parsed.protocol === 'https:')
      requestInit.tls = { serverName: parsed.hostname.replace(/^\[|\]$/g, '') }
    targetUrl = pinned.href
  }

  const response = await fetch(targetUrl, requestInit)

  if (REDIRECT_STATUSES.has(response.status) && response.headers.get('location')) {
    await response.body?.cancel().catch(() => {})
    throw new OutboundUrlError('The URL redirected more than 0 times', 'redirects')
  }

  return response
}

/**
 * Stream-read at most `maxBytes` from `response.body`, cancelling the rest
 * immediately so arbitrarily large 2xx responses never buffer into RAM and
 * never throw `too-large`.
 */
async function excerpt(response: Response, maxBytes: number): Promise<string> {
  if (!response.body)
    return ''

  if (maxBytes <= 0) {
    await response.body.cancel().catch(() => {})
    return ''
  }

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let kept = 0
  let truncated = false

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done)
        break
      if (!value || value.byteLength === 0)
        continue

      const remaining = maxBytes - kept

      if (value.byteLength > remaining) {
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining))
          kept += remaining
        }

        truncated = true
        await reader.cancel().catch(() => {})
        break
      }

      chunks.push(value)
      kept += value.byteLength
    }
  }
  catch {
    // Preserve whatever excerpt bytes were captured before any stream error
  }
  finally {
    try {
      reader.releaseLock()
    }
    catch {
      // ignore
    }
  }

  const combined = new Uint8Array(kept)
  let offset = 0

  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }

  const text = new TextDecoder().decode(combined)
  return truncated ? `${text}…` : text
}

/**
 * Queue the attempt after `delivery`. Asked again, it queues the same attempt
 * again while that is still waiting (the process may have died between writing
 * it down and queueing it; only one worker can claim it), and answers null
 * once it has run.
 */
async function queueNextAttempt(endpoint: WebhookEndpoint, delivery: WebhookDelivery): Promise<{ id: string, retryInSeconds: number } | null> {
  const { backoff, store, enqueue, now } = current()
  const attempt = delivery.attempt + 1
  const id = claimIdFor(`${delivery.id}:${attempt}`, endpoint.id)
  const retryInSeconds = Math.max(0, Math.round(backoff(delivery.attempt)))
  if (await queueAttempt(endpoint, delivery, attempt, retryInSeconds, id))
    return { id, retryInSeconds }

  const waiting = await store.getDelivery(id)
  if (waiting?.status !== 'pending')
    return null

  const remaining = Math.max(0, Math.ceil((waiting.scheduledAt - now()) / 1000))
  await enqueue(id, remaining)
  return { id, retryInSeconds: remaining }
}

/**
 * Make one attempt: what `DeliverWebhookJob` runs. Records the outcome on the
 * attempt, queues the next attempt with backoff when there are attempts left,
 * and switches the endpoint off once it has failed `disableAfterFailures`
 * times in a row.
 *
 * Safe to run again after it threw: a failed attempt whose next one was never
 * queued queues it then, without sending anything.
 */
export async function deliverWebhook(deliveryId: string): Promise<WebhookAttemptOutcome> {
  const { store, now, timeoutMs, responseExcerptBytes, outbound, maxAttempts, disableAfterFailures } = current()
  const delivery = await store.getDelivery(deliveryId)
  if (!delivery)
    return { outcome: 'skipped', reason: 'The delivery no longer exists.' }

  const claimNow = now()
  const staleLeaseMs = Math.max(timeoutMs * 3, 60_000)
  const staleBeforeMs = claimNow - staleLeaseMs
  const isStaleDelivering = delivery.status === 'delivering' && delivery.scheduledAt < staleBeforeMs

  if (delivery.status === 'failed' && delivery.attempt < maxAttempts) {
    const target = await store.getEndpoint(delivery.endpointId)
    const queued = target?.status === 'active' ? await queueNextAttempt(target, delivery) : null
    if (queued)
      return { outcome: 'retrying', statusCode: delivery.statusCode, retryInSeconds: queued.retryInSeconds, nextDeliveryId: queued.id }
  }

  if (delivery.status !== 'pending' && !isStaleDelivering)
    return { outcome: 'skipped', reason: `The attempt already ${delivery.status}.` }
  if (store.claimPendingDelivery && !await store.claimPendingDelivery(delivery.id, { nowMs: claimNow, staleBeforeMs }))
    return { outcome: 'skipped', reason: 'The attempt is already being delivered.' }

  const endpoint = await store.getEndpoint(delivery.endpointId)

  if (!endpoint || endpoint.status !== 'active') {
    await store.updateDelivery(delivery.id, { status: 'failed', responseExcerpt: endpoint ? 'Endpoint disabled.' : 'Endpoint deleted.', completedAt: now() })
    return { outcome: 'skipped', reason: endpoint ? 'The endpoint is disabled.' : 'The endpoint no longer exists.' }
  }

  const started = now()
  const signed = signWebhook(signingSecrets(endpoint, started), delivery.payload, {
    timestamp: Math.floor(started / 1000),
  })
  let statusCode: number | null = null
  let responseExcerpt: string
  let ok = false

  try {
    const response = await postPublicWebhook(endpoint.url, {
      method: 'POST',
      body: delivery.payload,
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Stacks-Webhooks/1',
        'X-Signature': signed.header,
        'X-Webhook-Id': delivery.messageId,
        'X-Webhook-Event': delivery.event,
        'X-Webhook-Attempt': String(delivery.attempt),
      },
    }, outbound, timeoutMs)
    statusCode = response.status
    ok = response.status >= 200 && response.status < 300
    responseExcerpt = await excerpt(response, responseExcerptBytes)
  }
  catch (error) {
    responseExcerpt = error instanceof Error ? error.message : String(error)
  }

  const finished = now()
  await store.updateDelivery(delivery.id, { status: ok ? 'succeeded' : 'failed', statusCode, durationMs: finished - started, responseExcerpt, completedAt: finished })

  if (ok) {
    if (store.resetEndpointFailures) {
      await store.resetEndpointFailures(endpoint.id)
    }
    else if (endpoint.failureCount !== 0) {
      await store.updateEndpoint(endpoint.id, { failureCount: 0 })
    }

    return { outcome: 'succeeded', statusCode: statusCode! }
  }

  if (store.recordEndpointFailure) {
    const updated = await store.recordEndpointFailure(endpoint.id, disableAfterFailures, finished)

    if (updated?.disabled) {
      const disabledReason = updated.disabledReason ?? `Disabled after ${updated.failureCount} failed deliveries in a row.`
      await announceDisabled({ ...endpoint, failureCount: updated.failureCount, status: 'disabled', disabledAt: finished, disabledReason })
      return { outcome: 'failed', statusCode, endpointDisabled: true }
    }

    if (updated && updated.failureCount >= disableAfterFailures) {
      return { outcome: 'failed', statusCode, endpointDisabled: true }
    }
  }
  else {
    const failureCount = endpoint.failureCount + 1

    if (failureCount >= disableAfterFailures) {
      const disabledReason = `Disabled after ${failureCount} failed deliveries in a row.`
      await store.updateEndpoint(endpoint.id, { failureCount, status: 'disabled', disabledAt: finished, disabledReason })
      await announceDisabled({ ...endpoint, failureCount, status: 'disabled', disabledAt: finished, disabledReason })
      return { outcome: 'failed', statusCode, endpointDisabled: true }
    }

    await store.updateEndpoint(endpoint.id, { failureCount })
  }

  if (delivery.attempt >= maxAttempts)
    return { outcome: 'failed', statusCode, endpointDisabled: false }

  const queued = await queueNextAttempt(endpoint, delivery)
  if (!queued)
    return { outcome: 'skipped', reason: 'The next attempt has already run.' }

  return { outcome: 'retrying', statusCode, retryInSeconds: queued.retryInSeconds, nextDeliveryId: queued.id }
}

export type WebhookEndpointDisabledHandler = (endpoint: WebhookEndpoint) => Promise<void> | void

const disabledHandlers: WebhookEndpointDisabledHandler[] = []

/**
 * Run `handler` when an endpoint is switched off for failing
 * `disableAfterFailures` times in a row, to tell its owner. Not for an owner
 * disabling their own endpoint. Answers a function that removes the handler.
 * A handler that throws is reported, and neither the attempt nor the other
 * handlers are affected.
 */
export function onWebhookEndpointDisabled(handler: WebhookEndpointDisabledHandler): () => void {
  disabledHandlers.push(handler)
  return () => {
    const at = disabledHandlers.indexOf(handler)
    if (at >= 0)
      disabledHandlers.splice(at, 1)
  }
}

async function announceDisabled(endpoint: WebhookEndpoint): Promise<void> {
  const fromConfig = configured().onEndpointDisabled
  // The secrets never leave this module.
  const handed: WebhookEndpoint = { ...endpoint, secret: '', previousSecret: null }

  for (const handler of [...(fromConfig ? [fromConfig] : []), ...disabledHandlers]) {
    try {
      await handler(handed)
    }
    catch (error) {
      const { log } = await import('@stacksjs/cli')
      log.error(`[webhooks] A handler for disabled endpoint ${endpoint.id} failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

/** One delivery attempt by id, or null: to check it belongs to an endpoint before acting on it. */
export async function findWebhookDelivery(deliveryId: string): Promise<WebhookDelivery | null> {
  return await current().store.getDelivery(deliveryId)
}

/** An endpoint's attempts, newest first: the delivery log. */
export async function webhookDeliveries(endpointId: string, limit = 100): Promise<WebhookDelivery[]> {
  return await current().store.deliveriesOf(endpointId, limit)
}

/**
 * Delete finished attempts older than `days`: by default
 * `notification.webhooks.retentionDays` (30). Answers how many went; with
 * retention set to `false` and no `days`, nothing is deleted.
 */
export async function pruneWebhookDeliveries(days?: number): Promise<number> {
  const { store, now, retentionDays } = current()
  const keep = days ?? retentionDays
  if (keep === false)
    return 0
  if (!Number.isFinite(keep) || keep < 0)
    throw new WebhookError(`Webhook retention must be zero or more days; got ${keep}.`, 'invalid')

  return await store.pruneDeliveries(now() - keep * 86_400_000)
}

import { Buffer } from 'node:buffer'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { db, getDatabaseDialect, mutationCount, sqlDateTime, sqlHelpers, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { classifySendgridDrop } from '@stacksjs/email'
import { normalizeEmail, subscriberIdsForEmail, unsubscribeAll } from './subscriptions'

export type BounceType = 'hard' | 'soft'
export type NewsletterWebhookProvider = 'ses' | 'sendgrid' | 'mailgun'
export type NewsletterWebhookEventType = 'bounce' | 'complaint' | 'unsubscribe' | 'delivered' | 'open' | 'click' | 'dropped'

export interface BounceCounterStore {
  increment: (email: string) => Promise<number> | number
  get: (email: string) => Promise<number> | number
  reset: (email: string) => Promise<void> | void
}

export interface InMemoryBounceCounterStoreOptions {
  /** Maximum tracked addresses before eviction. Default 10,000. */
  maxEntries?: number
  /** Time-to-live in milliseconds for soft-bounce counters. Default 24 hours. */
  ttlMs?: number
  /** Clock function for deterministic testing. Default `Date.now`. */
  now?: () => number
}

const DEFAULT_MAX_BOUNCE_ENTRIES = 10_000
const DEFAULT_BOUNCE_TTL_MS = 24 * 60 * 60 * 1000

export class InMemoryBounceCounterStore implements BounceCounterStore {
  private readonly counts = new Map<string, { count: number, expiresAt: number }>()
  private readonly maxEntries: number
  private readonly ttlMs: number
  private readonly now: () => number

  constructor(options: InMemoryBounceCounterStoreOptions = {}) {
    const max = options.maxEntries ?? DEFAULT_MAX_BOUNCE_ENTRIES
    if (!Number.isFinite(max) || max < 1)
      throw new RangeError('[newsletter] InMemoryBounceCounterStore maxEntries must be >= 1')

    const ttl = options.ttlMs ?? DEFAULT_BOUNCE_TTL_MS
    if (!Number.isFinite(ttl) || ttl <= 0)
      throw new RangeError('[newsletter] InMemoryBounceCounterStore ttlMs must be > 0')

    this.maxEntries = Math.floor(max)
    this.ttlMs = ttl
    this.now = options.now ?? Date.now
  }

  increment(email: string): number {
    const ts = this.now()
    const existing = this.counts.get(email)
    const prev = existing && ts < existing.expiresAt ? existing.count : 0
    const next = prev + 1

    this.counts.delete(email)
    this.counts.set(email, { count: next, expiresAt: ts + this.ttlMs })

    if (this.counts.size > this.maxEntries) {
      this.pruneExpired(ts)

      while (this.counts.size > this.maxEntries) {
        const oldest = this.counts.keys().next().value
        if (oldest === undefined)
          break

        this.counts.delete(oldest)
      }
    }

    return next
  }

  get(email: string): number {
    const existing = this.counts.get(email)
    if (!existing)
      return 0

    if (this.now() >= existing.expiresAt) {
      this.counts.delete(email)
      return 0
    }

    return existing.count
  }

  reset(email: string): void {
    this.counts.delete(email)
  }

  pruneExpired(nowMs: number = this.now()): number {
    let removed = 0
    for (const [key, entry] of this.counts.entries()) {
      if (nowMs >= entry.expiresAt) {
        this.counts.delete(key)
        removed++
      }
    }
    return removed
  }

  get size(): number {
    return this.counts.size
  }

  clear(): void {
    this.counts.clear()
  }
}

const defaultSoftBounceStore = new InMemoryBounceCounterStore()

/** Reset tracked soft-bounce counts for one address (or all addresses when omitted). */
export function resetSoftBounceCounts(email?: string): void {
  if (email)
    defaultSoftBounceStore.reset(normalizeEmail(email))
  else
    defaultSoftBounceStore.clear()
}

export interface RecordBounceOptions {
  type: BounceType
  reason?: string
  /** Number of soft bounces before marking the address permanently `'bounced'`. Default 3. */
  softBounceThreshold?: number
  campaignId?: number
  providerMessageId?: string
  /** Optional persistent counter store (Redis/DB) for soft-bounce counts across workers. */
  store?: BounceCounterStore
}

export type RecordBounceResult =
  | {
    email: string
    type: 'soft'
    softBounceCount: number
    thresholdReached: false
    status: 'soft_bounced'
    updatedMemberships: 0
    updatedSubscribers: 0
    reason?: string
  }
  | {
    email: string
    type: BounceType
    softBounceCount: number
    thresholdReached: true
    status: 'bounced'
    updatedMemberships: number
    updatedSubscribers: number
    reason?: string
  }

export interface RecordComplaintOptions {
  reason?: string
  campaignId?: number
  providerMessageId?: string
}

export interface RecordComplaintResult {
  email: string
  status: 'complained'
  updatedMemberships: number
  updatedSubscribers: number
  reason?: string
}

const BATCH_UPDATE_CHUNK_SIZE = 200

async function markSubscribersStatus(
  subscriberIds: number[],
  status: 'bounced' | 'complained',
  now: string,
  stampUnsubscribedAt: boolean,
): Promise<{ updatedMemberships: number, updatedSubscribers: number }> {
  if (subscriberIds.length === 0)
    return { updatedMemberships: 0, updatedSubscribers: 0 }

  let updatedMemberships = 0

  await db.transaction(async (tx) => {
    for (let start = 0; start < subscriberIds.length; start += BATCH_UPDATE_CHUNK_SIZE) {
      const chunk = subscriberIds.slice(start, start + BATCH_UPDATE_CHUNK_SIZE)
      const membershipResult = await tx
        .updateTable('email_list_subscribers')
        .set({
          status,
          ...(stampUnsubscribedAt ? { unsubscribed_at: now } : {}),
          updated_at: now,
        } as never)
        .where('subscriber_id', 'in', chunk)
        .executeTakeFirst()
      updatedMemberships += mutationCount(membershipResult)

      await tx
        .updateTable('subscribers')
        .set({
          status,
          ...(stampUnsubscribedAt ? { unsubscribed_at: now } : {}),
          updated_at: now,
        } as never)
        .where('id', 'in', chunk)
        .execute()
    }
  }, sqliteWriteOptions())

  return {
    updatedMemberships,
    updatedSubscribers: subscriberIds.length,
  }
}

async function updateCampaignSendDelivery(
  status: 'bounced' | 'complained',
  now: string,
  options: { email: string, reason?: string, campaignId?: number, providerMessageId?: string },
): Promise<void> {
  if (!options.providerMessageId && options.campaignId === undefined)
    return

  try {
    // A provider message can cover several recipients in the same batch.
    const { param } = sqlHelpers(getDatabaseDialect())
    const values: Array<string | number> = [status, options.reason ?? status, now, now, options.email]
    let predicate = `LOWER(TRIM(recipient)) = ${param(5)}`
    if (options.providerMessageId)
      predicate += ` AND provider_message_id = ${param(values.push(options.providerMessageId))}`
    if (options.campaignId !== undefined)
      predicate += ` AND campaign_id = ${param(values.push(options.campaignId))}`

    await db.unsafe(
      `UPDATE campaign_sends SET status = ${param(1)}, error = ${param(2)}, failed_at = ${param(3)}, updated_at = ${param(4)} WHERE ${predicate}`,
      values,
    ).execute()
  }
  catch {
    // Minimal schemas without `campaign_sends` still update subscriber/list tables.
  }
}

/**
 * Record an email bounce.
 *
 * - `'hard'`: immediately transitions the subscriber and all list memberships to `'bounced'`.
 * - `'soft'`: increments the soft-bounce counter and transitions to `'bounced'`
 *   once `softBounceThreshold` (default 3) is reached.
 */
export async function recordBounce(email: string, options: RecordBounceOptions): Promise<RecordBounceResult> {
  const normalized = normalizeEmail(email)
  if (!normalized)
    throw new Error('[newsletter] recordBounce() requires an email address')

  const store = options.store ?? defaultSoftBounceStore
  const threshold = Math.max(1, Math.floor(options.softBounceThreshold ?? 3))
  const now = sqlDateTime()

  if (options.type === 'soft') {
    const count = await store.increment(normalized)

    if (count < threshold) {
      return {
        email: normalized,
        type: 'soft',
        softBounceCount: count,
        thresholdReached: false,
        status: 'soft_bounced',
        updatedMemberships: 0,
        updatedSubscribers: 0,
        ...(options.reason ? { reason: options.reason } : {}),
      }
    }

    const subscriberIds = await subscriberIdsForEmail(normalized)
    const { updatedMemberships, updatedSubscribers } = await markSubscribersStatus(subscriberIds, 'bounced', now, false)
    await updateCampaignSendDelivery('bounced', now, {
      email: normalized,
      reason: options.reason ?? `Soft bounce threshold (${threshold}) reached`,
      campaignId: options.campaignId,
      providerMessageId: options.providerMessageId,
    })
    await store.reset(normalized)

    return {
      email: normalized,
      type: 'soft',
      softBounceCount: count,
      thresholdReached: true,
      status: 'bounced',
      updatedMemberships,
      updatedSubscribers,
      ...(options.reason ? { reason: options.reason } : {}),
    }
  }

  const subscriberIds = await subscriberIdsForEmail(normalized)
  const { updatedMemberships, updatedSubscribers } = await markSubscribersStatus(subscriberIds, 'bounced', now, false)
  await updateCampaignSendDelivery('bounced', now, {
    email: normalized,
    reason: options.reason ?? 'Hard bounce',
    campaignId: options.campaignId,
    providerMessageId: options.providerMessageId,
  })
  await store.reset(normalized)

  return {
    email: normalized,
    type: 'hard',
    softBounceCount: 0,
    thresholdReached: true,
    status: 'bounced',
    updatedMemberships,
    updatedSubscribers,
    ...(options.reason ? { reason: options.reason } : {}),
  }
}

/**
 * Record a spam complaint (FBL / abuse report).
 *
 * Immediately transitions the subscriber and ALL list memberships across every
 * list to `'complained'` so the address is globally suppressed. Tables without
 * that status use `'bounced'` until migrated. The campaign send and result
 * retain the complaint and its reason.
 */
export async function recordComplaint(email: string, options: RecordComplaintOptions = {}): Promise<RecordComplaintResult> {
  const normalized = normalizeEmail(email)
  if (!normalized)
    throw new Error('[newsletter] recordComplaint() requires an email address')

  const now = sqlDateTime()
  const subscriberIds = await subscriberIdsForEmail(normalized)
  const { updatedMemberships, updatedSubscribers } = await markSubscribersStatus(subscriberIds, 'complained', now, true).catch((error: unknown) => {
    // Older subscriber tables only allow 'bounced' as a permanent suppression.
    // The first transaction rolled back, so retry both tables together.
    if (!(error instanceof Error) || !/check constraint.*status|status.*check constraint|invalid input value for enum.*complained|data truncated for column 'status'/i.test(error.message))
      throw error

    return markSubscribersStatus(subscriberIds, 'bounced', now, true)
  })
  await updateCampaignSendDelivery('complained', now, {
    email: normalized,
    reason: options.reason ?? 'Spam complaint',
    campaignId: options.campaignId,
    providerMessageId: options.providerMessageId,
  })
  defaultSoftBounceStore.reset(normalized)

  return {
    email: normalized,
    status: 'complained',
    updatedMemberships,
    updatedSubscribers,
    ...(options.reason ? { reason: options.reason } : {}),
  }
}

export interface NormalizedWebhookEvent {
  provider: NewsletterWebhookProvider
  event: NewsletterWebhookEventType
  email: string
  bounceType?: BounceType
  reason?: string
  providerMessageId?: string
  timestamp?: string
  url?: string
  raw?: unknown
}

function formatWebhookTimestamp(value: unknown): string | undefined {
  if (typeof value === 'number') {
    if (!Number.isFinite(value))
      return undefined

    const date = new Date(value * 1000)
    return Number.isFinite(date.getTime()) ? date.toISOString() : undefined
  }

  return typeof value === 'string' ? value : undefined
}

function asObject(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null
    }
    catch {
      return null
    }
  }

  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

/**
 * Parse an AWS SES notification payload (direct SES event JSON or SNS-wrapped
 * `{ Type: 'Notification', Message: '...' }`).
 */
export function parseSesNotification(payload: unknown): NormalizedWebhookEvent[] {
  let obj = asObject(payload)
  if (!obj)
    return []

  if (obj.Type === 'Notification' && typeof obj.Message === 'string') {
    obj = asObject(obj.Message)
    if (!obj)
      return []
  }

  const notificationType = String(obj.notificationType ?? obj.eventType ?? '')
  const mail = asObject(obj.mail)
  const messageId = typeof mail?.messageId === 'string' ? mail.messageId : undefined
  const events: NormalizedWebhookEvent[] = []

  if (notificationType === 'Bounce') {
    const bounce = asObject(obj.bounce)
    const sesBounceType = String(bounce?.bounceType ?? '')
    const bounceType: BounceType = sesBounceType.toLowerCase() === 'permanent' ? 'hard' : 'soft'
    const subType = typeof bounce?.bounceSubType === 'string' ? bounce.bounceSubType : undefined
    const timestamp = typeof bounce?.timestamp === 'string' ? bounce.timestamp : undefined
    const recipients = Array.isArray(bounce?.bouncedRecipients) ? bounce.bouncedRecipients : []

    for (const rawRecipient of recipients) {
      const recipient = asObject(rawRecipient)
      const address = typeof recipient?.emailAddress === 'string' ? normalizeEmail(recipient.emailAddress) : ''
      if (!address)
        continue

      const diagnostic = typeof recipient?.diagnosticCode === 'string' ? recipient.diagnosticCode : undefined
      events.push({
        provider: 'ses',
        event: 'bounce',
        email: address,
        bounceType,
        reason: diagnostic ?? subType ?? sesBounceType,
        providerMessageId: messageId,
        timestamp,
        raw: obj,
      })
    }
  }
  else if (notificationType === 'Complaint') {
    const complaint = asObject(obj.complaint)
    const feedback = typeof complaint?.complaintFeedbackType === 'string' ? complaint.complaintFeedbackType : undefined
    const timestamp = typeof complaint?.timestamp === 'string' ? complaint.timestamp : undefined
    const recipients = Array.isArray(complaint?.complainedRecipients) ? complaint.complainedRecipients : []

    for (const rawRecipient of recipients) {
      const recipient = asObject(rawRecipient)
      const address = typeof recipient?.emailAddress === 'string' ? normalizeEmail(recipient.emailAddress) : ''
      if (!address)
        continue

      events.push({
        provider: 'ses',
        event: 'complaint',
        email: address,
        reason: feedback ?? 'complaint',
        providerMessageId: messageId,
        timestamp,
        raw: obj,
      })
    }
  }
  else if (notificationType === 'Delivery') {
    const delivery = asObject(obj.delivery)
    const timestamp = typeof delivery?.timestamp === 'string' ? delivery.timestamp : undefined
    const recipients = Array.isArray(delivery?.recipients) ? delivery.recipients : []

    for (const addr of recipients) {
      if (typeof addr !== 'string' || !addr.trim())
        continue

      events.push({
        provider: 'ses',
        event: 'delivered',
        email: normalizeEmail(addr),
        providerMessageId: messageId,
        timestamp,
        raw: obj,
      })
    }
  }

  return events
}

/**
 * Parse a SendGrid Event Webhook batch (JSON array or single event object).
 */
export function parseSendGridEvents(payload: unknown): NormalizedWebhookEvent[] {
  let raw = payload

  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw)
    }
    catch {
      return []
    }
  }

  const list = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? [raw] : []
  const events: NormalizedWebhookEvent[] = []

  for (const item of list) {
    const ev = asObject(item)
    if (!ev)
      continue

    const email = typeof ev.email === 'string' ? normalizeEmail(ev.email) : ''
    if (!email)
      continue

    const type = String(ev.event ?? '').toLowerCase()
    const reason = typeof ev.reason === 'string' ? ev.reason : typeof ev.response === 'string' ? ev.response : undefined
    const messageId = typeof ev.sg_message_id === 'string' ? ev.sg_message_id : undefined
    const timestamp = formatWebhookTimestamp(ev.timestamp)

    if (type === 'bounce') {
      const status = typeof ev.status === 'string' ? ev.status : ''
      const sgType = typeof ev.type === 'string' ? ev.type.toLowerCase() : ''
      const isSoft = sgType === 'blocked' || status.startsWith('4.')
      events.push({
        provider: 'sendgrid',
        event: 'bounce',
        email,
        bounceType: isSoft ? 'soft' : 'hard',
        reason,
        providerMessageId: messageId,
        timestamp,
        raw: ev,
      })
    }
    // 'deferred' is not recorded: SendGrid sends one per retry of a message
    // it is still trying (greylisting, a slow server), and sends a real
    // 'bounce' if it gives up. Counting each as a soft bounce marked good
    // subscribers bounced after three retries of mail that then arrived.
    // SendGrid also drops mail for reasons of its own, such as a plan over its
    // quota: a 'soft' drop, which says nothing about the subscriber.
    else if (type === 'dropped') {
      const cause = classifySendgridDrop(reason)
      events.push({
        provider: 'sendgrid',
        event: cause === 'complaint' || cause === 'unsubscribe' ? cause : 'dropped',
        email,
        ...(cause === 'bounce-hard' ? { bounceType: 'hard' as const } : cause === 'bounce-soft' ? { bounceType: 'soft' as const } : {}),
        reason,
        providerMessageId: messageId,
        timestamp,
        raw: ev,
      })
    }
    else if (type === 'spamreport') {
      events.push({
        provider: 'sendgrid',
        event: 'complaint',
        email,
        reason: reason ?? 'spamreport',
        providerMessageId: messageId,
        timestamp,
        raw: ev,
      })
    }
    else if (type === 'unsubscribe' || type === 'group_unsubscribe') {
      events.push({
        provider: 'sendgrid',
        event: 'unsubscribe',
        email,
        providerMessageId: messageId,
        timestamp,
        raw: ev,
      })
    }
    else if (type === 'delivered') {
      events.push({ provider: 'sendgrid', event: 'delivered', email, providerMessageId: messageId, timestamp, raw: ev })
    }
    else if (type === 'open') {
      events.push({ provider: 'sendgrid', event: 'open', email, providerMessageId: messageId, timestamp, raw: ev })
    }
    else if (type === 'click') {
      events.push({
        provider: 'sendgrid',
        event: 'click',
        email,
        providerMessageId: messageId,
        timestamp,
        url: typeof ev.url === 'string' ? ev.url : undefined,
        raw: ev,
      })
    }
  }

  return events
}

/**
 * Parse a Mailgun webhook payload (both v3 `{ 'event-data': { ... } }` and legacy flat shape).
 */
export function parseMailgunWebhook(payload: unknown): NormalizedWebhookEvent[] {
  const obj = asObject(payload)
  if (!obj)
    return []

  const data = asObject(obj['event-data']) ?? obj
  const email = typeof data.recipient === 'string' ? normalizeEmail(data.recipient) : ''
  if (!email)
    return []

  const eventName = String(data.event ?? '').toLowerCase()
  const severity = String(data.severity ?? '').toLowerCase()
  const deliveryStatus = asObject(data['delivery-status'])
  const messageObj = asObject(data.message)
  const messageHeaders = asObject(messageObj?.headers)
  const messageId = typeof messageHeaders?.['message-id'] === 'string'
    ? messageHeaders['message-id']
    : typeof data['Message-Id'] === 'string'
      ? data['Message-Id']
      : undefined
  const reason = typeof deliveryStatus?.description === 'string'
    ? deliveryStatus.description
    : typeof deliveryStatus?.message === 'string'
      ? deliveryStatus.message
      : typeof data.reason === 'string'
        ? data.reason
        : typeof data.error === 'string'
          ? data.error
          : undefined
  const timestamp = formatWebhookTimestamp(data.timestamp)

  // A temporary failure is a retry in progress, as with SendGrid's 'deferred':
  // Mailgun reports a permanent failure if it gives up, so this is no bounce.
  if (eventName === 'failed' && severity === 'temporary')
    return []

  if (eventName === 'failed' || eventName === 'bounced') {
    const bounceType: BounceType = eventName === 'bounced' || severity === 'permanent' || severity === ''
      ? 'hard'
      : 'soft'
    return [{
      provider: 'mailgun',
      event: 'bounce',
      email,
      bounceType,
      reason,
      providerMessageId: messageId,
      timestamp,
      raw: obj,
    }]
  }

  if (eventName === 'complained') {
    return [{
      provider: 'mailgun',
      event: 'complaint',
      email,
      reason: reason ?? 'complained',
      providerMessageId: messageId,
      timestamp,
      raw: obj,
    }]
  }

  if (eventName === 'unsubscribed') {
    return [{
      provider: 'mailgun',
      event: 'unsubscribe',
      email,
      providerMessageId: messageId,
      timestamp,
      raw: obj,
    }]
  }

  if (eventName === 'delivered')
    return [{ provider: 'mailgun', event: 'delivered', email, providerMessageId: messageId, timestamp, raw: obj }]
  if (eventName === 'opened')
    return [{ provider: 'mailgun', event: 'open', email, providerMessageId: messageId, timestamp, raw: obj }]

  if (eventName === 'clicked') {
    return [{
      provider: 'mailgun',
      event: 'click',
      email,
      providerMessageId: messageId,
      timestamp,
      url: typeof data.url === 'string' ? data.url : undefined,
      raw: obj,
    }]
  }

  return []
}

function constantTimeEqualHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB)
}

function readWebhookHeader(
  headers: Readonly<Record<string, string | undefined>> | Headers | undefined,
  name: string,
): string | undefined {
  if (!headers)
    return undefined
  if (typeof Headers !== 'undefined' && headers instanceof Headers)
    return headers.get(name) ?? undefined

  const target = name.toLowerCase()

  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target)
      return v
  }

  return undefined
}

export interface VerifyMailgunSignatureOptions {
  toleranceSeconds?: number
  nowMs?: number
}

/**
 * Verify a Mailgun webhook `signature` block (`{ timestamp, token, signature }`)
 * using HMAC-SHA256 with constant-time comparison and replay tolerance.
 */
export function verifyMailgunWebhookSignature(
  payload: unknown,
  signingKey: string,
  options: VerifyMailgunSignatureOptions = {},
): boolean {
  if (!signingKey)
    return false

  let obj: unknown = payload

  if (typeof payload === 'string') {
    try {
      obj = JSON.parse(payload)
    }
    catch {
      return false
    }
  }

  if (!obj || typeof obj !== 'object')
    return false

  const record = obj as Record<string, unknown>
  const sigBlock = (record.signature && typeof record.signature === 'object' ? record.signature : record) as Record<string, unknown>
  const timestamp = sigBlock.timestamp !== undefined ? String(sigBlock.timestamp) : ''
  const token = typeof sigBlock.token === 'string' ? sigBlock.token : ''
  const signature = typeof sigBlock.signature === 'string' ? sigBlock.signature : ''
  if (!timestamp || !token || !signature || !/^\d+$/.test(timestamp))
    return false

  const tolerance = options.toleranceSeconds ?? 900
  const nowSec = Math.floor((options.nowMs ?? Date.now()) / 1000)
  const tsNum = Number(timestamp)
  if (!Number.isSafeInteger(tsNum) || (tolerance > 0 && Math.abs(nowSec - tsNum) > tolerance))
    return false

  const expected = createHmac('sha256', signingKey)
    .update(`${timestamp}${token}`)
    .digest('hex')
  return constantTimeEqualHex(signature.toLowerCase(), expected)
}

export interface IngestWebhookSignatureContext {
  provider: NewsletterWebhookProvider
  payload: unknown
  rawBody?: string
  headers?: Readonly<Record<string, string | undefined>> | Headers
}

export interface IngestWebhookOptions {
  softBounceThreshold?: number
  store?: BounceCounterStore
  /**
   * Optional custom signature verifier executed BEFORE applying any events.
   * Returning `false` rejects the webhook and leaves database state untouched.
   */
  verifySignature?: (context: IngestWebhookSignatureContext) => Promise<boolean> | boolean
  /**
   * Optional shared HMAC signing secret for built-in verification (Mailgun
   * `signature` block or `x-webhook-signature` / `x-signature` header).
   */
  signingSecret?: string
  /** Raw request body forwarded to signature verification. */
  rawBody?: string
  /** Request headers forwarded to signature verification. */
  headers?: Readonly<Record<string, string | undefined>> | Headers
  /** Replay tolerance in seconds for built-in signature verification. Default 900. */
  toleranceSeconds?: number
  /** Clock override for deterministic replay-window tests. */
  nowMs?: number
}

export interface IngestWebhookResult {
  provider: NewsletterWebhookProvider
  processed: number
  bounces: number
  complaints: number
  unsubscribes: number
  events: NormalizedWebhookEvent[]
}

/**
 * Parse and ingest an inbound SES, SendGrid, or Mailgun webhook payload,
 * applying bounce, complaint, and unsubscribe state transitions to the database.
 */
export async function ingestNewsletterWebhook(
  provider: NewsletterWebhookProvider,
  payload: unknown,
  options: IngestWebhookOptions = {},
): Promise<IngestWebhookResult> {
  if (options.verifySignature) {
    const valid = await options.verifySignature({
      provider,
      payload,
      rawBody: options.rawBody,
      headers: options.headers,
    })
    if (!valid)
      throw new Error(`[newsletter] Invalid ${provider} webhook signature`)
  }
  else if (options.signingSecret) {
    let valid = false

    if (provider === 'mailgun') {
      valid = verifyMailgunWebhookSignature(payload, options.signingSecret, {
        toleranceSeconds: options.toleranceSeconds,
        nowMs: options.nowMs,
      })
    }
    else {
      const sigHeader = readWebhookHeader(options.headers, 'x-webhook-signature')
        ?? readWebhookHeader(options.headers, 'x-signature')

      if (sigHeader) {
        const raw = options.rawBody ?? (typeof payload === 'string' ? payload : JSON.stringify(payload))
        const expected = createHmac('sha256', options.signingSecret).update(raw).digest('hex')
        const cleaned = sigHeader.trim().replace(/^sha256=/i, '').toLowerCase()
        valid = constantTimeEqualHex(cleaned, expected)
      }
    }

    if (!valid)
      throw new Error(`[newsletter] Invalid ${provider} webhook signature`)
  }

  let events: NormalizedWebhookEvent[]

  switch (provider) {
    case 'ses':
      events = parseSesNotification(payload)
      break
    case 'sendgrid':
      events = parseSendGridEvents(payload)
      break
    case 'mailgun':
      events = parseMailgunWebhook(payload)
      break
    default: {
      const unhandled: never = provider
      throw new Error(`[newsletter] Unsupported webhook provider '${String(unhandled)}'`)
    }
  }

  let bounces = 0
  let complaints = 0
  let unsubscribes = 0

  for (const ev of events) {
    if (ev.event === 'bounce' || (ev.event === 'dropped' && ev.bounceType === 'hard')) {
      await recordBounce(ev.email, {
        type: ev.bounceType ?? 'hard',
        reason: ev.reason,
        softBounceThreshold: options.softBounceThreshold,
        providerMessageId: ev.providerMessageId,
        store: options.store,
      })
      bounces++
    }
    else if (ev.event === 'complaint') {
      await recordComplaint(ev.email, {
        reason: ev.reason,
        providerMessageId: ev.providerMessageId,
      })
      complaints++
    }
    else if (ev.event === 'unsubscribe') {
      await unsubscribeAll(ev.email)
      unsubscribes++
    }
  }

  return {
    provider,
    processed: events.length,
    bounces,
    complaints,
    unsubscribes,
    events,
  }
}

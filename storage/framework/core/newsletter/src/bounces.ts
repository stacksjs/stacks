import { db, sqlDateTime } from '@stacksjs/database/runtime'
import { normalizeEmail, subscriberIdsForEmail, unsubscribeAll } from './subscriptions'

export type BounceType = 'hard' | 'soft'
export type NewsletterWebhookProvider = 'ses' | 'sendgrid' | 'mailgun'

export interface BounceCounterStore {
  increment: (email: string) => Promise<number> | number
  get: (email: string) => Promise<number> | number
  reset: (email: string) => Promise<void> | void
}

class InMemoryBounceCounterStore implements BounceCounterStore {
  private readonly counts = new Map<string, number>()

  increment(email: string): number {
    const next = (this.counts.get(email) ?? 0) + 1
    this.counts.set(email, next)
    return next
  }

  get(email: string): number {
    return this.counts.get(email) ?? 0
  }

  reset(email: string): void {
    this.counts.delete(email)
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

export interface RecordBounceResult {
  email: string
  type: BounceType
  softBounceCount: number
  thresholdReached: boolean
  status: 'bounced' | 'soft_bounced'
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

async function markSubscribersStatus(
  subscriberIds: number[],
  status: 'bounced' | 'complained',
  now: string,
  stampUnsubscribedAt: boolean,
): Promise<{ updatedMemberships: number, updatedSubscribers: number }> {
  let updatedMemberships = 0

  for (const subscriberId of subscriberIds) {
    const pivots = await db
      .selectFrom('email_list_subscribers')
      .select(['id'])
      .where('subscriber_id', '=', subscriberId)
      .execute() as Array<{ id: number }>

    for (const pivot of pivots) {
      await db
        .updateTable('email_list_subscribers')
        .set({
          status,
          ...(stampUnsubscribedAt ? { unsubscribed_at: now } : {}),
          updated_at: now,
        } as never)
        .where('id', '=', Number(pivot.id))
        .execute()
      updatedMemberships++
    }

    await db
      .updateTable('subscribers')
      .set({
        status,
        ...(stampUnsubscribedAt ? { unsubscribed_at: now } : {}),
        updated_at: now,
      } as never)
      .where('id', '=', subscriberId)
      .execute()
  }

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
    let query = db
      .updateTable('campaign_sends')
      .set({
        status,
        error: options.reason ?? status,
        failed_at: now,
        updated_at: now,
      } as never)

    if (options.providerMessageId) {
      query = query.where('provider_message_id', '=', options.providerMessageId)
    }
    else if (options.campaignId !== undefined) {
      query = query
        .where('campaign_id', '=', options.campaignId)
        .where('recipient', '=', options.email)
    }

    await query.execute()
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
 * list to `'complained'` so the address is globally suppressed.
 */
export async function recordComplaint(email: string, options: RecordComplaintOptions = {}): Promise<RecordComplaintResult> {
  const normalized = normalizeEmail(email)
  if (!normalized)
    throw new Error('[newsletter] recordComplaint() requires an email address')

  const now = sqlDateTime()
  const subscriberIds = await subscriberIdsForEmail(normalized)
  const { updatedMemberships, updatedSubscribers } = await markSubscribersStatus(subscriberIds, 'complained', now, true)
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
  event: 'bounce' | 'complaint' | 'unsubscribe' | 'delivered' | 'open' | 'click' | 'dropped'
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
    else if (type === 'deferred') {
      events.push({
        provider: 'sendgrid',
        event: 'bounce',
        email,
        bounceType: 'soft',
        reason,
        providerMessageId: messageId,
        timestamp,
        raw: ev,
      })
    }
    else if (type === 'dropped') {
      events.push({
        provider: 'sendgrid',
        event: 'dropped',
        email,
        bounceType: 'hard',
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

export interface IngestWebhookOptions {
  softBounceThreshold?: number
  store?: BounceCounterStore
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
    if (ev.event === 'bounce' || ev.event === 'dropped') {
      await recordBounce(ev.email, {
        type: ev.event === 'dropped' ? 'hard' : (ev.bounceType ?? 'hard'),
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

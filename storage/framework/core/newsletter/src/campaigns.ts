import type { DatabaseExecutor } from '@stacksjs/database/runtime'
import type { DeliveryVariant } from './delivery'
import type { ResolveCampaignRecipientsOptions } from './segments'
import type {
  CampaignRecipient,
  CampaignStats,
  CampaignStatus,
  CampaignVariantInput,
  CreateCampaignInput,
  SendCampaignOptions,
} from './types'
import { db, getDatabaseDialect, mutationCount, parseSqlDateTime, sqlDateTime, sqlHelpers, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { allocateDeliveryVariant } from './delivery'
import { lists } from './lists'
import { normalizeSegmentFilter, parseSegmentDefinition, resolveCampaignRecipients } from './segments'
import { normalizeEmail } from './subscriptions'

/**
 * Campaign CRUD + dispatch.
 *
 * `sendNow()` and `schedule()` both end up dispatching the
 * `SendCampaignJob` queue handler — `schedule()` just adds a `delay()`
 * computed against the campaign's `scheduled_at`. The job is the one
 * source of truth for actually fanning out emails so that a manual
 * `sendNow()` from the dashboard and a cron-fired scheduled run go
 * through identical machinery.
 */

async function resolveListId(input: CreateCampaignInput): Promise<number> {
  if (input.emailListId)
    return input.emailListId

  if (input.emailListSlug) {
    const list = await lists.find(input.emailListSlug)
    if (!list)
      throw new Error(`[newsletter] List '${input.emailListSlug}' not found`)

    return list.id
  }

  throw new Error('[newsletter] Campaign requires emailListId or emailListSlug')
}

type CampaignWriteValue = string | number | null

interface ScheduledCampaignState {
  status?: unknown
  scheduled_at?: unknown
  scheduledAt?: unknown
}

type StoredCampaignStatus = CampaignStatus | 'active' | 'completed' | 'archived'

interface CampaignDeliverySnapshot {
  status: StoredCampaignStatus
  scheduledAt: string | null
  updatedAt: string | null
}

interface CampaignDeliveryTarget {
  status: CampaignStatus
  scheduledAt: string | null
  updatedAt: string
  attemptId: string
}

export class CampaignStateConflictError extends Error {
  constructor(id: number) {
    super(`[newsletter] Campaign ${id} changed before delivery could be queued`)
    this.name = 'CampaignStateConflictError'
  }
}

/**
 * A campaign as this module receives it: a model instance that answers
 * `get(key)`, or a plain row indexed by column. Both are read below, which is
 * why both are described rather than the parameter being `any`.
 */
export interface CampaignLike {
  get?: (_key: string) => unknown
  [column: string]: unknown
}

function campaignValue(campaign: CampaignLike | null | undefined, snakeKey: string, camelKey: string): unknown {
  if (typeof campaign?.get === 'function') {
    const snakeValue = campaign.get(snakeKey)
    if (snakeValue !== undefined)
      return snakeValue

    return campaign.get(camelKey)
  }

  return campaign?.[snakeKey] ?? campaign?.[camelKey]
}

/**
 * A timestamp as the framework stores it, whatever shape the driver returned.
 *
 * These values are bound back into the compare-and-set WHERE clause, so they
 * have to be comparable to the stored column. `String(value)` is only right
 * for the string SQLite hands back: PostgreSQL and MySQL return these columns
 * as `Date` objects, and `String(date)` is `Fri Sep 18 2026 04:21:25 GMT-0700
 * (Pacific Daylight Time)`, which neither accepts. Every transition threw
 * there, on any campaign that had ever been written.
 */
function snapshotTimestamp(value: unknown): string | null {
  if (value === null || value === undefined || value === '')
    return null
  if (typeof value === 'string')
    return value

  const parsed = parseSqlDateTime(value)
  return parsed === null ? null : sqlDateTime(parsed)
}

export function campaignDeliverySnapshot(campaign: CampaignLike | null | undefined): CampaignDeliverySnapshot {
  const status = String(campaignValue(campaign, 'status', 'status') || '')
  if (!isStoredCampaignStatus(status))
    throw new TypeError(`[newsletter] Invalid campaign status '${status}'`)

  return {
    status,
    scheduledAt: snapshotTimestamp(campaignValue(campaign, 'scheduled_at', 'scheduledAt')),
    updatedAt: snapshotTimestamp(campaignValue(campaign, 'updated_at', 'updatedAt')),
  }
}

function isStoredCampaignStatus(value: string): value is StoredCampaignStatus {
  const statuses: readonly StoredCampaignStatus[] = ['draft', 'scheduled', 'sending', 'sent', 'paused', 'cancelled', 'failed', 'active', 'completed', 'archived']
  return statuses.some(status => status === value)
}

export function campaignDeliveryDispatchKey(
  id: number,
  mode: 'immediate' | 'scheduled',
  attempt: string,
  scheduledAt?: string,
): string {
  return `newsletter:campaign:${id}:${mode}:${scheduledAt || 'now'}:${attempt}`
}

export function canQueueCampaignStatus(status: unknown): boolean {
  return ['draft', 'scheduled', 'paused', 'failed'].includes(String(status || '').toLowerCase())
}

interface CampaignFilterQuery {
  where: (column: string, operator: '=', value: string | number) => CampaignFilterQuery
  whereNull: (column: string) => CampaignFilterQuery
}

interface CampaignUpdateExecutionQuery extends CampaignFilterQuery {
  execute: () => Promise<unknown>
  executeTakeFirst: () => Promise<unknown>
}

interface CampaignLockedQuery {
  executeTakeFirst: () => Promise<unknown>
}

interface CampaignLockableQuery {
  lockForUpdate: () => CampaignLockedQuery
}

interface CampaignSelectExecutionQuery extends CampaignFilterQuery {
  select: (columns: string[]) => CampaignLockableQuery
}

function withScheduledAtMatch<T extends CampaignFilterQuery>(query: T, scheduledAt: string | null): T {
  return (scheduledAt === null
    ? query.whereNull('scheduled_at')
    : query.where('scheduled_at', '=', scheduledAt)) as T
}

function withUpdatedAtMatch<T extends CampaignFilterQuery>(query: T, updatedAt: string | null): T {
  return (updatedAt === null
    ? query.whereNull('updated_at')
    : query.where('updated_at', '=', updatedAt)) as T
}

/**
 * Move a campaign from the state the caller read to `target`, or refuse.
 *
 * A compare-and-set against the caller's snapshot: the write only lands if
 * status, scheduled_at and updated_at still hold what the caller read.
 *
 * On PostgreSQL and SQLite that is one atomic UPDATE whose affected-row count
 * is the verdict, because both count the rows an UPDATE MATCHED. MySQL counts
 * the rows it CHANGED, so there the same count cannot carry the decision: a
 * transition whose target is the state the campaign is already in reported 0.
 * `sqlDateTime` has second precision, so `updated_at` does not save it, and
 * cancelling a cancelled campaign - a double click - threw
 * CampaignStateConflictError for a campaign nobody else had touched
 * (stacksjs/stacks#2639).
 *
 * The obvious repair is the dangerous one. Re-reading after a zero and
 * accepting "the row already holds the target" cannot tell our no-op from a
 * concurrent caller that got there first: two `sendNow()` calls in the same
 * second both target `sending`, the loser's re-read finds exactly its target,
 * and it would report success and dispatch a second SendCampaignJob. The
 * campaign would go out twice.
 *
 * So on MySQL the comparison moves in front of the write, under a row lock,
 * and is made by the database with the same predicate the UPDATE uses, which
 * keeps the stored-format question out of JavaScript. A caller that loses a
 * race waits for the winner, finds the snapshot no longer matches, and gets
 * the conflict; with the row locked and matched, the UPDATE cannot miss, so
 * its count is not read.
 *
 * The other dialects keep the single statement on purpose, not as a fallback.
 * Opening a transaction there would make SQLite worse: its SELECT pins a read
 * snapshot, and when a competing writer commits first the UPDATE fails to
 * upgrade the transaction with a raw SQLITE_BUSY instead of re-checking its
 * WHERE and reporting the conflict the caller can act on.
 */
async function transitionCampaignDelivery(
  id: number,
  expected: CampaignDeliverySnapshot,
  target: CampaignDeliveryTarget,
): Promise<void> {
  function matchingSnapshot<T extends CampaignFilterQuery>(query: T): T {
    return withUpdatedAtMatch(
      withScheduledAtMatch(
        query
          .where('id', '=', id)
          .where('status', '=', expected.status) as T,
        expected.scheduledAt,
      ),
      expected.updatedAt,
    )
  }

  const write = (connection: DatabaseExecutor): CampaignUpdateExecutionQuery => matchingSnapshot(
    connection
      .updateTable('campaigns')
      .set({
        status: target.status,
        scheduled_at: target.scheduledAt,
        updated_at: target.updatedAt,
      }) as unknown as CampaignUpdateExecutionQuery,
  )

  if (!sqlHelpers(getDatabaseDialect()).isMysql) {
    if (mutationCount(await write(db).executeTakeFirst()) !== 1)
      throw new CampaignStateConflictError(id)

    return
  }

  await db.transaction(async (trx) => {
    const current = await matchingSnapshot(trx.selectFrom('campaigns') as unknown as CampaignSelectExecutionQuery).select(['id']).lockForUpdate().executeTakeFirst()
    if (!current)
      throw new CampaignStateConflictError(id)

    await write(trx).execute()
  })
}

async function restoreCampaignDelivery(
  id: number,
  expected: CampaignDeliveryTarget,
  restore: CampaignDeliverySnapshot,
): Promise<void> {
  const query = withScheduledAtMatch(
    db
      .updateTable('campaigns')
      .set({
        status: restore.status,
        scheduled_at: restore.scheduledAt,
        updated_at: sqlDateTime(),
      })
      .where('id', '=', id)
      .where('status', '=', expected.status)
      .where('updated_at', '=', expected.updatedAt) as unknown as CampaignUpdateExecutionQuery,
    expected.scheduledAt,
  )
  await query.execute()
}

async function dispatchCampaign(
  id: number,
  target: CampaignDeliveryTarget,
  previous: CampaignDeliverySnapshot,
  options: SendCampaignOptions,
  scheduledAt?: string,
  delaySeconds = 0,
): Promise<void> {
  const { job } = await import('@stacksjs/queue')
  const mode = scheduledAt ? 'scheduled' : 'immediate'

  try {
    await job('SendCampaignJob', {
      campaignId: id,
      chunkSize: options.chunkSize ?? 50,
      dryRun: options.dryRun ?? false,
      ...(scheduledAt ? { scheduledAt } : {}),
    })
      .onQueue('campaigns')
      .delay(delaySeconds)
      .withIdempotencyKey(campaignDeliveryDispatchKey(id, mode, target.attemptId, scheduledAt))
      .dispatch()
  }
  catch (dispatchError) {
    try {
      await restoreCampaignDelivery(id, target, previous)
    }
    catch (restoreError) {
      throw new AggregateError(
        [dispatchError, restoreError],
        `[newsletter] Campaign ${id} could not be dispatched or restored`,
      )
    }

    throw dispatchError
  }
}

export function shouldRunScheduledCampaign(
  campaign: ScheduledCampaignState,
  expectedScheduledAt?: string,
): boolean {
  if (!expectedScheduledAt)
    return true
  if (String(campaign.status || '') !== 'scheduled')
    return false

  const currentScheduledAt = campaign.scheduled_at ?? campaign.scheduledAt
  const currentTime = new Date(String(currentScheduledAt || '')).getTime()
  const expectedTime = new Date(expectedScheduledAt).getTime()
  return Number.isFinite(currentTime)
    && Number.isFinite(expectedTime)
    && currentTime === expectedTime
}

export interface ResolvedCampaignVariant extends CampaignVariantInput, DeliveryVariant {
  id: string | number
}

function normalizeCampaignVariants(variants: readonly CampaignVariantInput[]): ResolvedCampaignVariant[] {
  const seenIds = new Set<string>()
  const normalized = variants.map((variant, index) => {
    const id = variant.id ?? (variant.name || `variant-${index + 1}`)
    const key = String(id)
    if (seenIds.has(key))
      throw new Error(`[newsletter] Duplicate campaign variant id '${key}'`)

    seenIds.add(key)
    return {
      ...variant,
      id,
    }
  })
  // Validate allocations immediately using delivery's canonical allocator.
  allocateDeliveryVariant('validate', normalized)
  return normalized
}

/**
 * Deterministically assign an A/B campaign variant to a recipient using
 * `allocateDeliveryVariant` from `delivery.ts`.
 */
export function assignCampaignVariant(
  campaignId: number,
  recipientKey: string,
  variants: readonly CampaignVariantInput[],
): ResolvedCampaignVariant {
  const normalized = normalizeCampaignVariants(variants)
  const chosen = allocateDeliveryVariant(`${campaignId}:${normalizeEmail(recipientKey)}`, normalized)
  return normalized.find(variant => variant.id === chosen.id) ?? normalized[0]!
}

/** Assign every campaign recipient to an A/B variant deterministically. */
export function allocateCampaignRecipients(
  campaignId: number,
  recipients: readonly CampaignRecipient[],
  variants: readonly CampaignVariantInput[],
): Array<{ recipient: CampaignRecipient, variant: ResolvedCampaignVariant }> {
  const normalized = normalizeCampaignVariants(variants)
  return recipients.map(recipient => ({
    recipient,
    variant: assignCampaignVariant(campaignId, recipient.email, normalized),
  }))
}

/** Extract stored A/B variants from a campaign row's `channel_settings` JSON. */
export function campaignVariantsFromRow(campaign: CampaignLike | null | undefined): ResolvedCampaignVariant[] {
  const raw = campaignValue(campaign, 'channel_settings', 'channelSettings')
  if (!raw)
    return []

  let parsed: unknown = raw

  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw)
    }
    catch {
      return []
    }
  }

  if (!parsed || typeof parsed !== 'object')
    return []

  const variants = (parsed as { variants?: unknown }).variants
  if (!Array.isArray(variants) || variants.length === 0)
    return []

  return variants.map((variant, index) => {
    const item = variant as CampaignVariantInput
    return {
      ...item,
      id: item.id ?? (item.name || `variant-${index + 1}`),
    }
  })
}

function hasSegmentInput(input: Partial<CreateCampaignInput>): boolean {
  return Boolean(
    input.segment
    || (input.tags && input.tags.length > 0)
    || (input.excludeListIds && input.excludeListIds.length > 0)
    || (input.excludeTags && input.excludeTags.length > 0),
  )
}

export function campaignCreateData(
  input: CreateCampaignInput,
  emailListId: number,
): Record<string, CampaignWriteValue> {
  const data: Record<string, CampaignWriteValue> = {
    name: input.name,
    description: input.description ?? null,
    type: 'email',
    status: input.scheduledAt ? 'scheduled' : 'draft',
    subject: input.subject,
    template: input.template,
    text: input.text ?? null,
    from_name: input.fromName ?? null,
    from_address: input.fromAddress ?? null,
    email_list_id: emailListId,
    scheduled_at: input.scheduledAt ?? null,
    sent_count: 0,
  }

  if (hasSegmentInput(input)) {
    const segment = normalizeSegmentFilter({
      segment: input.segment,
      tags: input.tags,
      excludeListIds: input.excludeListIds,
      excludeTags: input.excludeTags,
    })
    data.segment_definition = JSON.stringify(segment)
  }

  if (input.variants && input.variants.length > 0) {
    const normalized = normalizeCampaignVariants(input.variants)
    data.channel_settings = JSON.stringify({ variants: normalized })
  }

  if (input.experimentMetric !== undefined)
    data.experiment_metric = input.experimentMetric

  return data
}

export function campaignUpdateData(
  patch: Partial<CreateCampaignInput>,
  emailListId?: number,
  current?: CampaignLike,
): Record<string, CampaignWriteValue> {
  const data: Record<string, CampaignWriteValue> = {}

  if (patch.name !== undefined)
    data.name = patch.name
  if (patch.description !== undefined)
    data.description = patch.description
  if (patch.subject !== undefined)
    data.subject = patch.subject
  if (patch.template !== undefined)
    data.template = patch.template
  if (patch.text !== undefined)
    data.text = patch.text
  if (patch.fromName !== undefined)
    data.from_name = patch.fromName
  if (patch.fromAddress !== undefined)
    data.from_address = patch.fromAddress
  if (emailListId !== undefined)
    data.email_list_id = emailListId

  if (patch.scheduledAt !== undefined) {
    data.scheduled_at = patch.scheduledAt || null
    data.status = patch.scheduledAt ? 'scheduled' : 'draft'
  }

  if (patch.segment !== undefined || patch.tags !== undefined || patch.excludeListIds !== undefined || patch.excludeTags !== undefined) {
    // An explicit segment replaces the definition. Shorthand edits replace
    // just the named fields, including an empty array to clear that field.
    const base = patch.segment ?? parseSegmentDefinition(campaignValue(current, 'segment_definition', 'segmentDefinition'), true)

    if (!patch.segment) {
      if (patch.tags !== undefined)
        delete base.tags
      if (patch.excludeListIds !== undefined)
        delete base.excludeListIds
      if (patch.excludeTags !== undefined)
        delete base.excludeTags
    }

    const segment = normalizeSegmentFilter({
      segment: base,
      tags: patch.tags,
      excludeListIds: patch.excludeListIds,
      excludeTags: patch.excludeTags,
    })
    data.segment_definition = JSON.stringify(segment)
  }

  if (patch.variants !== undefined) {
    const raw = campaignValue(current, 'channel_settings', 'channelSettings')
    const decoded: unknown = typeof raw === 'string' && raw.trim() ? JSON.parse(raw) : raw || {}
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded))
      throw new Error('[newsletter] Invalid campaign channel settings')

    const settings: Record<string, unknown> = { ...decoded }
    if (patch.variants.length > 0)
      settings.variants = normalizeCampaignVariants(patch.variants)
    else
      delete settings.variants
    data.channel_settings = JSON.stringify(settings)
  }

  if (patch.experimentMetric !== undefined)
    data.experiment_metric = patch.experimentMetric

  return data
}

/**
 * A plain campaign row returned by `db.selectFrom('campaigns')`.
 *
 * Updates go through `campaigns.update(id, patch)`, not a method on the row.
 */
export interface CampaignRow {
  id: number
  uuid?: string
  name: string
  subject?: string | null
  template?: string | null
  text?: string | null
  status: string
  email_list_id?: number | null
  scheduled_at?: string | null
  sent_at?: string | null
  sent_count?: number
  segment_definition?: string | null
  channel_settings?: string | null
  experiment_metric?: string | null
  created_at?: string | null
  updated_at?: string | null
  [key: string]: unknown
}

export interface ResumeCampaignOptions extends SendCampaignOptions {
  /** Set false to update campaign state without dispatching a queue job. Default true. */
  dispatch?: boolean
}

/**
 * Pause an active (`sending`) or `scheduled` campaign. Calling on an already
 * `paused` campaign is an idempotent no-op.
 */
export async function pauseCampaign(id: number): Promise<CampaignRow | undefined> {
  const campaign = await campaigns.find(id)
  if (!campaign)
    throw new Error(`[newsletter] Campaign ${id} not found`)
  if (campaign.status === 'paused')
    return campaign
  if (campaign.status !== 'sending' && campaign.status !== 'scheduled')
    throw new Error(`[newsletter] Campaign ${id} in status '${campaign.status}' cannot be paused`)

  const previous = campaignDeliverySnapshot(campaign)
  const target: CampaignDeliveryTarget = {
    status: 'paused',
    scheduledAt: previous.scheduledAt,
    updatedAt: sqlDateTime(),
    attemptId: crypto.randomUUID(),
  }
  await transitionCampaignDelivery(id, previous, target)
  return campaigns.find(id)
}

/**
 * Resume a `paused` campaign: restores `'scheduled'` if `scheduled_at` is still
 * in the future, otherwise moves back to `'sending'` and dispatches delivery.
 */
export async function resumeCampaign(
  id: number,
  options: ResumeCampaignOptions = {},
): Promise<{ ok: true, campaignId: number, status: 'sending' | 'scheduled', scheduledAt: string | null }> {
  const campaign = await campaigns.find(id)
  if (!campaign)
    throw new Error(`[newsletter] Campaign ${id} not found`)
  if (campaign.status !== 'paused')
    throw new Error(`[newsletter] Campaign ${id} in status '${campaign.status}' is not paused`)

  const previous = campaignDeliverySnapshot(campaign)
  const scheduledDate = previous.scheduledAt ? parseSqlDateTime(previous.scheduledAt) ?? new Date(previous.scheduledAt) : null
  const delaySeconds = scheduledDate && Number.isFinite(scheduledDate.getTime())
    ? Math.max(0, Math.floor((scheduledDate.getTime() - Date.now()) / 1000))
    : 0
  const nextStatus: 'sending' | 'scheduled' = delaySeconds > 0 ? 'scheduled' : 'sending'
  const scheduledAtSql = delaySeconds > 0 && scheduledDate ? sqlDateTime(scheduledDate) : previous.scheduledAt

  const target: CampaignDeliveryTarget = {
    status: nextStatus,
    scheduledAt: scheduledAtSql,
    updatedAt: sqlDateTime(),
    attemptId: crypto.randomUUID(),
  }

  await transitionCampaignDelivery(id, previous, target)
  if (options.dispatch !== false) {
    await dispatchCampaign(
      id,
      target,
      previous,
      options,
      nextStatus === 'scheduled' && scheduledAtSql ? scheduledAtSql : undefined,
      delaySeconds,
    )
  }

  return { ok: true, campaignId: id, status: nextStatus, scheduledAt: scheduledAtSql }
}

interface CampaignSendRecord {
  id: number
  campaign_id: number
  subscriber_id?: number | null
  recipient: string
  status: string
  sent_at?: string | null
  delivered_at?: string | null
  opened_at?: string | null
  clicked_at?: string | null
  failed_at?: string | null
  metadata?: string | Record<string, unknown> | null
}

function parseSendMetadata(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw))
    return { ...(raw as Record<string, unknown>) }

  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
        return parsed as Record<string, unknown>
    }
    catch {
      return {}
    }
  }

  return {}
}

const MAX_CLICK_URL_LENGTH = 2048
const MAX_CLICKED_URLS = 50

function validateClickUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > MAX_CLICK_URL_LENGTH)
    throw new Error(`[newsletter] Invalid click URL: must be a non-empty http(s) URL <= ${MAX_CLICK_URL_LENGTH} characters`)

  let parsed: URL

  try {
    parsed = new URL(trimmed)
  }
  catch {
    throw new Error('[newsletter] Invalid click URL: must be a valid http(s) URL')
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    throw new Error('[newsletter] Invalid click URL: only http: and https: protocols are allowed')

  return parsed.toString()
}

type CampaignDbExecutor = Pick<typeof db, 'selectFrom' | 'updateTable' | 'unsafe'>

async function findCampaignSend(
  input: {
    campaignId: number
    sendId?: number
    recipient?: string
    subscriberId?: number
  },
  executor: CampaignDbExecutor = db,
): Promise<CampaignSendRecord | undefined> {
  if (input.sendId !== undefined) {
    return await executor
      .selectFrom('campaign_sends')
      .selectAll()
      .where('id', '=', input.sendId)
      .where('campaign_id', '=', input.campaignId)
      .executeTakeFirst() as CampaignSendRecord | undefined
  }

  if (input.subscriberId !== undefined) {
    return await executor
      .selectFrom('campaign_sends')
      .selectAll()
      .where('campaign_id', '=', input.campaignId)
      .where('subscriber_id', '=', input.subscriberId)
      .executeTakeFirst() as CampaignSendRecord | undefined
  }

  if (input.recipient) {
    const normalized = normalizeEmail(input.recipient)
    const helpers = sqlHelpers(getDatabaseDialect())
    const rows = await executor.unsafe(
      `SELECT * FROM campaign_sends WHERE campaign_id = ${helpers.param(1)} AND lower(recipient) = ${helpers.param(2)} LIMIT 1`,
      [input.campaignId, normalized],
    ) as unknown as CampaignSendRecord[]
    return rows[0]
  }

  return undefined
}

export interface RecordCampaignOpenInput {
  campaignId: number
  sendId?: number
  recipient?: string
  subscriberId?: number
  openedAt?: Date | string
}

const MAX_CAS_RETRIES = 12
const STATS_METADATA_BATCH_SIZE = 5_000

/**
 * Record an email open event for a campaign send.
 * Stamps `opened_at` on the first open and increments `metadata.openCount` on every open.
 * Uses `BEGIN IMMEDIATE` on SQLite plus optimistic compare-and-swap on `metadata`
 * so concurrent open/click events never lose updates on SQLite, PostgreSQL, or MySQL.
 */
export async function recordCampaignOpen(
  input: RecordCampaignOpenInput,
): Promise<{ ok: boolean, firstOpen: boolean, sendId?: number, openCount?: number }> {
  const atDate = input.openedAt instanceof Date
    ? input.openedAt
    : input.openedAt
      ? new Date(input.openedAt)
      : new Date()
  const atSql = sqlDateTime(Number.isFinite(atDate.getTime()) ? atDate : new Date())
  const helpers = sqlHelpers(getDatabaseDialect())

  for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
    const attemptResult = await db.transaction(async (tx) => {
      const row = await findCampaignSend(input, tx as unknown as CampaignDbExecutor)
      if (!row)
        return { matched: true as const, value: { ok: false, firstOpen: false } }

      const rawMeta = typeof row.metadata === 'string'
        ? row.metadata
        : row.metadata == null
          ? ''
          : JSON.stringify(row.metadata)
      const metadata = parseSendMetadata(row.metadata)
      const prevCount = typeof metadata.openCount === 'number' ? metadata.openCount : (row.opened_at ? 1 : 0)
      const nextCount = prevCount + 1
      const firstOpen = !row.opened_at

      metadata.openCount = nextCount
      metadata.lastOpenedAt = atSql
      const nextMeta = JSON.stringify(metadata)
      const updatedAt = sqlDateTime()
      const sendId = Number(row.id)

      const casSql = firstOpen
        ? `UPDATE campaign_sends SET opened_at = COALESCE(opened_at, ${helpers.param(1)}), metadata = ${helpers.param(2)}, updated_at = ${helpers.param(3)} WHERE id = ${helpers.param(4)} AND COALESCE(metadata, '') = ${helpers.param(5)}`
        : `UPDATE campaign_sends SET metadata = ${helpers.param(1)}, updated_at = ${helpers.param(2)} WHERE id = ${helpers.param(3)} AND COALESCE(metadata, '') = ${helpers.param(4)}`
      const casParams = firstOpen
        ? [atSql, nextMeta, updatedAt, sendId, rawMeta]
        : [nextMeta, updatedAt, sendId, rawMeta]

      const res = await (tx as unknown as { unsafe: (sql: string, params: unknown[]) => Promise<unknown> }).unsafe(casSql, casParams)
      const affected = mutationCount(res)

      if (affected === 0) {
        // Verify if metadata was actually written (drivers that don't return affected count)
        const check = await (tx as unknown as {
          selectFrom: (table: string) => {
            select: (cols: string[]) => {
              where: (col: string, op: string, val: unknown) => {
                executeTakeFirst: () => Promise<{ metadata?: unknown } | undefined>
              }
            }
          }
        }).selectFrom('campaign_sends')
          .select(['metadata'])
          .where('id', '=', sendId)
          .executeTakeFirst()
        const currentMeta = typeof check?.metadata === 'string' ? check.metadata : ''
        if (currentMeta !== nextMeta)
          return { matched: false as const }
      }

      return { matched: true as const, value: { ok: true, firstOpen, sendId, openCount: nextCount } }
    }, sqliteWriteOptions())

    if (attemptResult.matched)
      return attemptResult.value
  }

  throw new Error('[newsletter] Failed to record campaign open after concurrent modification retries')
}

export interface RecordCampaignClickInput {
  campaignId: number
  sendId?: number
  recipient?: string
  subscriberId?: number
  url?: string
  clickedAt?: Date | string
}

/**
 * Record a link click event for a campaign send.
 * Stamps `clicked_at` on the first click and records click counts + URLs in `metadata`.
 * Uses `BEGIN IMMEDIATE` on SQLite plus optimistic compare-and-swap on `metadata`
 * so concurrent open/click events never lose updates on SQLite, PostgreSQL, or MySQL.
 */
export async function recordCampaignClick(
  input: RecordCampaignClickInput,
): Promise<{ ok: boolean, firstClick: boolean, sendId?: number, clickCount?: number }> {
  const validatedUrl = input.url !== undefined ? validateClickUrl(input.url) : undefined
  const atDate = input.clickedAt instanceof Date
    ? input.clickedAt
    : input.clickedAt
      ? new Date(input.clickedAt)
      : new Date()
  const atSql = sqlDateTime(Number.isFinite(atDate.getTime()) ? atDate : new Date())
  const helpers = sqlHelpers(getDatabaseDialect())

  for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
    const attemptResult = await db.transaction(async (tx) => {
      const row = await findCampaignSend(input, tx as unknown as CampaignDbExecutor)
      if (!row)
        return { matched: true as const, value: { ok: false, firstClick: false } }

      const rawMeta = typeof row.metadata === 'string'
        ? row.metadata
        : row.metadata == null
          ? ''
          : JSON.stringify(row.metadata)
      const metadata = parseSendMetadata(row.metadata)
      const prevCount = typeof metadata.clickCount === 'number' ? metadata.clickCount : (row.clicked_at ? 1 : 0)
      const nextCount = prevCount + 1
      const firstClick = !row.clicked_at

      metadata.clickCount = nextCount
      metadata.lastClickedAt = atSql

      if (validatedUrl) {
        const urls = Array.isArray(metadata.clickedUrls) ? [...metadata.clickedUrls as string[]] : []
        urls.push(validatedUrl)
        metadata.clickedUrls = urls.length > MAX_CLICKED_URLS ? urls.slice(-MAX_CLICKED_URLS) : urls
      }

      const nextMeta = JSON.stringify(metadata)
      const updatedAt = sqlDateTime()
      const sendId = Number(row.id)

      const casSql = firstClick
        ? `UPDATE campaign_sends SET clicked_at = COALESCE(clicked_at, ${helpers.param(1)}), metadata = ${helpers.param(2)}, updated_at = ${helpers.param(3)} WHERE id = ${helpers.param(4)} AND COALESCE(metadata, '') = ${helpers.param(5)}`
        : `UPDATE campaign_sends SET metadata = ${helpers.param(1)}, updated_at = ${helpers.param(2)} WHERE id = ${helpers.param(3)} AND COALESCE(metadata, '') = ${helpers.param(4)}`
      const casParams = firstClick
        ? [atSql, nextMeta, updatedAt, sendId, rawMeta]
        : [nextMeta, updatedAt, sendId, rawMeta]

      const res = await (tx as unknown as { unsafe: (sql: string, params: unknown[]) => Promise<unknown> }).unsafe(casSql, casParams)
      const affected = mutationCount(res)

      if (affected === 0) {
        const check = await (tx as unknown as {
          selectFrom: (table: string) => {
            select: (cols: string[]) => {
              where: (col: string, op: string, val: unknown) => {
                executeTakeFirst: () => Promise<{ metadata?: unknown } | undefined>
              }
            }
          }
        }).selectFrom('campaign_sends')
          .select(['metadata'])
          .where('id', '=', sendId)
          .executeTakeFirst()
        const currentMeta = typeof check?.metadata === 'string' ? check.metadata : ''
        if (currentMeta !== nextMeta)
          return { matched: false as const }
      }

      return { matched: true as const, value: { ok: true, firstClick, sendId, clickCount: nextCount } }
    }, sqliteWriteOptions())

    if (attemptResult.matched)
      return attemptResult.value
  }

  throw new Error('[newsletter] Failed to record campaign click after concurrent modification retries')
}

/**
 * Compute aggregate delivery and engagement statistics for a campaign from
 * `campaign_sends` using SQL aggregation plus bounded keyset batches for rows
 * carrying JSON metadata (avoiding unbounded full-table loads and per-row JSON parsing).
 */
export async function campaignStats(campaignId: number): Promise<CampaignStats> {
  const helpers = sqlHelpers(getDatabaseDialect())
  const p1 = helpers.param(1)

  const aggRows = await db.unsafe(
    `SELECT
      COALESCE(SUM(CASE WHEN LOWER(COALESCE(status, '')) IN ('sent', 'delivered', 'bounced', 'complained') OR sent_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS sent_count,
      COALESCE(SUM(CASE WHEN LOWER(COALESCE(status, '')) = 'delivered' OR delivered_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS delivered_count,
      COALESCE(SUM(CASE WHEN LOWER(COALESCE(status, '')) = 'bounced' THEN 1 ELSE 0 END), 0) AS bounced_count,
      COALESCE(SUM(CASE WHEN LOWER(COALESCE(status, '')) = 'complained' THEN 1 ELSE 0 END), 0) AS complained_count,
      COALESCE(SUM(CASE WHEN LOWER(COALESCE(status, '')) = 'suppressed' THEN 1 ELSE 0 END), 0) AS suppressed_count,
      COALESCE(SUM(CASE WHEN opened_at IS NOT NULL AND (metadata IS NULL OR metadata = '' OR metadata = '{}') THEN 1 ELSE 0 END), 0) AS plain_opens_count,
      COALESCE(SUM(CASE WHEN clicked_at IS NOT NULL AND (metadata IS NULL OR metadata = '' OR metadata = '{}') THEN 1 ELSE 0 END), 0) AS plain_clicks_count
    FROM campaign_sends
    WHERE campaign_id = ${p1}`,
    [campaignId],
  ) as unknown as Array<Record<string, unknown>>

  const agg = aggRows[0] ?? {}
  const sent = Number(agg.sent_count ?? 0)
  const delivered = Number(agg.delivered_count ?? 0)
  const bounces = Number(agg.bounced_count ?? 0)
  const complaints = Number(agg.complained_count ?? 0)
  let unsubscribes = Number(agg.suppressed_count ?? 0)
  let uniqueOpens = Number(agg.plain_opens_count ?? 0)
  let opens = uniqueOpens
  let uniqueClicks = Number(agg.plain_clicks_count ?? 0)
  let clicks = uniqueClicks

  // Only stream rows with non-empty metadata in bounded keyset batches.
  let lastId = 0
  const p2 = helpers.param(2)
  const p3 = helpers.param(3)

  while (true) {
    const batch = await db.unsafe(
      `SELECT id, status, opened_at, clicked_at, metadata
       FROM campaign_sends
       WHERE campaign_id = ${p1}
         AND metadata IS NOT NULL
         AND metadata != ''
         AND metadata != '{}'
         AND id > ${p2}
       ORDER BY id ASC
       LIMIT ${p3}`,
      [campaignId, lastId, STATS_METADATA_BATCH_SIZE],
    ) as unknown as Array<{
      id: number | string
      status?: string | null
      opened_at?: string | null
      clicked_at?: string | null
      metadata?: string | Record<string, unknown> | null
    }>

    if (batch.length === 0)
      break

    for (const row of batch) {
      const status = String(row.status || '').toLowerCase()
      const metadata = parseSendMetadata(row.metadata)

      if (metadata.unsubscribed === true && status !== 'suppressed')
        unsubscribes++

      const rowOpenCount = typeof metadata.openCount === 'number'
        ? metadata.openCount
        : row.opened_at != null ? 1 : 0

      if (row.opened_at != null || rowOpenCount > 0) {
        uniqueOpens++
        opens += rowOpenCount
      }

      const rowClickCount = typeof metadata.clickCount === 'number'
        ? metadata.clickCount
        : row.clicked_at != null ? 1 : 0

      if (row.clicked_at != null || rowClickCount > 0) {
        uniqueClicks++
        clicks += rowClickCount
      }
    }

    if (batch.length < STATS_METADATA_BATCH_SIZE)
      break

    const nextId = Number(batch[batch.length - 1]!.id)
    if (!Number.isFinite(nextId) || nextId <= lastId)
      break

    lastId = nextId
  }

  const denominator = delivered > 0 ? delivered : Math.max(0, sent - bounces)
  const openRate = denominator > 0 ? Number((uniqueOpens / denominator).toFixed(4)) : 0
  const clickRate = denominator > 0 ? Number((uniqueClicks / denominator).toFixed(4)) : 0

  return {
    sent,
    delivered,
    opens,
    uniqueOpens,
    clicks,
    uniqueClicks,
    openRate,
    clickRate,
    bounces,
    complaints,
    unsubscribes,
  }
}

export interface CampaignsFacade {
  create: (input: CreateCampaignInput) => Promise<CampaignRow>
  find: (id: number) => Promise<CampaignRow | undefined>
  update: (id: number, patch: Partial<CreateCampaignInput>) => Promise<CampaignRow | undefined>
  recipients: (
    id: number,
    options?: ResolveCampaignRecipientsOptions,
  ) => Promise<Array<CampaignRecipient & { variant?: ResolvedCampaignVariant }>>
  sendNow: (id: number, options?: SendCampaignOptions) => Promise<{ ok: boolean, campaignId: number }>
  schedule: (id: number, scheduledAt: Date | string, options?: SendCampaignOptions) => Promise<{ ok: boolean, campaignId: number, scheduledAt: string }>
  pause: typeof pauseCampaign
  resume: typeof resumeCampaign
  stats: typeof campaignStats
  cancel: (id: number) => Promise<CampaignRow | undefined>
}

export const campaigns: CampaignsFacade = {
  async create(input: CreateCampaignInput): Promise<CampaignRow> {
    const emailListId = await resolveListId(input)
    const data = campaignCreateData(input, emailListId)
    const uuid = crypto.randomUUID()

    await db.insertInto('campaigns').values({ ...data, uuid }).execute()

    const row = await db
      .selectFrom('campaigns')
      .selectAll()
      .where('uuid', '=', uuid)
      .executeTakeFirst() as CampaignRow | undefined

    if (!row)
      throw new Error('[newsletter] Campaign could not be read back after creation')

    return row
  },

  async find(id: number): Promise<CampaignRow | undefined> {
    return await db
      .selectFrom('campaigns')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst() as CampaignRow | undefined
  },

  async update(id: number, patch: Partial<CreateCampaignInput>): Promise<CampaignRow | undefined> {
    const campaign = await campaigns.find(id)
    if (!campaign)
      throw new Error(`[newsletter] Campaign ${id} not found`)
    if (campaign.status !== 'draft' && campaign.status !== 'scheduled' && campaign.status !== 'paused')
      throw new Error(`[newsletter] Cannot edit campaign in status '${campaign.status}'`)

    const shouldResolveList = patch.emailListId !== undefined || patch.emailListSlug !== undefined
    const emailListId = shouldResolveList
      ? await resolveListId(patch as CreateCampaignInput)
      : undefined
    const data = campaignUpdateData(patch, emailListId, campaign)

    if (Object.keys(data).length > 0) {
      await db
        .updateTable('campaigns')
        .set({ ...data, updated_at: sqlDateTime() } as never)
        .where('id', '=', id)
        .execute()
    }

    return campaigns.find(id)
  },

  /** Resolve eligible segmented recipients for a campaign (and allocate variants when configured). */
  async recipients(
    id: number,
    options: ResolveCampaignRecipientsOptions = {},
  ): Promise<Array<CampaignRecipient & { variant?: ResolvedCampaignVariant }>> {
    const campaign = await campaigns.find(id)
    if (!campaign)
      throw new Error(`[newsletter] Campaign ${id} not found`)

    const resolved = await resolveCampaignRecipients(campaign, options)
    const variants = campaignVariantsFromRow(campaign)
    if (variants.length === 0)
      return resolved

    return resolved.map(recipient => ({
      ...recipient,
      variant: assignCampaignVariant(id, recipient.email, variants),
    }))
  },

  /** Move a draft straight into the queue. */
  async sendNow(id: number, options: SendCampaignOptions = {}) {
    const campaign = await campaigns.find(id)
    if (!campaign)
      throw new Error(`[newsletter] Campaign ${id} not found`)
    if (!canQueueCampaignStatus(campaign.status))
      throw new Error(`[newsletter] Campaign ${id} in status '${campaign.status}' cannot be queued`)

    const previous = campaignDeliverySnapshot(campaign)
    const target: CampaignDeliveryTarget = {
      status: 'sending',
      scheduledAt: previous.scheduledAt,
      updatedAt: sqlDateTime(),
      attemptId: crypto.randomUUID(),
    }

    await transitionCampaignDelivery(id, previous, target)
    await dispatchCampaign(id, target, previous, options)

    return { ok: true, campaignId: id }
  },

  /**
   * Persist a `scheduled_at` using `sqlDateTime()` and dispatch the job with a
   * delay computed from now. If the time is in the past, falls back to immediate send.
   */
  async schedule(id: number, scheduledAt: Date | string, options: SendCampaignOptions = {}) {
    const campaign = await campaigns.find(id)
    if (!campaign)
      throw new Error(`[newsletter] Campaign ${id} not found`)
    if (!canQueueCampaignStatus(campaign.status))
      throw new Error(`[newsletter] Campaign ${id} in status '${campaign.status}' cannot be scheduled`)

    const at = scheduledAt instanceof Date ? scheduledAt : new Date(scheduledAt)
    if (!Number.isFinite(at.getTime()))
      throw new Error('[newsletter] scheduledAt must be a valid date')

    const delaySeconds = Math.max(0, Math.floor((at.getTime() - Date.now()) / 1000))
    const scheduledAtSql = sqlDateTime(at)

    const previous = campaignDeliverySnapshot(campaign)
    const target: CampaignDeliveryTarget = {
      status: delaySeconds === 0 ? 'sending' : 'scheduled',
      scheduledAt: scheduledAtSql,
      updatedAt: sqlDateTime(),
      attemptId: crypto.randomUUID(),
    }

    await transitionCampaignDelivery(id, previous, target)
    await dispatchCampaign(
      id,
      target,
      previous,
      options,
      delaySeconds > 0 ? scheduledAtSql : undefined,
      delaySeconds,
    )

    return { ok: true, campaignId: id, scheduledAt: scheduledAtSql }
  },

  pause: pauseCampaign,
  resume: resumeCampaign,
  stats: campaignStats,

  async cancel(id: number) {
    const campaign = await campaigns.find(id)
    if (!campaign)
      throw new Error(`[newsletter] Campaign ${id} not found`)
    if (campaign.status === 'sent')
      throw new Error(`[newsletter] Campaign ${id} already sent. It cannot be cancelled`)

    const previous = campaignDeliverySnapshot(campaign)
    const target: CampaignDeliveryTarget = {
      status: 'cancelled',
      scheduledAt: previous.scheduledAt,
      updatedAt: sqlDateTime(),
      attemptId: crypto.randomUUID(),
    }
    await transitionCampaignDelivery(id, previous, target)
    return campaigns.find(id)
  },
}

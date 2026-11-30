import type { CampaignStatus, CreateCampaignInput, SendCampaignOptions } from './types'
import { db, getDatabaseDialect, mutationCount, parseSqlDateTime, sqlDateTime, sqlHelpers } from '@stacksjs/database/runtime'
import { lists } from './lists'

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

function withScheduledAtMatch(query: any, scheduledAt: string | null): any {
  return scheduledAt === null
    ? query.whereNull('scheduled_at')
    : query.where('scheduled_at', '=', scheduledAt)
}

function withUpdatedAtMatch(query: any, updatedAt: string | null): any {
  return updatedAt === null
    ? query.whereNull('updated_at')
    : query.where('updated_at', '=', updatedAt)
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
  const matchingSnapshot = (query: any): any => withUpdatedAtMatch(
    withScheduledAtMatch(
      query
        .where('id', '=', id)
        .where('status', '=', expected.status),
      expected.scheduledAt,
    ),
    expected.updatedAt,
  )
  const write = (connection: typeof db): any => matchingSnapshot(
    connection
      .updateTable('campaigns')
      .set({
        status: target.status,
        scheduled_at: target.scheduledAt,
        updated_at: target.updatedAt,
      }),
  )

  if (!sqlHelpers(getDatabaseDialect()).isMysql) {
    if (mutationCount(await write(db).executeTakeFirst()) !== 1)
      throw new CampaignStateConflictError(id)
    return
  }

  await db.transaction(async (rawTrx) => {
    const trx = rawTrx as unknown as typeof db
    const current = await matchingSnapshot(trx.selectFrom('campaigns')).select(['id']).lockForUpdate().executeTakeFirst()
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
      .where('updated_at', '=', expected.updatedAt),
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

export function campaignCreateData(
  input: CreateCampaignInput,
  emailListId: number,
): Record<string, CampaignWriteValue> {
  return {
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
}

export function campaignUpdateData(
  patch: Partial<CreateCampaignInput>,
  emailListId?: number,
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

  return data
}

/**
 * A campaign row as callers use it.
 *
 * Same reason as `EmailListRow`: the models arrive through
 * `await import(...)`, so there is nothing to infer a return type
 * from, and the published types said `Promise<void>` - which made
 * `campaigns.create()` useless to anyone who needed the new campaign's id in
 * order to send it.
 */
export interface CampaignRow {
  id: number
  name: string
  subject?: string | null
  status: string
  scheduled_at?: string | null
  sent_count?: number
  update: (data: Record<string, unknown>) => Promise<unknown>
  [key: string]: unknown
}

export const campaigns = {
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
    if (campaign.status !== 'draft' && campaign.status !== 'scheduled')
      throw new Error(`[newsletter] Cannot edit campaign in status '${campaign.status}'`)
    const shouldResolveList = patch.emailListId !== undefined || patch.emailListSlug !== undefined
    const emailListId = shouldResolveList
      ? await resolveListId(patch as CreateCampaignInput)
      : undefined
    const data = campaignUpdateData(patch, emailListId)
    if (Object.keys(data).length > 0) {
      await db
        .updateTable('campaigns')
        .set({ ...data, updated_at: sqlDateTime() } as never)
        .where('id', '=', id)
        .execute()
    }
    return campaigns.find(id)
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
   * Persist a `scheduled_at` and dispatch the job with a delay computed
   * from now. If the time is in the past, falls back to immediate send.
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
    const scheduledAtIso = at.toISOString()

    const previous = campaignDeliverySnapshot(campaign)
    const target: CampaignDeliveryTarget = {
      status: delaySeconds === 0 ? 'sending' : 'scheduled',
      scheduledAt: scheduledAtIso,
      updatedAt: sqlDateTime(),
      attemptId: crypto.randomUUID(),
    }

    await transitionCampaignDelivery(id, previous, target)
    await dispatchCampaign(
      id,
      target,
      previous,
      options,
      delaySeconds > 0 ? scheduledAtIso : undefined,
      delaySeconds,
    )

    return { ok: true, campaignId: id, scheduledAt: scheduledAtIso }
  },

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

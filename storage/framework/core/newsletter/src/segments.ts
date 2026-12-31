import type {
  CampaignRecipient,
  SegmentAttributePredicate,
  SegmentFilter,
} from './types'
import { db, parseSqlDateTime } from '@stacksjs/database/runtime'
import { normalizeEmail } from './subscriptions'

function toTimestampMs(value: string | Date | null | undefined): number | null {
  if (value === null || value === undefined || value === '')
    return null
  if (value instanceof Date)
    return Number.isFinite(value.getTime()) ? value.getTime() : null

  const sqlParsed = parseSqlDateTime(value)
  if (sqlParsed && Number.isFinite(sqlParsed.getTime()))
    return sqlParsed.getTime()

  const parsed = new Date(value)
  return Number.isFinite(parsed.getTime()) ? parsed.getTime() : null
}

function normalizeTagList(tags: readonly string[] | undefined): string[] {
  if (!Array.isArray(tags))
    return []

  return [...new Set(tags.map(tag => String(tag).trim().toLowerCase()).filter(Boolean))]
}

function getNestedValue(attributes: Readonly<Record<string, unknown>> | undefined, field: string): unknown {
  if (!attributes)
    return undefined
  if (Object.hasOwn(attributes, field))
    return attributes[field]
  if (!field.includes('.'))
    return undefined

  let cursor: unknown = attributes

  for (const part of field.split('.')) {
    if (!cursor || typeof cursor !== 'object' || !Object.hasOwn(cursor, part))
      return undefined

    cursor = (cursor as Record<string, unknown>)[part]
  }

  return cursor
}

/** Evaluate a single attribute predicate against a subscriber's custom attributes. */
export function evaluateAttributePredicate(
  attributes: Readonly<Record<string, unknown>> | undefined,
  predicate: SegmentAttributePredicate,
): boolean {
  const actual = getNestedValue(attributes, predicate.field)
  const expected = predicate.value

  switch (predicate.op) {
    case 'exists':
      return actual !== undefined && actual !== null && actual !== ''
    case 'notExists':
      return actual === undefined || actual === null || actual === ''
    case 'eq':
      return actual === expected || (actual != null && expected != null && String(actual) === String(expected))
    case 'neq':
      return !(actual === expected || (actual != null && expected != null && String(actual) === String(expected)))
    case 'contains':
      if (Array.isArray(actual))
        return actual.includes(expected)

      return typeof actual === 'string' && expected !== undefined && expected !== null && actual.toLowerCase().includes(String(expected).toLowerCase())
    case 'startsWith':
      return typeof actual === 'string' && expected !== undefined && expected !== null && actual.toLowerCase().startsWith(String(expected).toLowerCase())
    case 'endsWith':
      return typeof actual === 'string' && expected !== undefined && expected !== null && actual.toLowerCase().endsWith(String(expected).toLowerCase())
    case 'in':
      return Array.isArray(expected) && expected.includes(actual)
    case 'notIn':
      return !Array.isArray(expected) || !expected.includes(actual)
    case 'gt':
      return typeof actual === 'number' && typeof expected === 'number' && actual > expected
    case 'gte':
      return typeof actual === 'number' && typeof expected === 'number' && actual >= expected
    case 'lt':
      return typeof actual === 'number' && typeof expected === 'number' && actual < expected
    case 'lte':
      return typeof actual === 'number' && typeof expected === 'number' && actual <= expected
    default:
      return false
  }
}

export interface NormalizeSegmentFilterInput {
  tags?: readonly string[]
  segment?: SegmentFilter
  excludeListIds?: readonly number[]
  excludeTags?: readonly string[]
}

/** Merge shorthand options (`tags`, `excludeListIds`, `excludeTags`) with a `SegmentFilter`. */
export function normalizeSegmentFilter(input: NormalizeSegmentFilterInput = {}): SegmentFilter {
  const base = input.segment ?? {}
  const tags = normalizeTagList([...(base.tags ?? []), ...(input.tags ?? [])])
  const excludeTags = normalizeTagList([...(base.excludeTags ?? []), ...(input.excludeTags ?? [])])
  const excludeListIds = [...new Set([...(base.excludeListIds ?? []), ...(input.excludeListIds ?? [])].filter(id => Number.isSafeInteger(id) && id > 0))]

  const rest: SegmentFilter = { ...base }
  delete rest.tags
  delete rest.excludeTags
  delete rest.excludeListIds

  return {
    ...rest,
    ...(tags.length > 0 ? { tags } : {}),
    ...(excludeTags.length > 0 ? { excludeTags } : {}),
    ...(excludeListIds.length > 0 ? { excludeListIds } : {}),
  }
}

function isNonemptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function validPredicate(predicate: unknown): boolean {
  if (!predicate || typeof predicate !== 'object' || Array.isArray(predicate)
    || Object.keys(predicate).some(key => !['field', 'op', 'value'].includes(key)))
    return false

  const { field, op, value } = predicate as SegmentAttributePredicate
  if (!isNonemptyString(field))
    return false

  const scalar = (v: unknown) => typeof v === 'string' || typeof v === 'boolean' || Number.isFinite(v)

  switch (op) {
    case 'exists':
    case 'notExists':
      return true
    case 'eq':
    case 'neq':
      return value === null || scalar(value)
    case 'contains':
    case 'startsWith':
    case 'endsWith':
      return scalar(value) && value !== ''
    case 'in':
    case 'notIn':
      return Array.isArray(value) && value.every(item => item === null || scalar(item))
    case 'lt':
    case 'lte':
    case 'gt':
    case 'gte':
      return Number.isFinite(value)
    default:
      return false
  }
}

// Validate before normalization can discard an invalid exclusion or date bound.
function validStoredSegment(segment: object): boolean {
  if (Object.getPrototypeOf(segment) !== Object.prototype && Object.getPrototypeOf(segment) !== null)
    return false

  return Object.entries(segment).every(([key, value]) => {
    switch (key) {
      case 'tags':
      case 'excludeTags':
      case 'sources':
        return Array.isArray(value) && value.every(isNonemptyString)
      case 'excludeListIds':
        return Array.isArray(value) && value.every(id => Number.isSafeInteger(id) && id > 0)
      case 'tagsMatch':
      case 'attributeLogic':
        return value === 'any' || value === 'all'
      case 'subscribedAfter':
      case 'subscribedBefore':
        return (isNonemptyString(value) || value instanceof Date) && toTimestampMs(value) !== null
      case 'attributes':
        return Array.isArray(value) && value.every(validPredicate)
      default:
        return false
    }
  })
}

/** Parse a stored `campaigns.segment_definition` JSON value into a `SegmentFilter`. */
export function parseSegmentDefinition(raw: unknown, strict = false): SegmentFilter {
  if (raw == null)
    return {}

  const invalid = (): SegmentFilter => {
    if (strict)
      throw new Error('[newsletter] Invalid stored campaign segment')

    return {}
  }

  let decoded = raw

  if (typeof raw === 'string') {
    if (!raw.trim())
      return {}

    try {
      decoded = JSON.parse(raw)
    }
    catch {
      return invalid()
    }
  }

  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded) || (strict && !validStoredSegment(decoded)))
    return invalid()

  return normalizeSegmentFilter({ segment: decoded as SegmentFilter })
}

/**
 * Evaluate whether a recipient matches a `SegmentFilter` (tags, exclusion tags,
 * exclusion list membership, subscription date window, source, and custom
 * attribute predicates).
 */
export function matchesSegment(
  recipient: CampaignRecipient,
  filter: SegmentFilter,
  excludedSubscriberIds?: ReadonlySet<number>,
): boolean {
  if (excludedSubscriberIds?.has(recipient.subscriberId))
    return false

  const recipientTags = new Set(normalizeTagList(recipient.tags))

  const excludeTags = normalizeTagList(filter.excludeTags)
  if (excludeTags.length > 0 && excludeTags.some(tag => recipientTags.has(tag)))
    return false

  const requiredTags = normalizeTagList(filter.tags)

  if (requiredTags.length > 0) {
    const mode = filter.tagsMatch ?? 'all'
    const matched = mode === 'any'
      ? requiredTags.some(tag => recipientTags.has(tag))
      : requiredTags.every(tag => recipientTags.has(tag))
    if (!matched)
      return false
  }

  if (filter.sources && filter.sources.length > 0) {
    const allowedSources = new Set(filter.sources.map(source => source.trim().toLowerCase()))
    const source = (recipient.source ?? '').trim().toLowerCase()
    if (!allowedSources.has(source))
      return false
  }

  const afterMs = toTimestampMs(filter.subscribedAfter)
  const beforeMs = toTimestampMs(filter.subscribedBefore)

  if (afterMs !== null || beforeMs !== null) {
    const joinedMs = toTimestampMs(recipient.subscribedAt)
    if (joinedMs === null)
      return false
    if (afterMs !== null && joinedMs < afterMs)
      return false
    if (beforeMs !== null && joinedMs > beforeMs)
      return false
  }

  if (filter.attributes && filter.attributes.length > 0) {
    const logic = filter.attributeLogic ?? 'all'
    const results = filter.attributes.map(predicate => evaluateAttributePredicate(recipient.attributes, predicate))
    const ok = logic === 'any' ? results.some(Boolean) : results.every(Boolean)
    if (!ok)
      return false
  }

  return true
}

/** Filter an in-memory recipient array with a `SegmentFilter` and optional exclusion set. */
export function filterRecipientsBySegment(
  recipients: readonly CampaignRecipient[],
  filter: SegmentFilter,
  excludedSubscriberIds?: ReadonlySet<number>,
): CampaignRecipient[] {
  return recipients.filter(recipient => matchesSegment(recipient, filter, excludedSubscriberIds))
}

export interface SubscriberMetadataRecord {
  tags?: readonly string[]
  attributes?: Readonly<Record<string, unknown>>
}

export interface ResolveCampaignRecipientsOptions {
  tags?: readonly string[]
  segment?: SegmentFilter
  excludeListIds?: readonly number[]
  excludeTags?: readonly string[]
  /**
   * Optional per-subscriber tags/attributes lookup keyed by numeric subscriberId
   * or normalized email address (merged with any JSON metadata stored on the row).
   */
  subscriberMetadata?: ReadonlyMap<number | string, SubscriberMetadataRecord> | Readonly<Record<string, SubscriberMetadataRecord>>
}

function parseRowTags(value: unknown): string[] {
  if (Array.isArray(value))
    return value.map(String)

  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value)
      if (Array.isArray(parsed))
        return parsed.map(String)
    }
    catch {
      return value.split(',').map(part => part.trim()).filter(Boolean)
    }
  }

  return []
}

function parseRowObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value))
    return value as Record<string, unknown>

  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
        return parsed as Record<string, unknown>
    }
    catch {
      return {}
    }
  }

  return {}
}

function isReadonlyMetadataMap(
  source: ReadonlyMap<number | string, SubscriberMetadataRecord> | Readonly<Record<string, SubscriberMetadataRecord>>,
): source is ReadonlyMap<number | string, SubscriberMetadataRecord> {
  return source instanceof Map || typeof (source as { get?: unknown }).get === 'function'
}

function lookupExternalMetadata(
  source: ResolveCampaignRecipientsOptions['subscriberMetadata'],
  subscriberId: number,
  email: string,
): SubscriberMetadataRecord | undefined {
  if (!source)
    return undefined
  if (isReadonlyMetadataMap(source))
    return source.get(subscriberId) ?? source.get(email) ?? source.get(String(subscriberId))

  const idKey = String(subscriberId)
  if (Object.hasOwn(source, email))
    return source[email]
  if (Object.hasOwn(source, idKey))
    return source[idKey]

  return undefined
}

/**
 * Resolve eligible campaign recipients from the database, honoring:
 * - active list membership (`email_list_subscribers.status = 'subscribed'`)
 * - confirmed subscriber (`subscribers.status = 'subscribed'`)
 * - exclusion lists (`excludeListIds`)
 * - tag filters (`tags`, `excludeTags`)
 * - subscription date ranges (`subscribedAfter`, `subscribedBefore`)
 * - custom attribute predicates (`attributes`)
 * - email deduplication (case-insensitive)
 */
export async function resolveCampaignRecipients(
  campaignOrListId: number | { email_list_id?: number | null, emailListId?: number | null, segment_definition?: unknown, segmentDefinition?: unknown },
  options: ResolveCampaignRecipientsOptions = {},
): Promise<CampaignRecipient[]> {
  const listId = typeof campaignOrListId === 'number'
    ? campaignOrListId
    : Number(campaignOrListId.email_list_id ?? campaignOrListId.emailListId ?? 0)

  if (!listId)
    return []

  const storedSegment = typeof campaignOrListId === 'number'
    ? {}
    : parseSegmentDefinition(campaignOrListId.segment_definition ?? campaignOrListId.segmentDefinition, true)

  const filter = normalizeSegmentFilter({
    segment: {
      ...storedSegment,
      ...(options.segment ?? {}),
      tags: [...(storedSegment.tags ?? []), ...(options.segment?.tags ?? [])],
      excludeTags: [...(storedSegment.excludeTags ?? []), ...(options.segment?.excludeTags ?? [])],
      excludeListIds: [...(storedSegment.excludeListIds ?? []), ...(options.segment?.excludeListIds ?? [])],
      attributes: [...(storedSegment.attributes ?? []), ...(options.segment?.attributes ?? [])],
    },
    tags: options.tags,
    excludeListIds: options.excludeListIds,
    excludeTags: options.excludeTags,
  })

  const pivots = await db
    .selectFrom('email_list_subscribers')
    .selectAll()
    .where('email_list_id', '=', listId)
    .where('status', '=', 'subscribed')
    .execute() as Array<{
    subscriber_id: number
    email_list_id: number
    uuid: string
    status: string
    source?: string | null
    subscribed_at?: string | null
    created_at?: string | null
    tags?: unknown
    attributes?: unknown
    metadata?: unknown
  }>

  if (!pivots.length)
    return []

  const excludedSubscriberIds = new Set<number>()
  const excludeListIds = filter.excludeListIds ?? []
  const BATCH_SIZE = 500

  for (let i = 0; i < excludeListIds.length; i += BATCH_SIZE) {
    const batch = excludeListIds.slice(i, i + BATCH_SIZE)
    const excludedRows = await db
      .selectFrom('email_list_subscribers')
      .select(['subscriber_id'])
      .where('email_list_id', 'in', batch)
      .where('status', 'in', ['subscribed', 'pending'])
      .execute() as Array<{ subscriber_id: number }>
    for (const row of excludedRows)
      excludedSubscriberIds.add(Number(row.subscriber_id))
  }

  interface SubscriberLookupRow {
    id: number
    email: string
    status: string
    source?: string | null
    created_at?: string | null
    tags?: unknown
    attributes?: unknown
    metadata?: unknown
  }

  const candidateSubscriberIds = [...new Set(
    pivots
      .map(pivot => Number(pivot.subscriber_id))
      .filter(subscriberId => !excludedSubscriberIds.has(subscriberId)),
  )]

  const subscriberById = new Map<number, SubscriberLookupRow>()

  for (let i = 0; i < candidateSubscriberIds.length; i += BATCH_SIZE) {
    const batch = candidateSubscriberIds.slice(i, i + BATCH_SIZE)
    const subscriberRows = await db
      .selectFrom('subscribers')
      .selectAll()
      .where('id', 'in', batch)
      .execute() as SubscriberLookupRow[]
    for (const row of subscriberRows)
      subscriberById.set(Number(row.id), row)
  }

  const seenEmails = new Set<string>()
  const recipients: CampaignRecipient[] = []

  for (const pivot of pivots) {
    const subscriberId = Number(pivot.subscriber_id)
    if (excludedSubscriberIds.has(subscriberId))
      continue

    const subscriber = subscriberById.get(subscriberId)
    if (!subscriber)
      continue
    if (subscriber.status !== 'subscribed')
      continue

    const email = normalizeEmail(subscriber.email)
    if (seenEmails.has(email))
      continue

    const subMeta = parseRowObject(subscriber.metadata)
    const pivotMeta = parseRowObject(pivot.metadata)
    const externalMeta = lookupExternalMetadata(options.subscriberMetadata, subscriberId, email)

    const tags = normalizeTagList([
      ...parseRowTags(subscriber.tags),
      ...parseRowTags(subMeta.tags),
      ...parseRowTags(pivot.tags),
      ...parseRowTags(pivotMeta.tags),
      ...(externalMeta?.tags ?? []),
    ])

    const attributes: Record<string, unknown> = {
      ...subMeta,
      ...parseRowObject(subscriber.attributes),
      ...pivotMeta,
      ...parseRowObject(pivot.attributes),
      ...(externalMeta?.attributes ?? {}),
    }

    const recipient: CampaignRecipient = {
      subscriberId,
      email,
      listId,
      token: pivot.uuid,
      status: pivot.status,
      source: pivot.source ?? subscriber.source ?? null,
      subscribedAt: pivot.subscribed_at ?? pivot.created_at ?? subscriber.created_at ?? null,
      tags,
      attributes,
    }

    if (matchesSegment(recipient, filter, excludedSubscriberIds)) {
      seenEmails.add(email)
      recipients.push(recipient)
    }
  }

  return recipients
}

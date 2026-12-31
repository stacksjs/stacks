import type {
  CampaignRecipient,
  CampaignRecipientStatus,
  ConfirmResult,
  CreateCampaignInput,
  DeliveryIdempotencyKey,
  ExperimentMetric,
  NewsletterWebhookEventType,
  RecordBounceResult,
  SegmentFilter,
  SegmentMatchMode,
  SubscribeConfirmationMode,
  SubscribeOptions,
  SyncContactState,
  UnsubscribeHeaders,
  UnsubscribeResult,
} from '../src/index'
import {
  allocateDeliveryVariant,
  assertUsageAvailable,
  buildUnsubscribeHeaders,
  deliveryIdempotencyKey,
  filterRecipientsBySegment,
  normalizeSegmentFilter,
} from '../src/index'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

type _Match = Expect<Equal<SegmentMatchMode, 'all' | 'any'>>
type _Metric = Expect<Equal<ExperimentMetric, 'open_rate' | 'click_rate' | 'conversion_rate'>>
type _Confirm = Expect<Equal<SubscribeConfirmationMode, 'list' | 'skip'>>
type _RecipStatus = Expect<Equal<CampaignRecipient['status'], CampaignRecipientStatus>>
type _SyncStatus = Expect<Equal<SyncContactState['listStatus'], CampaignRecipientStatus | null>>
type _WebhookEvent = Expect<Equal<NewsletterWebhookEventType, 'bounce' | 'complaint' | 'unsubscribe' | 'delivered' | 'open' | 'click' | 'dropped'>>

const _subOpts: SubscribeOptions = { confirmation: 'list', publicOnly: true }
void _subOpts

// Discriminated ConfirmResult and UnsubscribeResult
declare const confirmed: ConfirmResult

if (confirmed.ok) {
  const _email: string = confirmed.email
  const _listId: number = confirmed.listId
  void [_email, _listId]
}
else {
  const _expired: boolean | undefined = confirmed.expired
  const _noEmail: undefined = confirmed.email
  void [_expired, _noEmail]
}

declare const unsub: UnsubscribeResult

if (unsub.ok) {
  const _listId: number = unsub.listId
  void _listId
}
else {
  const _noList: undefined = unsub.listId
  void _noList
}

// Discriminated RecordBounceResult
declare const bounce: RecordBounceResult

if (bounce.status === 'soft_bounced') {
  type _Soft = Expect<Equal<typeof bounce.type, 'soft'>>
  type _NotReached = Expect<Equal<typeof bounce.thresholdReached, false>>
  const _zero: 0 = bounce.updatedMemberships
  void _zero
}
else {
  type _Reached = Expect<Equal<typeof bounce.thresholdReached, true>>
  const _reached: true = bounce.thresholdReached
  void _reached
}

// Narrowed UnsubscribeHeaders & generic allocateDeliveryVariant
const _headers: UnsubscribeHeaders = buildUnsubscribeHeaders({ url: 'https://example.com/unsub' })
type _OneClick = Expect<Equal<typeof _headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click'>>
const _chosen = allocateDeliveryVariant('user-1', [
  { id: 'a', allocation: 50, subject: 'Hello A' },
  { id: 'b', allocation: 50, subject: 'Hello B' },
] as const)
const _subject: 'Hello A' | 'Hello B' = _chosen.subject
const _idemKey: DeliveryIdempotencyKey = deliveryIdempotencyKey({ teamId: 1, campaignId: 2, channel: 'email', recipient: 'a@b.com' })
assertUsageAvailable([{ meter: 'emails', used: 1, limit: 100 }] as const)
void [_headers, _subject, _idemKey]

// SegmentFilter and CreateCampaignInput accept readonly arrays & named unions
const _segment: SegmentFilter = {
  tags: ['vip', 'beta'] as const,
  tagsMatch: 'any',
  excludeTags: ['suppressed'] as const,
  excludeListIds: [1, 2] as const,
  sources: ['landing'] as const,
  attributes: [{ field: 'plan', op: 'eq', value: 'pro' }] as const,
  attributeLogic: 'all',
}

const _campaign: CreateCampaignInput = {
  name: 'Launch',
  subject: 'We are live',
  template: 'launch',
  experimentMetric: 'click_rate',
  tags: ['vip'] as const,
  excludeTags: ['churned'] as const,
  excludeListIds: [9] as const,
  segment: _segment,
  variants: [{ name: 'A', allocation: 50 }, { name: 'B', allocation: 50 }] as const,
}
void _campaign

const _normalized = normalizeSegmentFilter({
  tags: ['vip'] as const,
  excludeTags: ['churned'] as const,
  excludeListIds: [4] as const,
  segment: _segment,
})
void _normalized

const _recipient: CampaignRecipient = {
  subscriberId: 1,
  email: 'ada@example.com',
  listId: 2,
  token: 'tok',
  status: 'subscribed',
  tags: ['vip'] as const,
}
const _filtered = filterRecipientsBySegment([_recipient] as const, _segment, new Set([99]) as ReadonlySet<number>)
void [_recipient, _filtered]

type _All = [_Match, _Metric, _Confirm, _RecipStatus, _SyncStatus, _WebhookEvent, _OneClick]
export type { _All }

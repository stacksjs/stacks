import type {
  CampaignRecipient,
  CampaignRecipientStatus,
  CreateCampaignInput,
  ExperimentMetric,
  SegmentFilter,
  SegmentMatchMode,
  SubscribeConfirmationMode,
  SubscribeOptions,
} from '../src/index'
import { normalizeSegmentFilter } from '../src/index'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

type _Match = Expect<Equal<SegmentMatchMode, 'all' | 'any'>>
type _Metric = Expect<Equal<ExperimentMetric, 'open_rate' | 'click_rate' | 'conversion_rate'>>
type _Confirm = Expect<Equal<SubscribeConfirmationMode, 'list' | 'skip'>>
type _RecipStatus = Expect<Equal<CampaignRecipient['status'], CampaignRecipientStatus>>

const _subOpts: SubscribeOptions = { confirmation: 'list', publicOnly: true }
void _subOpts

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
void _recipient

type _All = [_Match, _Metric, _Confirm, _RecipStatus]
export type { _All }

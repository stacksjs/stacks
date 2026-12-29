/**
 * Public types for the @stacksjs/newsletter package.
 *
 * The shapes here describe the *facade input/output*, not the underlying
 * model rows — that lets us keep the public API stable even as model
 * attribute lists evolve.
 */

export type EmailListStatus = 'active' | 'inactive' | 'archived'

export type CampaignStatus
  = | 'draft'
    | 'scheduled'
    | 'sending'
    | 'sent'
    | 'paused'
    | 'cancelled'
    | 'failed'

export type SubscriptionStatus
  = | 'subscribed'
    | 'unsubscribed'
    | 'pending'
    | 'bounced'
    | 'complained'

export type CampaignSendStatus
  = | 'queued'
    | 'sent'
    | 'failed'
    | 'bounced'
    | 'complained'

export interface CreateListInput {
  name: string
  slug?: string
  description?: string
  doubleOptIn?: boolean
  isPublic?: boolean
}

export interface CampaignVariantInput {
  id?: string | number
  name: string
  subject?: string
  template?: string
  text?: string
  /** Relative weight / percentage allocation (must be >= 0, sum > 0). */
  allocation: number
}

export type SegmentAttributeOperator
  = | 'eq' | 'neq' | 'contains' | 'startsWith' | 'endsWith'
    | 'in' | 'notIn' | 'gt' | 'gte' | 'lt' | 'lte' | 'exists' | 'notExists'

export interface SegmentAttributePredicate {
  field: string
  op: SegmentAttributeOperator
  value?: unknown
}

export type SegmentMatchMode = 'all' | 'any'

export type ExperimentMetric = 'open_rate' | 'click_rate' | 'conversion_rate'

export type SubscribeConfirmationMode = 'list' | 'skip'

// eslint-disable-next-line ts/no-empty-object-type
export type CampaignRecipientStatus = SubscriptionStatus | (string & {})

export interface SegmentFilter {
  /** Subscribers must carry these tags (all by default; set `tagsMatch: 'any'` for OR). */
  tags?: readonly string[]
  tagsMatch?: SegmentMatchMode
  /** Exclude any subscriber carrying one of these tags. */
  excludeTags?: readonly string[]
  /** Exclude any subscriber belonging to one of these list IDs. */
  excludeListIds?: readonly number[]
  /** Include only subscribers who joined on or after this timestamp. */
  subscribedAfter?: string | Date
  /** Include only subscribers who joined on or before this timestamp. */
  subscribedBefore?: string | Date
  /** Custom attribute predicates evaluated against subscriber metadata/attributes. */
  attributes?: readonly SegmentAttributePredicate[]
  /** Combine attribute predicates with AND ('all', default) or OR ('any'). */
  attributeLogic?: SegmentMatchMode
  /** Restrict to subscribers from these signup sources. */
  sources?: readonly string[]
}

export interface CampaignRecipient {
  subscriberId: number
  email: string
  listId: number
  token: string
  status: CampaignRecipientStatus
  source?: string | null
  subscribedAt?: string | null
  tags?: readonly string[]
  attributes?: Record<string, unknown>
}

export interface CampaignStats {
  sent: number
  delivered: number
  opens: number
  uniqueOpens: number
  clicks: number
  uniqueClicks: number
  openRate: number
  clickRate: number
  bounces: number
  complaints: number
  unsubscribes: number
}

export interface CreateCampaignInput {
  /** Display name (used in the dashboard). */
  name: string
  /** Email subject line — what the recipient sees. */
  subject: string
  /** Template name (resolved by @stacksjs/email's template loader) or raw HTML. */
  template: string
  /** Plain-text fallback. Strongly recommended for deliverability. */
  text?: string
  /** Target list. Either pass the numeric id or the slug. */
  emailListId?: number
  emailListSlug?: string
  /** Override the default From: address for this campaign only. */
  fromName?: string
  fromAddress?: string
  /** ISO or SQL timestamp; presence flips status to 'scheduled'. */
  scheduledAt?: string
  description?: string
  /** Optional A/B test variants allocated deterministically per recipient. */
  variants?: readonly CampaignVariantInput[]
  /** Metric used when evaluating an A/B experiment. */
  experimentMetric?: ExperimentMetric
  /** Convenience tag filter merged into `segment`. */
  tags?: readonly string[]
  /** Audience segment filter applied when resolving campaign recipients. */
  segment?: SegmentFilter
  /** List IDs whose subscribers are excluded from this campaign. */
  excludeListIds?: readonly number[]
  /** Tags whose holders are excluded from this campaign. */
  excludeTags?: readonly string[]
}

export interface SubscribeOptions {
  /** List slug or id. Defaults to the global "default" list. */
  list?: string | number
  source?: string
  /** When true, returns even if the email was already subscribed (idempotent). */
  upsert?: boolean
  /**
   * Refuse a named list whose `is_public` is false, with
   * `NewsletterListUnavailableError`. Set it for anything a visitor can
   * reach, such as the public `/api/email/subscribe` endpoint: a form field
   * must never be enough to join an internal list. The default list is
   * always allowed.
   */
  publicOnly?: boolean
  /**
   * `'list'` honours the list's `double_opt_in`: on such a list a new or
   * returning address is stored as `pending` until it confirms with the link
   * in the confirmation email (see `confirm()`). `'skip'`, the default,
   * subscribes at once whatever the list says, which is what an import or an
   * admin adding someone wants. The public signup endpoint passes `'list'`.
   */
  confirmation?: SubscribeConfirmationMode
  /**
   * Whether the default list asks new addresses to confirm, used only when
   * that list does not exist yet and this call creates it. An existing list
   * keeps the setting it has. Defaults to false.
   */
  defaultListDoubleOptIn?: boolean
  /**
   * Explicitly override bounce/complaint suppression and reactivate the address.
   * Defaults to false so previously bounced or complained addresses stay suppressed.
   */
  forceResubscribe?: boolean
}

export interface SubscribeResult {
  /** True if a new pivot row was created; false if it already existed. */
  created: boolean
  /**
   * True when the address had opted out (of this list, or globally through
   * the legacy unsubscribe link) and this call signed it back up.
   */
  reactivated: boolean
  email: string
  listId: number
  /** The `subscribers` row the membership belongs to. */
  subscriberId: number
  /**
   * True when the membership waits on the address confirming (double opt-in).
   * Send it the confirmation email with `token`; `confirm(token)` completes
   * the subscription.
   */
  pending: boolean
  /**
   * True when this call went through double opt-in: `confirmation: 'list'` on
   * a list that has it. A public form uses it to answer an address that is
   * already on the list exactly as it answers a new one, so the form cannot
   * be used to find out who has signed up.
   */
  confirms: boolean
  /** Per-list unsubscribe token — embed in the unsubscribe URL / mailto. */
  token: string
  /** Current membership status (`subscribed`, `pending`, `bounced`, `complained`, `unsubscribed`). */
  status?: SubscriptionStatus
  /** True when the address is suppressed due to a prior bounce or complaint and was not re-subscribed. */
  suppressed?: boolean
}

export type ConfirmResult =
  | {
    /** True when the membership is now (or was already) confirmed. */
    ok: true
    email: string
    listId: number
    /** Only available on first confirmation when requested for the welcome email. */
    unsubscribeToken?: string
    /** True when the membership was already confirmed; nothing changed. */
    alreadyConfirmed?: boolean
    expired?: undefined
  }
  | {
    /** False for a token that names no membership, expired, or one that has since unsubscribed. */
    ok: false
    /** True when an expiring HMAC double opt-in token was rejected due to expiry. */
    expired?: boolean
    email?: undefined
    listId?: undefined
    unsubscribeToken?: undefined
    alreadyConfirmed?: undefined
  }

export type UnsubscribeResult =
  | {
    ok: true
    email?: string
    listId: number
    alreadyUnsubscribed?: boolean
  }
  | {
    ok: false
    email?: undefined
    listId?: undefined
    alreadyUnsubscribed?: undefined
  }

export interface SendCampaignOptions {
  /**
   * How many recipients per `mail.send()` batch. Larger = fewer queue jobs,
   * but a single failure poisons the whole chunk.
   */
  chunkSize?: number
  /**
   * Optional dry-run: builds payloads + writes CampaignSend rows but does
   * not actually call the transport. Useful for QA against a real list.
   */
  dryRun?: boolean
}

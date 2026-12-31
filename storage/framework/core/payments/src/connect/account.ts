import type { UserModel } from '@stacksjs/orm'
import type Stripe from 'stripe'
import { services } from '@stacksjs/config'
import { assertSameOriginUrl } from '../billable/checkout'
import { stripe } from '../drivers/stripe'
import { idempotencyFingerprint, stacksIdempotencyKey } from '../idempotency'
import { isTestKey } from '../terminal'

/**
 * A connected account's readiness, reduced to the questions a marketplace
 * actually asks.
 *
 * Stripe answers "can this merchant be paid yet" across three booleans and two
 * nested requirement arrays, and every caller that reaches for the raw account
 * ends up re-deriving the same digest. Onboarding is not finished when the
 * merchant returns from the onboarding link - it is finished when
 * `chargesEnabled` turns true, which can lag by minutes or need more documents.
 */
export interface ConnectAccountStatus {
  chargesEnabled: boolean
  payoutsEnabled: boolean
  detailsSubmitted: boolean
  /** Fields Stripe still needs before the deadline. */
  currentlyDue: string[]
  /** Fields whose deadline passed; payouts are usually already paused. */
  pastDue: string[]
  /** Why Stripe disabled the account, or null when it is in good standing. */
  disabledReason: string | null
  raw: Stripe.Account
}

/**
 * Which of a user's connected accounts this is. One user can own several (a
 * gym and a coach storefront), and each needs its own idempotency key or the
 * second creation inside Stripe's 24-hour window collides with the first.
 */
export interface CreateConnectedAccountOptions {
  /**
   * Your stable name for the account, such as `gym:12` or `storefront`. The
   * idempotency key is built from it, the user (or `scopeKey`) and the creation
   * parameters, so a retry of the same call returns the original account and a
   * different reference creates a different one.
   */
  reference?: string
  /**
   * Entity-level idempotency owner (e.g. `org:42`) used instead of `user.id`
   * when multiple admins can initiate onboarding for the same merchant.
   */
  scopeKey?: string
}

export interface ManageConnectedAccount {
  createConnectedAccount: (user: UserModel, params?: Partial<Stripe.AccountCreateParams>, options?: CreateConnectedAccountOptions) => Promise<Stripe.Response<Stripe.Account>>
  createTestConnectedAccount: (user: UserModel, params?: Partial<Stripe.AccountCreateParams>, options?: CreateConnectedAccountOptions) => Promise<Stripe.Response<Stripe.Account>>
  accountOnboardingLink: (accountId: string, options: OnboardingLinkOptions) => Promise<Stripe.Response<Stripe.AccountLink>>
  accountStatus: (accountId: string) => Promise<ConnectAccountStatus>
  retrieveConnectedAccount: (accountId: string) => Promise<Stripe.Response<Stripe.Account>>
}

export interface OnboardingLinkOptions {
  /** Where Stripe sends the merchant when the link has expired. */
  refreshUrl: string
  /** Where Stripe sends the merchant when they finish (or abandon) the form. */
  returnUrl: string
  type?: Stripe.AccountLinkCreateParams.Type
  collect?: Stripe.AccountLinkCreateParams.CollectionOptions.Fields
}

/**
 * The idempotency key for creating a connected account: the user, the
 * caller's reference and a fingerprint of the creation parameters. The same
 * call retried gives the same key; a different reference or different
 * parameters give another.
 */
export function connectedAccountIdempotencyKey(
  scope: 'connect.account.create' | 'connect.account.create_test',
  userId: number | string,
  params: Stripe.AccountCreateParams,
  reference?: string,
): string {
  return stacksIdempotencyKey(scope, userId, reference, idempotencyFingerprint(params))
}

/**
 * How a new connected account is controlled when the caller does not say:
 * Stripe's Managed Risk. Stripe manages the account's credit and fraud risk
 * and carries unrecoverable negative balances, the merchant gets the full
 * Stripe Dashboard and pays Stripe's fees on its own charges, and Stripe
 * collects what onboarding needs. It is what Stripe recommends for SaaS
 * platforms and the only setup a platform that has not taken on loss
 * liability may create: Stripe refuses the legacy `type: 'express'` and
 * `type: 'custom'` there ("your platform as the losses collector"). Sell on
 * such an account with direct charges (`connect/direct.ts`). A platform that
 * did accept loss liability passes `type` or its own `controller`.
 */
export const MANAGED_RISK_CONTROLLER: Stripe.AccountCreateParams.Controller = {
  stripe_dashboard: { type: 'full' },
  fees: { payer: 'account' },
  losses: { payments: 'stripe' },
  requirement_collection: 'stripe',
}

/** The defaults' controller unless the caller chose a `type` or a `controller` of its own. */
export function connectedAccountDefaults(params: Partial<Stripe.AccountCreateParams>): Partial<Stripe.AccountCreateParams> {
  return params.type || params.controller ? {} : { controller: MANAGED_RISK_CONTROLLER }
}

export const manageConnectedAccount: ManageConnectedAccount = (() => {
  async function createConnectedAccount(
    user: UserModel,
    params: Partial<Stripe.AccountCreateParams> = {},
    options: CreateConnectedAccountOptions = {},
  ): Promise<Stripe.Response<Stripe.Account>> {
    const defaults: Stripe.AccountCreateParams = {
      ...connectedAccountDefaults(params),
      email: user.email ?? undefined,
      metadata: { stacks_user_id: String(user.id) },
    }

    const merged = { ...defaults, ...params } as Stripe.AccountCreateParams

    // Deterministic, unlike the payment-intent keys: a retry after a dropped
    // response must return the original account, because a duplicate starts
    // its own onboarding and payout schedule and the merchant cannot tell
    // which one the platform will pay. The key covers the reference and the
    // parameters as well as the user: keyed by user alone, a user's second
    // account (a gym and a coach storefront) inside Stripe's 24-hour window
    // reused the first key, and Stripe refused it for differing parameters
    // or handed back the first account.
    return await stripe.accounts.create(merged, {
      idempotencyKey: connectedAccountIdempotencyKey('connect.account.create', options.scopeKey ?? user.id, merged, options.reference),
    })
  }

  /**
   * A connected account that can accept charges immediately, for test mode.
   *
   * Onboarding in test mode otherwise means clicking through Stripe's hosted
   * form by hand before a single marketplace charge can be exercised, which
   * makes seeding a demo marketplace or writing an end-to-end test painful.
   * Stripe accepts pre-filled business details on a test account and marks it
   * ready without the hosted flow.
   *
   * Throws against a live key: the same call in production would assert
   * acceptance of Stripe's terms on the merchant's behalf.
   */
  async function createTestConnectedAccount(
    user: UserModel,
    params: Partial<Stripe.AccountCreateParams> = {},
    options: CreateConnectedAccountOptions = {},
  ): Promise<Stripe.Response<Stripe.Account>> {
    if (!isTestKey(services?.stripe?.secretKey))
      throw new Error('[payments/connect] createTestConnectedAccount can only be called with a Stripe test key (sk_test_ / rk_test_).')

    const defaults: Stripe.AccountCreateParams = {
      ...connectedAccountDefaults(params),
      email: user.email ?? undefined,
      business_type: 'individual',
      capabilities: {
        card_payments: { requested: true },
        transfers: { requested: true },
      },
      business_profile: { url: 'https://example.com', mcc: '5812' },
      metadata: { stacks_user_id: String(user.id), stacks_test_account: 'true' },
    }

    const merged = { ...defaults, ...params } as Stripe.AccountCreateParams

    return await stripe.accounts.create(merged, {
      idempotencyKey: connectedAccountIdempotencyKey('connect.account.create_test', options.scopeKey ?? user.id, merged, options.reference),
    })
  }

  async function accountOnboardingLink(
    accountId: string,
    options: OnboardingLinkOptions,
  ): Promise<Stripe.Response<Stripe.AccountLink>> {
    requireAccountId(accountId, 'accountOnboardingLink')

    if (!options?.refreshUrl || !options?.returnUrl)
      throw new Error('[payments/connect] accountOnboardingLink requires refreshUrl and returnUrl')

    assertSameOriginUrl(options.refreshUrl, 'refreshUrl')
    assertSameOriginUrl(options.returnUrl, 'returnUrl')

    // No idempotency key. Account links are single-use and expire in minutes,
    // so a cached response would hand a merchant a dead link and strand them
    // mid-onboarding - the one case where repeating the call is the point.
    return await stripe.accountLinks.create({
      account: accountId,
      refresh_url: options.refreshUrl,
      return_url: options.returnUrl,
      type: options.type ?? 'account_onboarding',
      ...(options.collect ? { collection_options: { fields: options.collect } } : {}),
    })
  }

  async function retrieveConnectedAccount(accountId: string): Promise<Stripe.Response<Stripe.Account>> {
    requireAccountId(accountId, 'retrieveConnectedAccount')
    return await stripe.accounts.retrieve(accountId)
  }

  async function accountStatus(accountId: string): Promise<ConnectAccountStatus> {
    const account = await retrieveConnectedAccount(accountId)
    const requirements = account.requirements

    return {
      chargesEnabled: account.charges_enabled === true,
      payoutsEnabled: account.payouts_enabled === true,
      detailsSubmitted: account.details_submitted === true,
      currentlyDue: requirements?.currently_due ?? [],
      pastDue: requirements?.past_due ?? [],
      disabledReason: requirements?.disabled_reason ?? null,
      raw: account,
    }
  }

  return {
    createConnectedAccount,
    createTestConnectedAccount,
    accountOnboardingLink,
    accountStatus,
    retrieveConnectedAccount,
  }
})()

/**
 * Connected-account ids are `acct_...`. Checking the shape here turns a
 * confusing Stripe 404 (which reads as "no such account" even when the caller
 * passed a customer id, a user id, or an empty string) into a local error that
 * names the argument.
 */
export function requireAccountId(accountId: string, caller: string): void {
  if (!accountId || typeof accountId !== 'string')
    throw new Error(`[payments/connect] ${caller} requires a connected account id`)

  if (!accountId.startsWith('acct_'))
    throw new Error(`[payments/connect] ${caller} expects a connected account id (acct_...), got "${accountId}"`)
}

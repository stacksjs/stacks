import type { UserModel } from '@stacksjs/orm'
import type Stripe from 'stripe'
import type { DestinationOptions } from './destination'
import type { InlineRecurringPrice } from './subscription'
import { createHmac } from 'node:crypto'
import { app } from '@stacksjs/config'
import { stripe } from '../drivers/stripe'
import { assertSameOriginUrl } from '../billable/checkout'
import { freshIdempotencyKey, idempotencyFingerprint, stacksIdempotencyKey } from '../idempotency'
import { requireAccountId } from './account'
import { destinationFeeCents, destinationFeePercent } from './destination'
import { manageDestinationSubscription } from './subscription'

/**
 * Direct charges: the sale is made on the merchant's own connected account,
 * and the platform takes its cut as an application fee.
 *
 * This is the funds flow Stripe's Managed Risk is for (Stripe manages the
 * merchant's credit and fraud risk and carries unrecoverable negative
 * balances), and the one Stripe now requires of a platform that has not taken
 * on loss liability itself: destination charges and separate transfers need
 * the platform to be the losses collector.
 *
 * Everything that belongs to the sale lives on the connected account: the
 * customer, the Checkout Session, the PaymentIntent, the subscription and its
 * invoices, saved payment methods and mandates, and the refund. A call acts as
 * the account with Stripe's `Stripe-Account` header, `asAccount(id)` as the
 * request options. Stripe's processing fees are the merchant's; the platform
 * receives the application fee whole.
 *
 * | Where the money is taken          | Fields                                     | Request options     |
 * |-----------------------------------|--------------------------------------------|---------------------|
 * | Checkout, `mode: 'payment'`       | `payment_intent_data.application_fee_amount` | `asAccount(id)`   |
 * | Checkout, `mode: 'subscription'`  | `subscription_data.application_fee_percent`  | `asAccount(id)`   |
 * | `stripe.subscriptions.create`     | `application_fee_percent`                  | `asAccount(id)`     |
 * | `stripe.paymentIntents.create`    | `application_fee_amount`                   | `asAccount(id)`     |
 */

/** The platform's cut of a direct charge: a percent or an amount, as for destination charges. */
export type DirectFeeOptions = Pick<DestinationOptions, 'feePercent' | 'feeCents' | 'rounding'>

/** The Connect fields of a one-off direct charge. */
export type DirectPaymentFields = Pick<Stripe.PaymentIntentCreateParams, 'application_fee_amount'>

/** The Connect fields of a subscription created directly on the account. */
export type DirectSubscriptionFields = Pick<Stripe.SubscriptionCreateParams, 'application_fee_percent'>

/**
 * Request options that make a Stripe call as the connected account (the
 * `Stripe-Account` header), merged with any others (an idempotency key).
 *
 * @example
 * await stripe.checkout.sessions.retrieve(sessionId, asAccount(gym.stripe_account_id))
 */
export function asAccount(accountId: string, extra: Stripe.RequestOptions = {}): Stripe.RequestOptions {
  requireAccountId(accountId, 'asAccount')
  return { ...extra, stripeAccount: accountId }
}

/** The fields of a PaymentIntent for `amount` minor units charged directly, to spread into its params. */
export function directPaymentIntentParams(amount: number, options: DirectFeeOptions = {}): DirectPaymentFields {
  const fee = destinationFeeCents(amount, options)
  return fee > 0 ? { application_fee_amount: fee } : {}
}

/**
 * `payment_intent_data` for a Checkout Session in `mode: 'payment'`, created
 * on the connected account, whose line items total `amount` minor units.
 * `extra` carries the PaymentIntent's other fields (metadata, a description);
 * any destination fields in it are dropped, since a direct charge has none.
 */
export function directCheckoutPaymentData(
  amount: number,
  options: DirectFeeOptions = {},
  extra: Stripe.Checkout.SessionCreateParams.PaymentIntentData = {},
): Stripe.Checkout.SessionCreateParams.PaymentIntentData {
  const rest = { ...extra }
  delete rest.application_fee_amount
  delete rest.transfer_data
  delete rest.on_behalf_of
  delete rest.transfer_group
  return { ...rest, ...directPaymentIntentParams(amount, options) }
}

/**
 * `subscription_data` for a Checkout Session in `mode: 'subscription'`,
 * created on the connected account: every invoice pays the platform
 * `feePercent`. `extra` carries the subscription's other fields.
 */
export function directCheckoutSubscriptionData(
  options: Pick<DirectFeeOptions, 'feePercent' | 'feeCents'> = {},
  extra: Stripe.Checkout.SessionCreateParams.SubscriptionData = {},
): Stripe.Checkout.SessionCreateParams.SubscriptionData {
  const percent = destinationFeePercent(options)
  const rest = { ...extra }
  delete rest.application_fee_percent
  delete rest.transfer_data
  delete rest.on_behalf_of
  return { ...rest, ...(percent != null ? { application_fee_percent: percent } : {}) }
}

/** The fields of a subscription created directly on the account (`stripe.subscriptions.create`). */
export function directSubscriptionParams(options: Pick<DirectFeeOptions, 'feePercent' | 'feeCents'> = {}): DirectSubscriptionFields {
  const percent = destinationFeePercent(options)
  return percent != null ? { application_fee_percent: percent } : {}
}

/** The Stripe customer calls a connected customer needs. */
type CustomerClient = Pick<Stripe, 'customers'>

/** Connect needs a payer identity, independent of an application's ORM traits. */
export type ConnectPayer = Pick<UserModel, 'id'> & { email?: string | null, name?: string | null }

/**
 * The idempotency key for creating `user`'s customer on `accountId`: the same
 * for every attempt with the same details, so two requests racing to create
 * one make one, while a changed name, email or install is a new request
 * rather than a reused key Stripe would refuse or answer with another
 * install's customer.
 */
export function connectedCustomerIdempotencyKey(accountId: string, userId: number | string, params: Stripe.CustomerCreateParams = {}): string {
  return stacksIdempotencyKey('connect.customer.create', userId, accountId, idempotencyFingerprint(params))
}

/**
 * This install's mark on the customers it creates on connected accounts
 * (`metadata.stacks_install`): an HMAC of a fixed label under the app key,
 * so it is stable for the life of the install, differs between installs that
 * share a Connect account, and does not reveal the key. Without an app key it
 * falls back to the app URL, then to one shared mark, which leaves the email
 * as the only proof of ownership.
 */
export function connectInstallFingerprint(appKey: string | null | undefined = app?.key, appUrl: string | null | undefined = app?.url): string {
  const secret = String(appKey || '').trim() || String(appUrl || '').trim() || 'stacks'
  return createHmac('sha256', secret).update('stacks.payments.connect.install').digest('hex').slice(0, 16)
}

/** Options for {@link connectedCustomer}. */
export interface ConnectedCustomerOptions {
  /** This install's mark; defaults to {@link connectInstallFingerprint}. */
  install?: string
}

function normalizedEmail(email: string | null | undefined): string {
  return String(email ?? '').trim().toLowerCase()
}

/**
 * The user's customer on a connected account, created on first use. A
 * customer belongs to one account, so the platform's own customer (the user's
 * `stripe_id`) cannot pay a direct charge; each merchant the user buys from
 * holds its own.
 *
 * A customer is reused only when it provably belongs to this buyer in this
 * install: its `stacks_user_id` is the user's id, its email is the user's
 * (case aside; both empty for a user without one), and its `stacks_install`
 * is this install's mark. Local ids repeat across databases that share an
 * account (CI runs, previews, restored backups, two installs on one Connect
 * account), so an id alone would hand one person another's customer. A
 * customer from before the mark existed is adopted on a matching email and
 * then marked as this install's. Anything else gets a new customer, created
 * with an idempotency key over the full parameters, mark included.
 */
export async function connectedCustomer(
  user: ConnectPayer,
  accountId: string,
  client: CustomerClient = stripe,
  customerOptions: ConnectedCustomerOptions = {},
): Promise<Stripe.Customer> {
  requireAccountId(accountId, 'connectedCustomer')
  const userId = String(user.id)
  const email = normalizedEmail(user.email)
  const install = customerOptions.install ?? connectInstallFingerprint()
  const options = asAccount(accountId)

  // 2: this install's customer for this buyer; 1: an unmarked one with the buyer's email; 0: not theirs.
  const claim = (customer: Stripe.Customer | Stripe.DeletedCustomer): number => {
    if ('deleted' in customer && customer.deleted) return 0

    const found = customer as Stripe.Customer
    if (found.metadata?.stacks_user_id !== userId || normalizedEmail(found.email) !== email) return 0

    const mark = found.metadata?.stacks_install
    if (mark === install) return 2

    return !mark && email ? 1 : 0
  }
  const best = (customers: Array<Stripe.Customer | Stripe.DeletedCustomer>): Stripe.Customer | undefined => {
    let pick: Stripe.Customer | undefined
    let rank = 0

    for (const customer of customers) {
      const score = claim(customer)

      if (score > rank) {
        pick = customer as Stripe.Customer
        rank = score
      }
    }

    return pick
  }
  const adopt = async (customer: Stripe.Customer): Promise<Stripe.Customer> => {
    if (customer.metadata?.stacks_install === install) return customer

    try {
      return await client.customers.update(customer.id, { metadata: { stacks_install: install } }, options)
    }
    catch {
      // Marking is a narrowing, not a requirement: the email already matched.
      return customer
    }
  }

  if (user.email) {
    const byEmail = await client.customers.list({ email: user.email, limit: 100 }, options)
    const found = best(byEmail.data)
    if (found) return await adopt(found)
  }

  try {
    const searched = await client.customers.search({ query: `metadata['stacks_user_id']:'${userId.replace(/'/g, '')}'`, limit: 100 }, options)
    const found = best(searched.data)
    if (found) return await adopt(found)
  }
  catch {
    // Search is not offered everywhere; the create below is idempotent anyway.
  }

  const params: Stripe.CustomerCreateParams = {
    ...(user.email ? { email: user.email } : {}),
    ...(user.name ? { name: user.name } : {}),
    metadata: { stacks_user_id: userId, stacks_install: install },
  }
  return await client.customers.create(params, asAccount(accountId, { idempotencyKey: connectedCustomerIdempotencyKey(accountId, userId, params) }))
}

/**
 * A Checkout Session on the connected account, as `manageCheckout.create`
 * makes one on the platform: the user's customer there unless `params` names
 * one and return URLs held to the app's origin. Persist and pass a request
 * idempotencyKey to replay one logical attempt with identical parameters.
 * Without one each call starts a new attempt. Reconcile expired attempts
 * before reusing a key beyond the provider's retention window.
 *
 * @example
 * await directCheckout(user, gym.stripe_account_id, {
 *   mode: 'payment', line_items,
 *   payment_intent_data: directCheckoutPaymentData(checkoutLineItemsTotal(line_items), { feeCents }),
 *   success_url, cancel_url,
 * })
 */
export async function directCheckout(
  user: ConnectPayer,
  accountId: string,
  params: Stripe.Checkout.SessionCreateParams,
  client: Pick<Stripe, 'customers' | 'checkout'> = stripe,
  request: { idempotencyKey?: string } = {},
): Promise<Stripe.Response<Stripe.Checkout.Session>> {
  requireAccountId(accountId, 'directCheckout')
  if (request.idempotencyKey !== undefined && (typeof request.idempotencyKey !== 'string' || !/^[\x21-\x7e]{1,255}$/.test(request.idempotencyKey))) throw new TypeError('A checkout idempotency key must contain 1-255 printable ASCII characters')

  assertSameOriginUrl(params.success_url, 'success_url')
  assertSameOriginUrl(params.cancel_url, 'cancel_url')
  const customer = params.customer ?? (params.customer_email ? undefined : (await connectedCustomer(user, accountId, client)).id)
  return await client.checkout.sessions.create({
    mode: 'payment',
    ...params,
    ...(customer ? { customer } : {}),
  }, asAccount(accountId, { idempotencyKey: request.idempotencyKey ?? freshIdempotencyKey('connect.checkout.create', user.id, accountId) }))
}

export interface DirectSubscriptionCheckoutOptions {
  /** A durable logical attempt. Replays must use exactly the original options. */
  idempotencyKey?: string
  /** The merchant's connected account the subscription is made on. */
  account: string
  /** A catalog price on that account (`price_...`) or an inline recurring price. */
  price: string | InlineRecurringPrice
  quantity?: number
  trialDays?: number
  /** The platform's share of every invoice (`application_fee_percent`), or the configured default. */
  platformFeePercent?: number
  metadata?: Record<string, string>
  clientReferenceId?: string
  /** The customer on the connected account; found or created for the user when omitted. */
  customer?: string
  successUrl: string
  cancelUrl: string
  sessionParams?: Partial<Stripe.Checkout.SessionCreateParams>
}

export interface ManageDirectSubscription {
  subscriptionData: (options?: Pick<DirectSubscriptionCheckoutOptions, 'trialDays' | 'platformFeePercent' | 'metadata'>) => Stripe.Checkout.SessionCreateParams.SubscriptionData
  checkout: (user: ConnectPayer, options: DirectSubscriptionCheckoutOptions, client?: Pick<Stripe, 'customers' | 'checkout'>) => Promise<Stripe.Response<Stripe.Checkout.Session>>
}

/** Subscriptions billed on the merchant's account, the platform paid its fee from each invoice. */
export const manageDirectSubscription: ManageDirectSubscription = (() => {
  function subscriptionData(options: Pick<DirectSubscriptionCheckoutOptions, 'trialDays' | 'platformFeePercent' | 'metadata'> = {}): Stripe.Checkout.SessionCreateParams.SubscriptionData {
    if (options.trialDays != null && (!Number.isInteger(options.trialDays) || options.trialDays < 1 || options.trialDays > 730))
      throw new Error(`[payments/connect] trialDays must be a whole number from 1 to 730, got ${options.trialDays}`)

    const fee = manageDestinationSubscription.feePercentFor({ platformFeePercent: options.platformFeePercent })
    return {
      ...(fee != null ? { application_fee_percent: fee } : {}),
      ...(options.trialDays ? { trial_period_days: options.trialDays } : {}),
      ...(options.metadata ? { metadata: options.metadata } : {}),
    }
  }

  async function checkout(user: ConnectPayer, options: DirectSubscriptionCheckoutOptions, client: Pick<Stripe, 'customers' | 'checkout'> = stripe): Promise<Stripe.Response<Stripe.Checkout.Session>> {
    requireAccountId(options.account, 'manageDirectSubscription.checkout')
    const customer = options.customer ?? (await connectedCustomer(user, options.account, client)).id
    return await directCheckout(user, options.account, {
      ...options.sessionParams,
      mode: 'subscription',
      customer,
      line_items: [manageDestinationSubscription.lineItem(options.price, options.quantity)],
      subscription_data: subscriptionData(options),
      success_url: options.successUrl,
      cancel_url: options.cancelUrl,
      ...(options.clientReferenceId ? { client_reference_id: options.clientReferenceId } : {}),
      ...(options.metadata ? { metadata: options.metadata } : {}),
    }, client, { idempotencyKey: options.idempotencyKey })
  }

  return { subscriptionData, checkout }
})()

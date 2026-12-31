/**
 * Stripe Webhook Handler
 *
 * Handles incoming Stripe webhook events and dispatches them to appropriate handlers.
 */

import type Stripe from 'stripe'
import type { WebhookEventStore } from './webhook-events'
import { log } from '@stacksjs/logging'
import { stripe } from '../drivers/stripe'
import { config } from '@stacksjs/config'
import { getConnectedAccountId } from '../connect/webhook'
import { invalidateEntitlements } from '../entitlements'
import { SUBSCRIPTION_SYNC_EVENTS, subscriptionIdOfEvent, syncStripeSubscription } from './subscription-sync'
import { webhookEventStore } from './webhook-events'

/** Whether webhooks keep the `subscriptions` table in step (`config.saas.syncSubscriptions`, default on). */
function syncsSubscriptions(event: Stripe.Event): boolean {
  // Connected-account events belong to a merchant's Stripe account, not the
  // platform's `subscriptions` table; retrieving them against the platform
  // account returns 404 and triggers an endless webhook 500 retry loop.
  if (getConnectedAccountId(event) !== null)
    return false
  const saas = (config as { saas?: { syncSubscriptions?: boolean } }).saas
  return saas?.syncSubscriptions !== false && SUBSCRIPTION_SYNC_EVENTS.includes(event.type) && subscriptionIdOfEvent(event) !== null
}

export type WebhookEventType =
  | 'payment_intent.succeeded'
  | 'payment_intent.payment_failed'
  | 'payment_intent.created'
  | 'payment_intent.canceled'
  | 'customer.subscription.created'
  | 'customer.subscription.updated'
  | 'customer.subscription.deleted'
  | 'customer.subscription.trial_will_end'
  | 'customer.created'
  | 'customer.updated'
  | 'customer.deleted'
  | 'invoice.paid'
  | 'invoice.payment_failed'
  | 'invoice.finalized'
  | 'invoice.created'
  | 'invoice.upcoming'
  | 'checkout.session.completed'
  | 'checkout.session.expired'
  | 'charge.succeeded'
  | 'charge.failed'
  | 'charge.refunded'
  | 'charge.dispute.created'
  | 'charge.dispute.closed'
  | 'payment_method.attached'
  | 'payment_method.detached'
  | 'setup_intent.succeeded'
  | 'setup_intent.setup_failed'
  | 'account.updated'
  | 'account.application.deauthorized'
  | 'payout.created'
  | 'payout.paid'
  | 'payout.failed'
  // eslint-disable-next-line ts/ban-types -- `(string & {})` preserves literal Stripe event autocomplete
  | (string & {})

/** Narrow `Stripe.Event` to the matching event member when `E` is a known Stripe event literal. */
export type StripeEventFor<E extends string> = Extract<Stripe.Event, { type: E }> extends never
  ? Stripe.Event
  : Extract<Stripe.Event, { type: E }>

export type WebhookHandler<E extends WebhookEventType = WebhookEventType> = (_event: StripeEventFor<E>) => Promise<void> | void

export interface WebhookConfig extends HandleWebhookEventOptions {
  secret: string
  /** Seconds of clock skew a signature may have. Stripe's default is 300. */
  tolerance?: number
}

export interface HandleWebhookEventOptions {
  /**
   * Skip an event whose id already ran its handlers, so a provider retry of a
   * delivered event does nothing. Default `true`; `false` runs the handlers on
   * every delivery, for handlers that are idempotent on their own.
   */
  dedupe?: boolean
  /** Where handled event ids are remembered. Defaults to {@link webhookEventStore}. */
  store?: WebhookEventStore
}

export interface HandleWebhookEventResult {
  handled: boolean
  eventType: string
  errors?: string[]
  /** The event id already ran its handlers; nothing ran this time. */
  duplicate?: boolean
  /**
   * Another process is running the handlers and may still fail, so nothing ran
   * here and `errors` says so: the provider has to deliver the event again.
   */
  inProgress?: boolean
}

const handlers: Map<string, Array<(_event: Stripe.Event) => Promise<void> | void>> = new Map()

/**
 * Register a webhook event handler
 */
export function onWebhookEvent<E extends WebhookEventType>(eventType: E, handler: WebhookHandler<E>): void {
  const existing = handlers.get(eventType) || []
  existing.push(handler as (_event: Stripe.Event) => Promise<void> | void)
  handlers.set(eventType, existing)
}

/**
 * Register multiple webhook handlers at once
 */
export function registerWebhookHandlers(handlerMap: Partial<{ [E in WebhookEventType]: WebhookHandler<E> }>): void {
  for (const [eventType, handler] of Object.entries(handlerMap)) {
    if (handler)
      onWebhookEvent(eventType as WebhookEventType, handler as WebhookHandler)
  }
}

/**
 * Construct and verify a webhook event from the raw request.
 *
 * Async on every runtime, deliberately. Bun resolves the Stripe SDK's crypto
 * provider to WebCrypto's `SubtleCrypto`, which is async-only, so the SDK's
 * synchronous `constructEvent` throws "SubtleCryptoProvider cannot be used in a
 * synchronous context" there. This package used to wrap that sync call under
 * this name and offer the working one as `constructEventAsync`, which made the
 * shorter and more obvious export the one that could never work on the
 * framework's own default runtime.
 *
 * It failed where it hurt most. Verification lives inside the caller's
 * try/catch, so the throw surfaced as a 401 on every genuine Stripe delivery:
 * Stripe retried, every retry 401'd, and local subscription state silently
 * stopped tracking reality. Tests that call the handler directly rather than
 * POSTing a signed body never touch verification at all, so nothing caught it
 * (stacksjs/stacks#2355).
 *
 * There is one name now, and it works on Node and Bun alike. A caller that
 * genuinely needs the synchronous path on Node can still reach
 * `stripe.webhooks.constructEvent` through the exported client.
 *
 * `tolerance` (in seconds) controls how much clock skew between Stripe and
 * this server is acceptable before signatures are rejected. Stripe's SDK
 * default is 300s; tightening this is recommended in production but the
 * previous code dropped the value entirely, so a configured tolerance was
 * silently ignored.
 */
export async function constructEvent(
  payload: string | Buffer,
  signature: string,
  secret: string,
  tolerance?: number,
): Promise<Stripe.Event> {
  if (tolerance != null && Number.isFinite(tolerance) && tolerance > 0) {
    return await stripe.webhooks.constructEventAsync(payload, signature, secret, tolerance)
  }

  return await stripe.webhooks.constructEventAsync(payload, signature, secret)
}

/**
 * Alias of {@link constructEvent}, kept so callers that adopted this name while
 * `constructEvent` could not work on Bun keep compiling unchanged.
 *
 * @deprecated Use {@link constructEvent}. It is async on every runtime as of
 * stacksjs/stacks#2355, so the two are the same function and one name is enough.
 */
export async function constructEventAsync(
  payload: string | Buffer,
  signature: string,
  secret: string,
  tolerance?: number,
): Promise<Stripe.Event> {
  return await constructEvent(payload, signature, secret, tolerance)
}

/** Deliveries of one event id being handled in this process right now. */
const inFlight = new Map<string, Promise<HandleWebhookEventResult>>()

/**
 * Run the handlers registered for an event, once per event id.
 *
 * An event whose id already ran its handlers is skipped (`duplicate: true`):
 * Stripe delivers at least once, and a retry must not grant, refund or email
 * twice. The id is recorded only when every handler succeeded, so a handler
 * that throws leaves the event to the provider's retry. A second delivery that
 * arrives while the first is still running waits for it and answers the same;
 * when the first runs in another process it answers with an error instead, so
 * the provider retries and nothing is lost if that process dies.
 * Events with no id (built by hand in a test) are never deduplicated.
 */
export async function handleWebhookEvent(event: Stripe.Event, options: HandleWebhookEventOptions = {}): Promise<HandleWebhookEventResult> {
  const eventHandlers = handlers.get(event.type) || []

  if (eventHandlers.length === 0 && !syncsSubscriptions(event)) {
    return { handled: false, eventType: event.type }
  }

  const eventId = typeof event.id === 'string' ? event.id : ''
  if (options.dedupe === false || !eventId)
    return await runHandlers(event, eventHandlers)

  const running = inFlight.get(eventId)
  if (running)
    return await running

  const store = options.store ?? webhookEventStore()
  const attempt = (async (): Promise<HandleWebhookEventResult> => {
    // Prefer atomic cross-process `claim()` BEFORE running handlers so two
    // workers receiving the same webhook simultaneously can never both execute.
    if (typeof store.claim === 'function') {
      const claimed = await store.claim(eventId)

      if (!claimed) {
        if (await store.has(eventId))
          return { handled: true, eventType: event.type, duplicate: true }

        return {
          handled: false,
          eventType: event.type,
          inProgress: true,
          errors: [`${event.type} ${eventId} is still being handled by another delivery; deliver it again later`],
        }
      }

      try {
        const result = await runHandlers(event, eventHandlers)

        if (result.errors && result.errors.length > 0) {
          if (typeof store.release === 'function') {
            try {
              await store.release(eventId)
            }
            catch (releaseError) {
              log.warn(`[payments/webhook] ${event.type} ${eventId} failed and claim could not be released: ${releaseError instanceof Error ? releaseError.message : String(releaseError)}`)
            }
          }
        }
        else if (typeof store.complete === 'function') {
          try {
            await store.complete(eventId)
          }
          catch (completeError) {
            log.warn(`[payments/webhook] ${event.type} ${eventId} succeeded but finalization failed: ${completeError instanceof Error ? completeError.message : String(completeError)}`)
          }
        }

        return result
      }
      catch (error) {
        if (typeof store.release === 'function') {
          try {
            await store.release(eventId)
          }
          catch (releaseError) {
            log.warn(`[payments/webhook] ${event.type} ${eventId} threw and claim could not be released: ${releaseError instanceof Error ? releaseError.message : String(releaseError)}`)
          }
        }

        throw error
      }
    }

    if (await store.has(eventId))
      return { handled: true, eventType: event.type, duplicate: true }

    const result = await runHandlers(event, eventHandlers)

    if (!result.errors) {
      try {
        await store.add(eventId)
      }
      catch (error) {
        // The handlers ran; answering an error now would make the provider
        // retry and run them again. Say so and acknowledge.
        log.warn(`[payments/webhook] ${event.type} ${eventId} was handled but could not be recorded, so a retry may run it again: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    return result
  })()

  inFlight.set(eventId, attempt)

  try {
    return await attempt
  }
  finally {
    inFlight.delete(eventId)
  }
}

async function runHandlers(event: Stripe.Event, eventHandlers: WebhookHandler[]): Promise<HandleWebhookEventResult> {
  const errors: string[] = []
  // A subscription changed at the provider: what an account is entitled to may
  // have too (stacksjs/stacks#3561).
  if (event.type.startsWith('customer.subscription.') && getConnectedAccountId(event) === null)
    invalidateEntitlements()

  // The subscription's row first, so the app's handlers read the state Stripe holds now.
  if (syncsSubscriptions(event)) {
    try {
      await syncStripeSubscription(subscriptionIdOfEvent(event)!)
    }
    catch (error) {
      errors.push(`subscription sync: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  for (const handler of eventHandlers) {
    try {
      await handler(event)
    }
    catch (error) {
      errors.push(error instanceof Error ? error.message : String(error))
    }
  }

  return {
    handled: true,
    eventType: event.type,
    ...(errors.length > 0 ? { errors } : {}),
  }
}

export type ProcessWebhookResult =
  | {
    success: true
    eventType: string
    duplicate?: true
    error?: undefined
    stage?: undefined
    statusCode?: undefined
  }
  | {
    success: false
    stage: 'signature'
    statusCode: 400
    error: string
    eventType?: undefined
    duplicate?: undefined
  }
  | {
    success: false
    eventType: string
    stage: 'handler'
    statusCode: 500
    error: string
    duplicate?: undefined
  }

/**
 * Process a webhook request
 */
export async function processWebhook(
  payload: string | Buffer,
  signature: string,
  config: WebhookConfig,
): Promise<ProcessWebhookResult> {
  let event: Stripe.Event

  try {
    event = await constructEvent(payload, signature, config.secret, config.tolerance)
  }
  catch (error) {
    return {
      success: false,
      stage: 'signature',
      statusCode: 400,
      error: error instanceof Error ? error.message : 'Invalid signature',
    }
  }

  try {
    const result = await handleWebhookEvent(event, { dedupe: config.dedupe, store: config.store })

    // A verified event whose handler threw is NOT a success - returning 200
    // here would tell Stripe to stop retrying while the local state never
    // synced. Surface 500 so Stripe retries while bad signatures stay 400.
    if (result.errors && result.errors.length > 0) {
      return {
        success: false,
        eventType: result.eventType,
        stage: 'handler',
        statusCode: 500,
        error: result.errors.join('; '),
      }
    }

    return {
      success: true,
      eventType: result.eventType,
      ...(result.duplicate ? { duplicate: true } : {}),
    }
  }
  catch (error) {
    return {
      success: false,
      eventType: event.type,
      stage: 'handler',
      statusCode: 500,
      error: error instanceof Error ? error.message : 'Webhook handler failed',
    }
  }
}

// =============================================================================
// Convenience Handlers Registration
// =============================================================================

/**
 * Register payment intent handlers
 */
export function onPaymentIntent(handlers: {
  succeeded?: WebhookHandler
  failed?: WebhookHandler
  created?: WebhookHandler
  canceled?: WebhookHandler
}): void {

  if (handlers.succeeded) onWebhookEvent('payment_intent.succeeded', handlers.succeeded)
  if (handlers.failed) onWebhookEvent('payment_intent.payment_failed', handlers.failed)
  if (handlers.created) onWebhookEvent('payment_intent.created', handlers.created)
  if (handlers.canceled) onWebhookEvent('payment_intent.canceled', handlers.canceled)
}

/**
 * Register subscription handlers
 */
export function onSubscription(handlers: {
  created?: WebhookHandler
  updated?: WebhookHandler
  deleted?: WebhookHandler
  trialWillEnd?: WebhookHandler
}): void {

  if (handlers.created) onWebhookEvent('customer.subscription.created', handlers.created)
  if (handlers.updated) onWebhookEvent('customer.subscription.updated', handlers.updated)
  if (handlers.deleted) onWebhookEvent('customer.subscription.deleted', handlers.deleted)
  if (handlers.trialWillEnd) onWebhookEvent('customer.subscription.trial_will_end', handlers.trialWillEnd)
}

/**
 * Register invoice handlers
 */
export function onInvoice(handlers: {
  paid?: WebhookHandler
  paymentFailed?: WebhookHandler
  created?: WebhookHandler
  finalized?: WebhookHandler
  /** Stripe's notice that a subscription invoice is about to be drafted, a chance to report the last usage. */
  upcoming?: WebhookHandler
}): void {

  if (handlers.upcoming) onWebhookEvent('invoice.upcoming', handlers.upcoming)
  if (handlers.paid) onWebhookEvent('invoice.paid', handlers.paid)
  if (handlers.paymentFailed) onWebhookEvent('invoice.payment_failed', handlers.paymentFailed)
  if (handlers.created) onWebhookEvent('invoice.created', handlers.created)
  if (handlers.finalized) onWebhookEvent('invoice.finalized', handlers.finalized)
}

/**
 * Register checkout session handlers
 */
export function onCheckout(handlers: {
  completed?: WebhookHandler
  expired?: WebhookHandler
}): void {

  if (handlers.completed) onWebhookEvent('checkout.session.completed', handlers.completed)
  if (handlers.expired) onWebhookEvent('checkout.session.expired', handlers.expired)
}

/**
 * Register charge handlers
 */
export function onCharge(handlers: {
  succeeded?: WebhookHandler
  failed?: WebhookHandler
  refunded?: WebhookHandler
  disputed?: WebhookHandler
}): void {

  if (handlers.succeeded) onWebhookEvent('charge.succeeded', handlers.succeeded)
  if (handlers.failed) onWebhookEvent('charge.failed', handlers.failed)
  if (handlers.refunded) onWebhookEvent('charge.refunded', handlers.refunded)
  if (handlers.disputed) onWebhookEvent('charge.dispute.created', handlers.disputed)
}

// =============================================================================
// Event Data Extractors
// =============================================================================

/**
 * Extract payment intent from event
 */
export function getPaymentIntent(event: Stripe.Event): Stripe.PaymentIntent | null {
  if (event.type.startsWith('payment_intent.')) {
    return event.data.object as Stripe.PaymentIntent
  }

  return null
}

/**
 * Extract subscription from event
 */
export function getSubscription(event: Stripe.Event): Stripe.Subscription | null {
  if (event.type.startsWith('customer.subscription.')) {
    return event.data.object as Stripe.Subscription
  }

  return null
}

/**
 * Extract invoice from event
 */
export function getInvoice(event: Stripe.Event): Stripe.Invoice | null {
  if (event.type.startsWith('invoice.')) {
    return event.data.object as Stripe.Invoice
  }

  return null
}

/**
 * Extract checkout session from event
 */
export function getCheckoutSession(event: Stripe.Event): Stripe.Checkout.Session | null {
  if (event.type.startsWith('checkout.session.')) {
    return event.data.object as Stripe.Checkout.Session
  }

  return null
}

/**
 * Extract charge from event
 */
export function getCharge(event: Stripe.Event): Stripe.Charge | null {
  if (event.type.startsWith('charge.')) {
    return event.data.object as Stripe.Charge
  }

  return null
}

/**
 * Extract customer from event
 */
export function getCustomer(event: Stripe.Event): Stripe.Customer | null {
  if (event.type.startsWith('customer.') && !event.type.includes('subscription')) {
    return event.data.object as Stripe.Customer
  }

  return null
}

export interface ManageWebhook {
  onWebhookEvent: typeof onWebhookEvent
  registerWebhookHandlers: typeof registerWebhookHandlers
  constructEvent: typeof constructEvent
  constructEventAsync: typeof constructEventAsync
  handleWebhookEvent: typeof handleWebhookEvent
  processWebhook: typeof processWebhook
  onPaymentIntent: typeof onPaymentIntent
  onSubscription: typeof onSubscription
  onInvoice: typeof onInvoice
  onCheckout: typeof onCheckout
  onCharge: typeof onCharge
  getPaymentIntent: typeof getPaymentIntent
  getSubscription: typeof getSubscription
  getInvoice: typeof getInvoice
  getCheckoutSession: typeof getCheckoutSession
  getCharge: typeof getCharge
  getCustomer: typeof getCustomer
}

export const manageWebhook: ManageWebhook = {
  onWebhookEvent,
  registerWebhookHandlers,
  constructEvent,
  constructEventAsync,
  handleWebhookEvent,
  processWebhook,
  onPaymentIntent,
  onSubscription,
  onInvoice,
  onCheckout,
  onCharge,
  getPaymentIntent,
  getSubscription,
  getInvoice,
  getCheckoutSession,
  getCharge,
  getCustomer,
}

/**
 * The metered lines of an invoice event (`invoice.upcoming`,
 * `invoice.finalized`): what usage-based billing charged, per price
 * (stacksjs/stacks#3560).
 */
export function meteredInvoiceLines(event: Stripe.Event, meteredPriceIds?: readonly string[]): Array<{ priceId: string | null, quantity: number, amount: number, currency: string, description: string | null }> {
  const invoice = getInvoice(event)
  if (!invoice)
    return []

  return (invoice.lines?.data ?? [])
    .map(line => ({ line, shaped: line as unknown as { price?: { id?: string, recurring?: { usage_type?: string } }, pricing?: { price_details?: { price?: string } } } }))
    .filter(({ shaped }) => {
      // Lines name their price in `pricing.price_details` (API 2025-03-31) or
      // in `price` with its usage type (earlier). Without the usage type, the
      // caller says which prices are metered.
      const priceId = shaped.pricing?.price_details?.price ?? shaped.price?.id
      return shaped.price?.recurring?.usage_type === 'metered' || (priceId !== undefined && Boolean(meteredPriceIds?.includes(priceId)))
    })
    .map(({ line, shaped }) => {
      return {
        priceId: shaped.pricing?.price_details?.price ?? shaped.price?.id ?? null,
        quantity: Number(line.quantity ?? 0),
        amount: Number(line.amount ?? 0),
        currency: line.currency,
        description: line.description ?? null,
      }
    })
}

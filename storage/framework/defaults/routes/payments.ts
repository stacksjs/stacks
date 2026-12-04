import { licensing, orders } from '@stacksjs/commerce'
import { feature } from '@stacksjs/config'
import { route } from '@stacksjs/router'
import { sendLicenseEmail } from '../app/Mail/LicenseEmail'

/**
 * The payment provider's webhook (stacksjs/stacks#665, #1879 Co-17).
 *
 * Point the provider at `POST /webhooks/payments`: Stripe's endpoint with its
 * signing secret in `STRIPE_WEBHOOK_SECRET`, or Adyen's standard webhook with
 * its HMAC key in `ADYEN_HMAC_KEY`, a Paddle notification destination with its
 * secret key in `PADDLE_WEBHOOK_SECRET`, or a Lemon Squeezy store webhook with
 * its signing secret in `LEMONSQUEEZY_WEBHOOK_SECRET`, whichever
 * `config.payment.driver` names.
 * Payments and refunds then reach their orders without app code; orders used
 * to sit at PENDING whenever the webhook was the only news of a payment.
 *
 * Stripe's billing events keep the `subscriptions` table in step with Stripe
 * (`syncStripeSubscription`) and reach the handlers registered with
 * `onSubscription`, `onInvoice`, `onCheckout` and `onWebhookEvent`.
 *
 * A paid checkout started with `licensing.licensePurchaseReference()` as its
 * `reference` is issued a license here too, once, and emailed its key; a
 * refund of that payment revokes it (`@stacksjs/commerce` `licensing`).
 *
 * Unconfigured, it answers 401 and applies nothing. CSRF-exempt, since the
 * provider calls it; the signature is what authenticates it. An app route at
 * the same path registers first and wins.
 */
// An app that set its own `onIssued` keeps it; this is only the fallback.
licensing.registerDefaultLicenseMailer(sendLicenseEmail)

// Orders are only touched in an app with the commerce surface: a SaaS app's
// subscription payments have no order to apply to.
route.post('/webhooks/payments', request => orders.receivePaymentWebhook(request, undefined, { orders: feature('commerce') })).skipCsrf()

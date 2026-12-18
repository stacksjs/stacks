---
name: stacks-payments
description: Use for payment drivers, charges, subscriptions, checkout, Stripe billing/metered/Connect, webhooks, and Payment facade. Covers @stacksjs/payments and config/payment.ts.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Payments

Full Stripe integration via the Payment facade. The Stripe SDK is initialized from `services.stripe.secretKey` (sourced from `config/payment.ts`), at the API version the installed SDK declares (`Stripe.API_VERSION`), not a version written down here.

## Stripe SDK ownership and availability

`@stacksjs/payments` declares the Stripe SDK it exposes in its public types. Install the framework normally; its dependency supplies Stripe for runtime and strict SDK consumers. The driver initializes lazily and selects `Stripe.API_VERSION`. If an app explicitly configures `services.stripe.apiVersion`, it must match that installed SDK version.

Check provider availability before handling payments:

- `isStripeConfigured()` requires a secret key and a resolvable SDK.
- `stripeAvailability()` returns `{ key, sdk }`. Configure a missing key through the environment. A missing SDK indicates an incomplete dependency installation; restore it with the app's frozen install.
- `describeStripeAvailability(available)` reports the missing prerequisites, or null when usable. Use it in boot logs and health endpoints.

## Payment Drivers (provider-neutral)

`paymentDriver()` (also `Payment.driver()`) returns the driver `config.payment.driver` selects: `stripe` (default), `adyen`, `paddle` or `lemonsqueezy`, or one added with `registerPaymentDriver(name, factory)`. Source: `storage/framework/core/payments/src/driver/`.

- Money is `{ amount, currency }` in minor units; `assertMoney` refuses floats before a request leaves.
- Methods: `customer`, `charge(payer, money, paymentMethodId)`, `createPayment` (browser completes: `clientConfirmation` is a Stripe client secret or an Adyen session), `refund`, `checkout(payer, { mode, lines, successUrl, ... })`, `paymentMethods`, `removePaymentMethod`, `subscribe`, `cancelSubscription`, `subscriptions`, `verifyWebhook({ payload, headers })` -> `PaymentEvent[]`, `acknowledgeWebhook()`.
- `checkout` copies `reference` and `metadata` onto the payment / subscription / setup intent it creates (Stripe: `payment_intent_data`, `subscription_data`, `setup_intent_data`), so their webhooks can be attributed. `allowPromotionCodes` and `automaticTax` are Stripe only; Adyen refuses them.
- Unsupported operations throw `PaymentUnsupportedError` (driver + operation). Adyen has no catalog, subscriptions, invoices, coupons or portal; Paddle has no server-side charge, server-side subscribe, setup checkout, promotion-code or trial option on a checkout, or separate cancel URL.
- Paddle (`driver: 'paddle'`, Billing API v1, merchant of record): customers found or created by email; every payment is a transaction completed in Paddle.js (`clientConfirmation: { provider: 'paddle', transactionId, successUrl? }`), so `charge` and `subscribe` are unsupported and subscriptions start at `checkout` in `subscription` mode with catalog prices; refunds are adjustments Paddle reviews (`pending`, settled by `adjustment.updated`; a refund's event id is the adjustment's, so a created-and-updated approval counts once); webhooks `Paddle-Signature` = HMAC-SHA256 hex of `<ts>:<raw body>` under the secret, 5 s tolerance. Paddle has no hosted page: `GET /payments/checkout` (mounted while the driver is `paddle`) is the default payment link page, reading `stacks_success_url` from the transaction for Paddle.js. Env: `PADDLE_API_KEY`, `PADDLE_ENVIRONMENT`, `PADDLE_CLIENT_TOKEN`, `PADDLE_WEBHOOK_SECRET`, `PADDLE_TAX_CATEGORY`.
- Lemon Squeezy (`driver: 'lemonsqueezy'`, API v1, merchant of record): customers found or created by email in the store; `checkout` sells exactly one variant (a `price` line is a variant id; a line priced here sells as `LEMONSQUEEZY_VARIANT_ID` at a custom price in the store's currency); `charge`, `createPayment`, `subscribe` and payment methods are unsupported; refunds are immediate against the order; `cancelSubscription` needs `{ atPeriodEnd: true }`; webhooks `X-Signature` = HMAC-SHA256 hex of the raw body, event id = digest of the bytes, `order_refunded` carries `refundedTotal` (the order's running total), which commerce applies as a difference. Env: `LEMONSQUEEZY_API_KEY`, `LEMONSQUEEZY_STORE_ID`, `LEMONSQUEEZY_WEBHOOK_SECRET`, `LEMONSQUEEZY_VARIANT_ID`, `LEMONSQUEEZY_TEST_MODE`.
- Adyen: Checkout API v72, `X-API-Key`; shopper reference `user-<id>` (no PII); full refunds go to `/reversals`; webhooks verified per item with HMAC-SHA256 over 8 colon-joined fields under the hex key, acknowledged with 202.
- `PaymentEvent` carries `provider` and `id` (together, the retry key), `reference` (the payment; for a refund, the payment refunded), `amount` (for a refund, that one refund - Stripe's cumulative `amount_refunded` is turned into a delta from `previous_attributes`) and `reason`. Adyen's id is `eventCode:pspReference:success`, since Adyen may resend a pair with the outcome changed.
- The Stripe driver delegates to the existing billable modules, so idempotency keys and `stripe_id` handling are unchanged.
- Webhook route: the `payments` default route bundle (mounted with the `commerce` feature) serves `POST /webhooks/payments` through `orders.receivePaymentWebhook(request)`: 401 `missing-config` while the driver's secret is unset (`WebhookNotConfiguredError`), 400 `invalid-signature` (`WebhookSignatureError`), otherwise applies the events and answers with `acknowledgeWebhook()`.
- Commerce: `orders.handleCommercePaymentEvent(event)` from `@stacksjs/commerce` applies `payment.succeeded` / `payment.failed` (reason into `payments.failure_reason`) / `refund.succeeded` (added to `refund_amount`; `refunded` + order REFUNDED only when it covers the payment, else `partiallyRefunded`) to the order, deduplicated in `payment_webhook_events` (the `PaymentWebhookEvent` model) in the same transaction.
- Licensing: the same webhook calls `licensing.handleLicensePaymentEvent(event)`. A checkout whose `reference` is `licensing.licensePurchaseReference({ tier })` is issued a license once when it is paid, on any driver, and a refund of that payment revokes it. See `stacks-licensing`.
- The Payment facade's neutral functions go through this driver; its Stripe-only functions and everything Stripe-level below return Stripe objects.

## Key Paths
- Core package: `storage/framework/core/payments/src/`
- Payment facade: `storage/framework/core/payments/src/payment.ts`
- Stripe driver: `storage/framework/core/payments/src/drivers/stripe.ts`
- Billable modules: `storage/framework/core/payments/src/billable/`
- Configuration: `config/payment.ts`
- SaaS config: `config/saas.ts`
- Default billing functions: `storage/framework/defaults/functions/billing/payments.ts`

## Package Exports
- `Payment` (default) -- facade object with all payment methods
- All individual functions (`charge`, `subscribe`, `checkout`, etc.)
- All billable modules (`manageCharge`, `manageCustomer`, `manageSubscription`, etc.)
- `stripe` -- raw Stripe SDK instance
- `Stripe` -- re-exported Stripe types namespace
- `stacksIdempotencyKey`, `freshIdempotencyKey` -- see Idempotency below

## Idempotency

Stripe calls that **create or attach** a resource are not idempotent by default.
The classic failure: `createStripeCustomer(user)` succeeds at Stripe, the
follow-up `user.update({ stripe_id })` fails, the next request sees no
`stripe_id` and creates a second Stripe customer with no link to the local user.

Pass an idempotency key on every create, attach or update call. Stripe caches
the response under that key for 24 hours, so a retry returns the original object
instead of making a new one.

```typescript
import { stacksIdempotencyKey } from '@stacksjs/payments'

await stripe.customers.create(params, {
  idempotencyKey: stacksIdempotencyKey('customer.create', user.id),
})
```

Keys are built as `stacks:<scope>:<parts...>:v1`, hashed when they would exceed
Stripe's 255-character limit, and deterministic: the same inputs always produce
the same key, which is the whole point.

- **`stacksIdempotencyKey(scope, ...parts)`** is the one to reach for. `scope` is
  a stable operation name and never user input; `parts` scope it within the
  user's lifetime.
- **`freshIdempotencyKey(scope, ...parts)`** appends randomness, so it does *not*
  deduplicate. Use it only when a repeat call is genuinely a new operation (a
  second, deliberate charge of the same amount), never as a way to get past a
  cached response.
- Bump the `v1` suffix in `idempotency.ts` when an operation's parameters change
  in a way that should not collide with a cached response.

## config/payment.ts

```typescript
{
  driver: 'stripe',
  stripe: {
    publishableKey: env.STRIPE_PUBLISHABLE_KEY || '',
    secretKey: env.STRIPE_SECRET_KEY || '',
  },
} satisfies PaymentConfig
```

## config/saas.ts

Plans use `productName`, `description`, `metadata`, and a `pricing` array where each entry has `key` (lookup_key), `price` (in cents), `interval` (optional: 'month' | 'year'), `currency`:

```typescript
{
  plans: [
    {
      productName: 'Stacks Hobby',
      description: 'All the Stacks features.',
      pricing: [
        { key: 'stacks_hobby_early_monthly', price: 1900, interval: 'month', currency: 'usd' },
        { key: 'stacks_hobby_yearly', price: 37900, interval: 'year', currency: 'usd' },
      ],
      metadata: { createdBy: 'admin', version: '1.0.0' },
    },
    // ... more plans
  ],
  webhook: { endpoint: 'your-webhook-endpoint', secret: 'your-webhook-secret' },
  currencies: ['usd'],
  coupons: [
    {
      id: 'six_months_free',         // the Stripe coupon id; how a re-run finds it
      name: '6 months free',
      percentOff: 100,               // or amountOff (minor units) + currency
      duration: 'repeating',         // 'once' | 'repeating' | 'forever'
      durationInMonths: 6,
      appliesTo: ['Stacks Hobby'],   // plan productNames; omit for every product
      codes: ['SIXFREE'],            // what customers type: Stripe promotion codes
    },
  ],
  products: [
    { name: 'Stacks Hobby', description: '...', images: ['image-url'] },
  ],
} satisfies SaasConfig
```

Coupons are immutable in Stripe. One that exists with a different discount is
reported as a conflict and left alone (deleting it would void codes already
handed out), and `stripe:setup` exits non-zero so CI notices. Change a
discount by giving it a new `id`. Stripe restricts a coupon by product, not
price, so a plan that must not get a discount needs a product of its own - or
apply the promotion code yourself at checkout (`discounts: [{ promotion_code }]`)
for the plans it is meant for.

## Database Tables Used
- `subscriptions` -- columns: `user_id`, `type`, `unit_price`, `provider_id`, `provider_status`, `provider_price_id`, `quantity`, `trial_ends_at`, `ends_at`, `provider_type`, `last_used_at`
- `payment_methods` -- columns: `id`, `type`, `last_four`, `brand`, `exp_year`, `exp_month`, `user_id`, `provider_id`, `is_default`
- `payment_products` -- columns: `id`, `name`, `unit_price`
- `payment_transactions` -- columns: `id`, `name`, `description`, `amount`, `brand`, `type`, `provider_id`, `user_id`
- `payment_webhook_events` -- columns: `provider`, `event_id` (unique together), `processed_at`; commerce's webhook dedup (provider = driver name) and the handler registry's (provider `stripe:handlers`)

## User Model Requirements
The `UserModel` must have:
- `id`, `name`, `email`, `stripe_id` fields
- `update(data)` method -- for persisting `stripe_id`
- `activeSubscription()` method -- for subscription updates (bound by the `billable` trait)

There is no `user.hasStripeId()` instance method. Use
`manageCustomer.hasStripeId(user)`, which reads `stripe_id`.

The framework default `storage/framework/defaults/app/Models/User.ts` sets
`billable: false` intentionally because not every application uses payments.
Run `buddy publish:model User`, keep the override at `app/Models/User.ts`, and
enable its `billable` trait before calling instance helpers such as
`activeSubscription()`, `paymentMethods()`, or `createSetupIntent()`. A payment
Action must report the missing trait clearly instead of calling an undefined
method. `isBillable(user)` from `@stacksjs/orm` is that check, and narrows the
user to `BillableMethods` (the instance surface, derived from
`createBillableMethods`) so no cast is needed:

```ts
import { isBillable } from '@stacksjs/orm'
import { BILLING_NOT_ENABLED } from '@stacksjs/payments'

const user = await request.user()
if (!user)
  return response.unauthorized('Authentication required')
if (!isBillable(user))
  return response.error(BILLING_NOT_ENABLED, 503)

const customer = await user.retrieveStripeUser()
```

The instance methods are exactly the keys of `createBillableMethods` in
`core/orm/src/traits/billable.ts`. Anything else is not a function at runtime.

- Provider-neutral, through the configured driver: `paymentCustomer()`,
  `charge(money, paymentMethodId, options)`, `createPayment(money, options)`,
  `checkout({ mode, lines, successUrl, cancelUrl })`, `paymentMethods()`,
  `removePaymentMethod(providerId)`, `newSubscription(type, price)`,
  `cancelSubscription(providerId, { atPeriodEnd })` (refuses a subscription the
  record does not own), `activeSubscription()`. Money is `{ amount, currency }`
  in minor units; results are the driver's shapes, with `raw` holding the
  provider's object (strip it before sending to a browser).
- Stripe only, throwing `PaymentUnsupportedError` under another driver:
  `createStripeUser`, `updateStripeUser`, `deleteStripeUser`,
  `createOrGetStripeUser`, `retrieveStripeUser`, `syncStripeCustomerDetails`,
  `setDefaultPaymentMethod(id)` (a number is the local row, a string Stripe's
  `pm_...` id), `addPaymentMethod`, `updateSubscription`, `createSetupIntent`,
  `subscriptionHistory`, and the Connect methods.
- Local only: `defaultPaymentMethod()`, `storeTransaction(productId, options)`,
  `transactionHistory()`.

## Metered Billing, Spend Caps & Upcoming Invoice Previews

Pure, provider-neutral helpers exported from `@stacksjs/payments` (and `@stacksjs/payments/metered-billing`):

- `currentBillingPeriod(now?)` / `isBillingPeriodExpired(periodEnd, now?)` — UTC calendar month billing windows and rollover checks.
- `calculateOverage(usedUnits, pricing)` — integer block overage pricing (`includedUnits`, `blockSize`, `unitCentsPerBlock`, `allowOverage`).
- `evaluateUsageAdmission(input)` — pure, non-mutating check against free-tier hard stops and monthly `spendCapCents` so rejected calls never inflate persisted usage counters.
- `normalizeSpendCapCents(value)` — validates `null` or a non-negative safe integer.
- `calculatePeriodHours(createdAt, period, options?)` — clamps active hourly resource charges strictly to `[periodStart, min(now, periodEnd)]`.
- `buildUpcomingInvoicePreview(input)` — composes plan base fee, metered overage blocks, period-clamped hourly resources, and spend-cap utilization (`capReached`, `capPercent`).

## Disclosed References

Load these reference files only when the task touches their scope:

- [Payment Facade Method Reference](references/payment-facade.md) - Complete Payment facade API for customers, charges, subscriptions, checkout, Connect, catalog, and webhooks (Payment Facade).

## Gotchas
- A provider name in config is not a claim that every operation or live
  environment is supported. Check the selected driver implementation and
  retained provider tests, and test sandbox completion/webhook behavior for
  the configured account. Unsupported operations must remain explicit errors.
- Payment records, provider state and entitlement state are distinct. Use
  `subscriptionGrantsAccess` and `subscriptionPeriod` rather than inferring
  access from a catalog price id alone. A webhook signature is verified against
  its original raw payload before applying domain events.
- Stripe API keys MUST be in `.env` as `STRIPE_SECRET_KEY` and `STRIPE_PUBLISHABLE_KEY` -- never hardcode them in config files
- The Stripe client is created lazily, on first use: importing `@stacksjs/payments` without `STRIPE_SECRET_KEY` (or without the opt-in `stripe` package) is fine, and the first Stripe call throws naming what is missing
- All amounts are in the currency's minor unit, and which minor unit depends on the API. A provider-neutral `Money` (the driver, the billable trait's `createPayment()`/`charge()`/`refund()`, webhook `PaymentEvent.amount`) is in ISO 4217 minor units, as commerce stores them: whole krónur for ISK, hundredths for MGA. The Stripe driver converts to Stripe's units, which differ for ISK, UGX (two decimals) and MGA (none), with `toStripeAmount()` and `fromStripeAmount()`, and refuses a fraction of an ariary. The Stripe-shaped APIs (`manageCharge`, Connect, direct debit, product setup) and `formatAmount()` take Stripe's units: cents for USD, whole yen for JPY, hundredths for ISK and UGX. `toCents()` and `toDollars()` are for two-decimal currencies; `minorUnitExponent(currency)` says how many decimals a Stripe amount has
- `Payment.charge()` (Stripe driver) creates AND confirms the PaymentIntent in one step
- `subscribe()` resolves the price via `lookup_key`, not a direct Stripe price ID
- `Payment.removePaymentMethod()` and the billable instance method `removePaymentMethod()` both take the provider's id (string); `managePaymentMethod.deletePaymentMethod()` takes the local row id (number)
- `setDefaultPaymentMethod` has two variants: one takes a Stripe PM ID string (`setUserDefaultPayment`), the other takes a database ID number
- `getOrCreateCustomer()` handles deleted Stripe customers by recreating them
- Subscription status checks query the local database, not Stripe directly
- `list()` on products defaults to `active: true` only
- Webhook handlers are stored in an in-memory Map -- register them on application startup
- `processWebhook()` verifies with `stripe.webhooks.constructEventAsync()` (async on every runtime) and dedupes by event id; see Webhooks

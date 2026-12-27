# Payment Drivers, SaaS Plans/Coupons, Billable Trait, and Metered Billing Reference

## Contents
- [Provider-neutral drivers (`stripe`, `paddle`, `lemonsqueezy`, `adyen`)](#provider-neutral-drivers-stripe-paddle-lemonsqueezy-adyen)
- [Webhooks, commerce, and licensing integration](#webhooks-commerce-and-licensing-integration)
- [Idempotency keys (`stacksIdempotencyKey`)](#idempotency-keys-stacksidempotencykey)
- [Configuration (`config/payment.ts` and `config/saas.ts`)](#configuration-configpaymentts-and-configsaasts)
- [Database tables and `User` `billable` trait](#database-tables-and-user-billable-trait)
- [Metered billing, spend caps, and invoice previews](#metered-billing-spend-caps-and-invoice-previews)

## Provider-neutral drivers (`stripe`, `paddle`, `lemonsqueezy`, `adyen`)

`paymentDriver()` (`Payment.driver()`) resolves `config.payment.driver` (`'stripe'` default, `'adyen'`, `'paddle'`, `'lemonsqueezy'`, or custom via `registerPaymentDriver(name, factory)`). Source: `storage/framework/core/payments/src/driver/`.

Common surface: `customer`, `charge(payer, money, paymentMethodId)`, `createPayment` (`clientConfirmation` = Stripe client secret, Adyen session, or Paddle transaction), `refund`, `checkout(payer, { mode, lines, successUrl, ... })`, `paymentMethods`, `removePaymentMethod`, `subscribe`, `cancelSubscription`, `subscriptions`, `verifyWebhook({ payload, headers }) -> PaymentEvent[]`, `acknowledgeWebhook()`.
- `isPaymentDriverConfigured(name?)` says whether a provider has its credentials. `capabilities.has('idempotentRefunds')` (Stripe, Adyen) says a refund may be repeated under its `idempotencyKey`; Paddle and Lemon Squeezy would refund twice.
- Money is `{ amount, currency }` in ISO 4217 minor units (`assertMoney` rejects floats).
- `checkout` propagates `reference` and `metadata` onto created payment/subscription/setup intents (`payment_intent_data`, `subscription_data`, `setup_intent_data` on Stripe). `allowPromotionCodes` and `automaticTax` are Stripe-only (Adyen refuses them). Unsupported calls throw `PaymentUnsupportedError`.
- **Stripe:** delegates to existing billable modules (idempotency keys and `stripe_id` unchanged). Neutral facade methods go through the driver; Stripe-only methods return raw Stripe objects.
- **Paddle (`driver: 'paddle'`, Billing API v1, MoR):** customers matched/created by email; payments finish in Paddle.js (`clientConfirmation: { provider: 'paddle', transactionId, successUrl? }`); `charge`, `subscribe`, setup checkout, promo codes, trials, and separate cancel URL are unsupported (subscriptions start at `checkout` in `subscription` mode with catalog prices). Refunds are adjustments (`pending`, settled by `adjustment.updated`, keyed by adjustment id). Webhooks verify `Paddle-Signature` (`<ts>:<raw body>` HMAC-SHA256 hex, 5s tolerance). Mounted default link page: `GET /payments/checkout` reading `stacks_success_url`. Env: `PADDLE_API_KEY`, `PADDLE_ENVIRONMENT`, `PADDLE_CLIENT_TOKEN`, `PADDLE_WEBHOOK_SECRET`, `PADDLE_TAX_CATEGORY`.
- **Lemon Squeezy (`driver: 'lemonsqueezy'`, API v1, MoR):** customers matched/created by email; `checkout` sells one variant (`price` line = variant id, or custom price via `LEMONSQUEEZY_VARIANT_ID`). `charge`, `createPayment`, `subscribe`, and payment methods are unsupported; `cancelSubscription` requires `{ atPeriodEnd: true }`; refunds are immediate. Webhooks verify `X-Signature` (HMAC-SHA256 hex of raw body; event id = body digest; `order_refunded` carries cumulative `refundedTotal`, diffed by commerce). Env: `LEMONSQUEEZY_API_KEY`, `LEMONSQUEEZY_STORE_ID`, `LEMONSQUEEZY_WEBHOOK_SECRET`, `LEMONSQUEEZY_VARIANT_ID`, `LEMONSQUEEZY_TEST_MODE`.
- **Adyen:** Checkout API v72 (`X-API-Key`), shopper ref `user-<id>` (no PII), full refunds hit `/reversals`, no catalog/subscriptions/invoices/coupons/portal; webhooks verify per item via HMAC-SHA256 over 8 colon-joined fields under hex key and acknowledge `202` (id = `eventCode:pspReference:success`).

## Webhooks, commerce, and licensing integration

- `PaymentEvent` carries `{ provider, id, reference, amount, reason }`: `(provider, id)` is the retry dedup key; `amount` for a refund is the single-refund delta (Stripe's cumulative `amount_refunded` is diffed via `previous_attributes`).
- Default route bundle `payments` (mounted with `commerce` feature) serves `POST /webhooks/payments` via `orders.receivePaymentWebhook(request)`: 401 `missing-config` (`WebhookNotConfiguredError`), 400 `invalid-signature` (`WebhookSignatureError`), else applies events and returns `acknowledgeWebhook()`.
- Commerce (`orders.handleCommercePaymentEvent(event)` from `@stacksjs/commerce`) applies `payment.succeeded`, `payment.failed` (`payments.failure_reason`), and `refund.succeeded` (`refund_amount`, `refunded` + order `REFUNDED` when full, else `partiallyRefunded`), deduplicated in `payment_webhook_events` (`PaymentWebhookEvent` model) in the same transaction.
- Licensing (`licensing.handleLicensePaymentEvent(event)`) issues a license once for checkouts with `reference: licensing.licensePurchaseReference({ tier })` on any driver and revokes on refund (see `stacks-licensing`).

## Idempotency keys (`stacksIdempotencyKey`)

Always pass an idempotency key on Stripe create/attach/update calls (cached 24h by Stripe) so retries never create duplicate customers/charges:

```typescript
import { freshIdempotencyKey, stacksIdempotencyKey } from '@stacksjs/payments'

await stripe.customers.create(params, {
  idempotencyKey: stacksIdempotencyKey('customer.create', user.id),
})
```

- `stacksIdempotencyKey(scope, ...parts)`: deterministic `stacks:<scope>:<parts...>:v1` (hashed if >255 chars). Never pass user input as `scope`; bump `v1` in `idempotency.ts` when parameters change incompatibly.
- `freshIdempotencyKey(scope, ...parts)`: adds randomness (no dedup) - use only for intentionally distinct repeat operations, never to bypass a cached error.

## Configuration (`config/payment.ts` and `config/saas.ts`)

```typescript
// config/payment.ts
{
  driver: 'stripe',
  stripe: { publishableKey: env.STRIPE_PUBLISHABLE_KEY || '', secretKey: env.STRIPE_SECRET_KEY || '' },
} satisfies PaymentConfig

// config/saas.ts
{
  plans: [{
    productName: 'Stacks Hobby',
    description: 'All the Stacks features.',
    pricing: [
      { key: 'stacks_hobby_early_monthly', price: 1900, interval: 'month', currency: 'usd' },
      { key: 'stacks_hobby_yearly', price: 37900, interval: 'year', currency: 'usd' },
    ],
    metadata: { createdBy: 'admin', version: '1.0.0' },
  }],
  webhook: { endpoint: 'your-webhook-endpoint', secret: 'your-webhook-secret' },
  currencies: ['usd'],
  coupons: [{
    id: 'six_months_free',          // immutable in Stripe; change discount by using a new id
    name: '6 months free',
    percentOff: 100,                // or amountOff (minor units) + currency
    duration: 'repeating',          // 'once' | 'repeating' | 'forever'
    durationInMonths: 6,
    appliesTo: ['Stacks Hobby'],    // Stripe restricts coupons by product, not price
    codes: ['SIXFREE'],
  }],
  products: [{ name: 'Stacks Hobby', description: '...', images: ['image-url'] }],
} satisfies SaasConfig
```

Invoice lines print the product's name. A `pricing` entry's own `productName` puts that price on a separate product (shared by plans that use the same name), so usage lines do not read like the plan.

Stripe coupons are immutable: `stripe:setup` exits non-zero on discount conflict rather than deleting live codes. To restrict a coupon away from one plan, give that plan its own product or apply `discounts: [{ promotion_code }]` at checkout.

## Database tables and `User` `billable` trait

- Tables: `subscriptions` (`user_id`, `type`, `unit_price`, `provider_id`, `provider_status`, `provider_price_id`, `quantity`, `trial_ends_at`, `ends_at`, `provider_type`, `last_used_at`), `payment_methods` (`id`, `type`, `last_four`, `brand`, `exp_year`, `exp_month`, `user_id`, `provider_id`, `is_default`), `payment_products` (`id`, `name`, `unit_price`), `payment_transactions` (`id`, `name`, `description`, `amount`, `brand`, `type`, `provider_id`, `user_id`), `payment_webhook_events` (`provider`, `event_id`, `processed_at`; dedup for commerce driver and `stripe:handlers`).
- `User` defaults to `billable: false` in `storage/framework/defaults/app/Models/User.ts`. Run `buddy publish:model User` and enable `billable` on `app/Models/User.ts` (needs `id`, `name`, `email`, `stripe_id`, `update(data)`, `activeSubscription()`). There is no `user.hasStripeId()`; use `manageCustomer.hasStripeId(user)`.
- Exact instance methods (`createBillableMethods` in `core/orm/src/traits/billable.ts`, narrowed by `isBillable(user)` -> `BillableMethods`):
  - **Provider-neutral:** `paymentCustomer()`, `charge(money, paymentMethodId, options)`, `createPayment(money, options)`, `checkout({ mode, lines, successUrl, cancelUrl })`, `paymentMethods()`, `removePaymentMethod(providerId)`, `newSubscription(type, price)`, `cancelSubscription(providerId, { atPeriodEnd })` (verifies ownership), `activeSubscription()`. Strip `.raw` before returning to browsers.
  - **Stripe-only (throws `PaymentUnsupportedError` on other drivers):** `createStripeUser`, `updateStripeUser`, `deleteStripeUser`, `createOrGetStripeUser`, `retrieveStripeUser`, `syncStripeCustomerDetails`, `setDefaultPaymentMethod(id)` (number = local row, string = `pm_...`), `addPaymentMethod`, `updateSubscription`, `createSetupIntent`, `subscriptionHistory`, Connect methods.
  - **Local-only:** `defaultPaymentMethod()`, `storeTransaction(productId, options)` (reads the PaymentIntent or charge from Stripe and refuses one that is refunded, uncaptured, or not `payment_products.unit_price`), `transactionHistory()`.

## Metered billing, spend caps, and invoice previews

Pure provider-neutral helpers from `@stacksjs/payments` and `@stacksjs/payments/metered-billing`:
- `currentBillingPeriod(now?)` / `isBillingPeriodExpired(periodEnd, now?)` - UTC calendar-month windows and rollover checks.
- `calculateOverage(usedUnits, pricing)` - integer block overage (`includedUnits`, `blockSize`, `unitCentsPerBlock`, `allowOverage`).
- `evaluateUsageAdmission(input)` - non-mutating check against free-tier hard stops and monthly `spendCapCents` so rejected calls never inflate usage counters.
- `normalizeSpendCapCents(value)` - validates `null` or non-negative safe integer.
- `calculatePeriodHours(createdAt, period, options?)` - clamps hourly charges strictly to `[periodStart, min(now, periodEnd)]`.
- `buildUpcomingInvoicePreview(input)` - composes plan base fee, metered overage blocks, hourly resources, and spend-cap utilization (`capReached`, `capPercent`).

---
title: Payments Package
description: "@stacksjs/payments provides Stripe customers, payment intents, checkout sessions, subscriptions, payment methods, invoices, products, prices, coupons, transactions, and signed webhooks."
---
# Payments

`@stacksjs/payments` provides Stripe customers, payment intents, checkout sessions, subscriptions, payment methods, invoices, products, prices, coupons, transactions, and signed webhooks.

## Payment drivers

`paymentDriver()` returns the provider `config.payment.driver` names, `stripe` unless it says otherwise. Every driver speaks the same terms: money as `{ amount, currency }` in minor units, payment statuses of our own (`succeeded`, `processing`, `requires_action`, `requires_payment_method`, `failed`, `canceled`), and webhook events of our own (`payment.succeeded`, `refund.succeeded`, `checkout.completed`, ...).

```ts
import { paymentDriver } from '@stacksjs/payments'

const payments = paymentDriver()

const result = await payments.charge(user, { amount: 2999, currency: 'eur' }, storedCardId, {
  reference: `order-${order.id}`,
  idempotencyKey: `order-${order.id}`,
})
if (result.status === 'requires_action')
  return { redirect: result.redirectUrl }

const session = await payments.checkout(user, {
  mode: 'payment',
  currency: 'eur',
  lines: [{ name: 'Annual pass', unitAmount: 9900, quantity: 1 }],
  successUrl: 'https://example.com/billing/done',
})
```

Webhooks are verified and translated in one call; reply with the driver's own acknowledgement:

```ts
const events = await payments.verifyWebhook({ payload: await request.text(), headers: request.headers })
for (const event of events) {
  if (event.type === 'payment.succeeded')
    await markPaid(event.merchantReference, event.amount)
}
return payments.acknowledgeWebhook()
```

| Operation | Stripe | Adyen | Paddle | Lemon Squeezy |
| --- | --- | --- | --- | --- |
| `customer` | Stripe customer, created on first use | Shopper reference (`user-<id>`); Adyen has no customer object | Paddle customer, found or created by email | Store customer, found or created by email |
| `charge` (stored method) | Yes | Yes, as an unscheduled card-on-file payment | No: every Paddle payment goes through its checkout | No: every payment goes through the hosted checkout |
| `createPayment` (browser completes) | Client secret for Stripe.js | Session for Drop-in; needs `returnUrl` | Transaction for Paddle.js | No |
| `refund` | Yes | Partial by amount, full as a reversal; the outcome arrives by webhook | A refund request Paddle reviews; `pending` until the webhook | Issued at once, whole or partial, against the order |
| `checkout` (hosted page) | Yes, catalog prices or lines priced here | Lines priced here only, one return URL, no `subscription` mode | Your payment-link page; one return URL; `subscription` mode with catalog prices | Hosted page selling one variant; a line priced here sells as the custom-price variant |
| `paymentMethods`, `removePaymentMethod` | Yes, default marked | Yes, by shopper reference | Yes; Paddle keeps no default | No: the card lives on the subscription |
| `subscribe` | Yes | No: charge a stored card on your own schedule | No: a subscription starts at checkout | No: a subscription starts at checkout |
| `cancelSubscription`, `subscriptions` | Yes | No | Yes | Yes, at period end only; listed by email |
| `verifyWebhook` | `Stripe-Signature` | HMAC per notification item | `Paddle-Signature` | `X-Signature` |

An operation a driver cannot do throws `PaymentUnsupportedError`, naming the driver and the operation; a provider's rejection throws `PaymentProviderError` with its status and code. `driver.capabilities` lists what a driver supports. `idempotentRefunds` means a refund repeated under the same `idempotencyKey` is made once: Stripe and Adyen have it, Paddle and Lemon Squeezy take no key.

`isPaymentDriverConfigured(name?)` says whether a provider, or the configured one, has the credentials it needs.

### Adyen

Set `driver: 'adyen'` in `config/payment.ts` and `ADYEN_API_KEY`, `ADYEN_MERCHANT_ACCOUNT` and `ADYEN_HMAC_KEY` (the hex key of your standard webhook). `ADYEN_ENVIRONMENT=live` also needs `ADYEN_LIVE_URL_PREFIX`, your account's endpoint prefix from the Customer Area. The driver uses Checkout API v72.

### Paddle

Paddle Billing is a merchant of record: it is the seller, charges and remits the tax, and reviews refunds. The driver says so rather than hiding it.

- **Setup:** set `driver: 'paddle'` in `config/payment.ts`, plus `PADDLE_API_KEY`, `PADDLE_CLIENT_TOKEN` (a client-side token, for Paddle.js) and `PADDLE_WEBHOOK_SECRET` (your notification destination's secret key). `PADDLE_ENVIRONMENT` is `sandbox` unless set to `live`, and the API key must belong to that environment.
- **Checkout:** Paddle has no hosted checkout page. A transaction's payment link is your own page, which loads Paddle.js. Stacks serves that page at `GET /payments/checkout`; set it as the default payment link in Paddle (Checkout > Checkout settings). `checkout()` stores its `successUrl` on the transaction, and the page hands it to Paddle.js. The page needs no inline script, so an app Content-Security-Policy that allows `self` and `https://cdn.paddle.com` keeps working.
- **Payments:** every payment is a transaction the payer completes in Paddle.js. `createPayment` returns `{ provider: 'paddle', transactionId, successUrl? }` for `Paddle.Checkout.open()`. Amounts priced in a request are tax-inclusive, so the payer pays exactly that. Lines priced here use `PADDLE_TAX_CATEGORY` (default `standard`), which must be enabled on your Paddle account.
- **Subscriptions:** they start at checkout, in `subscription` mode with catalog prices that carry a billing cycle. A trial belongs to the Paddle price, not the checkout.
- **Refunds:** each refund is a request Paddle reviews. It returns `pending`, and an `adjustment.updated` webhook settles it as `refund.succeeded` or `refund.failed`. A partial amount is taken from the transaction's line items in order, tax included.
- **Webhooks:** Paddle wants a 200 within five seconds, and signatures older than five seconds are refused, as Paddle's SDKs do.
- **Verification:** the driver is checked against Paddle's API reference and its webhook signatures against Paddle's official Node SDK. It has not yet run against a live Paddle account.

### Lemon Squeezy

Lemon Squeezy is a merchant of record with a hosted checkout, and its API is narrower than a processor's.

- **Setup:** set `driver: 'lemonsqueezy'` in `config/payment.ts`, plus `LEMONSQUEEZY_API_KEY`, `LEMONSQUEEZY_STORE_ID` and `LEMONSQUEEZY_WEBHOOK_SECRET` (the signing secret of your store's webhook). `LEMONSQUEEZY_TEST_MODE=true` creates checkouts in test mode.
- **Checkout:** a checkout sells one variant, so `checkout()` takes exactly one line. A line naming `price` is a variant id, and `quantity` above 1 is sent as that variant's quantity. A line priced here (`name` and `unitAmount`) is sold as the variant in `LEMONSQUEEZY_VARIANT_ID` at a custom price of `unitAmount x quantity`, in the store's currency; a checkout in another currency is refused. `successUrl` is the redirect after paying, and `allowPromotionCodes` shows the discount field. There is no cancel page and no per-checkout trial: a trial is set on the subscription variant.
- **No server-side payments:** `charge`, `createPayment`, `subscribe` and the payment-method calls are unsupported. Everything starts at the hosted checkout.
- **Refunds:** issued at once against the order, whole or by amount. A full refund comes back with `amount: null`, since Lemon Squeezy does not restate it.
- **Subscriptions:** listed by the payer's email in your store. Cancelling always runs to the end of the period paid for, so `cancelSubscription` needs `{ atPeriodEnd: true }`. Until then a cancelled subscription reports `active` with `cancelAtPeriodEnd: true`; it is `canceled` once it expires.
- **Webhooks:** `X-Signature` is HMAC-SHA256 hex of the raw body under the signing secret. A delivery carries no event id, so a digest of its bytes is the id, which a retry repeats. `order_refunded` states the order's refunded total rather than the one refund, so it arrives as `refundedTotal` and commerce records the difference from what it already has.
- **Verification:** checked against Lemon Squeezy's API reference. It has not yet run against a live store.

The Payment facade's Stripe-only functions (below), the raw `stripe` client and the `manage*` modules remain Stripe's API.

### Billable models

A model with `traits: { billable: true }` gets the driver's operations as instance methods, so they follow `config.payment.driver` too:

```ts
const customer = await user.paymentCustomer()
const result = await user.charge({ amount: 2999, currency: 'eur' }, storedCardId, { reference: `order-${order.id}` })
const session = await user.checkout({
  mode: 'subscription',
  lines: [{ price: 'price_pro_monthly', quantity: 1 }],
  successUrl: 'https://example.com/billing/done',
  cancelUrl: 'https://example.com/billing',
})
const subscription = await user.newSubscription('default', 'pro_monthly')
await user.cancelSubscription(subscription.id, { atPeriodEnd: true })
```

A subscription checkout can start with a trial: `trialDays: 14`. A checkout's `reference` and `metadata` are copied onto the payment or subscription it creates, so the webhooks about those can be attributed; a session's own metadata never reaches them on Stripe. `allowPromotionCodes` and `automaticTax` are Stripe only, and Adyen refuses them.

`paymentCustomer`, `charge`, `createPayment`, `checkout`, `paymentMethods`, `removePaymentMethod`, `newSubscription`, `cancelSubscription` and `activeSubscription` return the driver's own shapes (`CheckoutSession`, `SubscriptionSummary`, ...). `cancelSubscription` refuses a subscription the record does not own. The Stripe-only methods (`createStripeUser` and the other `*StripeUser` methods, `setDefaultPaymentMethod`, `addPaymentMethod`, `updateSubscription`, `createSetupIntent`, `subscriptionHistory` and the Connect methods) throw `PaymentUnsupportedError` when another driver is configured.

### Orders from payment webhooks

With commerce on, the framework mounts this for you at `POST /webhooks/payments` (the `payments` route bundle): point Stripe's endpoint there with `STRIPE_WEBHOOK_SECRET` set, Adyen's standard webhook with `ADYEN_HMAC_KEY`, a Paddle notification destination with `PADDLE_WEBHOOK_SECRET`, or a Lemon Squeezy store webhook with `LEMONSQUEEZY_WEBHOOK_SECRET`. Until the secret is set it answers 401 and applies nothing; a signature that does not verify gets 400. To mount it yourself, `orders.receivePaymentWebhook(request)` is the whole handler. Underneath, `orders.handleCommercePaymentEvent` applies one verified event to the order it concerns, from any driver. A payment's `reference` is what the order's `payments.transaction_id` holds.

```ts
import { orders } from '@stacksjs/commerce'
import { paymentDriver } from '@stacksjs/payments'

route.post('/webhooks/payments', async (request) => {
  const payments = paymentDriver()
  const events = await payments.verifyWebhook({ payload: await request.text(), headers: request.headers })
  for (const event of events)
    await orders.handleCommercePaymentEvent(event)
  return payments.acknowledgeWebhook()
})
```

- `payment.succeeded` marks the payment succeeded and moves a pending order to PROCESSING.
- `payment.failed` marks the payment failed, records the provider's reason in `failure_reason` and cancels a pending order, putting its stock back. If a later attempt on the same payment succeeds, the order is reopened and its stock taken again. When that stock is gone by then, the order stays cancelled with the payment recorded and `order:payment_needs_refund` is emitted.
- `refund.succeeded` settles the refund `orders.refundOrder()` recorded, or records one made in the provider's dashboard. Each refund is counted once. When everything paid on the order is refunded the order is REFUNDED; a partial refund leaves the payment `partiallyRefunded`.
- `refund.failed` takes the amount off `refund_amount` again, returns the order to the status it had, and emits `order:refund_failed`.

An event can arrive before checkout has stored its payment. It is kept in `unmatched_payment_events` and applied as soon as the payment is stored. `orders.applyAllUnmatchedPaymentEvents()` applies any left over, for an app that inserts payments itself.

A refund event's `amount` is that one refund, never a running total. Each `(provider, id)` is recorded in `payment_webhook_events` in the same transaction as the update, so a provider's retry does nothing.

## Plans, limits and features

Each plan in `config/saas.ts` can carry what it allows: `limits` (meter name to allowance per period, `null` for unlimited), `features`, `trialDays`, and `overage` for meters billed past their limit. The plan marked `free: true` is what an account without a subscription is on, and `buddy stripe:setup` skips it. A plan's `taxCode` (a Stripe product tax code such as `txcd_10103001`, software as a service for business use) is set on its product, so Stripe Tax applies the right rate; `buddy stripe:setup` creates the product with it and updates an existing product whose code differs.

```ts
plans: [
  { key: 'free', free: true, productName: 'Free', description: '', pricing: [], limits: { requests: 1_000, seats: 1 } },
  { key: 'pro', productName: 'Pro', description: '', pricing: [{ key: 'pro_monthly', price: 2900, interval: 'month', currency: 'usd' }], limits: { requests: 100_000, seats: null }, features: ['webhooks'] },
]
```

Ask what an account may do:

```ts
import { can, entitlements, limitFor } from '@stacksjs/payments'

const { planKey, limits, features, status, periodEnd } = await entitlements({ type: 'team', id: team.id })
await limitFor({ type: 'team', id: team.id }, 'requests') // 100000, null for unlimited, 0 for a meter no plan grants
await can(user, 'webhooks')
```

The account is a user, or whatever a subscription names as its owner: `manageSubscription.create(user, type, lookupKey, params, { owner: { type: 'team', id } })` bills `user` and entitles the team. Subscriptions stored before owners existed keep entitling their user. Results are cached per owner for a minute; every subscription write in the package and every `customer.subscription.*` webhook clears the cache, and `invalidateEntitlements(owner)` does it by hand.

A renewal that fails puts a Stripe subscription in `past_due` while Stripe retries the charge. By default that entitles nothing, so the account falls to the free plan at the first failed payment. Set `pastDueEntitles: true` in `config/saas.ts` to keep the plan through the retries; `entitlements()` then reports `status: 'past_due'` so the app can ask for a new card, and the grace ends when Stripe moves the subscription to `canceled` or `unpaid`. `isValid` follows the same setting.

Gate routes with the `feature:<name>` middleware. It checks the API key's owner when the `api` middleware verified a key, else the signed-in user, or their current team with `billing: { owner: 'team' }` in `config/saas.ts`:

```ts
route.post('/v1/webhooks', 'Actions/CreateWebhookAction').middleware(['api', 'feature:webhooks'])
```

Plans are validated the first time they are read: duplicate plan or price keys, more than one free plan, a limit that is not a whole number, or overage on a meter the plan does not limit fails with a `SaasConfigError` naming the plan. Existing apps can add `key`s to their plans (a plan without one is keyed by its product name in snake case) and then limits and features, without touching their prices.

## Subscribing teams and changing plans

`planCheckout(payer, pricingKey, options)` starts a hosted Checkout for a `config/saas.ts` plan: its licensed price (the pricing key the customer picked) plus the plan's metered prices of the same interval, so usage reported to the plan's meters is billed at that plan's rates. `owner: { type: 'team', id }` makes the subscription entitle the team rather than the paying user; `automaticTax` and `taxIdCollection` turn on Stripe Tax and VAT id entry (the customer's address and name are kept on the customer).

```ts
import { planCheckout } from '@stacksjs/payments'

const session = await planCheckout(user, 'pro_monthly', {
  owner: { type: 'team', id: team.id },
  successUrl: `${appUrl}/billing?checkout=done`,
  cancelUrl: `${appUrl}/billing`,
  automaticTax: true,
  taxIdCollection: true,
  idempotencyKey: request.headers.get('Idempotency-Key') ?? undefined,
})
```

`changePlan(providerId, pricingKey, { at })` moves a subscription to another plan. `at: 'now'` (the default) swaps every price at once with prorations, keeping the subscription items of the licensed price and of each meter, and writes the row. `at: 'period_end'` schedules the swap for the end of the current period through a Stripe subscription schedule, so a downgrading customer keeps what they paid for. `previewPlanChange(providerId, pricingKey, { at })` shows what the same change would come to before it is made, from Stripe's preview of the next invoice: the prorations it adds (`prorated`), that invoice's `total` and `amountDue`, when it is drawn (`invoiceAt`) and its lines, writing nothing. `pendingPlanChange(providerId)` reports a scheduled change and `cancelPendingPlanChange(providerId)` takes it back. `manageSubscription.cancelAtPeriodEnd` and `resume` stop and restart renewal, and `manageBillingPortal.createSession(customerId)` opens the customer portal.

`listInvoices(customerId, { limit, startingAfter })` lists a customer's finalized invoices, newest first, as summaries: number, status, period, subtotal, tax, total, amounts due and paid, and the hosted page and PDF links. `config/saas.ts` `portal.customerUpdate` (`['email', 'address', 'tax_id']`) lets customers keep the billing address and tax id a tax invoice needs up to date in the portal.

### Keeping subscriptions in step

Every subscription, checkout and invoice webhook writes the subscription's current state to its row in `subscriptions` (`syncStripeSubscription`), creating the row for a checkout. The state is read from Stripe, not from the event, so late or reordered deliveries never move a row backwards. The row's `user_id` is the user whose `stripe_id` is the customer, `owner_type`/`owner_id` come from the subscription's metadata (set by `owner`), and `plan` is the lookup key of its licensed price. Entitlements of the owner and the payer are invalidated.

The framework's `POST /webhooks/payments` route runs this for Stripe, along with the handlers registered with `onSubscription`, `onInvoice`, `onCheckout` and `onWebhookEvent`; a failing handler answers 500 so Stripe retries. Subscribe the endpoint to `customer.subscription.*`, `checkout.session.completed`, `invoice.paid` and `invoice.payment_failed`. `onSubscriptionSynced(handler)` runs after each sync that created or changed a row (with the previous status and plan), for emails or app events. Schedule `reconcileStripeSubscriptions()` daily: it re-reads every live row from Stripe and adopts subscriptions created in the last three days that have no row, repairing whatever a missed delivery left stale. Set `config.saas.syncSubscriptions: false` if the app writes subscription rows itself.

## Usage-based billing

On the Stripe driver, a price can bill what was used: give a `pricing` entry a `meter` (the billing meter's event name), per unit or in graduated `tiers`, and `buddy stripe:setup` creates the meter and the metered price.

```ts
{
  key: 'pro',
  productName: 'Pro',
  pricing: [
    { key: 'pro_monthly', price: 2900, interval: 'month', currency: 'usd' },
    { key: 'pro_requests', price: 0, interval: 'month', currency: 'usd', meter: 'api_requests',
      tiers: [{ upTo: 100_000, unitAmount: 0 }, { upTo: null, unitAmount: 1 }] },
  ],
  limits: { requests: 100_000 },
  overage: { requests: { meter: 'api_requests', priceKey: 'pro_requests' } },
}
```

Stripe prints the product's name on each invoice line, so both lines above read "Pro". Give the metered entry a `productName` (`productName: 'API requests'`) to put it on a product of its own. Plans that use the same name share that product. An existing price moves the next time you run `buddy stripe:setup`; subscriptions already on the old price keep it. A coupon limited with `appliesTo` covers only the products it names.

Subscribe the customer to both prices, then report usage as meter events. Stripe totals them onto the next invoice:

```ts
import { reportUsage, upcomingUsageCharges } from '@stacksjs/payments'

await reportUsage(team, 'api_requests', 250) // the same report sent twice is billed once
const { total, lines } = await upcomingUsageCharges(team, { meteredPriceIds: ['price_...'] })
```

To bill only what passes the plan's allowance, report overage per period slice from the HQ meter's daily counters. `reportOverageSlice` is safe to re-run: a slice already in the ledger (`payment_usage_reports`) is skipped, and the meter event's identifier is the slice, so a crash between the two is not billed twice. A scheduled job:

```ts
// app/Jobs/ReportOverage.ts, scheduled daily after midnight UTC
const yesterday = new Date(Date.now() - 86_400_000)
const days = await dailyTotals(counterStore, team.id, 'requests', startOfPeriod, yesterday)
const usedThrough = days.reduce((sum, day) => sum + day.used, 0)
const usedBefore = usedThrough - (days.at(-1)?.used ?? 0)
await reportOverageSlice({
  customer: billingUser, meter: 'api_requests', limit: await limitFor({ type: 'team', id: team.id }, 'requests'),
  usedBefore, usedThrough, slice: `${team.id}:${days.at(-1)!.day}`, sliceEnd: new Date(`${days.at(-1)!.day}T23:59:59Z`),
})
```

The third argument takes `{ report }`, a function with `reportUsage`'s signature, to send the meter event some other way (a test double, for one). Concurrent runs that report the same slice both record it in the ledger without error.

A meter event is billed only while its period's invoice is still open. Stripe accepts an event for a period that was already invoiced, or for a subscription that has ended, but puts it on no invoice. Stripe holds a closing invoice for one hour by default, and at most 72 hours. Overage for the last day of a cancelled subscription is a common case: the day closes after the subscription has ended. Bill such a slice with `invoiceOverageSlice` instead:

```ts
await invoiceOverageSlice(slice, { price: 'pro_requests_overage', sliceStart: new Date(`${day}T00:00:00Z`) })
await invoicePendingOverage(team, { automaticTax: true })
```

`invoiceOverageSlice` charges the slice's units as invoice items at the metered price's rate.

- **Accepted prices:** a price, its id, or its lookup key.
- **Ledger:** it uses the same ledger id as `reportOverageSlice`. Each slice is billed one way or the other, never both.
- **Rates:** per-unit prices, including decimal amounts, and graduated tiers. For graduated tiers it counts the units already billed in the period. It refuses volume tiers and package (`transform_quantity`) prices, because those price the period as a whole.

`invoicePendingOverage` puts the waiting items on one invoice, charged to the customer's default payment method. It returns `null` when nothing is pending. Re-running it is safe: the invoice's idempotency key is the set of items it bills.

A model other than `User` can be the billable, for example a `Team` with `traits: { billable: true }`. It then has a Stripe customer of its own. `buddy migrate`, and the test database setup, add its `stripe_id` column (`ensureBillableColumns`). Its deterministic idempotency keys include its table (`billableKeyParts`), so team 5 and user 5 never share a key.

`onInvoice({ upcoming, finalized })` and `meteredInvoiceLines(event, meteredPriceIds)` read the metered lines off invoice webhooks. In Stripe test mode: run `buddy stripe:setup`, subscribe a test customer to the plan's prices, report usage, and preview the upcoming invoice in the dashboard. Paddle, Lemon Squeezy and Adyen do not bill on usage here; every usage call refuses with a `PaymentUnsupportedError` naming the driver.

## Configure Stripe

Set `STRIPE_SECRET_KEY` and `STRIPE_PUBLISHABLE_KEY` in the environment. `config/payment.ts` selects the Stripe driver and reads those values.

Never hardcode API keys or webhook secrets in application source.

## The Payment facade

`Payment` from `@stacksjs/payments` has two halves.

The provider-neutral half goes through the configured driver, so the same call works on Stripe and Adyen. Money is `{ amount, currency }` in minor units, and results are the driver's own shapes:

```ts
import { Payment } from '@stacksjs/payments'

const result = await Payment.charge(user, { amount: 2999, currency: 'usd' }, 'pm_example', {
  reference: `order-${order.id}`,
})

const session = await Payment.checkout(user, {
  mode: 'payment',
  lines: [{ price: 'price_example', quantity: 1 }],
  successUrl: 'https://example.com/billing/success',
  cancelUrl: 'https://example.com/billing',
})

const upgrade = await Payment.subscriptionCheckout(user, 'price_pro', {
  successUrl: 'https://example.com/welcome',
  cancelUrl: 'https://example.com/pricing',
})

const subscription = await Payment.subscribe(user, 'premium-monthly')
await Payment.cancelSubscription(subscription.id, { atPeriodEnd: true })
```

| Provider-neutral | Returns |
| --- | --- |
| `charge(payer, money, paymentMethod, options)` | `PaymentResult` |
| `createPayment(payer, money, options)` | `PaymentResult`, with the browser's `clientConfirmation` |
| `refund(paymentId, { amount?, reason? })` | `RefundResult` |
| `checkout(payer, request)`, `subscriptionCheckout(payer, price, options)` | `CheckoutSession` |
| `subscribe(payer, price, { type? })` | `SubscriptionSummary` |
| `cancelSubscription(id, { atPeriodEnd? })` | `SubscriptionSummary` |
| `subscriptions(payer)` | `SubscriptionSummary[]` |
| `hasActiveSubscription(user, type?)` | `boolean`, from the local `subscriptions` table |
| `getOrCreateCustomer(payer)` | `Customer` |
| `paymentMethods(payer)` | `StoredPaymentMethod[]` |
| `removePaymentMethod(payer, providerId)` | nothing |

The Stripe-only half keeps Stripe's types and throws `PaymentUnsupportedError`, naming the operation, under another driver: `changeSubscription`, `updateCustomer`, `deleteCustomer`, `addPaymentMethod`, `setDefaultPaymentMethod`, `createSetupIntent`, the invoice functions, `createProduct`, `getPrice`, `listProducts`, the coupon and promotion-code functions, and `billingPortal`. Anything Stripe-specific the neutral half cannot say, such as a Connect destination charge or `prorate` on a cancellation, is the `manage*` modules' job.

`cancelSubscription(id)` cancels now; `{ atPeriodEnd: true }` stops renewal and keeps the customer entitled until the period ends, recording that date in the subscription's `ends_at`. It replaces `cancelSubscription(id, immediately)`, whose `false` also cancelled at once, only with a proration.

Amounts are integers in the smallest currency unit. Use `Payment.toCents()`, `Payment.toDollars()`, and `Payment.formatAmount()` for conversion and display.

## Stripe Connect: direct invoice fees after tax

For a merchant's own direct invoices, `collectDirectInvoice` validates the
buyer-approved inclusive amount and calculates the platform fee from Stripe's
canonical amount excluding tax. It holds collection while preparing and
finalizing the invoice, then verifies the invoice PaymentIntent before paying.
Without a saved method, it returns the original hosted payment page without a
charge attempt. Paid invoice recovery does not require a saved card.

```ts
import { collectDirectInvoice } from '@stacksjs/payments'

const result = await collectDirectInvoice(invoice.id, merchant.stripe_account_id, {
  customer: originalCustomerId,
  subscription: originalSubscriptionId, // omit for a one-time invoice
  currency: 'EUR',
  platformFeePercent: 10,
  approvedTotal: 1999,
  paymentMethod: savedPaymentMethodId,
})
```

The original connected account, customer, subscription, currency, tax and
approved amount must match. A changed or incomplete tax calculation is an error.
An open invoice can be recovered; a paid invoice replays without charging again.
Zero trial invoices require no PaymentIntent. `result.status` is `paid`,
`processing` or `requires_payment`; use the latter's `paymentUrl` for customer
action. Only a paid result is proof of this invoice's payment, and an application
must still enforce its trial, refund and access rules. Network errors remain
retryable. The caller owns durable invoice identity and customer consent.

Ordinary Checkout subscription invoices are already finalized. Use an editable
first invoice from a subscription schedule when the fee must exclude tax, and
hold renewal collection on `invoice.created`. `prepareDirectInvoiceFee` exposes
only the preparation step for applications that manage finalization themselves.
Never choose tax jurisdictions or rates from a language or currency.

### First purchases and trials

Use `ensureDirectInvoicePrice(account, { reference, name, amount, currency,
taxCode, interval?, intervalCount? })` to create or recover an inclusive merchant
price. Its native Stripe lookup key survives the idempotency window. Different
offer terms receive a new immutable price; archived or modified existing prices
are refused. The merchant supplies its tax classification.

Persist a frozen `DirectInvoicePurchaseOptions` record before starting Checkout.
It includes the unique purchase reference, original customer and price, amount,
currency, tax code, platform percentage, `expiresAt` in Unix seconds and optional
recurrence/trial. Copy `directInvoicePurchaseMetadata(account, purchase)` into
Setup Checkout's `setup_intent_data.metadata`. Use a required billing address,
automatic customer address updates and localized confirmation text explaining
the approved price, recurrence and trial. The application owns consent and a
database lock on that logical reference.

After the setup succeeds, `completeDirectInvoicePurchase(setupIntentId, account,
purchase)` verifies the original customer and quote. It creates or recovers the
one-time invoice or first subscription invoice and uses `collectDirectInvoice`
for the exact after-tax fee and payment. Subscription schedules release into
normal subscriptions while preserving native trials. Replays recover the same
invoice and subscription, including after the provider's idempotency retention.
An expired quote or setup older than 24 hours can only recover an existing
purchase; a missing original binding requires review instead of another charge.
`DirectInvoicePurchaseExpiredError` identifies an expired attempt with no bound
purchase or unbound customer resources. The app must also check its original
local provider IDs before retiring that attempt. Uncertain resources still
require review, and a replacement purchase requires fresh buyer consent.

Only paid or approved trial results can establish access. Processing, customer
action, later refunds and the current subscription state still require the
application's access policy. Hold renewal invoices synchronously before
acknowledging `invoice.created`, then complete collection through durable work.

## Stripe Connect: destination charges

A marketplace sale is charged on the platform and settled by Stripe to the
merchant's connected account, less the platform's application fee. When you
build the Stripe call yourself, spread the Connect fields from these builders.
They are pure (no config, no API call), validate their input, and are typed
with Stripe's own parameter types.

```ts
import {
  checkoutLineItemsTotal,
  destinationCheckoutPaymentData,
  destinationCheckoutSubscriptionData,
  destinationPaymentIntentParams,
  destinationSubscriptionParams,
  stripe,
} from '@stacksjs/payments'

const connect = { destination: gym.stripe_account_id, feePercent: 5, rounding: 'round' as const }

// A one-off Checkout: the fee is an amount, worked out from the line items
const session = await stripe.checkout.sessions.create({
  mode: 'payment',
  customer,
  line_items: lineItems,
  payment_intent_data: destinationCheckoutPaymentData(checkoutLineItemsTotal(lineItems), connect, { metadata }),
  success_url: successUrl,
  cancel_url: cancelUrl,
})

// A subscription Checkout: the fee is a percent of every invoice
await stripe.checkout.sessions.create({
  mode: 'subscription',
  customer,
  line_items: lineItems,
  subscription_data: destinationCheckoutSubscriptionData(connect, { metadata, trial_period_days: 14 }),
  success_url: successUrl,
  cancel_url: cancelUrl,
})

// Directly, for a customer with a payment method on file
await stripe.subscriptions.create({ customer, items: [{ price }], ...destinationSubscriptionParams(connect) })
await stripe.paymentIntents.create({ amount: 4900, currency: 'eur', customer, ...destinationPaymentIntentParams(4900, connect) })
```

| Builder | Fields it returns |
| --- | --- |
| `destinationCheckoutPaymentData(amount, options, extra?)` | `payment_intent_data`: `transfer_data`, `application_fee_amount`, `on_behalf_of`, `transfer_group` |
| `destinationCheckoutSubscriptionData(options, extra?)` | `subscription_data`: `transfer_data`, `application_fee_percent`, `on_behalf_of` |
| `destinationSubscriptionParams(options)` | `transfer_data`, `application_fee_percent`, `on_behalf_of` |
| `destinationPaymentIntentParams(amount, options)` | `transfer_data`, `application_fee_amount`, `on_behalf_of`, `transfer_group` |

Options:

- `destination`: the connected account, `acct_...`; anything else throws.
- `feePercent`: 0 to 100. A one-off charge turns it into an amount; a
  subscription sends it as `application_fee_percent`, which Stripe takes to two
  decimals (float sums such as `0.1 + 0.2` are snapped, finer values throw).
- `feeCents`: an exact fee in minor units. It wins over `feePercent` on a
  one-off charge and is refused on a subscription.
- `rounding`: `'floor'` (the default, as `applicationFeeFor`) or `'round'`.
  The fee never exceeds the charge.
- `onBehalfOf`: settle as the merchant, with their statement descriptor.
- `transferGroup`: one-off charges only.

A zero or missing fee sends no fee field. The Checkout builders' `extra`
argument carries the session's other fields; the Connect fields win over it.
`destinationFeeCents(amount, options)` and `destinationFeePercent(options)` are
the fee arithmetic alone, and `checkoutLineItemsTotal(lineItems)` totals
`price_data` lines (a catalog `price` throws, since its amount is not known here).

### Splitting a fee

`splitFee(amount, weights, fallback?)` divides minor units into named shares
that always add up to the amount: each share gets its whole part and the cents
left over go to the largest fractions, ties to the earlier key.

```ts
import { splitFee } from '@stacksjs/payments'

splitFee(101, { tip: 2, planet: 1 })    // { tip: 67, planet: 34 }
splitFee(-101, { tip: 2, planet: 1 })   // { tip: -67, planet: -34 }, a refunded fee
splitFee(50, { tip: 0, planet: 0 })     // { tip: 50, planet: 0 }: all-zero weights go to the fallback (the first key)
```

## Stripe Connect: refunds

Refunded like any other charge, a destination charge is paid back out of the
platform's balance, the merchant keeps the sale and the platform keeps its fee.
Stripe reverses the transfer and the fee only when the refund asks:

```ts
import { connectRefund, connectRefundParams, stripe } from '@stacksjs/payments'

// Looks the payment up, then refunds with reverse_transfer and refund_application_fee as needed
await connectRefund(payment.stripe_payment_intent_id, {
  amount: 500,
  reason: 'requested_by_customer',
  metadata: { refund_id: String(refund.id) },
  idempotencyKey: `refund:${refund.id}`,
})

// Or build the params from an object you already hold
const intent = await stripe.paymentIntents.retrieve(id, { expand: ['latest_charge'] })
await stripe.refunds.create(connectRefundParams(intent, { amount: 500 }), { idempotencyKey: `refund:${refund.id}` })
```

`connectRefundParams(source, options)` refunds by `payment_intent` for a
PaymentIntent and by `charge` otherwise. It sets `reverse_transfer` when the
money went to a connected account (`transfer_data.destination` on the intent or
its charge, or a charge's `transfer`) and `refund_application_fee` when that
charge also took a fee. `reverseTransfer: false` and
`refundApplicationFee: false` opt out; on a destination charge,
`reverseTransfer: false` also skips the default fee refund (Stripe requires
transfer reversal to refund the fee) and rejects an explicit
`refundApplicationFee: true`. `isDestinationCharge(source)` and `tookApplicationFee(source)`
answer the two questions on their own. Pass `connectRefund` a deterministic
`idempotencyKey`; without one each call is a new refund. `client` swaps the
Stripe client it reads and refunds through: a test double, or one scoped to a
connected account.

## Direct-charge financial statements

For direct-charge financial statements, read canonical facts with
`directChargeFinancials` and use `directChargeFeeAmounts(facts)` for the fee in
the charge currency. Fully retained and fully returned fees are exact even
when the platform settles in another currency. Partial foreign-currency fee
returns have null remaining/returned cents and require review; never estimate
their presentment amount from an FX rate.

## Checkout outcomes

Four `checkout.session.*` events and a `payment_status` combine into four
outcomes. `checkoutOutcome(event)` reads them, and returns null for any other
event. Only `payment` and `subscription` sessions have payment outcomes. Setup
sessions save a payment method; their `no_payment_required` does not establish
payment. Setup sessions and unknown or absent modes return null:

```ts
import { checkoutOutcome } from '@stacksjs/payments'

const outcome = checkoutOutcome(event)
if (!outcome || outcome.metadata.order_id === undefined)
  return

if (outcome.status === 'paid')
  await fulfilOrder(Number(outcome.reference), outcome.paymentIntentId)
else if (outcome.status === 'processing')
  await markAwaitingDebit(Number(outcome.reference))
else
  await cancelOrder(Number(outcome.reference)) // 'failed' or 'expired'
```

| Event | `payment_status` | `status` |
| --- | --- | --- |
| `checkout.session.completed` | `paid` or `no_payment_required` | `paid` |
| `checkout.session.completed` | `unpaid` | `processing`: a delayed method such as SEPA Direct Debit |
| `checkout.session.async_payment_succeeded` | `paid` | `paid` |
| `checkout.session.async_payment_failed` | any | `failed` |
| `checkout.session.expired` | any | `expired` |

The outcome also has `session`, `sessionId`, `reference` (the session's
`client_reference_id`), `paymentIntentId`, `subscriptionId` and `customerId`
(ids whether Stripe expanded them or not), `mode`, `amountTotal`, `currency` and
`metadata`. It only reads the event: verify the webhook signature and match the
session to your own record before acting on it.

## Process signed webhooks

```ts
Payment.onPaymentIntent({
  succeeded: async (event) => {
    // Apply idempotent domain updates.
  },
})

const result = await Payment.processWebhook(rawPayload, signature, {
  secret: process.env.STRIPE_WEBHOOK_SECRET,
  tolerance: 300,
})
```

Use the unmodified request body for signature verification. Register webhook handlers during application startup and make every handler idempotent.

Stripe delivers each event at least once, so `processWebhook` runs an event's handlers once per event id. A replay of an event that already ran answers `{ success: true, duplicate: true }` without calling them. The id is recorded only after every handler succeeded: when one throws, `processWebhook` answers `success: false`, nothing is recorded, and Stripe's retry runs the handlers again. An event another process is still handling also answers `success: false`, so it comes back if that process dies. Ids are kept in `payment_webhook_events` (provider `stripe:handlers`, apart from the rows commerce writes for `POST /webhooks/payments`), and in memory until that table is migrated. Pass `dedupe: false` to run handlers on every delivery, or `store` to keep the ids somewhere else (`setWebhookEventStore()` changes the default).

`tolerance` is the clock skew, in seconds, a signature may have. For the driver path (`paymentDriver().verifyWebhook`), set `payment.stripe.webhookTolerance` in `config/payment.ts`; it falls back to `payment.webhook.tolerance`, then Stripe's 300.

### Connected accounts

One user can own several connected accounts, such as a gym and a coach storefront. Name each one with a stable `reference`:

```ts
import { manageConnectedAccount } from '@stacksjs/payments'

const account = await manageConnectedAccount.createConnectedAccount(user, { country: 'DE' }, { reference: `gym:${gym.id}` })
```

The idempotency key is built from the user, the reference and the creation parameters, so a retry of the same call returns the original account, and another reference or other parameters create another account. Without a reference, two accounts with identical parameters for one user inside Stripe's 24-hour window are treated as one.

The local billing tables track subscriptions, payment methods, products, and transactions. Stripe remains the payment processor and source for provider state.

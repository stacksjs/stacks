---
name: stacks-payments
description: Use for payments - charges, subscriptions, checkout, Stripe Connect/metered, webhooks.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Payments

Provider-neutral payment drivers (`stripe`, `paddle`, `lemonsqueezy`, `adyen`), Stripe `Payment` facade & billable modules, idempotency helpers, commerce/licensing webhooks, and pure metered-billing helpers.

## Key Paths & Exports

- Core package: `storage/framework/core/payments/src/` (`payment.ts`, `driver/`, `drivers/stripe.ts`, `billable/`, `idempotency.ts`)
- Config & billing defaults: `config/payment.ts`, `config/saas.ts`, `storage/framework/defaults/functions/billing/payments.ts`
- Exports: `Payment` (default), `paymentDriver`, `registerPaymentDriver`, `isStripeConfigured`, `stripeAvailability`, `describeStripeAvailability`, `BILLING_NOT_ENABLED`, `stacksIdempotencyKey`, `freshIdempotencyKey`, `stripe` (lazy SDK at `Stripe.API_VERSION`), `Stripe`, billable modules (`manageCharge`, `manageCustomer`, `manageSubscription`, `managePaymentMethod`), and `@stacksjs/payments/metered-billing`.

## Availability & Billable Guard

```ts
import { isBillable } from '@stacksjs/orm'
import { BILLING_NOT_ENABLED, describeStripeAvailability, isStripeConfigured, stripeAvailability } from '@stacksjs/payments'

// Boot/health check:
const issue = describeStripeAvailability(stripeAvailability()) // null when { key, sdk } are both present

// Inside payment actions (default User has billable: false until published & enabled):
const user = await request.user()
if (!user) return response.unauthorized('Authentication required')
if (!isBillable(user)) return response.error(BILLING_NOT_ENABLED, 503)
const customer = await user.retrieveStripeUser()
```

- Always pass `idempotencyKey: stacksIdempotencyKey(scope, ...parts)` on Stripe create/attach/update calls (`freshIdempotencyKey` only for intentionally distinct repeat charges).
- Webhook endpoint: `POST /webhooks/payments` (`orders.receivePaymentWebhook(request)`), wired into `orders.handleCommercePaymentEvent` and `licensing.handleLicensePaymentEvent` with transaction-atomic dedup in `payment_webhook_events`.

## When to Read References

- [references/drivers-and-billing.md](references/drivers-and-billing.md) - `paymentDriver()` contract, Stripe/Paddle/Lemon Squeezy/Adyen env vars & limits, webhook/commerce/licensing wiring, `stacksIdempotencyKey`, `config/payment.ts` & `config/saas.ts` plans/coupons, DB tables, `User` `billable` trait methods, and `@stacksjs/payments/metered-billing`.
- [references/payment-facade.md](references/payment-facade.md) - Complete `Payment` facade API (customers, charges, subscriptions, checkout, Connect, catalog, webhooks).

## Gotchas

- **Minor units differ between ISO 4217 and Stripe:** provider-neutral `Money` (driver, billable `createPayment`/`charge`/`refund`, `PaymentEvent.amount`) uses ISO 4217 minor units (whole krónur for ISK, hundredths for MGA); Stripe-shaped APIs (`manageCharge`, Connect, `formatAmount()`) use Stripe's units (hundredths for ISK/UGX, whole for MGA/JPY). Convert with `toStripeAmount()` / `fromStripeAmount()`, inspect decimals via `minorUnitExponent(currency)`, and use `toCents()`/`toDollars()` only for 2-decimal currencies.
- **Keep Stripe keys in `.env` (`STRIPE_SECRET_KEY`, `STRIPE_PUBLISHABLE_KEY`)**: client initializes lazily at `Stripe.API_VERSION` (any explicit `services.stripe.apiVersion` must match the installed SDK).
- **Access vs price IDs:** use `subscriptionGrantsAccess` and `subscriptionPeriod` instead of inferring entitlement from a catalog price ID; subscription status checks query the local DB, not Stripe.
- **Method ID types:** `Payment.removePaymentMethod()` and billable `removePaymentMethod()` take a provider ID string, while `managePaymentMethod.deletePaymentMethod()` takes a local DB numeric ID; `setDefaultPaymentMethod` accepts either (Stripe `pm_...` string via `setUserDefaultPayment` or local numeric ID). There is no `user.hasStripeId()` - use `manageCustomer.hasStripeId(user)`.
- `Payment.charge()` (Stripe) creates and confirms the PaymentIntent in one call; `subscribe()` resolves prices by `lookup_key`; `getOrCreateCustomer()` recreates deleted Stripe customers; product `list()` defaults to `active: true`.
- Register webhook handlers on app startup (stored in an in-memory `Map`); `processWebhook()` verifies raw payloads via `stripe.webhooks.constructEventAsync()` and dedupes by event ID. Unsupported driver operations throw `PaymentUnsupportedError`.

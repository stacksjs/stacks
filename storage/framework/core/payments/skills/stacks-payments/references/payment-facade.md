# Payment Facade Method Reference

Disclosed reference for `stacks-payments`. Return to [SKILL.md](../SKILL.md) for the core workflow and rules.

## Contents

- Payment Facade

## Payment Facade

The `Payment` object aggregates the payment operations; every function is also a standalone export. It has two halves (`storage/framework/core/payments/src/payment.ts`):

- **Provider-neutral** - through `paymentDriver()`, so they work on Stripe and Adyen alike. Money is `{ amount, currency }` in minor units; results are the driver's shapes.
- **Stripe only** - Stripe's parameters and types, and `PaymentUnsupportedError` (naming the operation) under any other driver: `changeSubscription`, `updateCustomer`, `deleteCustomer`, `addPaymentMethod`, `setDefaultPaymentMethod`, `createSetupIntent`, `getInvoices`, `createInvoice`, `payInvoice`, `createProduct`, `getPrice`, `listProducts`, `createCoupon`, `createPromoCode`, `validatePromoCode`, `billingPortal`. The check is `assertStripeDriver(operation)`, shared with the billable trait.

Something Stripe-specific the neutral half cannot express (a Connect destination charge's `payment_intent_data.transfer_data`, `prorate`/`invoice_now` on a cancellation, customer create params) goes through the `manage*` modules or the raw `stripe` client.

### Charges

```typescript
import { Payment } from '@stacksjs/payments'

// Charge a stored payment method, server side
const result = await Payment.charge(user, { amount: 2999, currency: 'usd' }, 'pm_xxx', { reference: 'order-1' })

// A payment the browser completes: result.clientConfirmation is a Stripe client secret or an Adyen session
const pending = await Payment.createPayment(user, { amount: 2999, currency: 'usd' })

// Refund -- partial, or full when the amount is left out
const partial = await Payment.refund('pi_xxx', { amount: { amount: 1000, currency: 'usd' } })
const full = await Payment.refund('pi_xxx')
```

`PaymentResult` has `id`, `status` (`succeeded`, `processing`, `requires_action`, `requires_payment_method`, `failed`, `canceled`), `amount`, `clientConfirmation`, `redirectUrl` and `raw` (the provider's object; strip it before a browser sees it). The `manageCharge` module is the Stripe-level API (`findPayment(id)` and the PaymentIntent params).

### Checkout Sessions

```typescript
const session = await Payment.checkout(user, {
  mode: 'payment',
  lines: [{ price: 'price_xxx', quantity: 1 }],
  successUrl: 'https://app.example.com/success',
  cancelUrl: 'https://app.example.com/cancel',
})

// One price in subscription mode
const upgrade = await Payment.subscriptionCheckout(user, 'price_xxx', {
  successUrl: 'https://app.example.com/welcome',
  cancelUrl: 'https://app.example.com/pricing',
  metadata: { user_id: String(user.id) },
})
```

Send the payer to `session.url`. `trialDays` starts a subscription checkout with a trial. `reference` and `metadata` are copied onto the payment or subscription the checkout creates. Return URLs must be on the app's origin.

For Stripe checkout, persist an `idempotencyKey` before starting an attempt. Reuse the key and the same parameters when retrying that attempt within Stripe's replay window. Reconcile the original attempt before retrying after the replay window. Omit the key to start a new attempt, or supply a new key if the app needs to retry it safely. The key goes in a Stripe request header. Other built-in drivers reject this option.

### Subscriptions

```typescript
// Subscribe to a price (a Stripe lookup key); `type` names it locally, `default` unless given
const sub = await Payment.subscribe(user, 'premium-monthly')

// Cancel now
await Payment.cancelSubscription('sub_xxx')

// Stop renewing: entitled until the period ends, recorded in the row's ends_at
await Payment.cancelSubscription('sub_xxx', { atPeriodEnd: true })

// The provider's subscriptions, every status
const all = await Payment.subscriptions(user)

// Entitlement, from the local subscriptions table
const hasActive = await Payment.hasActiveSubscription(user, 'default')

// Stripe only: swap the subscription item's price
const changed = await Payment.changeSubscription(user, 'enterprise-monthly')
```

`subscribe()` resolves the price by lookup key, creates the subscription with `payment_behavior: 'allow_incomplete'` and `expand: ['latest_invoice.confirmation_secret']` (an incomplete subscription's summary carries that as `clientConfirmation`), and stores it in `subscriptions`. Dates are stored as timestamps from the subscription item's `current_period_end`, where Stripe keeps it since API 2025-03-31.basil.

`isValid()` returns `true` if the subscription status is `'active'` or `'trialing'`. `isIncomplete()` checks for `'incomplete'` status.

`cancelSubscription(id, immediately)` is gone: its `false` also cancelled at once, only with a proration. For Stripe's `prorate` / `invoice_now`, call `manageSubscription.cancel(id, params)`. To undo a cancel at period end before the period ends, call `manageSubscription.resume(id)`: Stripe renews again and the stored `ends_at` is cleared. Both use a fresh idempotency key per attempt, so cancel → resume → cancel within Stripe's 24-hour key window still reaches Stripe each time.

### Stripe Connect (marketplaces)

`Payment.connect` (source `src/connect/`) onboards merchants as Express connected accounts and settles sales to them, while the customer, the charge and its refunds and disputes stay on the platform.

### Direct charges (Managed Risk, the default for new accounts)

For financial reconciliation, `directChargeFinancials(paymentIntentId, originalAccount)`
retrieves the successful charge, every refund/dispute, its platform application fee
and fee refunds, and their balance transactions. Call it after acquiring the
application's payment lock. It verifies the object graph and fully paginates;
`DirectChargeFinancialsPendingError` means retry through the durable queue while
holding unsettled liabilities. Returned provider objects are server-only. Movement
amounts/fees/net retain their settlement currency and exchange rate; never mix them
with presentment-currency contributor shares or infer a fee refund from a charge refund.

`directChargeFeeAmounts(facts)` reports the charge's exact retained presentment
fee when no fee was returned, and exact zero after the full fee was returned,
including across settlement currencies. A partial foreign-currency fee return
has null remaining/returned presentment cents and requires review; do not infer
an FX amount. When the application fee and charge share a currency, use the
fee's canonical `amount_refunded`, even when individual FeeRefund records settle
in another currency. Never sum those records across currencies; retain their
actual settlement amounts independently.

`createConnectedAccount` makes a Managed Risk account unless you pass `type` or
`controller` (`MANAGED_RISK_CONTROLLER`: Stripe carries losses, full Stripe
Dashboard, Stripe-hosted onboarding). Stripe refuses `type: 'express'`/`'custom'`
on a platform that has not taken on loss liability, and such a platform sells
with **direct charges**: the sale is made on the merchant's account and the
platform's cut is an application fee. Everything of the sale lives there (the
customer, session, PaymentIntent, subscription and invoices, payment methods,
refund), so every call acts as the account with `asAccount(id)` (the
`Stripe-Account` header). Stripe's fees are the merchant's; webhooks for it
arrive on the **Connect** endpoint with `event.account` set.

`connectedCustomer(user, account)` reuses a customer on the account only when
its `stacks_user_id`, email and `stacks_install` mark (an HMAC of the app key,
`connectInstallFingerprint()`) all match, since local ids repeat across
databases that share an account. An unmarked older customer is adopted on a
matching email and then marked; anything else gets a new customer.

```typescript
import { asAccount, checkoutLineItemsTotal, connectedCustomer, connectRefund, directCheckout, directCheckoutPaymentData, directSubscriptionParams, manageDirectSubscription } from '@stacksjs/payments'

// One-off: Checkout on the account, the user's customer there found or created
await directCheckout(user, gym.stripe_account_id, {
  line_items,
  payment_intent_data: directCheckoutPaymentData(checkoutLineItemsTotal(line_items), { feeCents: 140 }, { metadata }),
  success_url, cancel_url,
})
// Recurring: a subscription on the account paying the platform a percent of each invoice
await manageDirectSubscription.checkout(user, { account, price: { amount: 4900, currency: 'eur', interval: 'month', productName: 'Unlimited' }, platformFeePercent: 5, successUrl, cancelUrl })
await stripe.subscriptions.create({ customer: (await connectedCustomer(user, account)).id, items: [{ price }], ...directSubscriptionParams({ feePercent: 5 }) }, asAccount(account))
// Read, expire and refund as the account; a direct refund gives the fee back by default
await stripe.checkout.sessions.retrieve(sessionId, asAccount(account))
await connectRefund(paymentIntentId, { account, amount: 500 })
```

#### Fees after tax

Inline recurring prices accept `taxBehavior: 'inclusive' | 'exclusive'` and an
optional merchant `taxCode` (`txcd_` followed by eight digits). These preserve
price treatment; enable `automatic_tax` separately and configure the merchant's
own tax registrations. A language or currency never selects a jurisdiction.

Stripe's `application_fee_percent` applies to the invoice total, including tax.
For a share contracted AFTER tax, use `prepareDirectInvoiceFee(invoiceId,
account, { customer, subscription?, currency, platformFeePercent })` on an
editable draft invoice. It retrieves current provider amounts, verifies the
original merchant/customer/subscription/currency, requires complete balanced tax
facts, computes the exact fee and sets `auto_advance: false` with the fee. The
caller owns durable retries and finalization/payment. Changed amounts or credits
requiring separate settlement are errors, never an assumed zero tax.

Renewals can prepare fees from `invoice.created`. An ordinary Checkout
subscription's first invoice is already finalized; use a subscription schedule
when the first invoice needs editing. Do not grant paid access from a schedule's
active status before its initial invoice is paid. The helper does not finalize
invoices, collect payment, or implement the application's access policy.

`collectDirectInvoice(invoiceId, account, { customer, subscription?, currency,
platformFeePercent, approvedTotal, paymentMethod? })` performs that collection
step. `approvedTotal` is the inclusive minor-unit amount the buyer approved;
the saved method must belong to the original merchant customer. It holds the
invoice, prepares its exact after-tax fee, finalizes, verifies the actual invoice
PaymentIntent's identity/amount/fee, then pays. Open invoices recover without a
new purchase; paid invoices replay without another payment. A zero trial invoice
finalizes without a charge. Results distinguish `paid`, `processing` and
`requires_payment`; the last includes the canonical hosted invoice URL when
available. Do not grant access for processing or customer action. Network errors
propagate for durable retry. This helper does not create purchases, establish
customer consent or reverse access after a later refund; those remain app policy.
Without a saved method it returns the held invoice's payment page without a
charge attempt. Paid recovery needs no card.

After a successful direct-charge refund, `creditDirectInvoiceRefund(invoiceId,
account, refundId, [{ invoiceLineItem, amount }])` links it to the original
invoice lines without moving money again. `amount` uses the original price's
tax behavior (inclusive prices use inclusive minor units). Stripe's preview must
equal the actual refund; its tax breakdown is retained. Amount-only credit notes
can omit tax. The operation verifies the paid invoice/refund relationship on the
original merchant and returns an existing matching credit on replay, including
after the provider's idempotency window. Pending refunds and differing existing
credits remain errors for durable retry/review. It sends no email; applications
own receipt delivery.

For the complete first-purchase flow, `ensureDirectInvoicePrice(account, {
reference, name, amount, currency, taxCode, interval?, intervalCount? })` creates
or finds a merchant catalog price using Stripe's durable unique lookup key.
Prices are inclusive; changed offer terms get a new immutable price. Existing
prices must still match and be active, including their product/classification.
The merchant supplies `taxCode`; the helper does not invent classifications.

Freeze a `DirectInvoicePurchaseOptions` record with a unique purchase reference,
original customer/price/amount/currency/tax code, explicit platform percentage,
Checkout `expiresAt`, optional recurrence/trial and application metadata. Copy
`directInvoicePurchaseMetadata(account, purchase)` onto Setup Checkout's
`setup_intent_data.metadata`. Use `directCheckout` in setup mode with a required
billing address, `customer_update.address: 'auto'`, the same expiry and clear
localized confirmation text for the approved price, recurrence and trial.
Persist the quote and serialize its durable reference in the app.

`completeDirectInvoicePurchase(setupIntentId, account, purchase)` requires the
successful off-session setup's original customer and quote binding. It recovers
one-time invoices or released subscription schedules through complete provider
lists, holds the first subscription invoice before releasing its schedule, and
uses `collectDirectInvoice` to collect. Native trial state survives release.
Paid replays remain read-only even after expiry or product retirement. Missing
original purchases may only be created before quote expiry and within 24 hours
of setup creation, when Stripe still guarantees the idempotency key; older
missing bindings require review, never another purchase. Renewals still need
the app's durable `invoice.created` hold/collection path. Apply access policy
from both the collection result and current subscription/refund state.
`DirectInvoicePurchaseExpiredError` is raised only when no bound purchase or
unbound customer resource was found. Before retiring that attempt, also check
the app's original invoice/subscription IDs. Unknown resources require review;
a replacement purchase always needs fresh buyer consent.

`directInvoiceTaxFinancials(invoiceId, paymentIntentId, account)` reads canonical
collected/credited gross, net and tax plus `requiresReview`. Read it under the
application's payment lock alongside `directChargeFinancials`, and compare its
gross/currency with the original captured payment before releasing contributor
amounts. Missing tax credits, pending refunds, bulk or non-cash credits stay
under review. `invoiceTaxAmounts` validates balanced provider totals without
inventing tax when a calculation is missing. These are accounting facts, not
the merchant's available Stripe balance or a tax remittance operation.

### Destination charges (a platform that took on loss liability)

```typescript
import { manageConnectedAccount, manageDestinationCharge, manageDestinationSubscription } from '@stacksjs/payments'

// Onboard: create once (deterministic idempotency key), then a hosted onboarding link.
// `reference` names which of the user's accounts this is (a gym, a coach storefront).
const account = await manageConnectedAccount.createConnectedAccount(user, {}, { reference: `gym:${gym.id}` })
const link = await manageConnectedAccount.accountOnboardingLink(account.id, { refreshUrl, returnUrl })
const status = await manageConnectedAccount.accountStatus(account.id) // chargesEnabled, payoutsEnabled, currentlyDue...

// One-off sale: a destination charge (or Checkout with payment_intent_data.transfer_data)
const fee = manageDestinationCharge.applicationFeeFor(4900, { platformFeePercent: 10 }) // 490, rounded down

// Recurring sale: a destination subscription through Checkout
const session = await manageDestinationSubscription.checkout(user, {
  destination: 'acct_xxx',
  price: { amount: 9900, currency: 'eur', interval: 'month', productName: 'Coaching' }, // or 'price_xxx'
  trialDays: 14,
  platformFeePercent: 0,
  metadata: { product_id: '7' }, // on the session AND the subscription
  successUrl: 'https://app.example/purchases',
  cancelUrl: 'https://app.example/store/coaching',
})
```

- `createConnectedAccount(user, params?, { reference? })` and `createTestConnectedAccount` key their idempotency on the user, `reference` and a fingerprint of the merged creation params (`connectedAccountIdempotencyKey`). A retry of the same call returns the original account; another reference or other params create another. Keyed by user alone, a user's second account inside Stripe's 24-hour window collided with the first. Pass a stable `reference` whenever one user can own more than one account.
- A destination subscription lives on the platform with `transfer_data.destination`, so renewals (`invoice.paid`), failed payments (`invoice.payment_failed`), status changes and cancellation (`customer.subscription.updated` / `.deleted`) arrive on the platform's normal webhook endpoint, not the Connect one. `destinationOf(subscription)` (also `connect.subscriptionDestination`) tells a merchant's subscription from the platform's own.
- Its fee is `application_fee_percent` (`feePercentFor`, at most two decimals; 0 sends no fee field), applied to every invoice, unlike a charge's fee amount.
- Cancel, resume and read it with `manageSubscription` (`cancelAtPeriodEnd`, `resume`, `cancel`); entitlement from `subscriptionGrantsAccess(status)` and dates from `subscriptionPeriod(subscription)`.
- Events about a connected account itself (`account.updated`, `payout.*`) come to the Connect endpoint with `event.account`; read it with `getConnectedAccountId(event)`.

#### Destination-charge params (pure)

When you build the Stripe call yourself (a Checkout with your own line items, a
subscription for a member who already has a card on file), spread the Connect
fields from these builders instead of hand-writing them. They validate, read no
config, call no API, and are typed with Stripe's own params (`src/connect/destination.ts`).

```typescript
import {
  checkoutLineItemsTotal,
  destinationCheckoutPaymentData,
  destinationCheckoutSubscriptionData,
  destinationPaymentIntentParams,
  destinationSubscriptionParams,
  stripe,
} from '@stacksjs/payments'

const connect = { destination: 'acct_gym', feePercent: 5, rounding: 'round' as const, onBehalfOf: false }

// Checkout, mode: 'payment': the fee is an amount, worked out from the line items
await stripe.checkout.sessions.create({
  mode: 'payment',
  line_items,
  payment_intent_data: destinationCheckoutPaymentData(checkoutLineItemsTotal(line_items), connect, { metadata }),
  success_url, cancel_url,
})

// Checkout, mode: 'subscription': the fee is a percent of every invoice
await stripe.checkout.sessions.create({ mode: 'subscription', line_items, subscription_data: destinationCheckoutSubscriptionData(connect, { metadata }), success_url, cancel_url })

// Direct API calls
await stripe.subscriptions.create({ customer, items: [{ price }], ...destinationSubscriptionParams(connect) })
await stripe.paymentIntents.create({ amount: 4900, currency: 'eur', customer, ...destinationPaymentIntentParams(4900, { destination: 'acct_gym', feeCents: 250 }) })
```

| Option | Meaning |
|---|---|
| `destination` | `acct_...`; anything else throws (`requireAccountId`) |
| `feePercent` | 0 to 100. One-off charges turn it into an amount; subscriptions send `application_fee_percent` (at most two decimals; float sums like `0.1 + 0.2` are snapped) |
| `feeCents` | Exact fee in minor units; wins on one-off charges, refused on subscriptions |
| `rounding` | `'floor'` (default, as `applicationFeeFor`) or `'round'` (nearest cent). Never exceeds the charge |
| `onBehalfOf` | Sets `on_behalf_of` to the destination (the merchant's descriptor and settlement country) |
| `transferGroup` | One-off charges only |

A zero or missing fee sends no fee field. `destinationFeeCents(amount, opts)` and
`destinationFeePercent(opts)` expose the fee arithmetic alone. The third
argument of the Checkout builders carries the session's other fields (metadata,
`trial_period_days`); the Connect fields win over it. `checkoutLineItemsTotal`
counts `price_data` lines and refuses a catalog `price` (its amount is unknown
here).

`splitFee(cents, weights, fallback?)` splits a fee into named shares that always
add up to it (largest remainder, ties to the earlier key; a negative amount, a
refunded fee, splits the same way negated; all-zero weights give it all to
`fallback`, default the first key): `splitFee(101, { tip: 2, planet: 1 })` is
`{ tip: 67, planet: 34 }`.

#### Connect-aware refunds

Refunding a destination charge like any other pays the buyer out of the
PLATFORM's balance and leaves the merchant the sale and the platform its fee.
Stripe reverses both only when asked:

```typescript
import { connectRefund, connectRefundParams, isDestinationCharge } from '@stacksjs/payments'

// Retrieves the PaymentIntent (latest_charge expanded) or Charge, then refunds
await connectRefund('pi_xxx', { amount: 500, reason: 'requested_by_customer', idempotencyKey: `refund:${row.id}` })

// Pure, when you already hold the object
const intent = await stripe.paymentIntents.retrieve(id, { expand: ['latest_charge'] })
await stripe.refunds.create(connectRefundParams(intent, { amount: 500 }), { idempotencyKey })
```

`reverse_transfer` is set on a destination charge (`transfer_data.destination`
on the intent or charge, or a charge's `transfer`); `refund_application_fee`
when it also took a fee. `reverseTransfer: false` / `refundApplicationFee: false`
opt out (a platform that keeps its fee on refunds); on a destination charge,
`reverseTransfer: false` also skips the default fee refund and throws if
`refundApplicationFee: true` is passed explicitly. A platform charge refunds
plainly. Pass a deterministic `idempotencyKey`; without one each call is a new
refund. Also `Payment.connect.refund` / `.refundParams` / `.isDestinationCharge`.

#### Checkout outcomes: `checkoutOutcome(event)`

Only `payment` and `subscription` modes have payment outcomes. Setup sessions
save a payment method and return null, as do unknown or absent modes. Never
fulfil a purchase from a setup session's `no_payment_required` status.

```typescript
import { checkoutOutcome } from '@stacksjs/payments'

const outcome = checkoutOutcome(event) // null for anything but checkout.session.*
if (outcome?.status === 'paid') await fulfil(outcome.reference, outcome.paymentIntentId)
else if (outcome?.status === 'processing') await markPending(outcome.reference, outcome.subscriptionId)
else if (outcome?.status === 'failed' || outcome?.status === 'expired') await release(outcome.reference)
```

| Event | `payment_status` | `status` |
|---|---|---|
| `checkout.session.completed` | `paid` / `no_payment_required` | `paid` |
| `checkout.session.completed` | `unpaid` (SEPA, Bacs, ACH, bank redirect) | `processing` |
| `checkout.session.async_payment_succeeded` | `paid` | `paid` |
| `checkout.session.async_payment_failed` | any | `failed` |
| `checkout.session.expired` | any | `expired` |

The outcome also carries `session`, `sessionId`, `reference`
(`client_reference_id`), `paymentIntentId`, `subscriptionId`, `customerId` (ids
whether expanded or not), `mode`, `amountTotal`, `currency` (lower case) and
`metadata`. It reads only the event: verify the signature and match the session
to your own record before acting. Fulfil on `paid` only.

### Bank debits (SEPA Direct Debit, Bacs, ACH, BECS)

`src/direct-debit.ts` (also `@stacksjs/payments/direct-debit`, pure and browser-safe) holds what a debit needs next to cards:

```typescript
import { currencyForCountry, debitEventOf, paymentMethodsFor, retrieveDebitMandate, stripe } from '@stacksjs/payments'

paymentMethodsFor('card,sepa_debit', 'eur') // ['card', 'sepa_debit'] -> Checkout's allowed_payment_method_types
paymentMethodsFor('card,sepa_debit', 'usd') // ['card']: SEPA is euros only
currencyForCountry('AT', ['usd', 'eur'], 'usd') // 'eur'

const debit = debitEventOf(event) // null unless the event is a step in a debit's life
// debit.outcome: 'processing' | 'succeeded' | 'failed' | 'returned' | 'mandate_inactive'
const mandate = await retrieveDebitMandate(stripe, debit.mandateId!) // { reference, url, status }
```

- `PAYMENT_METHODS` says per method which currencies it takes, whether it is delayed, whether it has a mandate, and `noticeDays` (SEPA: 2, what Stripe's mandate text agrees to; the rulebook's default is 14).
- A debit is a delayed-notification payment. Checkout completes with `payment_status: 'unpaid'` (`processing`); only `checkout.session.async_payment_succeeded`, `invoice.paid` or `charge.succeeded` mean the money arrived. **A subscription can turn `active` while its first debit is still processing**, so never grant access from the subscription status alone.
- A bank can take a SEPA debit back for eight weeks with no questions asked (13 months if unauthorised). Stripe reports it as `charge.dispute.created`; `debitEventOf` reads it as `returned` unless the dispute is a card's. SEPA disputes are final.
- `debitDetailsOf(charge | paymentMethod)` gives the method, the mandate id, the last four digits and the expected debit date. Store the mandate reference and last four, never an IBAN: the payer types it into Stripe Checkout or the Payment Element.
- `debitFailureNextStep(code)` turns Stripe's failure code into `retry` (insufficient funds), `update` (new bank details or mandate) or `contact`.
- `isDebitNoticeDue({ debitDate, today, leadDays, method })` and `isDebitNoticeTimely` plan the pre-notification each SEPA debit needs (amount, date, mandate reference, last four digits, creditor). Stripe sends its own debit emails while you use Stripe's creditor ID.
- `CheckoutRequest.paymentMethods` (Stripe's names) limits a neutral checkout's methods: Stripe's `allowed_payment_method_types` (Stripe API 2026-01-28.clover has no `payment_method_types`, and only offers methods enabled in the Dashboard); Adyen maps `card` and `sepa_debit` to `allowedPaymentMethods`; Paddle and Lemon Squeezy refuse it.
- Connect: a destination charge without `on_behalf_of` debits under the platform's creditor ID and mandate, so enable SEPA on the platform account.

### Card-present payments (Stripe Terminal)

`src/terminal.ts` (also `@stacksjs/payments/terminal`) is the server-driven Terminal flow: a smart reader (WisePOS E, S700, simulated) collects the card while the server holds the PaymentIntent.

```typescript
import { stripeTerminal, terminalChargeState, cardPresentDetails, latestChargeId } from '@stacksjs/payments/terminal'

const terminal = stripeTerminal({ secretKey: env.STRIPE_SECRET_KEY, apiBase: env.STRIPE_API_BASE }) // apiBase: an HTTP double in tests
const place = await terminal.createLocation({ displayName: 'Studio Mitte', address: { line1: 'Torstraße 1', city: 'Berlin', postal_code: '10119', country: 'DE' } }, 'location:12')
const reader = await terminal.registerReader({ registrationCode: 'simulated-wpe', label: 'Front desk', location: place.id })
const intent = await terminal.createPaymentIntent({ amount: 2000, currency: 'eur', onBehalfOf: acct, transferDestination: acct }, 'sale:91')
await terminal.processPaymentIntent(reader.id, intent.id)
// poll (or take terminal.reader.action_succeeded / action_failed):
const outcome = terminalChargeState(await terminal.retrievePaymentIntent(intent.id), await terminal.retrieveReader(reader.id))
// outcome.state: 'waiting' | 'succeeded' | 'failed' (retry on the same PaymentIntent) | 'canceled'
```

- A REST client (form encoding, `Idempotency-Key`, Stripe's error object as `StripeApiError`) rather than the `stripe` SDK: no optional dependency, and `apiBase` lets tests use an HTTP fake.
- It pins `Stripe-Version` to `STRIPE_TERMINAL_API_VERSION` (`2026-09-30.endive`), where a PaymentIntent names its method with `allowed_payment_method_types` (`payment_method_types` is refused). Pass `apiVersion: null` for the account default.
- A declined card leaves the PaymentIntent `requires_payment_method`; process it on the reader again. `cancelReaderAction` takes it off the screen; cancel the PaymentIntent too when the sale is abandoned.
- Refunds of card-present charges are ordinary refunds (`terminal.refund`), except Interac, which needs the card at the reader.
- `cardPresentDetails` reads what a card receipt prints (brand, last four, AID, application name, authorisation code); `latestChargeId` the charge behind a PaymentIntent.
- Simulated readers (`SIMULATED_READER_CODES`, test keys only: `isTestKey`) and `presentPaymentMethod` with a test card number exercise declines.

### Customers

```typescript
// The provider's customer, created on first use: { id, email, name }
const customer = await Payment.getOrCreateCustomer(user)

// Stripe only
const updated = await Payment.updateCustomer(user, { name: 'Jane' })
const deleted = await Payment.deleteCustomer(user)
```

`createOrGetStripeUser()` (what the Stripe driver uses) checks `user.stripe_id` first. If the user has one, it retrieves the customer from Stripe. If the customer was deleted (404 or `deleted: true`), it creates a new one. On creation, it auto-fills `name` and `email` from the user model and calls `user.update({ stripe_id: customer.id })`. Pass Stripe customer create params through `manageCustomer.createOrGetStripeUser(user, params)`.

Additional methods on `manageCustomer`:
- `stripeId(user)` -- returns `user.stripe_id`
- `hasStripeId(user)` -- boolean check
- `createStripeCustomer(user, options)` -- throws if user already has a stripe_id
- `createOrUpdateStripeUser(user, options)` -- creates or updates
- `retrieveStripeUser(user)` -- returns customer or undefined
- `syncStripeCustomerDetails(user, options)` -- updates Stripe with user's name, email, address, locales, metadata

### Payment Methods

```typescript
// The provider's stored methods, default marked: { id, type, brand, last4, expMonth, expYear, isDefault }
const methods = await Payment.paymentMethods(user)

// Detach one, by the provider's id
await Payment.removePaymentMethod(user, 'pm_xxx')

// Stripe only
const pm = await Payment.addPaymentMethod(user, 'pm_xxx')
const customer = await Payment.setDefaultPaymentMethod(user, 'pm_xxx')
const intent = await Payment.createSetupIntent(user, { payment_method_types: ['card'] })
```

`removePaymentMethod()` used to take the local `payment_methods` row id as well; `managePaymentMethod.deletePaymentMethod(user, id)` still does.

`addPaymentMethod()` accepts a string (Stripe PM ID) or Stripe.PaymentMethod object. It attaches the PM to the customer if not already attached, then stores it in the `payment_methods` table with `type`, `last_four`, `brand`, `exp_year`, `exp_month`, `user_id`, `provider_id`.

`setUserDefaultPayment()` accepts a Stripe PM ID string, clears existing `is_default` flags, sets the new default in the database, and updates `invoice_settings.default_payment_method` on the Stripe customer.

`setDefaultPaymentMethod()` accepts a database record ID number.

Additional methods on `managePaymentMethod`:
- `updatePaymentMethod(user, pmId, params)` -- updates PM in Stripe
- `listPaymentMethods(user)` -- queries `payment_methods` table by `user_id`
- `retrievePaymentMethod(user, pmId)` -- by database ID
- `retrieveDefaultPaymentMethod(user)` -- finds where `is_default: true`

### Invoices

```typescript
const invoices = await Payment.getInvoices(user)  // lists with expanded payment_intent.payment_method
const invoice = await Payment.createInvoice('cus_xxx', { description: 'Custom invoice' })
const paid = await Payment.payInvoice('inv_xxx')
```

`getInvoices()` requires the user to have a `stripe_id` and expands `data.payment_intent.payment_method`.

### Products & Prices

```typescript
// Create a product with its price
const { product, price } = await Payment.createProduct('Pro Plan', 2999, {
  currency: 'usd', interval: 'month', description: 'Pro features'
})

// Get a price by Stripe lookup_key
const price = await Payment.getPrice('premium-monthly')

// List active products
const products = await Payment.listProducts({ limit: 10 })
```

`createProduct()` creates the Stripe product, then creates a price linked to it. If `interval` is provided, the price gets `recurring: { interval }`.

Additional methods on `manageProduct`:
- `create(params)`, `retrieve(productId)`, `update(productId, params)`
- `archive(productId)` -- sets `active: false`
- `search(query, params)` -- Stripe product search
- `list(params)` -- defaults to `active: true`

Additional methods on `managePriceExtended`:
- `create(params)`, `retrieve(priceId)`, `update(priceId, params)`
- `list(params)` -- defaults to `active: true`
- `listByProduct(productId, params)` -- prices for a specific product
- `search(query, params)` -- Stripe price search
- `archive(priceId)` -- sets `active: false`

### Coupons & Promo Codes

```typescript
const coupon = await Payment.createCoupon({
  percentOff: 20, duration: 'once', name: 'Holiday Sale', maxRedemptions: 100
})

// Or amount-based: { amountOff: 500, currency: 'usd', duration: 'forever' }

const promo = await Payment.createPromoCode('coupon_xxx', 'SAVE20')
const valid = await Payment.validatePromoCode('SAVE20')  // returns PromotionCode | null
```

`createCoupon()` supports `percentOff`, `amountOff`, `currency`, `duration` ('forever' | 'once' | 'repeating'), `durationInMonths`, `name`, `maxRedemptions`.

Additional methods on `manageCoupon`:
- `retrieve(couponId)`, `update(couponId, params)`, `delete(couponId)`, `list(params)`
- `createPromotionCode(params)` -- wraps `stripe.promotionCodes.create()`
- `retrievePromotionCode(code)` -- lists active promotion codes matching the code string

### Transactions

```typescript
import { manageTransaction } from '@stacksjs/payments'

const tx = await manageTransaction.store(user, productId, {
  brand: 'visa', provider_id: 'pi_xxx', description: 'Purchase', type: 'one-time'
})
const txList = await manageTransaction.list(user)
```

Transactions are stored in the `payment_transactions` table with `name` (from product), `amount` (from product `unit_price`), `brand`, `type`, `provider_id`, `user_id`.

### Webhooks

```typescript
import { Payment } from '@stacksjs/payments'

// Register handlers
Payment.onPaymentIntent({
  succeeded: async (event) => { /* ... */ },
  failed: async (event) => { /* ... */ },
  created: async (event) => { /* ... */ },
  canceled: async (event) => { /* ... */ },
})

Payment.onSubscription({
  created: async (event) => { /* ... */ },
  updated: async (event) => { /* ... */ },
  deleted: async (event) => { /* ... */ },
  trialWillEnd: async (event) => { /* ... */ },
})

Payment.onInvoice({
  paid: async (event) => { /* ... */ },
  paymentFailed: async (event) => { /* ... */ },
  created: async (event) => { /* ... */ },
  finalized: async (event) => { /* ... */ },
})

Payment.onCheckout({
  completed: async (event) => { /* ... */ },
  expired: async (event) => { /* ... */ },
})

Payment.onCharge({
  succeeded: async (event) => { /* ... */ },
  failed: async (event) => { /* ... */ },
  refunded: async (event) => { /* ... */ },
  disputed: async (event) => { /* ... */ },
})

// Process incoming webhook request
const result = await Payment.processWebhook(rawPayload, signatureHeader, {
  secret: 'whsec_xxx', tolerance: 300
})
// Returns: { success: boolean, eventType?: string, error?: string, duplicate?: true }
// Answer 2xx on success (a duplicate is a success), non-2xx otherwise so Stripe retries.

// Low-level: register any event type
Payment.webhook.onWebhookEvent('payment_method.attached', handler)
Payment.webhook.registerWebhookHandlers({ 'payment_intent.succeeded': handler })

// Event data extractors
import { getPaymentIntent, getSubscription, getInvoice, getCheckoutSession, getCharge, getCustomer } from '@stacksjs/payments'
```

Replays run once. Stripe delivers at least once, so `handleWebhookEvent` (and `processWebhook` through it) skips an event whose `evt_` id already ran its handlers and answers `duplicate: true`. The id is recorded only after every handler for it succeeded: a handler that throws leaves the event unrecorded, `processWebhook` reports `success: false`, and the provider's retry runs the handlers again (all of them, so keep each one safe to repeat). A second delivery arriving while the first is still running waits for it; when the first runs in another process it answers with an error (`inProgress: true`) so the provider retries. Events without an id and events with no registered handler are not recorded.

- Store: `payment_webhook_events` under provider `stripe:handlers` (`WEBHOOK_HANDLERS_PROVIDER`), apart from commerce's `stripe` rows so the two paths never skip each other's events. Before the table is migrated it falls back to an in-process memory store with a TTL (warns once). Another database error throws, so `processWebhook` answers failure and Stripe retries.
- Opt out per call with `{ dedupe: false }` (`processWebhook` config or `handleWebhookEvent(event, options)`). Swap the store with `setWebhookEventStore(store)` or per call with `{ store }`; `memoryWebhookEventStore({ ttlSeconds, maxEntries })` and `databaseWebhookEventStore(provider?)` are exported.
- Tolerance: `processWebhook` passes `tolerance` to verification, and the driver path (`paymentDriver().verifyWebhook`) reads `payment.stripe.webhookTolerance`, then `payment.webhook.tolerance`, then Stripe's 300 s default. It used to drop it.

Supported webhook event types: `payment_intent.succeeded`, `payment_intent.payment_failed`, `payment_intent.created`, `payment_intent.canceled`, `customer.subscription.created/updated/deleted`, `customer.subscription.trial_will_end`, `customer.created/updated/deleted`, `invoice.paid/payment_failed/finalized/created`, `checkout.session.completed/expired`, `charge.succeeded/failed/refunded`, `charge.dispute.created/closed`, `payment_method.attached/detached`, `setup_intent.succeeded/setup_failed`, plus any string.

### Setup Products from SaaS Config

Prefer the command; it is what an app author can discover:

```bash
buddy stripe:setup --dry-run   # report the plan of record, write nothing
buddy stripe:setup             # apply it
```

```typescript
import { createStripeProduct, formatSetupReport } from '@stacksjs/payments'

const result = await createStripeProduct({ dryRun: true })
if (!result.isErr)
  console.log(formatSetupReport(result.value).join('\n'))
```

It also creates the coupons in `saas.coupons` with their promotion codes, and
the customer portal configuration in `saas.portal` (see Customer Portal).

This iterates `saas.plans` and reconciles each one against the live account: a
product is matched by name and reused, and each pricing option is matched by its
`lookup_key` (from the `key` field). Prices are immutable in Stripe, so a changed
amount is applied by creating a new price with `transfer_lookup_key: true`, which
moves the key atomically and leaves the superseded price active so existing
subscriptions keep billing.

Re-running is safe and converges. It does not use `products.search` on purpose:
that index is eventually consistent, so a second run inside the lag window would
find nothing and create a duplicate.

### Customer Portal

The Stripe-hosted page where a customer cancels or changes a subscription,
updates their card and downloads invoices.

```typescript
// Customer id, or a user with a stripe_id. Single-use and short-lived:
// create it when the customer clicks, then redirect to session.url.
const session = await Payment.billingPortal('cus_xxx', { returnUrl: 'https://app.example/account' })
```

Declare what the portal allows in `config/saas.ts`, and `buddy stripe:setup`
keeps one configuration in the account to match it:

```typescript
portal: {
  headline: 'Manage your plan',
  returnUrl: 'https://app.example/account', // used when a session names none
  cancel: 'at_period_end',                  // or 'immediately', or false
  paymentMethodUpdate: true,                // default true
  invoiceHistory: true,                     // default true
  emailUpdate: true,                        // default true
  subscriptionUpdate: {
    allowedUpdates: ['price', 'quantity'],
    prorationBehavior: 'always_invoice',
    products: [{
      product: 'prod_xxx',
      prices: ['price_monthly', 'price_yearly'],
      adjustableQuantity: { minimum: 1, maximum: 20 },
    }],
  },
}
```

The configuration is tagged `metadata: { managed_by: 'stacks', stacks_app: <APP_NAME> }`
and found by that tag, so several apps can share one Stripe account without
editing each other's portal. `billingPortal()` uses it, or the account default
when the app declares no portal.

Use Stripe product IDs and price IDs to choose which subscriptions customers can change. Include an `adjustableQuantity` range on each product where customers may change the seat count. Set `subscriptionUpdate: false` to disable the feature. Omit the setting to preserve the portal configuration's existing subscription-update settings.

### Utility Functions

```typescript
Payment.formatAmount(2999, 'usd')   // '$29.99' (uses Intl.NumberFormat)
Payment.formatAmount(1000, 'jpy')   // '¥1,000': JPY has no minor unit
Payment.minorUnitExponent('jpy')    // 0 (Stripe's table on the Stripe driver; ISO 4217 otherwise)
Payment.toCents(29.99)               // 2999, two-decimal currencies only
Payment.toDollars(2999)              // 29.99, two-decimal currencies only
```

### Client-Side Billing (useBillable)

The `storage/framework/defaults/functions/billing/payments.ts` file provides a `useBillable()` composable for frontend billing UI:

```typescript
const { loadCardForm, loadPaymentForm, handleAddPaymentMethod, handlePayment } = useBillable()

await loadCardForm(clientSecret)      // loads Stripe Card Element
await loadPaymentForm(clientSecret)   // loads Stripe Payment Element
await handleAddPaymentMethod(clientSecret, elements)  // confirms card setup
await handlePayment(elements)         // confirms payment
```

`useBillable()` explicitly imports `usePaymentStore` from the default payment
store. Keep that dependency explicit in imported billing modules. Browser
auto-imports are injected into STX script entries and do not become lexical
globals inside the TypeScript modules those entries bundle.

`usePaymentStore()` is a callable wrapper around one STX `defineStore()`
singleton. Its requests resolve the configured API origin, include the current
bearer token, add the CSRF header for writes, and derive mutation route IDs from
the authenticated user. Never restore a fixed localhost port or a hard-coded
user ID.

### Dashboard Billing

`/settings/billing` is a thin route that renders `BillingSettings`. The
component calls `GET /api/dashboard/billing`, an authenticated aggregate Action
registered in `routes/dashboard-api.ts`. Do not call the root `/payments/*`
group from the dashboard: `buddy dev --dashboard` delegates `/api/*` to the
Stacks router and intentionally leaves root GET paths to STX page rendering.

The aggregate always returns persisted `PaymentTransaction` records for the
authenticated user. Subscription and payment-method reads are provider-backed
and may be unavailable when the application User override is not billable.
Render that as an explicit unavailable state, not sample plans or fake cards.

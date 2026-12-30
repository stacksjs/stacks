# Stacks Payments

Stripe Checkout returns default to `config.app.url`. Deployments with a separate
browser frontend can explicitly list its bare origin in
`config.payment.checkoutReturnOrigins`, for example `['https://app.example.com']`.
Only exact HTTP origins are accepted. Paths, credentials and wildcards are refused;
checkout callers cannot supply additional trusted origins.

## Checking a Stripe payment

Import `isFullyCapturedPayment` and `paymentInstrumentFingerprint` from
`@stacksjs/payments/payment-intent` or `@stacksjs/payments`.

```ts
import { isFullyCapturedPayment, paymentInstrumentFingerprint, stripe } from '@stacksjs/payments'

const intent = await stripe.paymentIntents.retrieve(intentId, { expand: ['latest_charge', 'payment_method'] })
const captured = isFullyCapturedPayment(intent, expectedLiveMode)
const fingerprint = paymentInstrumentFingerprint(intent)
```

The capture check requires the full amount on a successful intent with a paid,
undisputed charge in the expected mode and no refunds. Match the intent to the
order, currency, amount and recipient separately. The fingerprint is an opaque
provider value from an expanded card or SEPA method and can be null.

## Reviewing reversals

Use `reversalUrgency(row)`, `sortReversalsByUrgency(rows)` and
`summarizeReversals(rows)` from `@stacksjs/payments/reversals` for a consistent
queue. Closed disputes and those already under review can retain an old
evidence deadline. The helpers exclude those deadlines from alerts and still
include any withdrawn money in the currency totals.

## 🧪 Testing

```bash
bun test
```

## 📈 Changelog

Please see our [releases](https://github.com/stacksjs/stacks/releases) page for more information on what has changed recently.

## 🚜 Contributing

Please review the [Contributing Guide](https://github.com/stacksjs/contributing) for details.

## 🏝 Community

For help, discussion about best practices, or any other conversation that would benefit from being searchable:

[Discussions on GitHub](https://github.com/stacksjs/stacks/discussions)

For casual chit-chat with others using this package:

[Join the Stacks Discord Server](https://stacksjs.com/discord)

## 🙏🏼 Credits

Many thanks to the following core technologies & people who have contributed to this package:

- [Chris Breuer](https://github.com/chrisbbreuer)
- [All Contributors](../../contributors)

## 📄 License

The MIT License (MIT). Please see [LICENSE](https://github.com/stacksjs/stacks/tree/main/LICENSE.md) for more information.

Made with 💙

## Direct-charge financial reconciliation

`directChargeFinancials(paymentIntentId, originalAccount)` reads canonical provider facts on the payment's original connected account. It returns the successful charge, every refund and dispute, its application fee and fee refunds, and their balance transactions. Platform fee reads stay on the platform. All lists are paginated, ownership is verified, and incomplete pagination fails. Importing the helper does not initialize Stripe.

Call after acquiring the application's payment lock. Persist immutable movement IDs with their account scope, and use the normal durable queue to retry `DirectChargeFinancialsPendingError`: fees and balance transactions can appear asynchronously. A missing fee is never inferred to be zero. Do not expose the returned Stripe objects in public responses.

Balance amounts, fees and net remain in their actual settlement currency with the provider exchange rate. Contributor allocations belong in their own presentment-currency ledger; a dispute status alone does not prove reinstatement, and a charge refund does not prove that the application fee was returned.

`directChargeFeeAmounts(facts)` uses the application fee's canonical `amount_refunded` in its declared currency. Individual fee refunds can settle in another currency; their amounts are never added across currencies. When the fee and charge share a currency, partial and full returns are exact. When they differ, only a fully retained or fully returned fee establishes exact presentment cents; partial returns require review without an inferred exchange rate. See Stripe's [application fee object](https://docs.stripe.com/api/application_fees/object).

References: [direct charges](https://docs.stripe.com/connect/direct-charges), [refund pagination](https://docs.stripe.com/api/refunds/list), [disputes](https://docs.stripe.com/api/disputes/list), [application fees](https://docs.stripe.com/api/application_fees/list).

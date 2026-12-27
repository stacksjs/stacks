---
name: stacks-commerce
description: Use for e-commerce - products, carts, orders, coupons, discounts, upsells, shipping, tax.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Commerce

Comprehensive e-commerce module with 21 sub-modules in the `commerce` namespace and 41 models. Enable via `buddy commerce:install` (`config/commerce.ts`).

## Disclosed References

Load only when your task touches that area:

- [Commerce Models, Discounts, Upsells, Live Tracking, and German Tills](references/money-tracking-and-tills.md) - model catalog, `commerce.discounts` engine, `commerce.upsells`, storefront pricing & `tracking_token`, `commerce.shippings.tracking`, German TSE/fiskaly/DSFinV-K tills, and tax/inventory helpers.

## Key Paths and Namespace

- Core source: `storage/framework/core/commerce/src/`
- Default models & functions: `storage/framework/defaults/app/Models/commerce/`, `storage/framework/defaults/functions/commerce/`

```typescript
import { commerce } from '@stacksjs/commerce'
// Sub-modules: products, carts, orders, customers, coupons, discounts, upsells,
// payments, giftCards, auctions, shippings, tax, waitlists, restaurant, devices, receipts, errors
```

Each sub-module exposes `fetchAll`, `fetchById`, `store`/`bulkStore`, `update`/`bulkUpdate`, `destroy`/`bulkDestroy`. Software licensing lives in `commerce.licensing` (see `stacks-licensing`); payments run through `@stacksjs/payments` (`POST /webhooks/payments`, unmatched events queue in `unmatched_payment_events` - see `stacks-payments`).

## Atomic Money Paths (Single Conditional UPDATE)

Never implement redemptions or refunds as read-check-write; always use the atomic SQL helpers:

- **Coupons:** `const res = await commerce.coupons.redeem(couponId)` (`!res.ok` -> `'not-found' | 'inactive' | 'expired' | 'limit-reached'`).
- **Gift cards:** `await commerce.giftCards.updateBalance(cardId, -25)` (redeem, requires `ACTIVE`, floors at 0 -> `USED`) or `+50` (reload, requires `ACTIVE` or `isReloadable` `USED`; `deactivate(id)` is terminal).
- **Refunds (integer minor units / cents):** `orders.refundOrder(input)` refunds an order through the gateway. When the gateway gives no answer it throws `RefundUnconfirmedError` and keeps the amount reserved: the default `Commerce/RetryUnconfirmedRefundsJob` repeats it under its key, so pass `refundPayment: orders.refundWith(paymentDriver())` or send `idempotencyKey` on unchanged. Settle one that cannot be repeated (Paddle, Lemon Squeezy, older than 23 hours) with `orders.resolveRefund(id, outcome)`. `payments.recordRefund(id, amount, { idempotencyKey, providerRefundId })` records a refund already made at the processor, in the same ledger. An order status of `REFUNDED` cannot be written directly.

## Gotchas

- **Raw SQL dialect portability (`src/tests/sql-dialect-portability.test.ts`):** never write literal `?` placeholders or `is_active = 1` in raw SQL (both pass on SQLite and break on Postgres). Use `sqlHelpers(dialect).param(n)` and `.boolTrue` / `.boolFalse`.
- **Reading inserted IDs:** use `insertedId(result)` from `utils/inserted-id` (SQLite `lastInsertRowid`, MySQL `insertId`, Postgres `RETURNING`/UUID). Never read `numInsertedOrUpdatedRows` as an ID (`mutationCount` is for counts).
- **`fetchById` returns raw snake_case rows** in most sub-modules even when the declared model type is camelCase; do not assume camelCase properties without normalizing.
- **Directory modules have no subpath:** import `upsells` through `@stacksjs/commerce`, not `@stacksjs/commerce/upsells` (single-file subpaths like `@stacksjs/commerce/discounts/engine` work).
- **Store money in integer minor units (cents):** never floats.
- **Adding a sub-module to `commerce`:** update `tests/commerce.test.ts` exact key-set assertion (`restaurant` re-exports from `waitlists/restaurant`).

## Downstream

> Touching a money path? Pair with `/stacks-tdd`, `/stacks-review`, and `/stacks-payments`.

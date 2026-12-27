# Commerce Models, Discounts, Upsells, Live Tracking, and German Tills

Deep reference for `stacks-commerce`. Load when inspecting commerce models, pricing discounts (`commerce.discounts`), post-purchase upsells (`commerce.upsells`), storefront pricing/order keys, live delivery tracking (`commerce.shippings.tracking`), German KassenSichV/fiskaly/DSFinV-K tills, or tax/restock helpers.

## Table of Contents

- [Commerce models overview](#commerce-models-overview)
- [Discounts and post-purchase upsells](#discounts-and-post-purchase-upsells)
- [Default storefront and carts](#default-storefront-and-carts)
- [Live delivery tracking (`commerce.shippings.tracking`)](#live-delivery-tracking-commerceshippingstracking)
- [German tills (fiskaly, KassenSichV, DSFinV-K)](#german-tills-fiskaly-kassensichv-dsfinv-k)
- [Tax input and inventory restock helpers](#tax-input-and-inventory-restock-helpers)

## Commerce models overview

Key built-in models under `storage/framework/defaults/app/Models/commerce/`:

- **Catalog:** `Product`, `ProductVariant` (minor-unit `price`/`compareAtPrice`; `null` inherits product; `null` inventoryCount = untracked), `ProductUnit`, `Category`, `Manufacturer`, `Review`, `WaitlistProduct`.
- **Checkout & orders:** `Cart`, `CartItem`, `Order`, `OrderItem`, `Customer`, `Receipt`, `TaxRate`.
- **Promotions & loyalty:** `Coupon`, `Discount` (automatic or code: `percentage` | `fixed_amount` | `buy_x_get_y` | `volume` | `free_shipping`), `PostPurchaseOffer`, `PostPurchaseOfferResponse`, `GiftCard`.
- **Fulfillment & licenses:** `ShippingRate`, `DeliveryRoute`, `DeliveryStop`, `Courier`, `CourierPing`, `DigitalDelivery`, `LicenseKey` (see `stacks-licensing`).

## Discounts and post-purchase upsells

- **Discounts (`@stacksjs/commerce/discounts/engine`, browser-safe; guide `docs/guide/commerce/discounts.md`):**
  ```ts
  const priced = await commerce.discounts.price({ lines, codes, shipping })
  await commerce.discounts.redeemApplied(priced.applied) // atomic SQL limit check
  ```
  `code: null` = automatic. Classes (`product`/`order`/`shipping`) combine only when each `combinesWith` the other. Rule IDs: `discount:<id>` / `coupon:<id>` (`ruleFromDiscount` / `ruleFromCoupon`).
- **Post-purchase upsells (`commerce.upsells`; guide `docs/guide/commerce/upsells.md`):**
  ```ts
  const offers = await commerce.upsells.presentOffers(order.id)
  await commerce.upsells.acceptOffer({
    orderId, offerId, productId, variantId, quantity,
    charge: commerce.upsells.chargeDefaultMethod(paymentDriver(), payer), // or chargeWith, or 'collect-later'
  })
  ```
  Claims pending row + reserves stock in one tx (unique `(order, offer, product)`), charges outside the tx with a per-claim idempotency key, then commits order item/payment/totals in one tx. `requires_action` (3DS) completes via `handleCommercePaymentEvent`; the default `Commerce/ReleaseStaleUpsellsJob` calls `releaseStalePending()` for abandoned prompts.
- Dashboard pages: `/commerce/discounts` and `/commerce/upsells` (dedicated pages; answered offers return 409 on delete).

## Default storefront and carts

- Pricing runs through `app/Storefront/StorefrontPricing.ts`; `PlaceOrderAction` uses `orders.placeOrder` (atomic, stock-guarded, idempotent per cart).
- `/orders/{id}` requires `?key=<orders.tracking_token>` (`app/Storefront/OrderKey.ts`) - never link by ID alone.
- `commerce.orders` (`orders/guards.ts`) includes `cleanupAbandonedCarts({ olderThanDays, limit })`, run nightly by the default `Commerce/CleanupAbandonedCartsJob` for `commerce.cartRetentionDays` (90; `false` keeps all).
- `dispatchAbandonedCartRecovery()` announces a cart once per abandonment: it claims the cart by copying `updated_at` to `carts.recovery_announced_for`, and releases the claim if `onRecoverable` throws. Any write that moves `updated_at` later counts as the shopper coming back.

## Live delivery tracking (`commerce.shippings.tracking`)

```ts
const { tracking } = commerce.shippings
const stop = await tracking.assignStop({ deliveryRouteId, orderId, address, latitude, longitude })
await tracking.startRoute(deliveryRouteId)
await tracking.startStop(stop.id)       // order -> OUT_FOR_DELIVERY
await tracking.recordCourierPing({ courierId, latitude, longitude, speed, accuracy })
await tracking.completeStop(stop.id)    // order -> DELIVERED
```

- `recordCourierPing` appends `courier_pings`, updates courier position, recomputes ETA, broadcasts `delivery:position` to private realtime channels (`order.{id}`, `delivery-route.{id}`), and latches `delivery:nearby` / `delivery:arrived` events once (fixes worse than 250m accuracy are stored without moving position or tripping thresholds).
- High-frequency positions go ONLY to `@stacksjs/realtime`; state changes go to `@stacksjs/events` (`delivery:assigned|started|nearby|arrived|completed|failed`).
- Geodesy exports: `distanceInMeters`, `bearingInDegrees`, `estimateSecondsRemaining`, `isWithin`, `hasCoordinates`.

## German tills (fiskaly, KassenSichV, DSFinV-K)

Three pure modules (rules only, not legal certification):

- `@stacksjs/commerce/fiskaly`: `fiskalySignDe`, `provisionTss`, `startTransaction`, `finishTransaction` (`FiskalyError.outage` signals unsigned outage mode; serials forbid `_` and `/`).
- `@stacksjs/commerce/kassensichv`: `DE_VAT_KEYS` (1=19%, 2=7%, 5/6/7=0%), `processData`, `fiskalyReceiptFor`, `receiptQrCode` (`V0;...`), `receiptVatLines`, `TSE_FAILURE_NOTICE`.
- `@stacksjs/commerce/dsfinvk`: `DSFINVK_TABLES` (DSFinV-K 2.4), `dsfinvkExport(closings)` -> CSVs + `index.xml` + DTD (throws `DsfinvkError` on invalid rows; zip via `zipEntries` in `@stacksjs/storage`). Gross minor-unit cents; refunds are negative receipts referencing the sale.

## Tax input and inventory restock helpers

- `@stacksjs/commerce/tax-input`: `parseSalesTaxSetup(body, { maxRate?, maxRates? })`, `parseTaxRateWriteData`.
- `@stacksjs/commerce/inventory`: `restockedQuantity(current, units, maximum?)`; `commerce.products.items.restock(id, units)` runs under a row lock.

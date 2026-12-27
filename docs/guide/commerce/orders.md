---
title: Commerce Orders
description: "The Orders module in the Commerce package provides a robust set of functions to manage and interact with your order data. This guide will walk you through ..."
---
# Orders

The Orders module in the Commerce package provides a robust set of functions to manage and interact with your order data. This guide will walk you through the various operations you can perform with orders.

## Getting Started

First, import the orders functionality from the Commerce package:

```ts
import { orders } from '@stacksjs/commerce'
```

## Fetching Orders

The Commerce package provides several methods to fetch orders:

### Fetch All Orders

```ts
const allOrders = await orders.fetchAll()
// Optionally limit the number of orders
const limitedOrders = await orders.fetchAll(10)
```

### Fetch Recent Orders

```ts
const recentOrders = await orders.fetchRecent(10) // Get last 10 orders
```

### Fetch a Single Order

```ts
const order = await orders.fetchById(1) // Replace 1 with the actual order ID
```

### Fetch Order Statistics

```ts
const stats = await orders.fetchStats()
```

### Compare Orders by Period

```ts
const comparison = await orders.compareOrdersByPeriod(30) // Compare last 30 days
```

### Calculate Order Metrics

```ts
const metrics = await orders.calculateOrderMetrics(30) // Last 30 days
```

### Fetch Daily Order Trends

```ts
const trends = await orders.fetchDailyOrderTrends(30) // Last 30 days
```

## Managing Orders

### Store a New Order

```ts
const newOrder = await orders.store({
  customer_id: 1,
  total_amount: 99.99,
  status: 'PENDING',
  order_type: 'STANDARD',
  // ... other order attributes
})
```

### Update an Order

```ts
const updatedOrder = await orders.update(1, {
  total_amount: 149.99,
  status: 'PROCESSING',
})
```

### Update Order Status

```ts
const updatedOrder = await orders.updateStatus(1, 'SHIPPED')
```

Only the steps an order can really take are allowed; any other throws `InvalidOrderTransitionError`. Cancelling an order gives its stock back, and reopening a cancelled one takes it again, or throws `OrderStockUnavailableError` when it has been sold. `REFUNDED` and `PARTIALLY_REFUNDED` cannot be set by hand: refund the order with `orders.refundOrder()`, or record a refund made at the processor with `payments.recordRefund()`.

### Refund an Order

```ts
import { orders } from '@stacksjs/commerce'
import { paymentDriver } from '@stacksjs/payments'

await orders.refundOrder({
  orderId: 1,
  amountCents: 1500, // Omit to refund everything that is left
  restockItems: true,
  refundPayment: orders.refundWith(paymentDriver()),
})
```

`orders.refundWith(driver)` refunds through a payment driver. A `refundPayment` of your own must send its `idempotencyKey` to the provider unchanged, and the same request each time it is called for the same refund.

#### When the provider does not answer

A timeout, or a process that dies partway, leaves a refund that may or may not have been made. `refundOrder()` throws `RefundUnconfirmedError`, and the amount stays reserved so it cannot be refunded twice. The provider's webhook settles it, and so does the default job `Commerce/RetryUnconfirmedRefundsJob`: every ten minutes it asks the provider again, under the refund's own key, about refunds unanswered for ten minutes.

| Provider | What the job does |
|---|---|
| Stripe, Adyen | Repeats the refund. The provider recognises the key and answers for the first one |
| Paddle, Lemon Squeezy | Never repeats it, because they take no key and could refund twice |
| Your own driver | Repeats it only when `capabilities` has `idempotentRefunds` |

The refund goes to the provider recorded on the payment (`payment_provider`), or to `config.payment.driver` when none is. A refund that cannot be repeated, or is still open after 23 hours, is left for you: look it up at the provider and record what happened.

```ts
await orders.resolveRefund(refundId, 'succeeded') // or 'failed', which makes the amount refundable again
```

### Commerce Jobs

The scheduler (`buddy schedule:run`) runs these while `enabled` is `true` in `config/commerce.ts`:

| Job | Runs | What it does |
|---|---|---|
| `Commerce/ReleaseExpiredHoldsJob` | Every 5 minutes | Marks checkout stock holds whose time is up as expired |
| `Commerce/RetryUnconfirmedRefundsJob` | Every 10 minutes | Settles refunds the provider never answered for |
| `Commerce/ReleaseStaleUpsellsJob` | Every 10 minutes | Gives up on [post-purchase offers](/guide/commerce/upsells) unpaid for an hour and puts their stock back |
| `Commerce/CleanupAbandonedCartsJob` | Daily at 04:15 | Deletes carts untouched for `cartRetentionDays` (90) |
| `Commerce/DispatchAbandonedCartRecoveryJob` | Hourly, once `cartRecovery` is `true` | Announces [abandoned carts](#abandoned-cart-recovery) |

A run is skipped while the last one is still going, on this server or another. Each job does nothing when its tables are not migrated, and the refund job does nothing without a payment provider.

Carts are deleted with their lines, whatever their status. Set `cartRetentionDays` in `config/commerce.ts` to keep them for longer, or to `false` to keep them all.

To change a job, put your own at the same path under `app/Jobs`. It replaces the default: `rate` changes when it runs, and `enabled: false` turns it off.

```ts
// app/Jobs/Commerce/CleanupAbandonedCartsJob.ts
import { Job } from '@stacksjs/queue'

export default new Job({
  name: 'Commerce/CleanupAbandonedCartsJob',
  enabled: false,
})
```

Scheduling a job by name in `app/Scheduler.ts` also replaces the framework's timing.

#### Abandoned Cart Recovery

Set `cartRecovery: true` in `config/commerce.ts` to have `commerce:cart.abandoned` emitted for carts with items that nobody has touched for an hour. The event carries the `cart`, a signed recovery `token` and when it `expiresAt`. The framework sends nothing itself: listen for the event and write to the shopper.

Each cart is announced once, on however many servers the scheduler runs. If the shopper comes back, changes the cart and leaves it for another hour, that is a new abandonment and is announced again. Looking at the cart without changing it is not.

If a listener throws, or none is registered, the next run announces the cart again until it is 72 hours old. With several listeners, all of them hear it again. If the server stops while a listener is running, that cart is not announced again, since the shopper may already have been written to.

A listener may write to the cart row itself. A job it queues should leave the row's `updated_at` alone, because a later change looks like the shopper coming back.

The job needs `CART_RECOVERY_SECRET` or `APP_KEY` to sign tokens, and the `recovery_announced_for` column on `carts` to remember what it announced. Without the column it announces nothing and logs a warning: run `./buddy migrate`.

`dispatchAbandonedCartRecovery()` from `@stacksjs/commerce` follows the same rules when you call it yourself with your own `onRecoverable`. Without the column it throws `CartRecoveryNotMigratedError`.

### Update Delivery Information

```ts
const updatedOrder = await orders.updateDeliveryInfo(1, {
  delivery_address: '123 Main St',
  estimated_delivery_time: '2024-03-15',
})
```

### Delete Orders

Single order deletion:

```ts
await orders.destroy(1) // Replace 1 with the order ID to delete
```

Soft delete (cancels the order, gives its stock back, and throws for one already delivered or refunded):

```ts
await orders.softDelete(1) // Replace 1 with the order ID to soft delete
```

Bulk deletion:

```ts
await orders.bulkDestroy([1, 2, 3]) // Array of order IDs to delete
```

Bulk soft delete:

```ts
await orders.bulkSoftDelete([1, 2, 3]) // Array of order IDs to soft delete
```

## Exporting Orders

The module provides functions for exporting order data:

```ts
// Download orders
await orders.downloadOrders()

// Export orders
await orders.exportOrders()

// Store orders export
await orders.storeOrdersExport()
```

## API Endpoints

The Orders module provides RESTful API endpoints for managing orders. All endpoints are prefixed with `/commerce`.

```
GET    /commerce/orders              # List all orders
POST   /commerce/orders              # Create a new order
GET    /commerce/orders/{id}         # Get a specific order
PATCH  /commerce/orders/{id}         # Update an order
DELETE /commerce/orders/{id}         # Delete an order
GET    /commerce/orders/stats        # Get order statistics
GET    /commerce/orders/metrics      # Get order metrics
GET    /commerce/orders/trends       # Get daily order trends
GET    /commerce/orders/export       # Export orders
```

### Example Usage

```ts
// List all orders
const response = await fetch('/commerce/orders')
const orders = await response.json()

// Create a new order
const response = await fetch('/commerce/orders', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({
    customer_id: 1,
    total_amount: 99.99,
    status: 'PENDING',
    order_type: 'STANDARD',
  }),
})
const newOrder = await response.json()

// Get a specific order
const response = await fetch('/commerce/orders/1')
const order = await response.json()

// Update an order
const response = await fetch('/commerce/orders/1', {
  method: 'PATCH',
  headers: {
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({
    status: 'PROCESSING',
    total_amount: 149.99,
  }),
})
const updatedOrder = await response.json()

// Delete an order
await fetch('/commerce/orders/1', {
  method: 'DELETE',
})
```

### Response Format

A successful response includes the order data with all its attributes:

```json
{
  "id": 1,
  "uuid": "550e8400-e29b-41d4-a716-446655440000",
  "customer_id": 1,
  "total_amount": 99.99,
  "status": "PENDING",
  "order_type": "STANDARD",
  "delivery_address": "123 Main St",
  "estimated_delivery_time": "2024-03-15T00:00:00.000Z",
  "created_at": "2024-01-01T00:00:00.000Z",
  "updated_at": "2024-01-01T00:00:00.000Z",
  "items": [
    {
      "id": 1,
      "order_id": 1,
      "product_id": 1,
      "quantity": 2,
      "price": 49.99
    }
  ]
}
```

## Error Handling

The Orders module includes built-in error handling for common scenarios:

- Attempting to update or delete a non-existent order will throw an appropriate error
- Invalid order status updates will throw an error
- All database operations are wrapped in try-catch blocks to provide meaningful error messages
- Soft delete operations ensure order history is maintained while marking orders as cancelled

This documentation covers the basic operations available in the Orders module. Each function is type-safe and returns properly typed responses, making it easy to work with in TypeScript environments.

/**
 * Commerce → events bus integration (stacksjs/stacks#1879 Co-18).
 *
 * Background: orders moved through created → paid → shipped →
 * delivered states with no `events.dispatch(...)` calls. Every
 * downstream service (email confirmation, inventory replenishment,
 * analytics, fraud detection) had to poll the orders table because
 * there was no subscription path. The framework's event bus from
 * `@stacksjs/events` has been ready since #1878 — commerce just
 * wasn't wired into it.
 *
 * This module wraps the dispatch calls so they:
 *   - Lazy-import the events package so commerce stays usable in
 *     environments that don't load it (CLI scripts, migrations)
 *   - Silently no-op when the events package isn't installed
 *   - Use a structured payload shape callers can subscribe with type safety
 *   - Never throw — emission failures shouldn't abort the order write
 *
 * Status-transition guard (stacksjs/stacks#1879 Co-4) lives here
 * too so the rules are co-located with the events they trigger.
 */

export type OrderStatus =
  | 'PENDING'
  | 'PROCESSING'
  | 'SHIPPED'
  | 'OUT_FOR_DELIVERY'
  | 'DELIVERED'
  | 'CANCELLED'
  | 'PARTIALLY_REFUNDED'
  | 'REFUNDED'

/**
 * Thrown when an order status change violates the allowed state machine
 * transitions (e.g. `SHIPPED -> PENDING` or `REFUNDED -> PROCESSING`).
 */
export class InvalidOrderTransitionError extends Error {
  readonly from: string
  readonly to: string

  constructor(from: string, to: string, message?: string) {
    super(message ?? `Illegal order transition ${from} -> ${to}`)
    this.name = 'InvalidOrderTransitionError'
    this.from = from
    this.to = to
  }
}

/**
 * Whitelisted state transitions. Forward-only progressions and
 * branch-to-cancel/refund from any non-terminal state. SHIPPED →
 * PENDING and similar nonsense are rejected.
 *
 * REFUNDED is terminal — nothing transitions out of it.
 * PARTIALLY_REFUNDED may continue fulfilling or proceed to full REFUNDED.
 * CANCELLED can be re-entered (rare admin recovery), so we allow
 * CANCELLED → PROCESSING.
 */
const TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  PENDING: ['PROCESSING', 'CANCELLED'],
  PROCESSING: ['SHIPPED', 'OUT_FOR_DELIVERY', 'CANCELLED', 'PARTIALLY_REFUNDED', 'REFUNDED'],
  // A courier hands off to a last-mile driver; a local kitchen or dispensary
  // skips SHIPPED entirely and goes straight out on its own van. Both routes
  // into OUT_FOR_DELIVERY are legal.
  SHIPPED: ['OUT_FOR_DELIVERY', 'DELIVERED', 'PARTIALLY_REFUNDED', 'REFUNDED'],
  // On the vehicle. A failed drop returns it to the depot, so falling back to
  // SHIPPED has to stay legal, or a missed delivery has nowhere to go.
  OUT_FOR_DELIVERY: ['DELIVERED', 'SHIPPED', 'CANCELLED', 'PARTIALLY_REFUNDED', 'REFUNDED'],
  DELIVERED: ['PARTIALLY_REFUNDED', 'REFUNDED'], // post-delivery refund is the only legal exit
  CANCELLED: ['PROCESSING'], // admin recovery — rare but supported
  PARTIALLY_REFUNDED: ['SHIPPED', 'OUT_FOR_DELIVERY', 'DELIVERED', 'PARTIALLY_REFUNDED', 'REFUNDED'],
  REFUNDED: [], // terminal
}

/**
 * Check whether `from → to` is a legal status transition
 * (stacksjs/stacks#1879 Co-4). Use in `update` / `updateStatus` to reject
 * illegal jumps like SHIPPED → PENDING before they hit the database.
 */
export function canTransition(from: OrderStatus, to: OrderStatus): boolean {
  if (from === to) return true // no-op

  return TRANSITIONS[from]?.includes(to) ?? false
}

/**
 * Best-effort event dispatch. Catches the lazy-import miss (events
 * package not installed) and any per-listener throw — order writes
 * MUST NOT depend on the events bus's health.
 */
async function emitOrderEvent(eventName: string, payload: Record<string, unknown>): Promise<void> {
  try {
    const mod = await import('@stacksjs/events').catch(() => null)
    if (!mod) return

    const dispatch = (mod as { dispatch?: (t: string, p: unknown) => void }).dispatch
    if (typeof dispatch !== 'function') return

    dispatch(eventName, payload)
  }
  catch {
    // Swallow — the events bus is a notification side-channel, not
    // the source of truth. A listener that throws shouldn't be able
    // to abort an order write. The events package itself logs handler
    // errors via #1876 O-2 / #1878 E-1 paths.
  }
}

/** Emit `order:created` after a successful placeOrder / store call. */
export async function emitOrderCreated(order: Record<string, unknown>): Promise<void> {
  await emitOrderEvent('order:created', { order })
}

/** Emit `order:paid` after payment confirmation lands. */
export async function emitOrderPaid(order: Record<string, unknown>, payment?: Record<string, unknown>): Promise<void> {
  await emitOrderEvent('order:paid', { order, payment })
}

/**
 * Emit `order:payment_needs_refund` when a provider took money for an order
 * that is cancelled and cannot be opened again.
 */
export async function emitOrderPaymentNeedsRefund(order: Record<string, unknown>, reason: string): Promise<void> {
  await emitOrderEvent('order:payment_needs_refund', { order, reason })
}

/** Emit `order:refund_failed` when the provider turned down a refund it had accepted. */
export async function emitOrderRefundFailed(order: Record<string, unknown>, amount: number, reason: string): Promise<void> {
  await emitOrderEvent('order:refund_failed', { order, amount, reason })
}

/** Emit `order:shipped` after fulfillment marks the order shipped. */
export async function emitOrderShipped(order: Record<string, unknown>): Promise<void> {
  await emitOrderEvent('order:shipped', { order })
}

/** Emit `order:out_for_delivery` when the order is loaded onto a vehicle. */
export async function emitOrderOutForDelivery(order: Record<string, unknown>): Promise<void> {
  await emitOrderEvent('order:out_for_delivery', { order })
}

/** Emit `order:delivered` after the carrier confirms delivery. */
export async function emitOrderDelivered(order: Record<string, unknown>): Promise<void> {
  await emitOrderEvent('order:delivered', { order })
}

/** Emit `order:cancelled` on cancellation (pre- or post-payment). */
export async function emitOrderCancelled(order: Record<string, unknown>, reason?: string): Promise<void> {
  await emitOrderEvent('order:cancelled', { order, reason })
}

/** Emit `order:partially_refunded` after a partial refund settles. */
export async function emitOrderPartiallyRefunded(order: Record<string, unknown>, refundAmount?: number): Promise<void> {
  await emitOrderEvent('order:partially_refunded', { order, refundAmount })
}

/** Emit `order:refunded` after a full refund settles. */
export async function emitOrderRefunded(order: Record<string, unknown>, refundAmount?: number): Promise<void> {
  await emitOrderEvent('order:refunded', { order, refundAmount })
}

/**
 * Convenience dispatch keyed by status. Used from `updateStatus`
 * so a single function fires the right event for whichever status
 * we just transitioned into.
 */
export async function emitForStatus(status: OrderStatus, order: Record<string, unknown>): Promise<void> {
  switch (status) {
    case 'PROCESSING': return emitOrderPaid(order)
    case 'SHIPPED': return emitOrderShipped(order)
    case 'OUT_FOR_DELIVERY': return emitOrderOutForDelivery(order)
    case 'DELIVERED': return emitOrderDelivered(order)
    case 'CANCELLED': return emitOrderCancelled(order)
    case 'PARTIALLY_REFUNDED': return emitOrderPartiallyRefunded(order)
    case 'REFUNDED': return emitOrderRefunded(order)
    // PENDING fires no event — the initial state is already covered
    // by `order:created` from the placeOrder path.
    case 'PENDING':
    default:
  }
}

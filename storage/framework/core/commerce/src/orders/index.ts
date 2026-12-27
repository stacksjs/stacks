export {
  bulkDestroy,
  bulkSoftDelete,
  destroy,
  softDelete,
} from './destroy'

export {
  downloadOrders,
  exportOrders,
  storeOrdersExport,
} from './export'

export {
  calculateOrderMetrics,
  compareOrdersByPeriod,
  fetchAll,
  fetchById,
  fetchDailyOrderTrends,
  fetchRecent,
  fetchStats,
} from './fetch'

export {
  store,
} from './store'

// Atomic order placement (stacksjs/stacks#1879 Co-1).
// Wraps order + lines + payment + inventory + idempotency in a
// single transaction so any failure rolls back the rest.
export { findOrderByIdempotencyKey, placeOrder } from './place-order'
export type { PlaceOrderInput, PlaceOrderLineItem, PlaceOrderResult } from './place-order'
export { OrderStockUnavailableError, transitionStatus } from './transition'
export type { OrderTransitionOptions } from './transition'

// Event bus integration + status-transition state machine
// (stacksjs/stacks#1879 Co-18, Co-4). Emit helpers fire
// order:created / order:paid / order:shipped / order:delivered /
// order:cancelled / order:refunded for downstream subscribers;
// `canTransition` rejects illegal state changes.
export {
  canTransition,
  emitForStatus,
  emitOrderCancelled,
  emitOrderCreated,
  emitOrderDelivered,
  emitOrderPaid,
  emitOrderPaymentNeedsRefund,
  emitOrderPartiallyRefunded,
  emitOrderRefunded,
  emitOrderRefundFailed,
  emitOrderShipped,
  InvalidOrderTransitionError,
} from './events'
export type { OrderStatus } from './events'

export {
  update,
  updateDeliveryInfo,
  updateStatus,
} from './update'
export type { UpdateOrderOptions } from './update'

// Full & partial order refund orchestration.
export { RefundIncompleteError, RefundNotMadeError, refundOrder, REFUNDS_SCHEMA_SQL, RefundUnconfirmedError, resolveRefund, retryUnconfirmedRefunds } from './refund'
export type {
  RefundOrderInput,
  RefundOrderResult,
  RefundPart,
  RefundPaymentContext,
  RefundPaymentResponse,
  RefundRestockItem,
} from './refund'
export { refundWith } from './refund-with'

// Abandoned cart recovery discovery, signed tokens, and dispatch.
export {
  CartRecoveryNotMigratedError,
  createCartRecoveryToken,
  dispatchAbandonedCartRecovery,
  findRecoverableCarts,
  verifyCartRecoveryToken,
} from './abandoned-cart'
export type {
  AbandonedCartDispatchResult,
  CartRecoveryTokenVerification,
  DispatchAbandonedCartRecoveryOptions,
  FindRecoverableCartsOptions,
  RecoverableCart,
  RecoverableCartDispatchPayload,
} from './abandoned-cart'

// Payment webhook handling (stacksjs/stacks#1879 Co-17, #665): pass each event
// the payment driver's verifyWebhook() returns to handleCommercePaymentEvent().
export {
  handleCommercePaymentEvent,
  handlePaymentFailed,
  handlePaymentSucceeded,
  handleRefundFailed,
  handleRefundSucceeded,
  receivePaymentWebhook,
} from './webhook'

// Payment events that arrived before their payment was stored.
export { applyAllUnmatchedPaymentEvents, applyUnmatchedPaymentEvents } from './unmatched-events'

// Server-side cart-to-order total recompute (stacksjs/stacks#1879 Co-13).
// Apps pre-flight the cart through this before placeOrder to detect
// client-supplied drift and reject "price changed" cases.
export { recomputeOrderTotals } from './totals'
export type {
  RecomputeLineItem,
  RecomputeOrderInput,
  RecomputeOrderResult,
} from './totals'

// Cart / order policy guards (stacksjs/stacks#1879 Co-7, Co-14, Co-15).
// Pre-flight the cart through these before placeOrder; abandoned-
// cart cleanup runs as a scheduled job.
export {
  cleanupAbandonedCarts,
  validateCartQuantities,
  validateCouponStacking,
  validateQuantityBounds,
} from './guards'
export type {
  CleanupAbandonedCartsOptions,
  CleanupAbandonedCartsResult,
  CouponStackingPolicy,
  CouponStackingResult,
  QuantityBoundsResult,
} from './guards'

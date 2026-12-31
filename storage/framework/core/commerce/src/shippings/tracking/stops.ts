import type { OrderStatus } from '../../orders/events'
import { randomUUIDv7 } from 'bun'
import { db, enqueueAfterCommit, lockRow, sqliteWriteOptions } from '@stacksjs/database/runtime'
import {
  emitDeliveryAssigned,
  emitDeliveryCompleted,
  emitDeliveryFailed,
  emitDeliveryStarted,
} from './events'

/**
 * Stop lifecycle.
 *
 * Every state change a courier makes goes through one of these, so the order's
 * status, the stop's timestamps and the outgoing events stay in step. Writing
 * `delivery_stops.status` directly works and is how a tracking page ends up
 * saying "out for delivery" about an order that was delivered ten minutes ago.
 *
 * The order status is kept in lockstep on purpose: `OUT_FOR_DELIVERY` and
 * `DELIVERED` are the two states a customer actually sees, and they mean the
 * same thing as the stop being `en_route` and `completed`.
 */

export type StopType = 'pickup' | 'dropoff'

export interface AssignStopInput {
  deliveryRouteId: number
  orderId?: number | null
  sequence?: number
  address: string
  latitude?: number | null
  longitude?: number | null
  recipientName?: string | null
  recipientPhone?: string | null
  etaAt?: string | null
  /** Which leg this stop is. Defaults to `dropoff`. */
  type?: StopType
}

/**
 * Whether a stop is the collection leg.
 *
 * Read defensively: rows written before `type` existed have no value, and a
 * stop with no type is a dropoff, which is what a single-stop route always was.
 */
function isPickup(stop: Record<string, unknown>): boolean {
  return stop.type === 'pickup'
}

/** Put an order on a route. */
export async function assignStop(input: AssignStopInput): Promise<Record<string, unknown>> {
  const uuid = randomUUIDv7()
  const sequence = input.sequence ?? await nextSequence(input.deliveryRouteId)

  await db
    .insertInto('delivery_stops')
    .values({
      uuid,
      delivery_route_id: input.deliveryRouteId,
      order_id: input.orderId ?? null,
      sequence,
      status: 'pending',
      address: input.address,
      latitude: input.latitude ?? null,
      longitude: input.longitude ?? null,
      recipient_name: input.recipientName ?? null,
      recipient_phone: input.recipientPhone ?? null,
      eta_at: input.etaAt ?? null,
      type: input.type ?? 'dropoff',
    })
    .executeTakeFirst()

  const stop = await stopByUuid(uuid)
  if (stop)
    await emitDeliveryAssigned(stop)

  return stop ?? {}
}

/** Only the dropoff leg puts an order out for delivery when driving starts. */
export async function startStop(stopId: number): Promise<Record<string, unknown> | null> {
  return transitionStop(stopId, 'en_route')
}

/** A completed pickup puts the order on the vehicle. Only a dropoff delivers it. */
export async function completeStop(stopId: number, notes?: string): Promise<Record<string, unknown> | null> {
  return transitionStop(stopId, 'completed', notes)
}

/** A failed dropoff sends the order back to the depot. A failed pickup leaves it with the merchant. */
export async function failStop(stopId: number, reason: string): Promise<Record<string, unknown> | null> {
  return transitionStop(stopId, 'failed', reason)
}

type StopTransition = 'en_route' | 'completed' | 'failed'

function orderTarget(status: StopTransition, pickup: boolean): OrderStatus | null {
  if (pickup)
    return status === 'completed' ? 'OUT_FOR_DELIVERY' : null
  if (status === 'failed')
    return 'SHIPPED'

  return status === 'completed' ? 'DELIVERED' : 'OUT_FOR_DELIVERY'
}

// A trigger can silently skip or rewrite an UPDATE. Read the saved row
// under the transaction lock before committing any dependent changes.
async function requireStatus<T extends 'delivery_stops' | 'delivery_routes' | 'orders' | 'couriers'>(
  tx: typeof db.primary,
  table: T,
  id: number,
  expected: string,
) {
  const row = await lockRow(tx, table, { id })
  if (!row || row.status !== expected)
    throw new Error(`Failed to persist ${table} status for ${id}`)

  return row
}

async function transitionStop(stopId: number, status: StopTransition, notes?: string): Promise<Record<string, unknown> | null> {
  return db.transaction(async (tx) => {
    const stop = await lockRow(tx, 'delivery_stops', { id: stopId })
    if (!stop || !['pending', 'en_route', 'arrived'].includes(stop.status))
      return null
    if (status === 'en_route' && stop.status !== 'pending')
      return null

    // Serialize even different stops on the same route before the first
    // snapshot read. The last writer must see its sibling's committed result.
    const route = await lockRow(tx, 'delivery_routes', { id: stop.delivery_route_id })
    if (!route || route.status === 'completed' || route.status === 'cancelled')
      return null

    const target = orderTarget(status, isPickup(stop))
    if (target && stop.order_id != null && !await setOrderStatus(tx, stop.order_id, target))
      return null

    const now = new Date().toISOString()
    const changes = {
      status,
      // A handover with GPS off still counts as arrival.
      ...(status === 'completed' ? { completed_at: now, ...(stop.arrived_at == null ? { arrived_at: now } : {}) } : {}),
      ...(notes ? { notes } : {}),
    }
    await tx.updateTable('delivery_stops').set(changes).where('id', '=', stopId).execute()
    if (status !== 'en_route')
      await closeRouteIfDone(tx, route.id, route.courier_id)

    const updated = await requireStatus(tx, 'delivery_stops', stopId, status)
    enqueueAfterCommit(() => {
      if (status === 'completed')
        return emitDeliveryCompleted(updated)
      if (status === 'failed')
        return emitDeliveryFailed(updated, notes)

      return emitDeliveryStarted(updated)
    })
    return updated
  }, sqliteWriteOptions())
}

/** Return whether the route is active, preserving the timestamp on retries. */
export async function tryStartRoute(routeId: number): Promise<boolean> {
  return db.transaction(async (tx) => {
    const route = await lockRow(tx, 'delivery_routes', { id: routeId })
    if (route?.status !== 'planned')
      return route?.status === 'active'

    await tx.updateTable('delivery_routes')
      .set({ status: 'active', started_at: new Date().toISOString() })
      .where('id', '=', routeId)
      .execute()
    await requireStatus(tx, 'delivery_routes', routeId, 'active')
    return true
  }, sqliteWriteOptions())
}

export async function startRoute(routeId: number): Promise<void> {
  await tryStartRoute(routeId)
}

/**
 * Close a route once nothing is left open on it.
 *
 * Called after every terminal stop transition so a courier never has to
 * remember to end their shift for the dispatch map to stop showing them as
 * out on a run.
 */
async function closeRouteIfDone(tx: typeof db.primary, routeId: number, courierId: number | null): Promise<void> {
  const open = await tx
    .selectFrom('delivery_stops')
    .where('delivery_route_id', '=', routeId)
    .where('status', 'in', ['pending', 'en_route', 'arrived'])
    .select(['id'])
    .executeTakeFirst()

  if (open)
    return

  await tx
    .updateTable('delivery_routes')
    .set({ status: 'completed', completed_at: new Date().toISOString() })
    .where('id', '=', routeId)
    .execute()
  await requireStatus(tx, 'delivery_routes', routeId, 'completed')

  // Hand the courier back. Leaving them `on_delivery` after their last stop is
  // how a dispatch board ends up showing a van out on a run that finished
  // hours ago.
  if (courierId != null) {
    await tx
      .updateTable('couriers')
      .set({ status: 'active' })
      .where('id', '=', courierId)
      .execute()
    await requireStatus(tx, 'couriers', courierId, 'active')
  }
}

/**
 * Move an order's status and fire the matching order event.
 *
 * Guarded by `canTransition`, so a duplicate "completed" tap from a courier's
 * phone cannot walk DELIVERED backwards.
 *
 * When the jump is not legal in one hop it walks the intermediate state rather
 * than giving up. Dispatching a freshly placed order is the case that matters:
 * an order sits at PENDING until someone accepts it, and PENDING to
 * OUT_FOR_DELIVERY is not a legal edge, so a silent refusal left the delivery
 * running while the customer's order still read "pending". Loading it onto a
 * vehicle IS the accept, so the missing PROCESSING hop is taken here, events
 * and all.
 *
 * Only one intermediate hop is ever taken. Anything further apart than that is
 * a genuine illegal transition and stays refused, loudly.
 */
async function setOrderStatus(tx: typeof db.primary, orderId: number, next: OrderStatus): Promise<boolean> {
  const order = await lockRow(tx, 'orders', { id: orderId })
  if (!order)
    return false
  if (order.status === next)
    return true

  const { canTransition, emitForStatus } = await import('../../orders/events')
  const path = transitionPath(order.status as OrderStatus, next, canTransition)

  if (path.length === 0) {
    const { log } = await import('@stacksjs/logging').catch(() => ({ log: null })) as { log: { warn: (m: string) => void } | null }
    log?.warn(`[delivery] refused to move order ${orderId} from ${order.status} to ${next}: no legal transition`)
    return false
  }

  for (const step of path) {
    await tx.updateTable('orders').set({ status: step }).where('id', '=', orderId).execute()
    await requireStatus(tx, 'orders', orderId, step)
    enqueueAfterCommit(() => emitForStatus(step, { id: orderId, status: step }))
  }

  return true
}

/**
 * The states to pass through to get from `from` to `to`, or an empty array
 * when there is no route of at most two hops.
 */
function transitionPath(
  from: OrderStatus,
  to: OrderStatus,
  canTransition: (a: OrderStatus, b: OrderStatus) => boolean,
): OrderStatus[] {
  if (from === to)
    return []

  if (canTransition(from, to))
    return [to]

  // One intermediate hop. PROCESSING first, because "accepted and being
  // prepared" is the step a storefront order actually skips.
  for (const middle of ['PROCESSING', 'SHIPPED'] as const) {
    if (middle === from || middle === to)
      continue

    if (canTransition(from, middle) && canTransition(middle, to))
      return [middle, to]
  }

  return []
}

async function nextSequence(routeId: number): Promise<number> {
  const rows = await db
    .selectFrom('delivery_stops')
    .where('delivery_route_id', '=', routeId)
    .select(['sequence'])
    .execute() as { sequence: number }[]

  return rows.reduce((max, row) => Math.max(max, row.sequence ?? 0), 0) + 1
}

async function stopByUuid(uuid: string): Promise<Record<string, unknown> | null> {
  const row = await db
    .selectFrom('delivery_stops')
    .where('uuid', '=', uuid)
    .selectAll()
    .executeTakeFirst()

  return (row as Record<string, unknown>) ?? null
}

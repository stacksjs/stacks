import type { ModelRow, Order, UpdateModelData } from '@stacksjs/orm'
import type { OrderStatus } from './events'
import { db, mutationCount } from '@stacksjs/database/runtime'
import { formatDate } from '@stacksjs/orm'
import { canTransition, InvalidOrderTransitionError } from './events'
import { fetchById } from './fetch'
import { transitionStatus } from './transition'

type OrderJsonResponse = ModelRow<typeof Order>
type OrderUpdate = UpdateModelData<typeof Order>

export { transitionStatus } from './transition'

export interface UpdateOrderOptions {
  /**
   * Bypass the order state-machine transition guard. Only for explicit
   * administrative overrides; defaults to `false`.
   */
  force?: boolean
}

/**
 * Update an order by ID.
 *
 * Enforces `canTransition()` whenever `data.status` is changed, throwing
 * `InvalidOrderTransitionError` on illegal state jumps unless `{ force: true }`
 * is explicitly passed.
 *
 * @param id The ID of the order to update
 * @param data The updated order data
 * @param options Optional update flags (e.g. `{ force: true }`)
 * @returns The updated order record
 */
export async function update(
  id: number,
  data: Omit<OrderUpdate, 'id'>,
  options: UpdateOrderOptions = {},
): Promise<OrderJsonResponse | undefined> {
  // Check if order exists
  const existingOrder = await fetchById(id)
  if (!existingOrder)
    return undefined

  const nextStatus = (data as { status?: OrderStatus | null }).status
  let expectedCurrentStatus: OrderStatus | undefined
  if (nextStatus !== undefined && nextStatus !== null && !options.force) {
    const currentStatus = ((existingOrder as { status?: OrderStatus }).status ?? 'PENDING')
    if (!canTransition(currentStatus, nextStatus)) {
      throw new InvalidOrderTransitionError(
        currentStatus,
        String(nextStatus),
        `[commerce/orders] illegal status transition ${currentStatus} -> ${nextStatus}`,
      )
    }
    expectedCurrentStatus = currentStatus
  }

  try {
    // Optimistically guard status transitions on the expected current status so
    // concurrent transitions cannot bypass the state machine via TOCTOU.
    let updateQuery = db
      .updateTable('orders')
      .set({
        ...data,
        updated_at: formatDate(new Date()),
      })
      .where('id', '=', id)

    if (expectedCurrentStatus !== undefined)
      updateQuery = updateQuery.where('status', '=', expectedCurrentStatus)

    const res = await updateQuery.executeTakeFirst()
    if (expectedCurrentStatus !== undefined && mutationCount(res) === 0) {
      const latest = await fetchById(id)
      if (!latest) return undefined
      const actualStatus = (latest as { status?: OrderStatus }).status ?? 'PENDING'
      throw new InvalidOrderTransitionError(
        actualStatus,
        String(nextStatus),
        `[commerce/orders] concurrent status change prevented transition ${expectedCurrentStatus} -> ${nextStatus} (current: ${actualStatus})`,
      )
    }

    // Fetch and return the updated order
    return await fetchById(id)
  }
  catch (error) {
    if (error instanceof InvalidOrderTransitionError)
      throw error

    if (error instanceof Error) {
      throw new TypeError(`Failed to update order: ${error.message}`)
    }

    throw error
  }
}

/**
 * Update an order's status
 *
 * @param id The ID of the order
 * @param status The new order status
 * @returns The updated order with the new status
 */
export async function updateStatus(
  id: number,
  status: OrderStatus,
): Promise<OrderJsonResponse | undefined> {
  // Check if order exists
  const order = await fetchById(id)

  if (!order) {
    throw new Error(`Order with ID ${id} not found`)
  }

  // Guard against illegal status transitions (stacksjs/stacks#1879 Co-4).
  const currentStatus = (order as { status?: OrderStatus }).status ?? 'PENDING'
  if (!canTransition(currentStatus, status)) {
    throw new InvalidOrderTransitionError(
      currentStatus,
      status,
      `[commerce/orders] illegal status transition ${currentStatus} → ${status}`,
    )
  }

  try {
    await transitionStatus(id, currentStatus, status)
    return await fetchById(id)
  }
  catch (error) {
    if (error instanceof InvalidOrderTransitionError)
      throw error

    if (error instanceof Error) {
      throw new TypeError(`Failed to update order status: ${error.message}`)
    }

    throw error
  }
}

/**
 * Update delivery information for an order
 *
 * @param id The ID of the order
 * @param delivery_address The updated delivery address
 * @param estimated_delivery_time The updated estimated delivery time
 * @returns The updated order
 */
export async function updateDeliveryInfo(
  id: number,
  delivery_address?: string,
  estimated_delivery_time?: string,
): Promise<OrderJsonResponse | undefined> {
  // Check if order exists
  const order = await fetchById(id)

  if (!order) {
    throw new Error(`Order with ID ${id} not found`)
  }

  // Create update data with only provided fields
  const updateData: Record<string, any> = {
    updated_at: formatDate(new Date()),
  }

  if (delivery_address !== undefined) {
    updateData.delivery_address = delivery_address
  }

  if (estimated_delivery_time !== undefined) {
    updateData.estimated_delivery_time = estimated_delivery_time
  }

  // If no delivery fields to update, just return the existing order
  if (Object.keys(updateData).length === 1) { // Only updated_at was set
    return order
  }

  try {
    // Update the order
    await db
      .updateTable('orders')
      .set(updateData)
      .where('id', '=', id)
      .execute()

    // Fetch the updated order
    return await fetchById(id)
  }
  catch (error) {
    if (error instanceof Error) {
      throw new TypeError(`Failed to update delivery information: ${error.message}`)
    }

    throw error
  }
}

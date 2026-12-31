import type { ModelRow, Order, UpdateModelData } from '@stacksjs/orm'
import type { OrderStatus } from './events'
import { db } from '@stacksjs/database/runtime'
import { formatDate } from '@stacksjs/orm'
import { InvalidOrderTransitionError } from './events'
import { fetchById } from './fetch'
import { OrderStockUnavailableError, transitionStatus } from './transition'

type OrderJsonResponse = ModelRow<typeof Order>
type OrderUpdate = UpdateModelData<typeof Order>

export { OrderStockUnavailableError, transitionStatus } from './transition'

export interface UpdateOrderOptions {
  /**
   * Bypass the order state-machine transition guard. Only for explicit
   * administrative overrides; defaults to `false`.
   */
  force?: boolean
}

const isRefundStatus = (status: string): boolean => status === 'REFUNDED' || status === 'PARTIALLY_REFUNDED'

/**
 * Update an order by ID.
 *
 * A changed `data.status` goes through `transitionStatus()`, in one commit with
 * the other fields: an illegal jump throws `InvalidOrderTransitionError`, a
 * cancellation gives the order's stock back, and the status event is emitted.
 *
 * An order becomes refunded by being refunded, through `refundOrder()` or
 * `payments.recordRefund()`. Writing the status alone would close the order
 * with nothing on its payments, so that is refused too.
 *
 * `{ force: true }` skips both checks.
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

  const { status, ...values } = data as Record<string, unknown> & { status?: OrderStatus | null }
  const currentStatus = ((existingOrder as { status?: OrderStatus }).status ?? 'PENDING')

  try {
    if (status == null || status === currentStatus) {
      await db
        .updateTable('orders')
        .set({ ...values, updated_at: formatDate(new Date()) } as never)
        .where('id', '=', id)
        .execute()
      return await fetchById(id)
    }

    if (!options.force && isRefundStatus(status)) {
      throw new InvalidOrderTransitionError(
        currentStatus,
        status,
        `[commerce/orders] ${status} is set by refunding the order, with orders.refundOrder() or payments.recordRefund()`,
      )
    }

    if (!await transitionStatus(id, currentStatus, status, { values, force: options.force })) {
      const latest = await fetchById(id)
      if (!latest)
        return undefined

      const actualStatus = (latest as { status?: OrderStatus }).status ?? 'PENDING'
      throw new InvalidOrderTransitionError(
        actualStatus,
        status,
        `[commerce/orders] concurrent status change prevented transition ${currentStatus} -> ${status} (current: ${actualStatus})`,
      )
    }

    return await fetchById(id)
  }
  catch (error) {
    if (error instanceof InvalidOrderTransitionError || error instanceof OrderStockUnavailableError)
      throw error

    if (error instanceof Error) {
      throw new TypeError(`Failed to update order: ${error.message}`, { cause: error })
    }

    throw error
  }
}

/**
 * Move an order to another status, with everything `update()` does for one.
 *
 * @param id The ID of the order
 * @param status The new order status
 * @returns The updated order with the new status
 */
export async function updateStatus(
  id: number,
  status: OrderStatus,
): Promise<OrderJsonResponse | undefined> {
  const order = await update(id, { status } as Omit<OrderUpdate, 'id'>)
  if (!order)
    throw new Error(`Order with ID ${id} not found`)

  return order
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
  const updateData: {
    updated_at: string
    delivery_address?: string
    estimated_delivery_time?: string
  } = {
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

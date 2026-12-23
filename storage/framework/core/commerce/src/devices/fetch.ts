import type { ModelRow, PrintDevice, Receipt } from '@stacksjs/orm'
type PrintDeviceJsonResponse = ModelRow<typeof PrintDevice>
type ReceiptJsonResponse = ModelRow<typeof Receipt>
import { db } from '@stacksjs/database/runtime'
import { asModelRow, asModelRows } from '../utils/model-row'
import { pageOfRows } from '../utils/page'

/**
 * Fetch a print device by ID
 */
export async function fetchById(id: number): Promise<PrintDeviceJsonResponse | undefined> {
  const row = await db
    .selectFrom('print_devices')
    .where('id', '=', id)
    .selectAll()
    .executeTakeFirst()

  return asModelRow<PrintDeviceJsonResponse>(row, true)
}

/**
 * Fetch all print devices
 */
export async function fetchAll(limit?: number, offset?: number): Promise<PrintDeviceJsonResponse[]> {
  return asModelRows<PrintDeviceJsonResponse>(await pageOfRows(db.selectFrom('print_devices').selectAll(), limit, offset).execute())
}

/**
 * Count all print devices
 */
export async function countAll(): Promise<number> {
  const result = await db
    .selectFrom('print_devices')
    .select(db.fn.count('id').as('count'))
    .executeTakeFirst() as { count: number } | undefined
  return Number(result?.count || 0)
}

/**
 * Count total prints across all print devices from receipts
 */
export async function countTotalPrints(): Promise<number> {
  const result = await db
    .selectFrom('print_devices')
    .select(db.fn.sum('print_count').as('total'))
    .executeTakeFirst()

  return Number((result)?.total || 0)
}

/**
 * Count total prints for a specific print device from receipts
 */
export async function countPrintsByDeviceId(printDeviceId: number): Promise<number> {
  const result = await db
    .selectFrom('print_devices')
    .select('print_count')
    .where('id', '=', printDeviceId)
    .executeTakeFirst()

  return Number(result?.print_count ?? 0)
}

/**
 * `part` as a percentage of `total`, 0 when there is nothing to divide by.
 * Counts arrive as strings on Postgres and MySQL (`"0"`), so a truthiness or
 * `=== 0` check on the raw value lets a zero total through as `NaN`.
 */
export function percentOf(part: unknown, total: unknown): number {
  const whole = Number(total ?? 0)
  if (!Number.isFinite(whole) || whole <= 0)
    return 0
  return (Number(part ?? 0) / whole) * 100
}

/**
 * Calculate error rate percentage based on receipts
 */
export async function calculateErrorRate(): Promise<number> {
  const result = await db
    .selectFrom('receipts')
    .select([
      db.fn.count('id').as('total'),
      db.fn.count('id').filterWhere('status', '=', 'failed').as('failed_count'),
    ])
    .executeTakeFirst()

  return percentOf(result?.failed_count, result?.total)
}

/**
 * Fetch all errors from receipts for a specific print device
 */
export async function fetchErrorsByDeviceId(printDeviceId: number): Promise<ReceiptJsonResponse[]> {
  const rows = await db
    .selectFrom('receipts')
    .where('print_device_id', '=', printDeviceId)
    .where('status', '=', 'failed')
    .selectAll()
    .execute()

  return asModelRows<ReceiptJsonResponse>(rows)
}

/**
 * Calculate printer health percentage based on online status
 */
export async function calculatePrinterHealth(): Promise<number> {
  const result = await db
    .selectFrom('print_devices')
    .select([
      db.fn.count('id').as('total'),
      db.fn.count('id').filterWhere('status', '=', 'online').as('online_count'),
    ])
    .executeTakeFirst()

  return percentOf(result?.online_count, result?.total)
}

/**
 * Get printer counts by status for visualization
 */
export async function getPrinterStatusCounts(): Promise<Record<string, number>> {
  const result = await db
    .selectFrom('print_devices')
    .select(['status', db.fn.count('id').as('count')])
    .groupBy('status')
    .execute() as { status: string, count: number }[]

  // Convert array to object with status as key and count as value
  return result.reduce((acc: any, curr: any) => {
    acc[curr.status as string] = Number(curr.count || 0)
    return acc
  }, {} as Record<string, number>)
}

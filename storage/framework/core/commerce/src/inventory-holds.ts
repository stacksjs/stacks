/**
 * Checkout inventory stock-hold reservations.
 *
 * Reserves stock while a shopper completes checkout so two concurrent buyers
 * cannot both claim the last unit before payment settles. Expired holds
 * automatically stop counting against `availableStock()` and can be swept via
 * `releaseExpiredHolds()`.
 *
 * Works with either a pluggable `InventoryHoldStore` (e.g.
 * `createMemoryInventoryHoldStore`) or the default SQL/SQLite-backed store
 * (`createDatabaseInventoryHoldStore`).
 */

import { db, lockRow, mutationCount, sqlHelpers, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { env } from '@stacksjs/env'
import { formatDate } from '@stacksjs/orm'
import { randomUUIDv7 } from 'bun'
import { adjustInventoryOnConnection } from './utils/inventory-adjustment'
import { isMissingTableError } from './utils/missing-table'

export type InventoryHoldStatus = 'active' | 'confirmed' | 'released' | 'expired'

export interface InventoryHold {
  id: string
  cartId: string | number
  productId: number
  quantity: number
  status: InventoryHoldStatus
  /** Expiration instant in epoch milliseconds. */
  expiresAt: number
  /** Creation instant in epoch milliseconds. */
  createdAt: number
  /** Last status update in epoch milliseconds. */
  updatedAt: number
}

export interface ReserveInventoryInput {
  cartId: string | number
  productId: number
  quantity: number
  /** Hold time-to-live in seconds. Defaults to 900 (15 minutes). */
  ttlSeconds?: number
}

export interface InventoryHoldOptions {
  /** Override the hold store for this call. */
  store?: InventoryHoldStore
  /** Reference clock (Date or epoch ms). Defaults to `Date.now()`. */
  now?: number | Date
}

export interface ConfirmInventoryHoldOptions extends InventoryHoldOptions {
  /**
   * Decrement physical stock when confirming the hold. Defaults to `false`
   * when confirmation accompanies `placeOrder` (which already decrements stock);
   * set `true` to deduct physical stock directly on confirm.
   */
  decrementStock?: boolean
}

export type PhysicalStockLevel = number | 'untracked' | null

export type ReserveInventoryFailureReason = 'product-not-found' | 'insufficient-stock'
export type ConfirmInventoryHoldFailureReason = 'not-found' | 'expired' | 'invalid-status' | 'stock-decrement-failed'
export type ReleaseInventoryHoldFailureReason = 'not-found' | 'invalid-status'

export type ReserveInventoryResult =
  | { ok: true, hold: InventoryHold, availableAfter: number, reason?: undefined, available?: undefined }
  | { ok: false, reason: ReserveInventoryFailureReason, available: number, hold?: undefined, availableAfter?: undefined }

export type ConfirmInventoryHoldResult =
  | { ok: true, hold: InventoryHold, reason?: undefined, status?: undefined }
  | { ok: false, reason: 'invalid-status', status: InventoryHoldStatus, hold?: undefined }
  | { ok: false, reason: 'expired', status: 'expired', hold?: undefined }
  | { ok: false, reason: 'not-found' | 'stock-decrement-failed', status?: undefined, hold?: undefined }

export type ReleaseInventoryHoldResult =
  | { ok: true, hold: InventoryHold, reason?: undefined, status?: undefined }
  | { ok: false, reason: 'invalid-status', status: InventoryHoldStatus, hold?: undefined }
  | { ok: false, reason: 'not-found', status?: undefined, hold?: undefined }

export interface ReleaseExpiredHoldsResult {
  released: number
  holdIds: string[]
}

export interface UpdateHoldStatusGuard {
  /** Required current status for conditional transition. Defaults to `'active'`. */
  expectedStatus?: InventoryHoldStatus
  /** Only transition when `expires_at <= maxExpiresAt` (used by expiry sweeps). */
  maxExpiresAt?: number
  /** Only transition when `expires_at > minExpiresAt` (used by confirmation). */
  minExpiresAt?: number
}

export interface InventoryHoldStore {
  /** The database table the holds are kept in, for a store that has one. */
  readonly table?: string
  /** Units on hand, `'untracked'` for a product sold without counting stock, null for no such product. */
  getPhysicalStock: (productId: number) => Promise<PhysicalStockLevel>
  /** Return true only after deduction. False or rejection must leave stock unchanged.
   * Stores that cannot guarantee this must implement atomic confirmHold instead. */
  decrementPhysicalStock?: (productId: number, quantity: number) => Promise<boolean>
  getHold: (holdId: string) => Promise<InventoryHold | null>
  listActiveHoldsForProduct: (productId: number, nowMs: number) => Promise<InventoryHold[]>
  listExpiredActiveHolds: (nowMs: number) => Promise<InventoryHold[]>
  saveHold: (hold: InventoryHold) => Promise<void>
  /**
   * Optional cross-process atomic reservation primitive backed by a DB transaction
   * and row lock (`lockRow` / `BEGIN IMMEDIATE`). When implemented, `reserveInventory()`
   * uses it so concurrent processes cannot oversell the same product.
   */
  reserveHold?: (input: {
    productId: number
    cartId: string | number
    quantity: number
    nowMs: number
    expiresAt: number
  }) => Promise<ReserveInventoryResult>
  /**
   * Optional single-transaction confirmation + physical stock decrement so
   * concurrent reservations never see a gap between confirming the hold and
   * deducting physical inventory.
   */
  confirmHold?: (input: {
    holdId: string
    nowMs: number
    decrementStock: boolean
  }) => Promise<ConfirmInventoryHoldResult>
  updateHoldStatus: (
    holdId: string,
    status: InventoryHoldStatus,
    updatedAt: number,
    guard?: UpdateHoldStatusGuard,
  ) => Promise<boolean>
  /** Optional bulk expiry primitive to avoid N+1 updates when sweeping many expired holds. */
  expireActiveHolds?: (nowMs: number) => Promise<string[]>
}

export const INVENTORY_HOLDS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS inventory_holds (
  id VARCHAR(64) PRIMARY KEY,
  cart_id VARCHAR(128) NOT NULL,
  product_id INTEGER NOT NULL,
  quantity INTEGER NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'active',
  expires_at BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
)`

const DEFAULT_TTL_SECONDS = 900

function toNowMs(now?: number | Date): number {
  const ms = now instanceof Date ? now.getTime() : now ?? Date.now()
  if (!Number.isSafeInteger(ms))
    throw new RangeError('Inventory hold time must be valid epoch milliseconds')

  return ms
}

function physicalUnits(quantity: number): number {
  const units = Math.floor(quantity)
  return Number.isSafeInteger(units) && units > 0 ? units : 0
}

/** A product's units: NULL in the database means its stock is not tracked. */
function storedUnits(row: { inventory_count?: number | string | null }): number | 'untracked' {
  return row.inventory_count == null ? 'untracked' : physicalUnits(Number(row.inventory_count))
}

/** Units left to reserve, without a limit when stock is not tracked. */
function unitsAvailable(physical: number | 'untracked', reserved: number): number {
  return physical === 'untracked' ? Number.POSITIVE_INFINITY : Math.max(0, physicalUnits(physical) - reserved)
}

/**
 * In-memory pluggable hold store suitable for tests, single-node runtimes,
 * or custom backing layers.
 */
export interface MemoryInventoryHoldStore extends InventoryHoldStore {
  setStock: (productId: number, quantity: number) => void
  getStock: (productId: number) => number | null
  clear: () => void
}

export function createMemoryInventoryHoldStore(initialStock: Readonly<Record<number, number>> = {}): MemoryInventoryHoldStore {
  const stock = new Map<number, number>()
  const holds = new Map<string, InventoryHold>()

  for (const [id, qty] of Object.entries(initialStock)) {
    stock.set(Number(id), physicalUnits(qty))
  }

  return {
    setStock(productId: number, quantity: number) {
      stock.set(productId, physicalUnits(quantity))
    },
    getStock(productId: number) {
      return stock.has(productId) ? stock.get(productId)! : null
    },
    clear() {
      holds.clear()
      stock.clear()
    },
    async getPhysicalStock(productId: number) {
      return stock.has(productId) ? stock.get(productId)! : null
    },
    async decrementPhysicalStock(productId: number, quantity: number) {
      const current = stock.get(productId)
      if (current === undefined || current < quantity)
        return false

      stock.set(productId, current - quantity)
      return true
    },
    async getHold(holdId: string) {
      const hold = holds.get(holdId)
      return hold ? { ...hold } : null
    },
    async listActiveHoldsForProduct(productId: number, nowMs: number) {
      const result: InventoryHold[] = []

      for (const hold of holds.values()) {
        if (hold.productId === productId && hold.status === 'active' && hold.expiresAt > nowMs)
          result.push({ ...hold })
      }

      return result
    },
    async listExpiredActiveHolds(nowMs: number) {
      const result: InventoryHold[] = []

      for (const hold of holds.values()) {
        if (hold.status === 'active' && hold.expiresAt <= nowMs)
          result.push({ ...hold })
      }

      return result
    },
    async saveHold(hold: InventoryHold) {
      holds.set(hold.id, { ...hold })
    },
    async updateHoldStatus(holdId: string, status: InventoryHoldStatus, updatedAt: number, guard?: UpdateHoldStatusGuard) {
      const existing = holds.get(holdId)
      const expected = guard?.expectedStatus ?? 'active'
      if (!existing || existing.status !== expected)
        return false
      if (guard?.maxExpiresAt !== undefined && existing.expiresAt > guard.maxExpiresAt)
        return false
      if (guard?.minExpiresAt !== undefined && existing.expiresAt <= guard.minExpiresAt)
        return false

      holds.set(holdId, { ...existing, status, updatedAt })
      return true
    },
  }
}

function rowToHold(row: Record<string, unknown>): InventoryHold {
  const rawCart = row.cart_id
  const cartId = typeof rawCart === 'string' && /^\d+$/.test(rawCart) ? Number(rawCart) : String(rawCart ?? '')
  return {
    id: String(row.id),
    cartId,
    productId: Number(row.product_id),
    quantity: Number(row.quantity),
    status: String(row.status) as InventoryHoldStatus,
    expiresAt: Number(row.expires_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  }
}

/**
 * SQL/SQLite-backed inventory hold store reading physical stock from `products`
 * and persisting reservations in `inventory_holds` (creating the table lazily
 * if not yet migrated).
 */
export function createDatabaseInventoryHoldStore(): InventoryHoldStore {
  let tableReady = false

  async function ensureTable(): Promise<void> {
    if (tableReady)
      return

    try {
      await db.unsafe(INVENTORY_HOLDS_SCHEMA_SQL).execute()
      tableReady = true
    }
    catch {
      // If DDL is disallowed on a restricted user, queries below will still
      // succeed if the migration already created `inventory_holds`.
    }
  }

  return {
    table: 'inventory_holds',
    async getPhysicalStock(productId: number) {
      const row = await db
        .selectFrom('products')
        .where('id', '=', productId)
        .select(['inventory_count'])
        .executeTakeFirst() as { inventory_count?: number | string | null } | undefined

      if (!row)
        return null

      return storedUnits(row)
    },
    async decrementPhysicalStock(productId: number, quantity: number) {
      const affected = await adjustInventoryOnConnection(db, productId, -quantity, formatDate(new Date()))
      return affected > 0
    },
    async getHold(holdId: string) {
      await ensureTable()

      try {
        const row = await db
          .selectFrom('inventory_holds')
          .where('id', '=', holdId)
          .selectAll()
          .executeTakeFirst() as Record<string, unknown> | undefined
        return row ? rowToHold(row) : null
      }
      catch (err) {
        if (isMissingTableError(err))
          return null

        throw err
      }
    },
    async listActiveHoldsForProduct(productId: number, nowMs: number) {
      await ensureTable()

      try {
        const rows = await db
          .selectFrom('inventory_holds')
          .where('product_id', '=', productId)
          .where('status', '=', 'active')
          .where('expires_at', '>', nowMs)
          .selectAll()
          .execute() as Record<string, unknown>[]
        return rows.map(rowToHold)
      }
      catch (err) {
        if (isMissingTableError(err))
          return []

        throw err
      }
    },
    async listExpiredActiveHolds(nowMs: number) {
      await ensureTable()

      try {
        const rows = await db
          .selectFrom('inventory_holds')
          .where('status', '=', 'active')
          .where('expires_at', '<=', nowMs)
          .selectAll()
          .execute() as Record<string, unknown>[]
        return rows.map(rowToHold)
      }
      catch (err) {
        if (isMissingTableError(err))
          return []

        throw err
      }
    },
    async saveHold(hold: InventoryHold) {
      await ensureTable()
      await db
        .insertInto('inventory_holds')
        .values({
          id: hold.id,
          cart_id: String(hold.cartId),
          product_id: hold.productId,
          quantity: hold.quantity,
          status: hold.status,
          expires_at: hold.expiresAt,
          created_at: hold.createdAt,
          updated_at: hold.updatedAt,
        })
        .execute()
    },
    async reserveHold({ productId, cartId, quantity, nowMs, expiresAt }) {
      await ensureTable()
      return await db.transaction(async (trx) => {
        await lockRow(trx, 'products', { id: productId })
        const productRow = await trx
          .selectFrom('products')
          .where('id', '=', productId)
          .select(['inventory_count'])
          .executeTakeFirst() as { inventory_count?: number | string | null } | undefined

        if (!productRow)
          return { ok: false, reason: 'product-not-found', available: 0 } as ReserveInventoryResult

        const physical = storedUnits(productRow)

        const activeRows = await trx
          .selectFrom('inventory_holds')
          .where('product_id', '=', productId)
          .where('status', '=', 'active')
          .where('expires_at', '>', nowMs)
          .select(['quantity'])
          .execute() as Array<{ quantity?: number | string | null }>

        const reserved = activeRows.reduce((sum, r) => sum + Math.max(0, Number(r.quantity ?? 0)), 0)
        const available = unitsAvailable(physical, reserved)
        if (available < quantity)
          return { ok: false, reason: 'insufficient-stock', available } as ReserveInventoryResult

        const hold: InventoryHold = {
          id: randomUUIDv7(),
          cartId,
          productId,
          quantity,
          status: 'active',
          expiresAt,
          createdAt: nowMs,
          updatedAt: nowMs,
        }

        await trx
          .insertInto('inventory_holds')
          .values({
            id: hold.id,
            cart_id: String(hold.cartId),
            product_id: hold.productId,
            quantity: hold.quantity,
            status: hold.status,
            expires_at: hold.expiresAt,
            created_at: hold.createdAt,
            updated_at: hold.updatedAt,
          })
          .execute()

        return {
          ok: true,
          hold,
          availableAfter: available - quantity,
        } as ReserveInventoryResult
      }, sqliteWriteOptions())
    },
    async confirmHold({ holdId, nowMs, decrementStock }) {
      await ensureTable()
      const dialect = sqlHelpers(env.DB_CONNECTION || 'sqlite')
      const p = dialect.param
      return await db.transaction(async (trx) => {
        const row = await trx
          .selectFrom('inventory_holds')
          .where('id', '=', holdId)
          .selectAll()
          .executeTakeFirst() as Record<string, unknown> | undefined
        if (!row)
          return { ok: false, reason: 'not-found' } as ConfirmInventoryHoldResult

        const fresh = rowToHold(row)
        await lockRow(trx, 'products', { id: fresh.productId })

        const lockedRow = await trx
          .selectFrom('inventory_holds')
          .where('id', '=', holdId)
          .selectAll()
          .executeTakeFirst() as Record<string, unknown> | undefined
        if (!lockedRow)
          return { ok: false, reason: 'not-found' } as ConfirmInventoryHoldResult

        const current = rowToHold(lockedRow)
        if (current.status !== 'active')
          return { ok: false, reason: 'invalid-status', status: current.status } as ConfirmInventoryHoldResult

        if (current.expiresAt <= nowMs) {
          await trx.unsafe(
            `UPDATE inventory_holds SET status = ${p(1)}, updated_at = ${p(2)} WHERE id = ${p(3)} AND status = ${p(4)} AND expires_at <= ${p(5)}`,
            ['expired', nowMs, holdId, 'active', nowMs],
          )
          return { ok: false, reason: 'expired', status: 'expired' } as ConfirmInventoryHoldResult
        }

        if (decrementStock) {
          const affected = await adjustInventoryOnConnection(trx, current.productId, -current.quantity, formatDate(new Date(nowMs)))
          if (affected <= 0)
            return { ok: false, reason: 'stock-decrement-failed' } as ConfirmInventoryHoldResult
        }

        const updated = await trx.unsafe(
          `UPDATE inventory_holds SET status = ${p(1)}, updated_at = ${p(2)} WHERE id = ${p(3)} AND status = ${p(4)} AND expires_at > ${p(5)}`,
          ['confirmed', nowMs, holdId, 'active', nowMs],
        )
        if (mutationCount(updated) === 0)
          throw new Error('Concurrent inventory hold confirmation conflict')

        return {
          ok: true,
          hold: { ...current, status: 'confirmed', updatedAt: nowMs },
        } as ConfirmInventoryHoldResult
      }, sqliteWriteOptions())
    },
    async updateHoldStatus(holdId: string, status: InventoryHoldStatus, updatedAt: number, guard?: UpdateHoldStatusGuard) {
      await ensureTable()
      const dialect = sqlHelpers(env.DB_CONNECTION || 'sqlite')
      const p = dialect.param
      const expected = guard?.expectedStatus ?? 'active'
      const params: unknown[] = [status, updatedAt, holdId, expected]
      const conditions: string[] = [
        `id = ${p(3)}`,
        `status = ${p(4)}`,
      ]

      if (guard?.maxExpiresAt !== undefined) {
        params.push(guard.maxExpiresAt)
        conditions.push(`expires_at <= ${p(params.length)}`)
      }

      if (guard?.minExpiresAt !== undefined) {
        params.push(guard.minExpiresAt)
        conditions.push(`expires_at > ${p(params.length)}`)
      }

      const res = await db.unsafe(
        `UPDATE inventory_holds SET status = ${p(1)}, updated_at = ${p(2)} WHERE ${conditions.join(' AND ')}`,
        params,
      )
      return mutationCount(res) > 0
    },
    async expireActiveHolds(nowMs: number) {
      await ensureTable()
      const dialect = sqlHelpers(env.DB_CONNECTION || 'sqlite')
      const p = dialect.param

      try {
        const expired = await db
          .selectFrom('inventory_holds')
          .where('status', '=', 'active')
          .where('expires_at', '<=', nowMs)
          .select(['id'])
          .execute() as Array<{ id: string }>
        if (expired.length === 0)
          return []

        const ids = expired.map(r => String(r.id))
        const placeholders = ids.map((_, i) => p(i + 4)).join(', ')
        await db.unsafe(
          `UPDATE inventory_holds
           SET status = ${p(1)}, updated_at = ${p(2)}
           WHERE status = 'active' AND expires_at <= ${p(3)} AND id IN (${placeholders})`,
          ['expired', nowMs, nowMs, ...ids],
        )
        return ids
      }
      catch (err) {
        if (isMissingTableError(err))
          return []

        throw err
      }
    },
  }
}

let defaultStore: InventoryHoldStore | null = null

export function setInventoryHoldStore(store: InventoryHoldStore | null): void {
  defaultStore = store
}

export function getInventoryHoldStore(): InventoryHoldStore {
  defaultStore ??= createDatabaseInventoryHoldStore()
  return defaultStore
}

// Per-product in-process lock prevents concurrent reservations from double-allocating.
const productLocks = new Map<number, Promise<unknown>>()

async function withProductLock<T>(productId: number, fn: () => Promise<T>): Promise<T> {
  const previous = productLocks.get(productId) ?? Promise.resolve()
  const run = previous.then(fn, fn)
  const settled = run.then(() => undefined, () => undefined)
  productLocks.set(productId, settled)

  try {
    return await run
  }
  finally {
    if (productLocks.get(productId) === settled)
      productLocks.delete(productId)
  }
}

/**
 * Compute currently available stock for a product: physical `inventory_count`
 * minus all active, unexpired holds. Returns `null` when the product does not
 * exist, and `Infinity` when its stock is not tracked.
 */
export async function availableStock(
  productId: number,
  options: InventoryHoldOptions = {},
): Promise<number | null> {
  const store = options.store ?? getInventoryHoldStore()
  const nowMs = toNowMs(options.now)

  const physical = await store.getPhysicalStock(productId)
  if (physical === null)
    return null

  const activeHolds = await store.listActiveHoldsForProduct(productId, nowMs)
  const reserved = activeHolds.reduce((sum, hold) => sum + Math.max(0, hold.quantity), 0)
  return unitsAvailable(physical, reserved)
}

/**
 * Reserve `quantity` units of `productId` for `cartId` for `ttlSeconds`
 * (default 900 seconds / 15 minutes). Serialized per product so concurrent
 * checkouts cannot over-reserve the last remaining unit.
 */
export async function reserveInventory(
  input: ReserveInventoryInput,
  options: InventoryHoldOptions = {},
): Promise<ReserveInventoryResult> {
  if (!Number.isSafeInteger(input.productId) || input.productId <= 0)
    throw new RangeError('productId must be a positive integer')
  if (!Number.isSafeInteger(input.quantity) || input.quantity <= 0)
    throw new RangeError('quantity must be a positive integer')

  const ttlSeconds = input.ttlSeconds ?? DEFAULT_TTL_SECONDS
  if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0)
    throw new RangeError('ttlSeconds must be a positive number')

  const store = options.store ?? getInventoryHoldStore()
  const nowMs = toNowMs(options.now)
  const expiresAt = nowMs + Math.round(ttlSeconds * 1000)
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= nowMs)
    throw new RangeError('ttlSeconds must yield a future expiry in safe integer milliseconds')

  return withProductLock(input.productId, async () => {
    if (typeof store.reserveHold === 'function') {
      return await store.reserveHold({
        productId: input.productId,
        cartId: input.cartId,
        quantity: input.quantity,
        nowMs,
        expiresAt,
      })
    }

    const available = await availableStock(input.productId, { store, now: nowMs })
    if (available === null)
      return { ok: false, reason: 'product-not-found', available: 0 }

    if (available < input.quantity)
      return { ok: false, reason: 'insufficient-stock', available }

    const hold: InventoryHold = {
      id: randomUUIDv7(),
      cartId: input.cartId,
      productId: input.productId,
      quantity: input.quantity,
      status: 'active',
      expiresAt,
      createdAt: nowMs,
      updatedAt: nowMs,
    }

    await store.saveHold(hold)
    return {
      ok: true,
      hold,
      availableAfter: available - input.quantity,
    }
  })
}

/**
 * Confirm an active, unexpired inventory hold (typically when checkout payment
 * succeeds). Optionally decrements physical stock when `decrementStock: true`.
 */
export async function confirmInventoryHold(
  holdId: string,
  options: ConfirmInventoryHoldOptions = {},
): Promise<ConfirmInventoryHoldResult> {
  const store = options.store ?? getInventoryHoldStore()
  const nowMs = toNowMs(options.now)

  const hold = await store.getHold(holdId)
  if (!hold)
    return { ok: false, reason: 'not-found' }

  return withProductLock(hold.productId, async () => {
    if (store.confirmHold) {
      return await store.confirmHold({
        holdId,
        nowMs,
        decrementStock: Boolean(options.decrementStock),
      })
    }

    const fresh = await store.getHold(holdId)
    if (!fresh)
      return { ok: false, reason: 'not-found' }

    if (fresh.status !== 'active')
      return { ok: false, reason: 'invalid-status', status: fresh.status }

    if (fresh.expiresAt <= nowMs) {
      await store.updateHoldStatus(holdId, 'expired', nowMs, { expectedStatus: 'active', maxExpiresAt: nowMs })
      return { ok: false, reason: 'expired', status: 'expired' }
    }

    if (options.decrementStock && !store.decrementPhysicalStock)
      return { ok: false, reason: 'stock-decrement-failed' }

    // Atomically transition 'active' -> 'confirmed' BEFORE decrementing physical
    // stock so two concurrent confirmations (even across processes) can never
    // double-decrement inventory.
    const claimed = await store.updateHoldStatus(holdId, 'confirmed', nowMs, {
      expectedStatus: 'active',
      minExpiresAt: nowMs,
    })

    if (!claimed) {
      const latest = await store.getHold(holdId)
      if (!latest)
        return { ok: false, reason: 'not-found' }

      if (latest.status === 'active' && latest.expiresAt <= nowMs) {
        await store.updateHoldStatus(holdId, 'expired', nowMs, { expectedStatus: 'active', maxExpiresAt: nowMs })
        return { ok: false, reason: 'expired', status: 'expired' }
      }

      return { ok: false, reason: 'invalid-status', status: latest.status }
    }

    if (options.decrementStock && store.decrementPhysicalStock) {
      let decremented = false

      try {
        decremented = await store.decrementPhysicalStock(fresh.productId, fresh.quantity)
        if (!decremented)
          return { ok: false, reason: 'stock-decrement-failed' }
      }
      finally {
        if (!decremented)
          await store.updateHoldStatus(holdId, 'active', nowMs, { expectedStatus: 'confirmed' })
      }
    }

    return {
      ok: true,
      hold: { ...fresh, status: 'confirmed', updatedAt: nowMs },
    }
  })
}

/**
 * Release an active hold immediately so its units return to `availableStock()`.
 */
export async function releaseInventoryHold(
  holdId: string,
  options: InventoryHoldOptions = {},
): Promise<ReleaseInventoryHoldResult> {
  const store = options.store ?? getInventoryHoldStore()
  const nowMs = toNowMs(options.now)

  const hold = await store.getHold(holdId)
  if (!hold)
    return { ok: false, reason: 'not-found' }

  return withProductLock(hold.productId, async () => {
    const fresh = await store.getHold(holdId)
    if (!fresh)
      return { ok: false, reason: 'not-found' }

    if (fresh.status !== 'active')
      return { ok: false, reason: 'invalid-status', status: fresh.status }

    const updated = await store.updateHoldStatus(holdId, 'released', nowMs, { expectedStatus: 'active' })

    if (!updated) {
      const latest = await store.getHold(holdId)
      return latest
        ? { ok: false, reason: 'invalid-status', status: latest.status }
        : { ok: false, reason: 'not-found' }
    }

    return {
      ok: true,
      hold: { ...fresh, status: 'released', updatedAt: nowMs },
    }
  })
}

/**
 * Sweep all active holds whose `expiresAt <= now` and mark them `'expired'`.
 */
export async function releaseExpiredHolds(
  now: number | Date = Date.now(),
  options: Omit<InventoryHoldOptions, 'now'> = {},
): Promise<ReleaseExpiredHoldsResult> {
  const store = options.store ?? getInventoryHoldStore()
  const nowMs = toNowMs(now)

  if (store.expireActiveHolds) {
    const holdIds = await store.expireActiveHolds(nowMs)
    return { released: holdIds.length, holdIds }
  }

  const expired = await store.listExpiredActiveHolds(nowMs)
  const holdIds: string[] = []

  for (const hold of expired) {
    // Only expire rows that are STILL active AND expired at/before `nowMs`,
    // so a concurrently confirmed hold can never be clobbered back to 'expired'.
    const updated = await store.updateHoldStatus(hold.id, 'expired', nowMs, {
      expectedStatus: 'active',
      maxExpiresAt: nowMs,
    })
    if (updated)
      holdIds.push(hold.id)
  }

  return {
    released: holdIds.length,
    holdIds,
  }
}

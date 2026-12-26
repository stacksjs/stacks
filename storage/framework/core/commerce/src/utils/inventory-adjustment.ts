import { sqlHelpers } from '@stacksjs/database/runtime'
import { env } from '@stacksjs/env'
import { mutationCount } from './mutation-count'

interface UnsafeConnection {
  unsafe: (query: string, parameters?: unknown[]) => unknown
}

export function inventoryAdjustmentStatement(
  driver: string,
  productId: number,
  delta: number,
  updatedAt: string,
  variantId?: number | null,
): { query: string, parameters: unknown[] } {
  const p = sqlHelpers(driver).param
  return {
    query: `UPDATE ${variantId == null ? 'products' : 'product_variants'}
      SET inventory_count = inventory_count + ${p(1)},
          updated_at = ${p(2)}
      WHERE id = ${p(3)}
        AND (inventory_count IS NULL OR inventory_count + ${p(4)} >= 0)`,
    parameters: [delta, updatedAt, variantId ?? productId, delta],
  }
}

/**
 * Apply one guarded inventory delta through the supplied connection.
 *
 * Passing a transaction-scoped connection keeps this write on the reserved
 * transaction connection. The conditional UPDATE is the concurrency guard:
 * an insufficient decrement matches zero rows instead of producing negative
 * stock. A product whose stock is not tracked (NULL) always passes, and stays
 * untracked. A variant holds its own stock, so one sold as a variant moves
 * that instead of the product's.
 */
export async function adjustInventoryOnConnection(
  connection: UnsafeConnection,
  productId: number,
  delta: number,
  updatedAt: string,
  variantId?: number | null,
): Promise<number> {
  const statement = inventoryAdjustmentStatement(
    env.DB_CONNECTION || 'sqlite',
    productId,
    delta,
    updatedAt,
    variantId,
  )
  const pending = await connection.unsafe(statement.query, statement.parameters)
  // `connection.unsafe(...)` is awaited above, so `.execute` cannot be on the
  // result and this branch never ran.
  return mutationCount(pending)
}

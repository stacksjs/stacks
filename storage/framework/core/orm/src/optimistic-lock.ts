/**
 * Optimistic Locking Trait (`traits: { optimisticLocking: true | { column?: 'version' } }`).
 *
 * Prevents lost updates under concurrent writes by conditioning every UPDATE
 * on the version originally read (`WHERE <pk> = ? AND <version> = ?`) and
 * atomically incrementing `<version> = <version> + 1`. When 0 rows are affected,
 * throws `StaleObjectError`.
 */

export interface OptimisticLockingOptions {
  /** Version column name (default `'version'`). */
  column?: string
}

export interface ResolvedOptimisticLockingConfig {
  column: string
}

export class StaleObjectError extends Error {
  readonly model: string
  readonly id: unknown
  readonly expectedVersion: number
  readonly column: string

  constructor(model: string, id: unknown, expectedVersion: number, column: string = 'version') {
    super(`[ORM] Stale object detected for ${model}#${String(id ?? 'unknown')}: expected ${column}=${expectedVersion}, row was modified or deleted concurrently.`)
    this.name = 'StaleObjectError'
    this.model = model
    this.id = id
    this.expectedVersion = expectedVersion
    this.column = column
  }
}

/**
 * Resolve `traits.optimisticLocking` configuration on a model definition.
 */
export function resolveOptimisticLockingConfig(
  traits?: Record<string, unknown> | null,
): ResolvedOptimisticLockingConfig | null {
  const flag = traits?.optimisticLocking
  if (!flag) return null
  if (flag === true) return { column: 'version' }

  if (typeof flag === 'object') {
    const opts = flag as OptimisticLockingOptions
    const column = typeof opts.column === 'string' && opts.column.trim().length > 0
      ? opts.column.trim()
      : 'version'
    return { column }
  }

  return null
}

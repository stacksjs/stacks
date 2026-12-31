/**
 * Multi-Tenancy Context & Trait (`traits: { belongsToTenant: true | { column?, required? } }`).
 *
 * Backed by `AsyncLocalStorage` so concurrent HTTP requests / background jobs
 * each carry their own isolated tenant context, while also supporting
 * imperative `Tenancy.set()` / `Tenancy.clear()` for CLI scripts and tests.
 */

import { AsyncLocalStorage } from 'node:async_hooks'

export type TenantId = string | number

export interface BelongsToTenantOptions {
  /** Foreign key column on the tenant-scoped table (default `'tenant_id'`). */
  column?: string
  /** Throw `MissingTenantError` if a query or write runs without an active tenant (default `false`). */
  required?: boolean
}

export interface ResolvedTenancyConfig {
  column: string
  required: boolean
}

export class MissingTenantError extends Error {
  readonly model: string
  readonly column: string

  constructor(model: string, column: string = 'tenant_id') {
    super(`[ORM] Model '${model}' requires an active tenant for column '${column}'. Wrap work in Tenancy.run(tenantId, fn) or call Tenancy.withoutTenancy(fn).`)
    this.name = 'MissingTenantError'
    this.model = model
    this.column = column
  }
}

interface TenancyContextStore {
  tenantId: TenantId | null
  suspended: boolean
}

interface TenancyGlobalState {
  storage: AsyncLocalStorage<TenancyContextStore>
  fallbackTenantId: TenantId | null
}

const TENANCY_STATE_KEY = Symbol.for('stacks.orm.tenancyState')

function getTenancyState(): TenancyGlobalState {
  const host = globalThis as unknown as Record<symbol, TenancyGlobalState | undefined>
  return host[TENANCY_STATE_KEY] ??= {
    storage: new AsyncLocalStorage<TenancyContextStore>(),
    fallbackTenantId: null,
  }
}

/**
 * Resolve `traits.belongsToTenant` configuration on a model definition.
 */
export function resolveTenancyConfig(
  traits?: Record<string, unknown> | null,
): ResolvedTenancyConfig | null {
  const flag = traits?.belongsToTenant
  if (!flag) return null
  if (flag === true) return { column: 'tenant_id', required: false }

  if (typeof flag === 'object') {
    const opts = flag as BelongsToTenantOptions
    const column = typeof opts.column === 'string' && opts.column.trim().length > 0
      ? opts.column.trim()
      : 'tenant_id'
    return {
      column,
      required: Boolean(opts.required),
    }
  }

  return null
}

/**
 * Process- and request-scoped multi-tenancy manager.
 */
export const Tenancy = {
  /**
   * Run `fn` inside an isolated `AsyncLocalStorage` tenant context.
   */
  run<T>(tenantId: TenantId, fn: () => T): T {
    return getTenancyState().storage.run({ tenantId, suspended: false }, fn)
  },

  /**
   * Return the active tenant ID, or `null` when none is set or tenancy is suspended.
   */
  current(): TenantId | null {
    const state = getTenancyState()
    const store = state.storage.getStore()

    if (store) {
      if (store.suspended) return null

      return store.tenantId
    }

    return state.fallbackTenantId
  },

  /**
   * Set the active tenant imperatively (updates the current ALS scope if inside
   * one, otherwise sets the process-level fallback tenant).
   */
  set(tenantId: TenantId | null): void {
    const state = getTenancyState()
    const store = state.storage.getStore()

    if (store) {
      store.tenantId = tenantId
      store.suspended = false
    }
    else {
      state.fallbackTenantId = tenantId
    }
  },

  /**
   * Clear the active tenant.
   */
  clear(): void {
    const state = getTenancyState()
    const store = state.storage.getStore()

    if (store) {
      store.tenantId = null
    }
    else {
      state.fallbackTenantId = null
    }
  },

  /**
   * Run `fn` with automatic tenant scoping and auto-fill suspended.
   */
  withoutTenancy<T>(fn: () => T): T {
    return getTenancyState().storage.run({ tenantId: null, suspended: true }, fn)
  },

  /**
   * Whether automatic tenancy scoping is currently suspended via `withoutTenancy()`.
   */
  isSuspended(): boolean {
    return Boolean(getTenancyState().storage.getStore()?.suspended)
  },
}

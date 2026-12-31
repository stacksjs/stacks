import type { FormDraftStore, StoredFormDraft } from '@stacksjs/forms'
import { InMemoryFormDraftStore } from '@stacksjs/forms'

export const MAX_IN_MEMORY_FORM_DRAFTS = 1_000

/**
 * The default routes' in-memory `FormDraftStore`, capped at `maxEntries`.
 * `InMemoryFormDraftStore` itself prunes expired drafts and evicts the oldest
 * once full, so this fixes the default cap when no durable cache backend is active.
 */
export class BoundedInMemoryFormDraftStore extends InMemoryFormDraftStore {
  constructor(maxEntries: number = MAX_IN_MEMORY_FORM_DRAFTS) {
    super({ maxEntries: Math.max(1, Math.floor(maxEntries)) })
  }
}

/**
 * Durable `FormDraftStore` backed by `@stacksjs/cache` (Redis, SQLite, Database,
 * SingleStore) when configured, falling back transparently to a bounded in-memory
 * store when only an in-memory cache is configured.
 */
export class CacheBackedFormDraftStore implements FormDraftStore {
  private readonly fallback: BoundedInMemoryFormDraftStore
  private readonly keyPrefix: string

  constructor(options: { maxFallbackEntries?: number, keyPrefix?: string } = {}) {
    this.fallback = new BoundedInMemoryFormDraftStore(options.maxFallbackEntries ?? MAX_IN_MEMORY_FORM_DRAFTS)
    this.keyPrefix = options.keyPrefix ?? 'stacks:form-draft:'
  }

  private async durableCache(): Promise<{
    get: <T>(key: string) => Promise<T | undefined>
    set: <T>(key: string, value: T, ttl?: number) => Promise<boolean>
    del: (key: string) => Promise<number>
  } | null> {
    try {
      const { config } = await import('@stacksjs/config')
      const driver = String((config as { cache?: { driver?: string } }).cache?.driver ?? 'memory').toLowerCase()
      if (!driver || driver === 'memory' || driver === 'array' || driver === 'lru')
        return null

      const { cache } = await import('@stacksjs/cache')
      if (cache && typeof cache.get === 'function' && typeof cache.set === 'function' && typeof cache.del === 'function')
        return cache
    }
    catch {
      // Cache unavailable — use bounded fallback.
    }
    return null
  }

  async get(draftId: string, nowMs: number = Date.now()): Promise<StoredFormDraft | null> {
    const store = await this.durableCache()
    if (!store)
      return this.fallback.get(draftId, nowMs)
    const record = await store.get<StoredFormDraft>(`${this.keyPrefix}${draftId}`)
    if (!record) return null
    if (record.expiresAt <= nowMs) {
      await store.del(`${this.keyPrefix}${draftId}`).catch(() => {})
      return null
    }
    return record
  }

  async save(draft: StoredFormDraft): Promise<void> {
    const store = await this.durableCache()

    if (!store) {
      this.fallback.save(draft)
      return
    }

    const ttlSeconds = Math.max(1, Math.ceil((draft.expiresAt - Date.now()) / 1000))
    if (!await store.set(`${this.keyPrefix}${draft.draftId}`, draft, ttlSeconds))
      throw new Error('Could not save form draft')
  }

  async delete(draftId: string): Promise<void> {
    const store = await this.durableCache()

    if (!store) {
      this.fallback.delete(draftId)
      return
    }

    await store.del(`${this.keyPrefix}${draftId}`)
  }
}

let activeFormDraftStore: FormDraftStore = new CacheBackedFormDraftStore()

/** Return the active server-side `FormDraftStore` used by default form draft routes. */
export function getFormDraftStore(): FormDraftStore {
  return activeFormDraftStore
}

/** Swap the active `FormDraftStore` (e.g., for Redis/DB persistence or tests). */
export function setFormDraftStore(store: FormDraftStore): void {
  activeFormDraftStore = store
}

/** Reset the default form draft store to a fresh bounded `InMemoryFormDraftStore`. */
export function resetFormDraftStore(maxEntries: number = MAX_IN_MEMORY_FORM_DRAFTS): BoundedInMemoryFormDraftStore {
  const store = new BoundedInMemoryFormDraftStore(maxEntries)
  activeFormDraftStore = store
  return store
}

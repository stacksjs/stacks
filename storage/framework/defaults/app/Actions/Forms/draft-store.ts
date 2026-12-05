import type { FormDraftStore, StoredFormDraft } from '@stacksjs/forms'
import { InMemoryFormDraftStore } from '@stacksjs/forms'

export const MAX_IN_MEMORY_FORM_DRAFTS = 5_000

/**
 * Bounded in-memory `FormDraftStore` that prunes expired entries and evicts
 * the oldest draft once `maxEntries` is reached to prevent unbounded memory growth.
 */
export class BoundedInMemoryFormDraftStore extends InMemoryFormDraftStore {
  private readonly maxEntries: number
  private readonly keyOrder = new Map<string, number>()

  constructor(maxEntries: number = MAX_IN_MEMORY_FORM_DRAFTS) {
    super()
    this.maxEntries = Math.max(1, Math.floor(maxEntries))
  }

  override save(draft: StoredFormDraft): void {
    const nowMs = Date.now()
    if (this.keyOrder.has(draft.draftId)) {
      this.keyOrder.delete(draft.draftId)
    }
    else if (this.keyOrder.size >= this.maxEntries) {
      this.pruneExpired(nowMs)
      while (this.keyOrder.size >= this.maxEntries) {
        const oldestKey = this.keyOrder.keys().next().value
        if (oldestKey === undefined)
          break
        this.keyOrder.delete(oldestKey)
        super.delete(oldestKey)
      }
    }

    this.keyOrder.set(draft.draftId, draft.expiresAt)
    super.save(draft)
  }

  override get(draftId: string, nowMs: number = Date.now()): StoredFormDraft | null {
    const result = super.get(draftId, nowMs)
    if (!result)
      this.keyOrder.delete(draftId)
    return result
  }

  override delete(draftId: string): void {
    this.keyOrder.delete(draftId)
    super.delete(draftId)
  }

  override pruneExpired(nowMs: number = Date.now()): number {
    for (const [id, expiresAt] of this.keyOrder) {
      if (nowMs > expiresAt)
        this.keyOrder.delete(id)
    }
    return super.pruneExpired(nowMs)
  }

  get trackedSize(): number {
    return this.keyOrder.size
  }
}

let activeFormDraftStore: FormDraftStore = new BoundedInMemoryFormDraftStore()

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

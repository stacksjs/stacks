import type { FormDraftStore } from '@stacksjs/forms'
import { InMemoryFormDraftStore } from '@stacksjs/forms'

export const MAX_IN_MEMORY_FORM_DRAFTS = 5_000

/**
 * The default routes' in-memory `FormDraftStore`, capped at `maxEntries`.
 * `InMemoryFormDraftStore` itself prunes expired drafts and evicts the oldest
 * once full, so this only fixes the default cap.
 */
export class BoundedInMemoryFormDraftStore extends InMemoryFormDraftStore {
  constructor(maxEntries: number = MAX_IN_MEMORY_FORM_DRAFTS) {
    super({ maxEntries: Math.max(1, Math.floor(maxEntries)) })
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

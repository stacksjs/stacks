import type { FormDraftStore } from '@stacksjs/forms'
import { InMemoryFormDraftStore } from '@stacksjs/forms'

let activeFormDraftStore: FormDraftStore = new InMemoryFormDraftStore()

/** Return the active server-side `FormDraftStore` used by default form draft routes. */
export function getFormDraftStore(): FormDraftStore {
  return activeFormDraftStore
}

/** Swap the active `FormDraftStore` (e.g., for Redis/DB persistence or tests). */
export function setFormDraftStore(store: FormDraftStore): void {
  activeFormDraftStore = store
}

/** Reset the default form draft store to a fresh `InMemoryFormDraftStore`. */
export function resetFormDraftStore(): InMemoryFormDraftStore {
  const store = new InMemoryFormDraftStore()
  activeFormDraftStore = store
  return store
}

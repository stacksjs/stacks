/**
 * Eloquent-style strict mode toggles for Stacks ORM models.
 *
 * Enable all three checks in non-production environments with:
 *   `Model.shouldBeStrict(!app.isProduction())`
 * or toggle individual protections:
 *   - `preventLazyLoading(true)`
 *   - `preventAccessingMissingAttributes(true)`
 *   - `preventSilentlyDiscardingAttributes(true)`
 */

export type LazyLoadingViolationHandler = (model: unknown, relation: string) => void
export type MissingAttributeViolationHandler = (model: unknown, key: string) => void
export type DiscardedAttributeViolationHandler = (model: unknown, keys: string[]) => void

interface StrictModeState {
  preventLazyLoading: boolean
  preventAccessingMissingAttributes: boolean
  preventSilentlyDiscardingAttributes: boolean
  lazyLoadingHandler: LazyLoadingViolationHandler | null
  missingAttributeHandler: MissingAttributeViolationHandler | null
  discardedAttributeHandler: DiscardedAttributeViolationHandler | null
}

const STRICT_STATE_KEY = Symbol.for('stacks.orm.strictModeState')

function getState(): StrictModeState {
  const host = globalThis as unknown as Record<symbol, StrictModeState | undefined>
  return host[STRICT_STATE_KEY] ??= {
    preventLazyLoading: false,
    preventAccessingMissingAttributes: false,
    preventSilentlyDiscardingAttributes: false,
    lazyLoadingHandler: null,
    missingAttributeHandler: null,
    discardedAttributeHandler: null,
  }
}

export class LazyLoadingViolationError extends Error {
  readonly model: string
  readonly relation: string

  constructor(model: string, relation: string) {
    super(`[ORM] Attempted to lazy load [${relation}] on model [${model}] but lazy loading is disabled. Eager load it with .with('${relation}') or .load('${relation}').`)
    this.name = 'LazyLoadingViolationError'
    this.model = model
    this.relation = relation
  }
}

export class MissingAttributeError extends Error {
  readonly model: string
  readonly attribute: string

  constructor(model: string, attribute: string) {
    super(`[ORM] The attribute [${attribute}] either does not exist or was not retrieved for model [${model}].`)
    this.name = 'MissingAttributeError'
    this.model = model
    this.attribute = attribute
  }
}

export class MassAssignmentDiscardError extends Error {
  readonly model: string
  readonly attributes: string[]

  constructor(model: string, attributes: string[]) {
    super(`[ORM] Add [${attributes.join(', ')}] to fillable property to allow mass assignment on [${model}].`)
    this.name = 'MassAssignmentDiscardError'
    this.model = model
    this.attributes = attributes
  }
}

/** Enable or disable all strict-mode protections at once. */
export function shouldBeStrict(enabled: boolean = true): void {
  const s = getState()
  s.preventLazyLoading = Boolean(enabled)
  s.preventAccessingMissingAttributes = Boolean(enabled)
  s.preventSilentlyDiscardingAttributes = Boolean(enabled)
}

/** Prevent accessing unloaded relations on existing model instances. */
export function preventLazyLoading(enabled: boolean = true): void {
  getState().preventLazyLoading = Boolean(enabled)
}

/** Whether lazy-loading prevention is currently active. */
export function preventsLazyLoading(): boolean {
  return getState().preventLazyLoading
}

/** Prevent accessing attributes that are missing or were not selected on existing instances. */
export function preventAccessingMissingAttributes(enabled: boolean = true): void {
  getState().preventAccessingMissingAttributes = Boolean(enabled)
}

/** Whether missing-attribute prevention is currently active. */
export function preventsAccessingMissingAttributes(): boolean {
  return getState().preventAccessingMissingAttributes
}

/** Prevent `fill()` from silently discarding non-fillable or guarded attributes. */
export function preventSilentlyDiscardingAttributes(enabled: boolean = true): void {
  getState().preventSilentlyDiscardingAttributes = Boolean(enabled)
}

/** Whether silently-discarded-attribute prevention is currently active. */
export function preventsSilentlyDiscardingAttributes(): boolean {
  return getState().preventSilentlyDiscardingAttributes
}

/** Register a custom handler for lazy-loading violations (pass `null` to restore throwing). */
export function handleLazyLoadingViolationUsing(callback: LazyLoadingViolationHandler | null): void {
  getState().lazyLoadingHandler = callback
}

/** Register a custom handler for missing-attribute violations (pass `null` to restore throwing). */
export function handleMissingAttributeViolationUsing(callback: MissingAttributeViolationHandler | null): void {
  getState().missingAttributeHandler = callback
}

/** Register a custom handler for discarded-attribute violations (pass `null` to restore throwing). */
export function handleDiscardedAttributeViolationUsing(callback: DiscardedAttributeViolationHandler | null): void {
  getState().discardedAttributeHandler = callback
}

/** Report a lazy-loading violation via custom handler or by throwing. */
export function triggerLazyLoadingViolation(model: unknown, modelName: string, relation: string): void {
  const handler = getState().lazyLoadingHandler

  if (handler) {
    handler(model, relation)
    return
  }

  throw new LazyLoadingViolationError(modelName, relation)
}

/** Report a missing-attribute violation via custom handler or by throwing. */
export function triggerMissingAttributeViolation(model: unknown, modelName: string, attribute: string): void {
  const handler = getState().missingAttributeHandler

  if (handler) {
    handler(model, attribute)
    return
  }

  throw new MissingAttributeError(modelName, attribute)
}

/** Report silently-discarded fill attributes via custom handler or by throwing. */
export function triggerDiscardedAttributeViolation(model: unknown, modelName: string, attributes: string[]): void {
  const handler = getState().discardedAttributeHandler

  if (handler) {
    handler(model, attributes)
    return
  }

  throw new MassAssignmentDiscardError(modelName, attributes)
}

export interface ModelStrictModeFacade {
  readonly shouldBeStrict: typeof shouldBeStrict
  readonly preventLazyLoading: typeof preventLazyLoading
  readonly preventsLazyLoading: typeof preventsLazyLoading
  readonly preventAccessingMissingAttributes: typeof preventAccessingMissingAttributes
  readonly preventsAccessingMissingAttributes: typeof preventsAccessingMissingAttributes
  readonly preventSilentlyDiscardingAttributes: typeof preventSilentlyDiscardingAttributes
  readonly preventsSilentlyDiscardingAttributes: typeof preventsSilentlyDiscardingAttributes
  readonly handleLazyLoadingViolationUsing: typeof handleLazyLoadingViolationUsing
  readonly handleMissingAttributeViolationUsing: typeof handleMissingAttributeViolationUsing
  readonly handleDiscardedAttributeViolationUsing: typeof handleDiscardedAttributeViolationUsing
}

/**
 * Laravel-style global `Model` strict-mode facade (`Model.shouldBeStrict(...)`,
 * `Model.preventLazyLoading(...)`, etc.).
 */
export const Model: ModelStrictModeFacade = {
  shouldBeStrict,
  preventLazyLoading,
  preventsLazyLoading,
  preventAccessingMissingAttributes,
  preventsAccessingMissingAttributes,
  preventSilentlyDiscardingAttributes,
  preventsSilentlyDiscardingAttributes,
  handleLazyLoadingViolationUsing,
  handleMissingAttributeViolationUsing,
  handleDiscardedAttributeViolationUsing,
}

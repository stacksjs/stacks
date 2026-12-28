import { Exceptions } from './exceptions'

function toError(value: unknown): Error {
  if (value instanceof Error)
    return value
  if (typeof value === 'string')
    return new Error(value)
  try {
    const json = JSON.stringify(value)
    return new Error(json ?? String(value))
  }
  catch {
    return new Error(String(value))
  }
}

export type ThrowableInput =
  | Error
  | string
  | (() => Error | string)
  | (new (...args: never[]) => Error)

function instantiateThrowable(error: ThrowableInput, args: unknown[]): Error {
  if (error instanceof Error)
    return error
  if (typeof error === 'string')
    return new Error(error)
  if (typeof error === 'function') {
    // Distinguish an Error constructor (has prototype inheriting from Error) from a factory function
    if (error.prototype && (error.prototype instanceof Error || error === Error)) {
      // eslint-disable-next-line pickier/no-unused-vars
      const Ctor = error as new (...ctorArgs: unknown[]) => Error
      return new Ctor(...args)
    }
    const produced = (error as () => Error | string)()
    return produced instanceof Error ? produced : new Error(String(produced))
  }
  return toError(error)
}

function handleRescueReport(error: unknown, reportOpt: boolean | ((error: Error) => void)): void {
  if (reportOpt === false)
    return
  if (typeof reportOpt === 'function') {
    reportOpt(toError(error))
    return
  }
  Exceptions.report(error)
}

function resolveRescueFallback<F>(fallback: F | ((error: unknown) => F), error: unknown): F {
  if (typeof fallback === 'function') {
    return (fallback as (err: unknown) => F)(error)
  }
  return fallback
}

/**
 * Execute `fn` and catch any thrown error, returning `fallback` (or the result
 * of invoking `fallback(error)` when a function is passed).
 *
 * By default (`report = true`), caught errors are reported through `Exceptions.report()`.
 * Pass `false` to silence reporting, or a custom callback `(error: Error) => void`.
 */
export function rescue<T, F = undefined>(
  fn: () => Promise<T>,
  fallback?: F | ((error: unknown) => F | Promise<F>),
  report?: boolean | ((error: Error) => void),
): Promise<T | F>
export function rescue<T, F = undefined>(
  fn: () => T,
  fallback?: F | ((error: unknown) => F),
  report?: boolean | ((error: Error) => void),
): T | F
export function rescue<T, F = undefined>(
  fn: () => T | Promise<T>,
  fallback?: F | ((error: unknown) => F | Promise<F>),
  reportOpt: boolean | ((error: Error) => void) = true,
): T | F | Promise<T | F> {
  try {
    const result = fn()
    if (result instanceof Promise) {
      return result.catch((error) => {
        handleRescueReport(error, reportOpt)
        return resolveRescueFallback(fallback as F | ((err: unknown) => F | Promise<F>), error)
      })
    }
    return result
  }
  catch (error) {
    handleRescueReport(error, reportOpt)
    return resolveRescueFallback(fallback as F | ((err: unknown) => F), error)
  }
}

/**
 * Throw the given error if `condition` is truthy.
 */
export function throwIf<T, C extends new (...args: never[]) => Error>(
  condition: T,
  error: C,
  ...args: ConstructorParameters<C>
): T
export function throwIf<T>(
  condition: T,
  error: Error | string | (() => Error | string),
): T
export function throwIf<T>(
  condition: T,
  error: ThrowableInput,
  ...args: unknown[]
): T
export function throwIf<T>(
  condition: T,
  error: ThrowableInput,
  ...args: unknown[]
): T {
  if (condition) {
    throw instantiateThrowable(error, args)
  }
  return condition
}

/**
 * Throw the given error unless `condition` is truthy.
 * Returns the truthy `condition` value when it passes.
 */
export function throwUnless<T, C extends new (...args: never[]) => Error>(
  condition: T | null | undefined | false | 0 | '',
  error: C,
  ...args: ConstructorParameters<C>
): T
export function throwUnless<T>(
  condition: T | null | undefined | false | 0 | '',
  error: Error | string | (() => Error | string),
): T
export function throwUnless<T>(
  condition: T | null | undefined | false | 0 | '',
  error: ThrowableInput,
  ...args: unknown[]
): T
export function throwUnless<T>(
  condition: T | null | undefined | false | 0 | '',
  error: ThrowableInput,
  ...args: unknown[]
): T {
  if (!condition) {
    throw instantiateThrowable(error, args)
  }
  return condition
}

/**
 * Report an error through the declarative `Exceptions` pipeline.
 * Returns `true` when reported, `false` when suppressed by `dontReport` or `throttle`.
 */
export function report(error: unknown, context?: Record<string, unknown>): boolean {
  return Exceptions.report(error, context)
}

/**
 * Laravel `Conditionable` and `Tappable` mixins + standalone `when()` / `unless()` helpers.
 */

// eslint-disable-next-line pickier/no-unused-vars, ts/no-explicit-any
export type MixinConstructor<T = object> = new (...args: any[]) => T

/**
 * Evaluate `value` (calling it if it is a function). When truthy, invoke
 * `callback(resolved)` and return its result; otherwise invoke `defaultCallback`
 * if provided (or return `undefined`).
 */
export function when<T, R, D>(
  value: T | (() => T),
  callback: (value: NonNullable<T>) => R,
  defaultCallback: (value: T) => D,
): R | D
export function when<T, R = unknown>(
  value: T | (() => T),
  callback: (value: NonNullable<T>) => R,
): R | undefined
export function when<T, R = unknown, D = undefined>(
  value: T | (() => T),
  callback: (value: NonNullable<T>) => R,
  defaultCallback?: (value: T) => D,
): R | D | undefined {
  const resolved = typeof value === 'function'
    ? (value as () => T)()
    : value

  if (resolved)
    return callback(resolved as NonNullable<T>)

  if (defaultCallback)
    return defaultCallback(resolved)

  return undefined
}

/**
 * Inverse of `when()`: when `value` evaluates falsy, invoke `callback(resolved)`;
 * otherwise invoke `defaultCallback` if provided.
 */
export function unless<T, R, D>(
  value: T | (() => T),
  callback: (value: T) => R,
  defaultCallback: (value: NonNullable<T>) => D,
): R | D
export function unless<T, R = unknown>(
  value: T | (() => T),
  callback: (value: T) => R,
): R | undefined
export function unless<T, R = unknown, D = undefined>(
  value: T | (() => T),
  callback: (value: T) => R,
  defaultCallback?: (value: NonNullable<T>) => D,
): R | D | undefined {
  const resolved = typeof value === 'function'
    ? (value as () => T)()
    : value

  if (!resolved)
    return callback(resolved)

  if (defaultCallback)
    return defaultCallback(resolved as NonNullable<T>)

  return undefined
}

export interface ConditionableMixin {
  when: <T = unknown, R = this>(
    value: T | ((target: this) => T),
    callback?: (target: this, value: NonNullable<T>) => R | void,
    defaultCallback?: (target: this, value: T) => R | void,
  ) => this | R
  unless: <T = unknown, R = this>(
    value: T | ((target: this) => T),
    callback?: (target: this, value: T) => R | void,
    defaultCallback?: (target: this, value: NonNullable<T>) => R | void,
  ) => this | R
}

/**
 * Base class providing Laravel's fluent `.when()` and `.unless()` methods.
 */
export class Conditionable implements ConditionableMixin {
  when<T = unknown, R = this>(
    value: T | ((target: this) => T),
    callback?: (target: this, value: NonNullable<T>) => R | void,
    defaultCallback?: (target: this, value: T) => R | void,
  ): this | R {
    const resolved = typeof value === 'function'
      ? (value as (target: this) => T)(this)
      : value

    if (resolved) {
      if (callback) {
        const result = callback(this, resolved as NonNullable<T>)
        return result !== undefined ? result : this
      }

      return this
    }

    if (defaultCallback) {
      const result = defaultCallback(this, resolved)
      return result !== undefined ? result : this
    }

    return this
  }

  unless<T = unknown, R = this>(
    value: T | ((target: this) => T),
    callback?: (target: this, value: T) => R | void,
    defaultCallback?: (target: this, value: NonNullable<T>) => R | void,
  ): this | R {
    const resolved = typeof value === 'function'
      ? (value as (target: this) => T)(this)
      : value

    if (!resolved) {
      if (callback) {
        const result = callback(this, resolved)
        return result !== undefined ? result : this
      }

      return this
    }

    if (defaultCallback) {
      const result = defaultCallback(this, resolved as NonNullable<T>)
      return result !== undefined ? result : this
    }

    return this
  }
}

/**
 * Class mixin that adds `.when()` and `.unless()` to any base class.
 */
export function withConditionable<TBase extends MixinConstructor>(Base: TBase): TBase & MixinConstructor<ConditionableMixin> {
  return class ConditionableExtended extends Base implements ConditionableMixin {
    when<T = unknown, R = this>(
      value: T | ((target: this) => T),
      callback?: (target: this, value: NonNullable<T>) => R | void,
      defaultCallback?: (target: this, value: T) => R | void,
    ): this | R {
      const resolved = typeof value === 'function'
        ? (value as (target: this) => T)(this)
        : value

      if (resolved) {
        if (callback) {
          const result = callback(this, resolved as NonNullable<T>)
          return result !== undefined ? result : this
        }

        return this
      }

      if (defaultCallback) {
        const result = defaultCallback(this, resolved)
        return result !== undefined ? result : this
      }

      return this
    }

    unless<T = unknown, R = this>(
      value: T | ((target: this) => T),
      callback?: (target: this, value: T) => R | void,
      defaultCallback?: (target: this, value: NonNullable<T>) => R | void,
    ): this | R {
      const resolved = typeof value === 'function'
        ? (value as (target: this) => T)(this)
        : value

      if (!resolved) {
        if (callback) {
          const result = callback(this, resolved)
          return result !== undefined ? result : this
        }

        return this
      }

      if (defaultCallback) {
        const result = defaultCallback(this, resolved as NonNullable<T>)
        return result !== undefined ? result : this
      }

      return this
    }
  }
}

export type HigherOrderTapProxy<T extends object> = {
  [K in keyof T]: T[K] extends (...args: infer A) => unknown ? (...args: A) => T : T[K]
}

function createHigherOrderTapProxy<T extends object>(target: T): HigherOrderTapProxy<T> {
  return new Proxy(target, {
    get(obj, prop, receiver) {
      const val = Reflect.get(obj, prop, receiver)
      if (typeof val === 'function') {
        return (...args: unknown[]) => {
          val.apply(obj, args)
          return obj
        }
      }

      return val
    },
  }) as unknown as HigherOrderTapProxy<T>
}

export interface TappableMixin {
  tap: ((callback: (target: this) => unknown) => this) & (() => HigherOrderTapProxy<this>)
}

/**
 * Base class providing Laravel's `.tap(cb?)` method (with HigherOrderTapProxy
 * support when called without arguments).
 */
export class Tappable {
  tap(callback: (target: this) => unknown): this
  tap(): HigherOrderTapProxy<this>
  tap(callback?: (target: this) => unknown): this | HigherOrderTapProxy<this> {
    if (callback) {
      callback(this)
      return this
    }
    return createHigherOrderTapProxy(this)
  }
}

/**
 * Class mixin that adds `.tap(cb?)` to any base class.
 */
export function withTappable<TBase extends MixinConstructor>(Base: TBase): TBase & MixinConstructor<TappableMixin> {
  return class TappableExtended extends Base {
    tap(callback: (target: this) => unknown): this
    tap(): HigherOrderTapProxy<this>
    tap(callback?: (target: this) => unknown): this | HigherOrderTapProxy<this> {
      if (callback) {
        callback(this)
        return this
      }
      return createHigherOrderTapProxy(this)
    }
  }
}

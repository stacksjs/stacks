/**
 * Returns true if the needle is contained in the haystack.
 *
 * @param needle
 * @param haystack
 * @example
 * ```ts
 * contains('foo', ['foo', 'bar']) // true
 * contains('foo', ['bar']) // false
 * ```
 */
export function contains(needle: string, haystack: readonly string[]): boolean {
  return haystack.some(hay => hay.includes(needle))
}

/**
 * Returns true if all needles are contained in the haystack.
 * @param needles
 * @param haystack
 * @example
 * ```ts
 * containsAll(['foo', 'bar'], ['foo', 'bar', 'baz']) // true
 * containsAll(['foo', 'bar'], ['foo', 'baz']) // false
 * ```
 */
export function containsAll(needles: readonly string[], haystack: readonly string[]): boolean {
  return needles.every(needle => contains(needle, haystack))
}

/**
 * Returns true if any needle is contained in the haystack.
 * @param needles
 * @param haystack
 * @example
 * ```ts
 * containsAny(['foo', 'bar'], ['foo', 'bar', 'baz']) // true
 * containsAny(['foo', 'bar'], ['foo', 'baz']) // true
 * containsAny(['foo', 'bar'], ['baz']) // false
 * ```
 */
export function containsAny(needles: readonly string[], haystack: readonly string[]): boolean {
  return needles.some(needle => contains(needle, haystack))
}

/**
 * Returns true if none of the needles are contained in the haystack.
 * @param needles
 * @param haystack
 * @example
 * ```ts
 * containsNone(['foo', 'bar'], ['foo', 'bar', 'baz']) // false
 * containsNone(['foo', 'bar'], ['foo', 'baz']) // false
 * containsNone(['foo', 'bar'], ['baz']) // true
 * ```
 */
export function containsNone(needles: readonly string[], haystack: readonly string[]): boolean {
  return !containsAny(needles, haystack)
}

/**
 * Returns true if all needles are contained in the haystack.
 * @param needles
 * @param haystack
 * @example
 * ```ts
 * containsOnly(['foo', 'bar'], ['foo', 'bar', 'baz']) // false
 * containsOnly(['foo', 'bar'], ['foo', 'baz']) // false
 * containsOnly(['foo', 'bar'], ['foo', 'bar']) // true
 * ```
 */
export function containsOnly(needles: readonly string[], haystack: readonly string[]): boolean {
  return containsAll(haystack, needles)
}

/**
 * Returns true if the needle is not contained in the haystack.
 * @param needle
 * @param haystack
 * @example
 * ```ts
 * doesNotContain('foo', ['foo', 'bar']) // false
 * doesNotContain('foo', ['bar']) // true
 * ```
 */
export function doesNotContain(needle: string, haystack: readonly string[]): boolean {
  return !contains(needle, haystack)
}

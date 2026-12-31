export type JsonValueType =
  | 'string'
  | 'number'
  | 'integer'
  | 'double'
  | 'float'
  | 'boolean'
  | 'array'
  | 'object'
  | 'null'
  | 'undefined'

export type AssertableJsonCallback = (json: AssertableJson) => void
export type AssertableJsonPredicate = (value: unknown) => boolean

/**
 * Order-insensitive deep equality for JSON-compatible values.
 */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b))
    return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object')
    return false

  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length)
      return false

    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i]))
        return false
    }

    return true
  }

  const objA = a as Record<string, unknown>
  const objB = b as Record<string, unknown>
  const keysA = Object.keys(objA)
  const keysB = Object.keys(objB)
  if (keysA.length !== keysB.length)
    return false

  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(objB, key))
      return false
    if (!deepEqual(objA[key], objB[key]))
      return false
  }

  return true
}

/**
 * Resolve a dot-separated path within `root`, reporting both presence and value.
 */
export function resolveJsonPath(root: unknown, path: string): { exists: boolean, value: unknown } {
  if (path === '')
    return { exists: true, value: root }

  if (root !== null && typeof root === 'object' && !Array.isArray(root)) {
    if (Object.prototype.hasOwnProperty.call(root, path)) {
      return { exists: true, value: (root as Record<string, unknown>)[path] }
    }
  }

  const segments = path.split('.')
  let current: unknown = root

  for (const segment of segments) {
    if (current === null || current === undefined || typeof current !== 'object')
      return { exists: false, value: undefined }

    if (Array.isArray(current)) {
      if (!/^\d+$/.test(segment))
        return { exists: false, value: undefined }

      const idx = Number(segment)
      if (idx < 0 || idx >= current.length)
        return { exists: false, value: undefined }

      current = current[idx]
      continue
    }

    const record = current as Record<string, unknown>
    if (!Object.prototype.hasOwnProperty.call(record, segment))
      return { exists: false, value: undefined }

    current = record[segment]
  }

  return { exists: true, value: current }
}

export function hasJsonPath(root: unknown, path: string): boolean {
  return resolveJsonPath(root, path).exists
}

export function getJsonPath(root: unknown, path: string): unknown {
  return resolveJsonPath(root, path).value
}

/**
 * Check whether `subset` recursively matches `actual` (partial objects match
 * when all keys in `subset` match; arrays require same length and element-wise
 * subset matching; primitives use deep equality).
 */
export function isJsonSubset(actual: unknown, subset: unknown): boolean {
  if (Object.is(actual, subset))
    return true
  if (subset === null || typeof subset !== 'object' || actual === null || typeof actual !== 'object')
    return false

  if (Array.isArray(subset)) {
    if (!Array.isArray(actual) || actual.length !== subset.length)
      return false

    for (let i = 0; i < subset.length; i++) {
      if (!isJsonSubset(actual[i], subset[i]))
        return false
    }

    return true
  }

  if (Array.isArray(actual))
    return false

  const actualObj = actual as Record<string, unknown>
  const subsetObj = subset as Record<string, unknown>

  for (const [key, expectedVal] of Object.entries(subsetObj)) {
    if (!Object.prototype.hasOwnProperty.call(actualObj, key))
      return false
    if (!isJsonSubset(actualObj[key], expectedVal))
      return false
  }

  return true
}

/**
 * Check whether `fragment` appears anywhere within `root` (at root, in any
 * nested object, or as an element of any array).
 */
export function containsJsonFragment(root: unknown, fragment: Record<string, unknown>): boolean {
  if (root === null || typeof root !== 'object')
    return false

  if (!Array.isArray(root) && isJsonSubset(root, fragment))
    return true

  if (Array.isArray(root)) {
    return root.some(item => containsJsonFragment(item, fragment))
  }

  return Object.values(root as Record<string, unknown>).some(val => containsJsonFragment(val, fragment))
}

export interface JsonStructureObject {
  [key: string]: JsonStructure
}

export type JsonStructure =
  | readonly (string | JsonStructureObject)[]
  | JsonStructureObject

/**
 * Validate a JSON value against a Laravel-style recursive structure descriptor
 * supporting arrays of key names, nested objects, and `'*'` wildcards for
 * homogeneous arrays.
 */
export function assertJsonMatchesStructure(
  actual: unknown,
  structure: JsonStructure,
  prefix = '',
): void {
  const describe = (key: string): string => (prefix ? `${prefix}.${key}` : key)

  if (Array.isArray(structure)) {
    if (actual === null || typeof actual !== 'object' || Array.isArray(actual)) {
      throw new Error(`Expected JSON object at "${prefix || '<root>'}" to match structure, got ${describeType(actual)}.`)
    }

    const obj = actual as Record<string, unknown>

    for (const item of structure) {
      if (typeof item === 'string') {
        if (!Object.prototype.hasOwnProperty.call(obj, item)) {
          throw new Error(`Expected JSON structure to contain key "${describe(item)}", but it was missing.`)
        }
      }
      else if (item && typeof item === 'object') {
        assertJsonMatchesStructure(obj, item, prefix)
      }
    }

    return
  }

  // Record<string, JsonStructure>
  for (const [key, subStructure] of Object.entries(structure)) {
    if (key === '*') {
      if (!Array.isArray(actual)) {
        throw new Error(`Expected JSON array at "${prefix || '<root>'}" for wildcard "*", got ${describeType(actual)}.`)
      }

      for (let i = 0; i < actual.length; i++) {
        assertJsonMatchesStructure(actual[i], subStructure, describe(String(i)))
      }
      continue
    }

    if (actual === null || typeof actual !== 'object' || Array.isArray(actual)) {
      throw new Error(`Expected JSON object at "${prefix || '<root>'}" containing "${key}", got ${describeType(actual)}.`)
    }

    const obj = actual as Record<string, unknown>
    if (!Object.prototype.hasOwnProperty.call(obj, key)) {
      throw new Error(`Expected JSON structure to contain key "${describe(key)}", but it was missing.`)
    }

    assertJsonMatchesStructure(obj[key], subStructure, describe(key))
  }
}

function describeType(value: unknown): string {
  if (value === null)
    return 'null'
  if (Array.isArray(value))
    return 'array'
  if (typeof value === 'number')
    return Number.isInteger(value) ? 'integer' : 'double'

  return typeof value
}

function matchesJsonType(value: unknown, expected: JsonValueType): boolean {
  switch (expected) {
    case 'string':
      return typeof value === 'string'
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value)
    case 'double':
    case 'float':
      return typeof value === 'number' && Number.isFinite(value)
    case 'boolean':
      return typeof value === 'boolean'
    case 'array':
      return Array.isArray(value)
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value)
    case 'null':
      return value === null
    case 'undefined':
      return value === undefined
  }
}

function countOf(value: unknown): number | null {
  if (Array.isArray(value))
    return value.length
  if (value !== null && typeof value === 'object')
    return Object.keys(value as Record<string, unknown>).length

  return null
}

/**
 * Laravel-parity fluent JSON assertion builder with strict interacted-key
 * verification (call `.etc()` to allow unasserted sibling properties).
 */
export class AssertableJson {
  private readonly data: unknown
  private readonly pathPrefix: string
  private readonly interactedKeys = new Set<string>()
  private allowExtra = false

  constructor(data: unknown, pathPrefix = '') {
    this.data = data
    this.pathPrefix = pathPrefix
  }

  static from(data: unknown): AssertableJson {
    return new AssertableJson(data)
  }

  static fromJsonString(raw: string): AssertableJson {
    return new AssertableJson(JSON.parse(raw))
  }

  private fullPath(path: string): string {
    if (!this.pathPrefix)
      return path

    return path ? `${this.pathPrefix}.${path}` : this.pathPrefix
  }

  private markInteracted(path: string): void {
    if (!path)
      return

    if (this.data !== null && typeof this.data === 'object' && !Array.isArray(this.data)) {
      if (Object.prototype.hasOwnProperty.call(this.data, path)) {
        this.interactedKeys.add(path)
        return
      }
    }

    const topKey = path.split('.')[0]!
    this.interactedKeys.add(topKey)
  }

  /** Underlying raw value at the current scope. */
  value(): unknown {
    return this.data
  }

  /** Assert that the property at `path` equals `expected` or satisfies `predicate`. */
  where(path: string, expectedOrPredicate: unknown | AssertableJsonPredicate): this {
    const resolved = resolveJsonPath(this.data, path)
    if (!resolved.exists) {
      throw new Error(`Property "${this.fullPath(path)}" does not exist.`)
    }

    this.markInteracted(path)

    if (typeof expectedOrPredicate === 'function') {
      const passed = (expectedOrPredicate as AssertableJsonPredicate)(resolved.value)
      if (!passed) {
        throw new Error(
          `Property "${this.fullPath(path)}" with value ${JSON.stringify(resolved.value)} did not satisfy predicate.`,
        )
      }

      return this
    }

    if (!deepEqual(resolved.value, expectedOrPredicate)) {
      throw new Error(
        `Property "${this.fullPath(path)}" does not match expected value. `
        + `Expected ${JSON.stringify(expectedOrPredicate)}, got ${JSON.stringify(resolved.value)}.`,
      )
    }

    return this
  }

  /** Assert that the property at `path` does NOT equal `unexpected`. */
  whereNot(path: string, unexpected: unknown): this {
    const resolved = resolveJsonPath(this.data, path)
    if (!resolved.exists) {
      throw new Error(`Property "${this.fullPath(path)}" does not exist.`)
    }

    this.markInteracted(path)

    if (deepEqual(resolved.value, unexpected)) {
      throw new Error(
        `Property "${this.fullPath(path)}" was expected not to equal ${JSON.stringify(unexpected)}, but it did.`,
      )
    }

    return this
  }

  /** Assert that the property at `path` has the expected JSON type(s). */
  whereType(path: string, expectedType: JsonValueType | readonly JsonValueType[]): this {
    const resolved = resolveJsonPath(this.data, path)
    if (!resolved.exists) {
      throw new Error(`Property "${this.fullPath(path)}" does not exist.`)
    }

    this.markInteracted(path)

    const allowed = Array.isArray(expectedType) ? expectedType : [expectedType]
    if (!allowed.some(t => matchesJsonType(resolved.value, t))) {
      throw new Error(
        `Property "${this.fullPath(path)}" is of type "${describeType(resolved.value)}", `
        + `expected ${allowed.map(t => `"${t}"`).join(' | ')}.`,
      )
    }

    return this
  }

  /** Assert multiple `where` path/value pairs at once. */
  whereAll(map: Record<string, unknown | AssertableJsonPredicate>): this {
    for (const [path, expected] of Object.entries(map)) {
      this.where(path, expected)
    }

    return this
  }

  /** Assert multiple `whereType` path/type pairs at once. */
  whereAllType(map: Record<string, JsonValueType | readonly JsonValueType[]>): this {
    for (const [path, type] of Object.entries(map)) {
      this.whereType(path, type)
    }

    return this
  }

  /** Assert that the array, string, or object at `path` contains `value`. */
  whereContains(path: string, value: unknown): this {
    const resolved = resolveJsonPath(this.data, path)
    if (!resolved.exists) {
      throw new Error(`Property "${this.fullPath(path)}" does not exist.`)
    }

    this.markInteracted(path)

    const target = resolved.value
    let found = false

    if (Array.isArray(target)) {
      found = target.some(item => deepEqual(item, value))
    }
    else if (typeof target === 'string') {
      found = target.includes(String(value))
    }
    else if (target !== null && typeof target === 'object') {
      found = Object.values(target as Record<string, unknown>).some(item => deepEqual(item, value))
    }
    else {
      throw new Error(
        `Property "${this.fullPath(path)}" must be an array, string, or object for whereContains(), got ${describeType(target)}.`,
      )
    }

    if (!found) {
      throw new Error(
        `Expected property "${this.fullPath(path)}" to contain ${JSON.stringify(value)}, got ${JSON.stringify(target)}.`,
      )
    }

    return this
  }

  /**
   * Assert presence, count, or nested structure:
   * - `has(count)` / `has(count, cb)` on current scope
   * - `has(path)`
   * - `has(path, count)`
   * - `has(path, cb)`
   * - `has(path, count, cb)` (asserts count and scopes `cb` to the first element)
   */
  has(count: number, callback?: AssertableJsonCallback): this
  has(path: string, countOrCallback?: number | AssertableJsonCallback, secondCallback?: AssertableJsonCallback): this
  has(
    pathOrCount: string | number,
    countOrCallback?: number | AssertableJsonCallback,
    secondCallback?: AssertableJsonCallback,
  ): this {
    if (typeof pathOrCount === 'number') {
      this.count(pathOrCount)

      if (typeof countOrCallback === 'function') {
        this.first(countOrCallback)
      }

      return this
    }

    const path = pathOrCount
    const resolved = resolveJsonPath(this.data, path)
    if (!resolved.exists) {
      throw new Error(`Property "${this.fullPath(path)}" does not exist.`)
    }

    this.markInteracted(path)

    if (typeof countOrCallback === 'number') {
      const actualCount = countOf(resolved.value)
      if (actualCount === null) {
        throw new Error(
          `Property "${this.fullPath(path)}" is not countable (got ${describeType(resolved.value)}).`,
        )
      }

      if (actualCount !== countOrCallback) {
        throw new Error(
          `Property "${this.fullPath(path)}" has count ${actualCount}, expected ${countOrCallback}.`,
        )
      }

      if (typeof secondCallback === 'function') {
        const scoped = new AssertableJson(resolved.value, this.fullPath(path))
        scoped.first(secondCallback)
      }

      return this
    }

    if (typeof countOrCallback === 'function') {
      const scoped = new AssertableJson(resolved.value, this.fullPath(path))
      countOrCallback(scoped)
      scoped.interacted()
    }

    return this
  }

  /** Assert that every key in `keys` exists. */
  hasAll(keys: readonly string[]): this {
    for (const key of keys) {
      this.has(key)
    }

    return this
  }

  /** Assert that at least one key in `keys` exists. */
  hasAny(keys: readonly string[]): this {
    let matched = false

    for (const key of keys) {
      if (hasJsonPath(this.data, key)) {
        matched = true
        this.markInteracted(key)
      }
    }

    if (!matched) {
      throw new Error(
        `Expected at least one of [${keys.map(k => `"${this.fullPath(k)}"`).join(', ')}] to exist, but none did.`,
      )
    }

    return this
  }

  /** Assert that `path` does NOT exist. */
  missing(path: string): this {
    if (hasJsonPath(this.data, path)) {
      throw new Error(`Property "${this.fullPath(path)}" was unexpectedly present.`)
    }

    return this
  }

  /** Assert that none of `keys` exist. */
  missingAll(keys: readonly string[]): this {
    for (const key of keys) {
      this.missing(key)
    }

    return this
  }

  /**
   * Assert the count of the current array/object (`count(expected)`) or of a
   * nested property (`count(path, expected)`).
   */
  count(expected: number): this
  count(path: string, expected: number): this
  count(pathOrExpected: string | number, expected?: number): this {
    if (typeof pathOrExpected === 'number') {
      const actual = countOf(this.data)
      if (actual === null) {
        throw new Error(
          `Value at "${this.pathPrefix || '<root>'}" is not countable (got ${describeType(this.data)}).`,
        )
      }

      if (actual !== pathOrExpected) {
        throw new Error(
          `Expected "${this.pathPrefix || '<root>'}" to have count ${pathOrExpected}, got ${actual}.`,
        )
      }

      return this
    }

    const targetPath = pathOrExpected
    const targetCount = expected!
    const resolved = resolveJsonPath(this.data, targetPath)
    if (!resolved.exists) {
      throw new Error(`Property "${this.fullPath(targetPath)}" does not exist.`)
    }

    this.markInteracted(targetPath)

    const actual = countOf(resolved.value)
    if (actual === null) {
      throw new Error(
        `Property "${this.fullPath(targetPath)}" is not countable (got ${describeType(resolved.value)}).`,
      )
    }

    if (actual !== targetCount) {
      throw new Error(
        `Expected "${this.fullPath(targetPath)}" to have count ${targetCount}, got ${actual}.`,
      )
    }

    return this
  }

  /** Scope assertions onto the first element of the current array or object. */
  first(callback: AssertableJsonCallback): this {
    if (Array.isArray(this.data)) {
      if (this.data.length === 0) {
        throw new Error(`Cannot call first() on empty array at "${this.pathPrefix || '<root>'}".`)
      }

      this.interactedKeys.add('0')
      const child = new AssertableJson(this.data[0], this.fullPath('0'))
      callback(child)
      child.interacted()
      this.etc()
      return this
    }

    if (this.data !== null && typeof this.data === 'object') {
      const keys = Object.keys(this.data as Record<string, unknown>)
      if (keys.length === 0) {
        throw new Error(`Cannot call first() on empty object at "${this.pathPrefix || '<root>'}".`)
      }

      const firstKey = keys[0]!
      this.interactedKeys.add(firstKey)
      const child = new AssertableJson((this.data as Record<string, unknown>)[firstKey], this.fullPath(firstKey))
      callback(child)
      child.interacted()
      this.etc()
      return this
    }

    throw new Error(`Cannot call first() on ${describeType(this.data)} at "${this.pathPrefix || '<root>'}".`)
  }

  /** Scope assertions onto every element of the current array or object. */
  each(callback: (json: AssertableJson, key: string) => void): this {
    if (Array.isArray(this.data)) {
      for (let i = 0; i < this.data.length; i++) {
        const key = String(i)
        this.interactedKeys.add(key)
        const child = new AssertableJson(this.data[i], this.fullPath(key))
        callback(child, key)
        child.interacted()
      }

      return this
    }

    if (this.data !== null && typeof this.data === 'object') {
      for (const [key, val] of Object.entries(this.data as Record<string, unknown>)) {
        this.interactedKeys.add(key)
        const child = new AssertableJson(val, this.fullPath(key))
        callback(child, key)
        child.interacted()
      }

      return this
    }

    throw new Error(`Cannot call each() on ${describeType(this.data)} at "${this.pathPrefix || '<root>'}".`)
  }

  /** Allow remaining un-interacted properties at the current level. */
  etc(): this {
    this.allowExtra = true
    return this
  }

  /**
   * Verify that every property at the current level was interacted with
   * (unless `.etc()` was called).
   */
  interacted(): this {
    if (this.allowExtra)
      return this

    if (Array.isArray(this.data)) {
      const remaining: string[] = []

      for (let i = 0; i < this.data.length; i++) {
        if (!this.interactedKeys.has(String(i)))
          remaining.push(String(i))
      }

      if (remaining.length > 0) {
        throw new Error(
          `Unexpected items were found on "${this.pathPrefix || 'root'}" level: [${remaining.join(', ')}]. `
          + 'Call .etc() to ignore unexpected items.',
        )
      }

      return this
    }

    if (this.data !== null && typeof this.data === 'object') {
      const remaining = Object.keys(this.data as Record<string, unknown>)
        .filter(key => !this.interactedKeys.has(key))

      if (remaining.length > 0) {
        throw new Error(
          `Unexpected properties were found on "${this.pathPrefix || 'root'}" level: [${remaining.join(', ')}]. `
          + 'Call .etc() to ignore unexpected properties.',
        )
      }
    }

    return this
  }
}

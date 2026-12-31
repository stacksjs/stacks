import type { FeatureDriver, FeatureLookupPair, FeatureLookupResult, FeatureValue } from '../types'
import { normalizeFeatureValue } from '../value'

export interface MemoryFeatureFlagDriverOptions {
  cloneValues?: boolean
}

export class MemoryFeatureFlagDriver implements FeatureDriver {
  private readonly values = new Map<string, Map<string, FeatureValue>>()
  private readonly cloneValues: boolean

  constructor(options: MemoryFeatureFlagDriverOptions = {}) {
    this.cloneValues = options.cloneValues ?? true
  }

  private clone(value: FeatureValue): FeatureValue {
    return this.cloneValues ? normalizeFeatureValue(value) : value
  }

  async get(name: string, scopeKey: string): Promise<FeatureValue | undefined> {
    const value = this.values.get(scopeKey)?.get(name)
    return value === undefined ? undefined : this.clone(value)
  }

  async getMany(pairs: readonly FeatureLookupPair[]): Promise<FeatureLookupResult[]> {
    return pairs.map(({ name, scope }) => {
      const value = this.values.get(scope)?.get(name)
      return {
        name,
        scope,
        value: value === undefined ? undefined : this.clone(value),
      }
    })
  }

  async set(name: string, scopeKey: string, value: FeatureValue): Promise<void> {
    let scoped = this.values.get(scopeKey)

    if (!scoped) {
      scoped = new Map()
      this.values.set(scopeKey, scoped)
    }

    scoped.set(name, this.clone(value))
  }

  async add(name: string, scopeKey: string, value: FeatureValue): Promise<FeatureValue> {
    const stored = this.values.get(scopeKey)?.get(name)
    if (stored !== undefined) return this.clone(stored)

    await this.set(name, scopeKey, value)
    return this.clone(value)
  }

  async deleteIfUnchanged(name: string, scopeKey: string, expected: FeatureValue): Promise<void> {
    const current = this.values.get(scopeKey)?.get(name)
    if (current !== undefined && JSON.stringify(current) === JSON.stringify(expected))
      await this.delete(name, scopeKey)
  }

  async delete(name: string, scopeKey: string): Promise<void> {
    const scoped = this.values.get(scopeKey)
    scoped?.delete(name)
    if (scoped?.size === 0) this.values.delete(scopeKey)
  }

  async deleteForAllScopes(names?: readonly string[]): Promise<void> {
    if (!names) {
      this.values.clear()
      return
    }

    const wanted = new Set(names)

    for (const [scopeKey, scoped] of this.values) {
      for (const name of wanted) scoped.delete(name)
      if (scoped.size === 0) this.values.delete(scopeKey)
    }
  }

  async clear(): Promise<void> {
    this.values.clear()
  }

  async scopes(name: string): Promise<Record<string, FeatureValue>> {
    const result: Record<string, FeatureValue> = {}

    for (const [scopeKey, scoped] of this.values) {
      const value = scoped.get(name)
      if (value === undefined) continue

      Object.defineProperty(result, scopeKey, {
        value: this.clone(value),
        enumerable: true,
        configurable: true,
        writable: true,
      })
    }

    return result
  }

  async stored(scopeKey: string): Promise<Record<string, FeatureValue>> {
    const result: Record<string, FeatureValue> = {}

    for (const [name, value] of this.values.get(scopeKey) ?? []) {
      Object.defineProperty(result, name, {
        value: this.clone(value),
        enumerable: true,
        configurable: true,
        writable: true,
      })
    }

    return result
  }
}

export function createMemoryFeatureFlagDriver(options?: MemoryFeatureFlagDriverOptions): MemoryFeatureFlagDriver {
  return new MemoryFeatureFlagDriver(options)
}

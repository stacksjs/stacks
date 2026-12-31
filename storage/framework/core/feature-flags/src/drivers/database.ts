import type {
  DatabaseFeatureFlagDriverOptions,
  FeatureDatabaseClient,
  FeatureDriver,
  FeatureLookupPair,
  FeatureLookupResult,
  FeatureValue,
} from '../types'
import { FeatureFlagStoreError } from '../errors'
import { normalizeFeatureValue } from '../value'
import { ensureFeatureFlagTable, featureFlagTableName } from '../schema'

interface FeatureFlagRow {
  name: string
  scope: string
  value: string
}

function serialize(value: FeatureValue): string {
  return JSON.stringify(normalizeFeatureValue(value))
}

function deserialize(row: Pick<FeatureFlagRow, 'name' | 'value'>): FeatureValue {
  try {
    return normalizeFeatureValue(JSON.parse(row.value))
  }
  catch (error) {
    throw new FeatureFlagStoreError(`Stored value for feature '${row.name}' is invalid JSON.`, { cause: error })
  }
}

function isUniqueViolation(error: unknown): boolean {
  const candidate = error as { code?: string, message?: string } | null
  const message = candidate?.message ?? ''
  return candidate?.code === '23505'
    || candidate?.code === 'ER_DUP_ENTRY'
    || /unique constraint|duplicate entry/i.test(message)
}

export class DatabaseFeatureFlagDriver implements FeatureDriver {
  readonly table: string
  private readonly ready: Promise<void>
  private readonly dialect: DatabaseFeatureFlagDriverOptions['dialect']

  constructor(
    private readonly database: FeatureDatabaseClient,
    options: DatabaseFeatureFlagDriverOptions = {},
  ) {
    this.table = featureFlagTableName(options.table)
    this.dialect = options.dialect
    this.ready = options.autoCreate
      ? ensureFeatureFlagTable(database, { table: this.table, dialect: options.dialect })
      : Promise.resolve()
  }

  private timestamp(): string {
    const iso = new Date().toISOString()
    return this.dialect === 'mysql' ? iso.slice(0, 19).replace('T', ' ') : iso
  }

  async get(name: string, scopeKey: string): Promise<FeatureValue | undefined> {
    await this.ready
    const row = await this.database
      .selectFrom(this.table)
      .where('name', '=', name)
      .where('scope', '=', scopeKey)
      .select(['name', 'value'])
      .executeTakeFirst() as FeatureFlagRow | undefined
    return row ? deserialize(row) : undefined
  }

  async getMany(pairs: readonly FeatureLookupPair[]): Promise<FeatureLookupResult[]> {
    if (pairs.length === 0) return []

    await this.ready

    const uniqueNames = [...new Set(pairs.map(pair => pair.name))]
    const uniqueScopes = [...new Set(pairs.map(pair => pair.scope))]

    const query = this.database.selectFrom(this.table)
    const rows = (typeof query.whereIn === 'function'
      ? await query
          .whereIn('name', uniqueNames)
          .whereIn!('scope', uniqueScopes)
          .select(['name', 'scope', 'value'])
          .execute()
      : await query
          .where('name', 'in', uniqueNames)
          .where('scope', 'in', uniqueScopes)
          .select(['name', 'scope', 'value'])
          .execute()) as FeatureFlagRow[]

    const lookup = new Map<string, FeatureValue>()

    for (const row of rows) {
      lookup.set(JSON.stringify([row.name, row.scope]), deserialize(row))
    }

    return pairs.map(({ name, scope }) => ({
      name,
      scope,
      value: lookup.get(JSON.stringify([name, scope])),
    }))
  }

  async set(name: string, scopeKey: string, value: FeatureValue): Promise<void> {
    await this.ready
    const serialized = serialize(value)
    const now = this.timestamp()
    const row = { name, scope: scopeKey, value: serialized, created_at: now, updated_at: now }
    // The native builder chooses the conflict syntax for its dialect. Expiry
    // cleanup can run immediately before or after this write without losing it.
    if (this.database.upsert) {
      await this.database.upsert(this.table, [row], ['name', 'scope'], ['value', 'updated_at'])
      return
    }

    // Older clients may expose only the basic query methods.
    const existing = await this.database
      .selectFrom(this.table)
      .where('name', '=', name)
      .where('scope', '=', scopeKey)
      .select(['name'])
      .executeTakeFirst()

    if (existing && await this.update(name, scopeKey, serialized, now))
      return

    try {
      await this.database
        .insertInto(this.table)
        .values(row)
        .execute()
    }
    catch (error) {
      // A concurrent insert won. Never acknowledge an update that missed.
      if (!isUniqueViolation(error) || !await this.update(name, scopeKey, serialized, now)) throw error
    }
  }

  async add(name: string, scopeKey: string, value: FeatureValue): Promise<FeatureValue> {
    const stored = await this.get(name, scopeKey)
    if (stored !== undefined) return stored

    const now = this.timestamp()

    try {
      await this.database
        .insertInto(this.table)
        .values({ name, scope: scopeKey, value: serialize(value), created_at: now, updated_at: now })
        .execute()
      return normalizeFeatureValue(value)
    }
    catch (error) {
      // Another process stored this scope's value first; that one stands.
      if (!isUniqueViolation(error)) throw error

      const winner = await this.get(name, scopeKey)
      if (winner === undefined) throw error

      return winner
    }
  }

  private async update(name: string, scopeKey: string, value: string, updatedAt: string): Promise<boolean> {
    const affected = await this.database
      .updateTable(this.table)
      .set({ value, updated_at: updatedAt })
      .where('name', '=', name)
      .where('scope', '=', scopeKey)
      .execute()
    return affected !== 0 && affected !== 0n
  }

  async deleteIfUnchanged(name: string, scopeKey: string, expected: FeatureValue): Promise<void> {
    await this.ready
    await this.database
      .deleteFrom(this.table)
      .where('name', '=', name)
      .where('scope', '=', scopeKey)
      .where('value', '=', serialize(expected))
      .execute()
  }

  async delete(name: string, scopeKey: string): Promise<void> {
    await this.ready
    await this.database
      .deleteFrom(this.table)
      .where('name', '=', name)
      .where('scope', '=', scopeKey)
      .execute()
  }

  async deleteForAllScopes(names?: readonly string[]): Promise<void> {
    await this.ready

    if (!names) {
      await this.clear()
      return
    }

    for (const name of new Set(names)) {
      await this.database
        .deleteFrom(this.table)
        .where('name', '=', name)
        .execute()
    }
  }

  async clear(): Promise<void> {
    await this.ready
    await this.database.deleteFrom(this.table).execute()
  }

  async scopes(name: string): Promise<Record<string, FeatureValue>> {
    await this.ready
    const rows = await this.database
      .selectFrom(this.table)
      .where('name', '=', name)
      .select(['name', 'scope', 'value'])
      .execute() as FeatureFlagRow[]
    const result: Record<string, FeatureValue> = {}

    for (const row of rows) {
      Object.defineProperty(result, row.scope, {
        value: deserialize(row),
        enumerable: true,
        configurable: true,
        writable: true,
      })
    }

    return result
  }

  async stored(scopeKey: string): Promise<Record<string, FeatureValue>> {
    await this.ready
    const rows = await this.database
      .selectFrom(this.table)
      .where('scope', '=', scopeKey)
      .select(['name', 'value'])
      .execute() as FeatureFlagRow[]
    const result: Record<string, FeatureValue> = {}

    for (const row of rows) {
      Object.defineProperty(result, row.name, {
        value: deserialize(row),
        enumerable: true,
        configurable: true,
        writable: true,
      })
    }

    return result
  }
}

export function createDatabaseFeatureFlagDriver(
  database: FeatureDatabaseClient,
  options?: DatabaseFeatureFlagDriverOptions,
): DatabaseFeatureFlagDriver {
  return new DatabaseFeatureFlagDriver(database, options)
}

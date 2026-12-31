import type { SettingsRecord, SettingsSqlDialect, SettingsSqlExecutor, SettingsStore } from './types'
import { SettingsError } from './types'

const SAFE_TABLE_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/

function recordKey(group: string, name: string, tenantId: string): string {
  return JSON.stringify([tenantId, group, name])
}

/**
 * In-memory settings store for fast unit tests and ephemeral processes.
 */
export class MemorySettingsStore implements SettingsStore {
  private readonly records: Map<string, SettingsRecord> = new Map()

  async ensureSchema(): Promise<void> {
    // No schema required in memory.
  }

  async getGroup(group: string, tenantId: string): Promise<SettingsRecord[]> {
    const result: SettingsRecord[] = []

    for (const record of this.records.values()) {
      if (record.group === group && record.tenantId === tenantId) {
        result.push({ ...record })
      }
    }

    return result
  }

  async get(group: string, name: string, tenantId: string): Promise<SettingsRecord | null> {
    const found = this.records.get(recordKey(group, name, tenantId))
    return found ? { ...found } : null
  }

  async setMany(records: readonly SettingsRecord[]): Promise<void> {
    for (const record of records) {
      this.records.set(recordKey(record.group, record.name, record.tenantId), { ...record })
    }
  }

  async delete(group: string, name: string, tenantId: string): Promise<void> {
    this.records.delete(recordKey(group, name, tenantId))
  }

  async deleteGroup(group: string, tenantId: string): Promise<void> {
    for (const [k, record] of this.records.entries()) {
      if (record.group === group && record.tenantId === tenantId) {
        this.records.delete(k)
      }
    }
  }

  clear(): void {
    this.records.clear()
  }

  /** Inspect raw stored records (useful in tests to verify ciphertext at rest). */
  dump(): SettingsRecord[] {
    return [...this.records.values()].map(r => ({ ...r }))
  }
}

/** Structural slice of `bun:sqlite`'s `Database` so SQLite works with zero adapter boilerplate. */
export interface SqliteDatabaseLike {
  query: (sql: string) => {
    all: (...params: never[]) => unknown[]
    run: (...params: never[]) => unknown
  }
  exec?: (sql: string) => unknown
  run?: (sql: string, ...params: never[]) => unknown
}

export interface DatabaseSettingsStoreOptions {
  /** Generic SQL executor (works with Postgres, MySQL, SQLite, or `@stacksjs/database` drivers). */
  executor?: SettingsSqlExecutor
  /** Shorthand: pass a `bun:sqlite` `Database` instance directly. */
  database?: SqliteDatabaseLike
  /** SQL dialect (`'sqlite' | 'postgres' | 'mysql'`). Defaults to `executor.dialect` or `'sqlite'`. */
  dialect?: SettingsSqlDialect
  /** Table name. Defaults to `'app_settings'`. */
  tableName?: string
}

function wrapSqliteDatabase(db: SqliteDatabaseLike): SettingsSqlExecutor {
  return {
    dialect: 'sqlite',
    query<Row = Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Row[] {
      return db.query(sql).all(...(params as never[])) as Row[]
    },
    execute(sql: string, params: readonly unknown[] = []): unknown {
      if (params.length === 0 && typeof db.exec === 'function') {
        return db.exec(sql)
      }

      return db.query(sql).run(...(params as never[]))
    },
  }
}

function bindPlaceholders(sql: string, dialect: SettingsSqlDialect): string {
  if (dialect !== 'postgres') return sql

  let index = 0
  return sql.replace(/\?/g, () => `$${++index}`)
}

function normalizeRow(row: Record<string, unknown>): SettingsRecord {
  return {
    group: String(row.setting_group ?? row.group ?? ''),
    name: String(row.name ?? ''),
    tenantId: String(row.tenant_id ?? row.tenantId ?? ''),
    payload: String(row.payload ?? ''),
    encrypted: Boolean(row.encrypted === true || row.encrypted === 1 || row.encrypted === '1' || row.encrypted === 'true'),
    updatedAt: String(row.updated_at ?? row.updatedAt ?? ''),
  }
}

/**
 * Cross-dialect SQL settings store targeting `app_settings` (SQLite, PostgreSQL, MySQL).
 */
export class DatabaseSettingsStore implements SettingsStore {
  readonly dialect: SettingsSqlDialect
  readonly tableName: string
  private readonly executor: SettingsSqlExecutor
  private schemaReady = false

  constructor(options: DatabaseSettingsStoreOptions) {
    const tableName = options.tableName ?? 'app_settings'
    if (!SAFE_TABLE_NAME.test(tableName)) {
      throw new SettingsError(`Invalid settings table name: "${tableName}"`)
    }

    this.tableName = tableName

    if (options.executor) {
      this.executor = options.executor
      this.dialect = options.dialect ?? options.executor.dialect
    }
    else if (options.database) {
      this.executor = wrapSqliteDatabase(options.database)
      this.dialect = options.dialect ?? 'sqlite'
    }
    else {
      throw new SettingsError('DatabaseSettingsStore requires either an `executor` or a `database` instance.')
    }
  }

  /** Generate the CREATE TABLE DDL for the requested SQL dialect. */
  static schemaSql(dialect: SettingsSqlDialect, tableName = 'app_settings'): string {
    if (!SAFE_TABLE_NAME.test(tableName)) {
      throw new SettingsError(`Invalid settings table name: "${tableName}"`)
    }

    switch (dialect) {
      case 'postgres':
        return [
          `CREATE TABLE IF NOT EXISTS ${tableName} (`,
          '  setting_group VARCHAR(191) NOT NULL,',
          '  name VARCHAR(191) NOT NULL,',
          '  tenant_id VARCHAR(191) NOT NULL DEFAULT \'\',',
          '  payload TEXT NOT NULL,',
          '  encrypted BOOLEAN NOT NULL DEFAULT FALSE,',
          '  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,',
          '  PRIMARY KEY (setting_group, name, tenant_id)',
          ')',
        ].join('\n')
      case 'mysql':
        return [
          `CREATE TABLE IF NOT EXISTS ${tableName} (`,
          '  setting_group VARCHAR(191) NOT NULL,',
          '  name VARCHAR(191) NOT NULL,',
          '  tenant_id VARCHAR(191) NOT NULL DEFAULT \'\',',
          '  payload LONGTEXT NOT NULL,',
          '  encrypted TINYINT(1) NOT NULL DEFAULT 0,',
          '  updated_at VARCHAR(64) NOT NULL,',
          '  PRIMARY KEY (setting_group, name, tenant_id)',
          ')',
        ].join('\n')
      case 'sqlite':
      default:
        return [
          `CREATE TABLE IF NOT EXISTS ${tableName} (`,
          '  setting_group TEXT NOT NULL,',
          '  name TEXT NOT NULL,',
          '  tenant_id TEXT NOT NULL DEFAULT \'\',',
          '  payload TEXT NOT NULL,',
          '  encrypted INTEGER NOT NULL DEFAULT 0,',
          '  updated_at TEXT NOT NULL,',
          '  PRIMARY KEY (setting_group, name, tenant_id)',
          ')',
        ].join('\n')
    }
  }

  async ensureSchema(): Promise<void> {
    if (this.schemaReady) return

    await this.executor.execute(DatabaseSettingsStore.schemaSql(this.dialect, this.tableName), [])
    this.schemaReady = true
  }

  async getGroup(group: string, tenantId: string): Promise<SettingsRecord[]> {
    await this.ensureSchema()
    const sql = bindPlaceholders(
      `SELECT setting_group, name, tenant_id, payload, encrypted, updated_at FROM ${this.tableName} WHERE setting_group = ? AND tenant_id = ?`,
      this.dialect,
    )
    const rows = await this.executor.query<Record<string, unknown>>(sql, [group, tenantId])
    return rows.map(normalizeRow)
  }

  async get(group: string, name: string, tenantId: string): Promise<SettingsRecord | null> {
    await this.ensureSchema()
    const sql = bindPlaceholders(
      `SELECT setting_group, name, tenant_id, payload, encrypted, updated_at FROM ${this.tableName} WHERE setting_group = ? AND name = ? AND tenant_id = ?`,
      this.dialect,
    )
    const rows = await this.executor.query<Record<string, unknown>>(sql, [group, name, tenantId])
    return rows[0] ? normalizeRow(rows[0]) : null
  }

  async setMany(records: readonly SettingsRecord[]): Promise<void> {
    if (records.length === 0) return

    await this.ensureSchema()

    // A single statement keeps the batch atomic even on pooled executors.
    // Postgres rejects duplicate targets, so keep the last write for each key.
    const unique = new Map<string, SettingsRecord>()

    for (const record of records) {
      unique.set(recordKey(record.group, record.name, record.tenantId), record)
    }

    const params: unknown[] = []

    for (const record of unique.values()) {
      const encrypted = this.dialect === 'postgres' ? record.encrypted : Number(record.encrypted)
      params.push(record.group, record.name, record.tenantId, record.payload, encrypted, record.updatedAt)
    }

    const rows = Array.from(unique.values(), () => '(?, ?, ?, ?, ?, ?)').join(', ')
    const conflict = this.dialect === 'mysql'
      ? 'ON DUPLICATE KEY UPDATE payload = VALUES(payload), encrypted = VALUES(encrypted), updated_at = VALUES(updated_at)'
      : 'ON CONFLICT (setting_group, name, tenant_id) DO UPDATE SET payload = excluded.payload, encrypted = excluded.encrypted, updated_at = excluded.updated_at'
    const sql = `INSERT INTO ${this.tableName} (setting_group, name, tenant_id, payload, encrypted, updated_at) VALUES ${rows} ${conflict}`
    await this.executor.execute(bindPlaceholders(sql, this.dialect), params)
  }

  async delete(group: string, name: string, tenantId: string): Promise<void> {
    await this.ensureSchema()
    const sql = bindPlaceholders(
      `DELETE FROM ${this.tableName} WHERE setting_group = ? AND name = ? AND tenant_id = ?`,
      this.dialect,
    )
    await this.executor.execute(sql, [group, name, tenantId])
  }

  async deleteGroup(group: string, tenantId: string): Promise<void> {
    await this.ensureSchema()
    const sql = bindPlaceholders(
      `DELETE FROM ${this.tableName} WHERE setting_group = ? AND tenant_id = ?`,
      this.dialect,
    )
    await this.executor.execute(sql, [group, tenantId])
  }
}

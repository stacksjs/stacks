import { describe, expect, it } from 'bun:test'
import {
  createSqlClientAdapter,
  escapeMysqlStringLiteral,
  inspectDatabaseTable,
} from '../src/database-inspect'

describe('database-inspect SQL bind parameters and injection defense', () => {
  it('createSqlClientAdapter forwards bind parameters to Bun.SQL unsafe()', async () => {
    const calls: Array<{ sql: string, params?: unknown[] }> = []
    let closed = false

    const adapter = createSqlClientAdapter({
      async unsafe(sql: string, params?: unknown[]) {
        calls.push({ sql, params })
        return [{ ok: 1 }]
      },
      async close() {
        closed = true
      },
    })

    const withParams = await adapter.query('SELECT * FROM t WHERE name = ?', ['users'])
    expect(withParams).toEqual([{ ok: 1 }])
    expect(calls[0]).toEqual({ sql: 'SELECT * FROM t WHERE name = ?', params: ['users'] })

    const withoutParams = await adapter.query('SELECT 1')
    expect(withoutParams).toEqual([{ ok: 1 }])
    expect(calls[1]).toEqual({ sql: 'SELECT 1', params: undefined })

    const emptyParams = await adapter.query('SELECT 2', [])
    expect(emptyParams).toEqual([{ ok: 1 }])
    expect(calls[2]).toEqual({ sql: 'SELECT 2', params: undefined })

    await adapter.close()
    expect(closed).toBe(true)
  })

  it('createSqlClientAdapter binds adversarial strings safely against real Bun.SQL', async () => {
    const bunWithSql = Bun as unknown as { SQL?: new (url: string) => any }
    if (typeof bunWithSql.SQL !== 'function')
      return

    const sql = new bunWithSql.SQL(':memory:')
    const adapter = createSqlClientAdapter(sql)
    try {
      const crafted = "x\\' OR 1=1 -- "
      const rows = await adapter.query('SELECT ? AS val', [crafted])
      expect(rows).toEqual([{ val: crafted }])
    }
    finally {
      await adapter.close()
    }
  })

  it('MySQL inspectDatabaseTable binds tableName with ? instead of string interpolation', async () => {
    const calls: Array<{ sql: string, params?: unknown[] }> = []
    const crafted = "x\\' OR 1=1 -- "

    await expect(
      inspectDatabaseTable(crafted, {
        connection: 'mysql',
        databaseConfig: {
          default: 'mysql',
          connections: {
            mysql: { driver: 'mysql', database: 'app_db', host: '127.0.0.1', port: 3306 },
          },
        },
        env: {},
        openClient: async () => ({
          async query(sql: string, params?: unknown[]) {
            calls.push({ sql, params })
            return []
          },
          async close() {},
        }),
      }),
    ).rejects.toThrow('does not exist')

    // Only the existence/columns query runs, with a bound parameter and zero string interpolation.
    expect(calls).toHaveLength(1)
    expect(calls[0]?.sql).toContain('TABLE_NAME = ?')
    expect(calls[0]?.sql).not.toContain('OR 1=1')
    expect(calls[0]?.sql).not.toContain(crafted)
    expect(calls[0]?.params).toEqual([crafted])
  })

  it('MySQL inspectDatabaseTable binds tableName for both COLUMNS and KEY_COLUMN_USAGE queries', async () => {
    const calls: Array<{ sql: string, params?: unknown[] }> = []
    const info = await inspectDatabaseTable('users', {
      connection: 'mysql',
      databaseConfig: {
        default: 'mysql',
        connections: {
          mysql: { driver: 'mysql', database: 'app_db', host: '127.0.0.1', port: 3306 },
        },
      },
      env: {},
      openClient: async () => ({
        async query(sql: string, params?: unknown[]) {
          calls.push({ sql, params })
          if (sql.includes('information_schema.COLUMNS')) {
            return [{
              COLUMN_NAME: 'id',
              COLUMN_TYPE: 'bigint',
              IS_NULLABLE: 'NO',
              COLUMN_DEFAULT: null,
              COLUMN_KEY: 'PRI',
            }]
          }
          if (sql.includes('SHOW INDEX')) {
            return [{ Key_name: 'PRIMARY', Column_name: 'id', Non_unique: 0 }]
          }
          if (sql.includes('KEY_COLUMN_USAGE')) {
            return [{
              COLUMN_NAME: 'team_id',
              REFERENCED_TABLE_NAME: 'teams',
              REFERENCED_COLUMN_NAME: 'id',
              UPDATE_RULE: 'CASCADE',
              DELETE_RULE: 'SET NULL',
            }]
          }
          return [{ count: 42 }]
        },
        async close() {},
      }),
    })

    expect(info.driver).toBe('mysql')
    expect(info.rowCount).toBe(42)
    expect(info.columns).toHaveLength(1)
    expect(info.foreignKeys).toHaveLength(1)

    const colCall = calls.find(c => c.sql.includes('information_schema.COLUMNS'))
    expect(colCall?.sql).toContain('TABLE_NAME = ?')
    expect(colCall?.params).toEqual(['users'])

    const fkCall = calls.find(c => c.sql.includes('KEY_COLUMN_USAGE'))
    expect(fkCall?.sql).toContain('kcu.TABLE_NAME = ?')
    expect(fkCall?.params).toEqual(['users'])
  })

  it('PostgreSQL inspectDatabaseTable binds tableName with $1 instead of string interpolation', async () => {
    const calls: Array<{ sql: string, params?: unknown[] }> = []
    const crafted = "x\\' OR 1=1 -- "

    await expect(
      inspectDatabaseTable(crafted, {
        connection: 'postgres',
        databaseConfig: {
          default: 'postgres',
          connections: {
            postgres: { driver: 'postgres', database: 'app_db', host: '127.0.0.1', port: 5432 },
          },
        },
        env: {},
        openClient: async () => ({
          async query(sql: string, params?: unknown[]) {
            calls.push({ sql, params })
            return []
          },
          async close() {},
        }),
      }),
    ).rejects.toThrow('does not exist')

    expect(calls).toHaveLength(1)
    expect(calls[0]?.sql).toContain('table_name = $1')
    expect(calls[0]?.sql).not.toContain('OR 1=1')
    expect(calls[0]?.params).toEqual([crafted])
  })

  it('PostgreSQL inspectDatabaseTable binds tableName across all metadata queries', async () => {
    const calls: Array<{ sql: string, params?: unknown[] }> = []
    const info = await inspectDatabaseTable('orders', {
      connection: 'postgres',
      databaseConfig: {
        default: 'postgres',
        connections: {
          postgres: { driver: 'postgres', database: 'app_db', host: '127.0.0.1', port: 5432 },
        },
      },
      env: {},
      openClient: async () => ({
        async query(sql: string, params?: unknown[]) {
          calls.push({ sql, params })
          if (sql.includes('information_schema.columns')) {
            return [{
              column_name: 'id',
              data_type: 'bigint',
              is_nullable: 'NO',
              column_default: null,
            }]
          }
          if (sql.includes("constraint_type = 'PRIMARY KEY'"))
            return [{ column_name: 'id' }]
          if (sql.includes('pg_indexes'))
            return [{ indexname: 'orders_pkey', indexdef: 'CREATE UNIQUE INDEX orders_pkey ON public.orders USING btree (id)' }]
          if (sql.includes("constraint_type = 'FOREIGN KEY'"))
            return []
          return [{ count: 7 }]
        },
        async close() {},
      }),
    })

    expect(info.driver).toBe('postgres')
    expect(info.rowCount).toBe(7)
    expect(info.columns[0]?.primaryKey).toBe(true)

    const parameterizedCalls = calls.filter(c => !c.sql.startsWith('SELECT COUNT(*)'))
    expect(parameterizedCalls).toHaveLength(4)
    for (const call of parameterizedCalls) {
      expect(call.sql).toContain('$1')
      expect(call.sql).not.toContain("'orders'")
      expect(call.params).toEqual(['orders'])
    }
  })

  it('escapeMysqlStringLiteral escapes backslashes, single quotes, and NUL bytes', () => {
    expect(escapeMysqlStringLiteral("x\\' OR 1=1 -- ")).toBe("x\\\\'' OR 1=1 -- ")
    expect(escapeMysqlStringLiteral('a\\b\0c\'d')).toBe("a\\\\b\\0c''d")
  })
})

import { describe, expect, it } from 'bun:test'
import { applySqliteSafetyPragmas, sqliteSafetyPragmas } from '../src/sqlite-pragmas'

describe('sqliteSafetyPragmas()', () => {
  it('includes foreign_keys, WAL, busy_timeout, synchronous, and secure_delete by default', async () => {
    const statements = sqliteSafetyPragmas()
    expect(statements).toEqual([
      'PRAGMA foreign_keys = ON',
      'PRAGMA journal_mode = WAL',
      'PRAGMA busy_timeout = 5000',
      'PRAGMA synchronous = NORMAL',
      'PRAGMA secure_delete = ON',
    ])

    const executed: string[] = []
    await applySqliteSafetyPragmas({
      unsafe: (sql: string) => ({
        execute: async () => {
          executed.push(sql)
        },
      }),
    }, { synchronous: 'FULL', busyTimeoutMs: 7500 })

    expect(executed).toContain('PRAGMA synchronous = FULL')
    expect(executed).toContain('PRAGMA busy_timeout = 7500')
    expect(executed).toContain('PRAGMA secure_delete = ON')
  })
})

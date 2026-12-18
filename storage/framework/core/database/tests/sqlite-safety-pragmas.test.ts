import { describe, expect, it } from 'bun:test'
import { applySqliteSafetyPragmas, buildSqliteSafetyPragmas } from '../src/sqlite-pragmas'

describe('buildSqliteSafetyPragmas()', () => {
  it('includes foreign_keys, busy_timeout, WAL, synchronous, and optional secure_delete', async () => {
    const statements = buildSqliteSafetyPragmas({ secureDelete: true })
    expect(statements).toEqual([
      'PRAGMA foreign_keys = ON;',
      'PRAGMA busy_timeout = 5000;',
      'PRAGMA journal_mode = WAL;',
      'PRAGMA synchronous = NORMAL;',
      'PRAGMA secure_delete = ON;',
    ])

    const executed: string[] = []
    await applySqliteSafetyPragmas({
      unsafe: async (sql: string) => {
        executed.push(sql)
      },
    }, { synchronous: 'FULL', busyTimeoutMs: 7500, secureDelete: true })

    expect(executed).toContain('PRAGMA synchronous = FULL;')
    expect(executed).toContain('PRAGMA busy_timeout = 7500;')
    expect(executed).toContain('PRAGMA secure_delete = ON;')
  })
})

import { Database } from 'bun:sqlite'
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

describe('per-connection SQLite configuration', () => {
  const original = { synchronous: 'FULL', busyTimeoutMs: 1000 } as const
  const changed = { synchronous: 'OFF', busyTimeoutMs: 4000 } as const

  it('restores the original settings on a reused handle', async () => {
    using db = new Database(':memory:')
    for (const options of [original, changed, original])
      await applySqliteSafetyPragmas(db, options)
    expect(db.query('PRAGMA synchronous').get()).toEqual({ synchronous: 2 })
    expect(db.query('PRAGMA busy_timeout').get()).toEqual({ timeout: 1000 })
  })

  it('serializes overlapping requests and retries after a partially applied change', async () => {
    using db = new Database(':memory:')
    let fail = false
    const handle = {
      async run(sql: string) {
        await Promise.resolve()
        if (fail && sql.includes('synchronous')) {
          fail = false
          throw new Error('interrupted')
        }
        db.run(sql)
      },
    }
    await Promise.all([original, changed, original].map(options => applySqliteSafetyPragmas(handle, options)))
    expect(db.query('PRAGMA synchronous').get()).toEqual({ synchronous: 2 })
    expect(db.query('PRAGMA busy_timeout').get()).toEqual({ timeout: 1000 })

    fail = true
    const interrupted = applySqliteSafetyPragmas(handle, changed)
    const recovery = applySqliteSafetyPragmas(handle, original)
    await expect(interrupted).rejects.toThrow('interrupted')
    await recovery
    expect(db.query('PRAGMA busy_timeout').get()).toEqual({ timeout: 1000 })
  })
})

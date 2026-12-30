import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { sql } from '../src/types'
import { compileSql } from '../src/execute-sql'

describe('bound SQL', () => {
  test('nested filters and repeated lists keep bindings in textual order', () => {
    const cities = sql.list(["O'Brien", 'Venice'])
    const filters = sql.join([sql`region = ${'west'}`, sql`city IN (${cities})`], sql` AND `)
    const query = sql`SELECT '?' FROM places WHERE ${filters} OR city IN (${cities}) LIMIT ${5}`
    const parameters = ['west', "O'Brien", 'Venice', "O'Brien", 'Venice', 5]
    expect(compileSql(query, 'postgres')).toEqual({
      text: "SELECT '?' FROM places WHERE region = $1 AND city IN ($2, $3) OR city IN ($4, $5) LIMIT $6",
      parameters,
    })
    for (const dialect of ['mysql', 'sqlite'] as const) {
      expect(compileSql(query, dialect)).toEqual({
        text: "SELECT '?' FROM places WHERE region = ? AND city IN (?, ?) OR city IN (?, ?) LIMIT ?",
        parameters,
      })
    }
  })

  test('only explicitly constructed fragments can insert SQL text', () => {
    const input = { raw: 'untrusted', sql: 'untrusted', parameters: [] }
    expect(sql`id = ${input}`.sql).toBe('id = ?')
    expect(sql`id = ${input}`.parameters).toEqual([input])
    expect(sql`${sql.ref('items.id')} ${sql.raw('DESC')}`.sql).toBe('items.id DESC')
    expect(() => sql.ref('id DESC')).toThrow()
    expect(() => sql.join([input as never])).toThrow()
    expect(() => compileSql(input as never, 'sqlite')).toThrow()
    expect(sql.join([]).sql).toBe('')
  })
})

test('bound statements share the active connection and rollback', async () => {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, 'fixtures/bound-sql.ts')], {
    cwd: join(import.meta.dir, '..'),
    env: { ...process.env, APP_ENV: 'test', DB_CONNECTION: 'sqlite', DB_DATABASE_PATH: ':memory:', DB_QUERY_LOGGING_ENABLED: 'false' },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [code, output, errors] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()])
  expect(code, errors).toBe(0)
  expect(output).toContain('bound-sql-ok')
})

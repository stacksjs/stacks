import { Database } from 'bun:sqlite'
import { describe, expect, it } from 'bun:test'
import { dashboardQueryColumns, mapDashboardQueryLog, parseQueryLogList, queryLogId, queryType } from './query-dashboard'
import { parseQueryListQuery, queryLogFilter } from './query-list'

describe('query dashboard projection', () => {
  it('classifies supported query types', () => {
    expect(queryType(' select * from users')).toBe('SELECT')
    expect(queryType('UPDATE users SET name = ?')).toBe('UPDATE')
    expect(queryType('PRAGMA table_info(users)')).toBe('OTHER')
  })

  it('parses persisted JSON lists and reports malformed values', () => {
    expect(parseQueryLogList('["SELECT","table:users"]')).toEqual(['SELECT', 'table:users'])
    expect(() => parseQueryLogList('invalid')).toThrow('Could not parse query log list')
    expect(() => parseQueryLogList('{"tag":"SELECT"}')).toThrow('must be a JSON array of strings')
  })

  it('excludes bindings, traces, and file paths from the dashboard shape', () => {
    const result = mapDashboardQueryLog({
      id: 4,
      query: 'SELECT * FROM users WHERE id = ?',
      normalized_query: 'SELECT * FROM users WHERE id = ?',
      duration: 8.4,
      connection: 'sqlite',
      status: 'slow',
      error: null,
      executed_at: '2026-07-29T14:00:00.000Z',
      tags: '["SELECT","table:users"]',
      affected_tables: '["users"]',
    })

    expect(result.type).toBe('SELECT')
    expect(result.tags).toEqual(['SELECT', 'table:users'])
    expect(result.affectedTables).toEqual(['users'])
    expect(result).not.toHaveProperty('bindings')
    expect(result).not.toHaveProperty('trace')
    expect(result).not.toHaveProperty('file')
    expect(dashboardQueryColumns).not.toContain('bindings')
    expect(dashboardQueryColumns).not.toContain('trace')
    expect(dashboardQueryColumns).not.toContain('file')
  })

  it('reports invalid persisted metrics and statuses', () => {
    const base = {
      id: 7,
      query: 'SELECT 1',
      duration: 1,
      status: 'completed',
      executed_at: '2026-07-29T14:00:00.000Z',
    }

    expect(() => mapDashboardQueryLog({ ...base, duration: 'not-a-number' as unknown as number }))
      .toThrow('query log 7 duration must be a finite number')
    expect(() => mapDashboardQueryLog({ ...base, status: 'pending' }))
      .toThrow('query log 7 status must be completed, failed, or slow')
  })
})

it('filters the same unknown connections the dashboard lists and excludes future queries', () => {
  const db = new Database(':memory:')
  try {
    db.run('CREATE TABLE query_logs (connection TEXT, executed_at TEXT)')
    for (const connection of [null, '', 'unknown', 'primary'])
      db.run('INSERT INTO query_logs VALUES (?, ?)', [connection, '2026-01-02T00:00:00.000'])
    db.run("INSERT INTO query_logs VALUES ('future', '2026-01-03T00:00:00.000')")
    const { range, all } = queryLogFilter({
      connection: 'unknown', page: 1, perPage: 10, status: 'all', type: 'all', range: 'hour',
    }, Date.parse('2026-01-02T00:30:00Z'), 'sqlite')
    const count = (filter: typeof range) => db.query(`SELECT * FROM query_logs ${filter.sql}`).all(...filter.values).length
    expect(count(range)).toBe(4)
    expect(count(all)).toBe(3)
  }
  finally {
    db.close()
  }
})

it('rejects unsafe page numbers and non-decimal query pagination', () => {
  for (const input of [{ page: '9007199254740993' }, { page: '1e2' }, { per_page: '0x19' }]) {
    const params: Record<string, unknown> = input
    expect(parseQueryListQuery(key => params[key])).toHaveProperty('error')
  }
})

it('does not select another query by rounding or coercing an invalid route id', () => {
  expect(queryLogId('42')).toBe(42)
  expect(queryLogId('0x2a')).toBeNull()
  expect(queryLogId('9007199254740993')).toBeNull()
  expect(queryLogId('1e4')).toBeNull()
})

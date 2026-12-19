import { describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import type { ModelQuery } from '../src/model-queries'
import { instrumentSqliteDatabase, modelQueryChannel, noteModelDatabase, observeModelQueries } from '../src/model-queries'

function database(): Database {
  const db = new Database(':memory:')
  db.run('create table cars (id integer primary key, name text)')
  db.run('insert into cars (name) values (?), (?)', ['Corolla', 'Civic'])
  return db
}

describe('model statement observation', () => {
  it('leaves a handle untouched until somebody observes', () => {
    const db = database()
    const { query, run } = db
    noteModelDatabase(db)
    expect(db.query).toBe(query)
    expect(db.run).toBe(run)
    expect(modelQueryChannel.hasSubscribers).toBe(false)
  })

  it('wraps a handle that was noted before the observer attached', () => {
    const db = database()
    noteModelDatabase(db)
    const seen: ModelQuery[] = []
    const stop = observeModelQueries(query => seen.push(query))
    try {
      expect(db.query('select * from cars where id > ?').all(0)).toHaveLength(2)
    }
    finally {
      stop()
    }
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ sql: 'select * from cars where id > ?', params: [0], rowCount: 2 })
    expect(seen[0]!.durationMs).toBeGreaterThanOrEqual(0)
  })

  it('wraps a handle noted while an observer is attached', () => {
    const seen: ModelQuery[] = []
    const stop = observeModelQueries(query => seen.push(query))
    try {
      const db = database()
      noteModelDatabase(db)
      expect(db.query('select name from cars where id = ?').get(1)).toEqual({ name: 'Corolla' })
      expect(db.query('select name from cars where id = ?').get(99)).toBeNull()
      db.run('update cars set name = ? where id = ?', ['Camry', 1])
      expect(db.query('select name from cars order by id').values()).toEqual([['Camry'], ['Civic']])
    }
    finally {
      stop()
    }
    expect(seen.map(query => [query.sql, query.params, query.rowCount])).toEqual([
      ['select name from cars where id = ?', [1], 1],
      ['select name from cars where id = ?', [99], 0],
      ['update cars set name = ? where id = ?', ['Camry', 1], 1],
      ['select name from cars order by id', [], 2],
    ])
  })

  it('reports a failing statement and rethrows the same error', () => {
    const db = database()
    instrumentSqliteDatabase(db)
    const seen: ModelQuery[] = []
    const stop = observeModelQueries(query => seen.push(query))
    let thrown: unknown
    try {
      db.run('insert into missing (x) values (?)', [1])
    }
    catch (error) {
      thrown = error
    }
    finally {
      stop()
    }
    expect(thrown).toBeInstanceOf(Error)
    expect(seen).toHaveLength(1)
    expect(seen[0]!.error).toBe(thrown)
    expect(seen[0]!.sql).toBe('insert into missing (x) values (?)')
  })

  it('goes quiet again when the observer leaves, and keeps working', () => {
    const db = database()
    instrumentSqliteDatabase(db)
    const seen: ModelQuery[] = []
    const stop = observeModelQueries(query => seen.push(query))
    db.query('select 1 as one').get()
    stop()
    stop()
    expect(modelQueryChannel.hasSubscribers).toBe(false)
    expect(db.query('select 2 as two').get()).toEqual({ two: 2 })
    db.run('delete from cars')
    expect(seen).toHaveLength(1)
  })

  it('does not let a throwing observer change the result', () => {
    const db = database()
    instrumentSqliteDatabase(db)
    const stop = observeModelQueries(() => { throw new Error('observer bug') })
    try {
      expect(db.query('select count(*) as n from cars').get()).toEqual({ n: 2 })
    }
    finally {
      stop()
    }
  })

  it('keeps the rest of a statement working through the wrapper', () => {
    const db = database()
    instrumentSqliteDatabase(db)
    const stop = observeModelQueries(() => {})
    try {
      const statement = db.query('select id, name from cars')
      expect(statement.columnNames).toEqual(['id', 'name'])
      expect([...statement.iterate()]).toHaveLength(2)
      expect(String(statement)).toContain('select id, name from cars')
    }
    finally {
      stop()
    }
  })

  it('ignores a handle that is not a database', () => {
    expect(() => {
      instrumentSqliteDatabase(undefined)
      instrumentSqliteDatabase({})
      noteModelDatabase(null)
    }).not.toThrow()
  })
})

it('observes SQL preparation failures once with the original error', () => {
  using db = database()
  instrumentSqliteDatabase(db)
  const seen: ModelQuery[] = []
  const stop = observeModelQueries(query => seen.push(query))
  const sql = 'select * from missing'
  let thrown: unknown
  try {
    db.query(sql).all()
  }
  catch (error) {
    thrown = error
  }
  finally {
    stop()
  }
  expect(thrown).toBeInstanceOf(Error)
  expect(seen).toHaveLength(1)
  expect(seen[0]?.sql).toBe(sql)
  expect(seen[0]?.error).toBe(thrown)
})

it('counts a row with a changes column as one read and still reports affected writes', () => {
  using db = database()
  instrumentSqliteDatabase(db)
  const seen: ModelQuery[] = []
  const stop = observeModelQueries(query => seen.push(query))
  try {
    db.query('select count(*) as changes from cars').get()
    db.query('delete from cars').run()
  }
  finally {
    stop()
  }
  expect(seen.map(query => query.rowCount)).toEqual([1, 2])
})

it('reports array bindings consistently for prepared statements and direct writes', () => {
  using db = database()
  instrumentSqliteDatabase(db)
  const seen: ModelQuery[] = []
  const stop = observeModelQueries(query => seen.push(query))
  try {
    const bindings = [1, 2]
    db.query('select * from cars where id in (?, ?)').all(bindings)
    db.run('delete from cars where id in (?, ?)', bindings)
    bindings.length = 0
  }
  finally {
    stop()
  }
  expect(seen.map(query => query.params)).toEqual([[1, 2], [1, 2]])
})

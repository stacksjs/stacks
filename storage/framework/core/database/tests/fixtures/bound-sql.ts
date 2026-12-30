import assert from 'node:assert/strict'
import { db, executeSql, sql } from '../../src/runtime'

const name = "O'Brien ?"
await executeSql(sql`CREATE TEMP TABLE bound_items (id INTEGER PRIMARY KEY, name TEXT)`)
await executeSql(sql`INSERT INTO bound_items VALUES (${1}, ${name})`)
const visible = sql`id IN (${sql.list([1, 2])})`
const rows = () => executeSql<{ name: string }>(sql`SELECT name FROM bound_items WHERE ${visible} ORDER BY id`)
assert.deepEqual(await rows(), [{ name }])
assert.deepEqual(await executeSql(sql`SELECT id FROM bound_items WHERE id IN (${sql.list([])})`), [])
assert.deepEqual(await executeSql(sql`SELECT id FROM bound_items WHERE id NOT IN (${sql.list([])})`), [{ id: 1 }])
await assert.rejects(db.transaction(async () => {
  await executeSql(sql`INSERT INTO bound_items VALUES (${2}, ${'next'})`)
  assert.equal((await rows()).length, 2)
  throw new Error('rollback')
}), /rollback/)
assert.deepEqual(await rows(), [{ name }])
console.log('bound-sql-ok')

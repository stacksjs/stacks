import { expect, test } from 'bun:test'
import { isMissingTable } from '../src/missing-table'

const tables = ['jobs', 'failed_jobs']

test.each([
  ['SQLite', 'SQLiteError: no such table: failed_jobs'],
  ['SQLite, attached database', 'no such table: main.jobs'],
  ['Postgres', 'relation "jobs" does not exist'],
  ['Postgres, with its schema', 'relation "public.failed_jobs" does not exist'],
  ['MySQL', 'Table \'my-app.jobs\' doesn\'t exist'],
])('%s names the missing table', (_, message) => {
  expect(isMissingTable(new Error(message), tables)).toBe(true)
  expect(isMissingTable(message, tables)).toBe(true)
})

test.each([
  'no such table: users',
  'no such table: jobs_archive',
  'relation "job_batches" does not exist',
  'column "jobs" does not exist',
  'connection refused',
])('"%s" is a failure to report', (message) => {
  expect(isMissingTable(new Error(message), tables)).toBe(false)
})

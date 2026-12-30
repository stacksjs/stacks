import { Database } from 'bun:sqlite'
import { afterAll, beforeAll, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

let directory: string

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), 'stacks-model-only-'))
  const database = new Database(join(directory, 'app.sqlite'))
  database.run('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)')
  database.run(`INSERT INTO notes (body) VALUES ('hello')`)
  database.close()
})

afterAll(() => rmSync(directory, { recursive: true, force: true }))

// The query builder is set up on first use. A model query did not count as one,
// so it ran against the library's default, a PostgreSQL server that was not
// there, until something else had touched `db`.
it('a model query that runs before anything else uses the configured database', async () => {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, 'fixtures/model-only.ts')], {
    // Outside the project, so no bunfig preload sets the database up first.
    cwd: directory,
    env: { PATH: process.env.PATH, HOME: directory, DB_CONNECTION: 'sqlite', DB_DATABASE_PATH: join(directory, 'app.sqlite') },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [out, error, code] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited])

  expect(error).not.toContain('PostgresError')
  expect(code).toBe(0)
  expect(JSON.parse(out.trim().split('\n').at(-1)!)).toMatchObject([{ body: 'hello' }])
}, 30_000)

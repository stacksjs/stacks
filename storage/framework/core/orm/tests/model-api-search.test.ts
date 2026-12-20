import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

/**
 * `?search=` on a generated index route answered 500 on every dialect: it
 * called the db builder's orWhereRaw() with bindings, which that builder
 * refuses. This boots the real route generator in a throwaway project and
 * asks the route itself.
 */
describe('generated index route ?search=', () => {
  let project: string
  const fixture = join(import.meta.dir, 'fixtures', 'search-model-api-index.ts')

  beforeAll(() => {
    project = mkdtempSync(join(tmpdir(), 'stacks-model-search-'))
    mkdirSync(join(project, 'app', 'Models'), { recursive: true })
    mkdirSync(join(project, 'config'), { recursive: true })
    writeFileSync(join(project, 'package.json'), '{"name":"model-search-fixture"}\n')
    writeFileSync(join(project, 'app', 'Models', 'Note.ts'), `export default ${JSON.stringify({
      name: 'Note',
      table: 'notes',
      ownership: false,
      traits: { useApi: { uri: 'notes', routes: ['index'], middleware: [] } },
      attributes: { title: { fillable: true }, body: { fillable: true } },
    })}\n`)
  })
  afterAll(() => rmSync(project, { recursive: true, force: true }))

  it('matches the term in any searchable column, with % and quotes taken literally', () => {
    const result = Bun.spawnSync([process.execPath, fixture, 'hello', '50%', 'o\'th'], {
      cwd: project,
      env: { ...process.env, DB_CONNECTION: 'sqlite', DB_DATABASE_PATH: join(project, 'notes.sqlite') },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const output = `${result.stdout}${result.stderr}`
    const line = result.stdout.toString().split('\n').find(candidate => candidate.startsWith('{"results"'))
    expect(line, output).toBeDefined()
    expect(JSON.parse(line!).results).toEqual({
      'hello': { status: 200, ids: [1, 2] },
      '50%': { status: 200, ids: [3] },
      'o\'th': { status: 200, ids: [5] },
    })
  }, 60_000)
})

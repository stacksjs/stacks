/**
 * The generated DELETE /{id} and /bulk-delete routes wrote straight to the
 * table: no delete hook, observer or `<model>:deleted` listener ran, a cascade
 * left the children live, and a bulk delete ignored the active tenant.
 */
import { afterAll, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

const project = mkdtempSync(join(tmpdir(), 'stacks-generated-delete-'))
afterAll(() => rmSync(project, { recursive: true, force: true }))

const label = { label: { type: 'string', fillable: true } }
const api = (uri: string) => ({ useApi: { uri, routes: ['store', 'destroy'], middleware: [] }, observe: true })
const models = [
  { name: 'Shelf', table: 'shelves', hasMany: ['Volume'], traits: { ...api('shelves'), useSoftDeletes: { cascade: ['volumes'] } }, attributes: label },
  { name: 'Volume', table: 'volumes', traits: { observe: true, useSoftDeletes: true }, attributes: label },
  { name: 'Sticker', table: 'stickers', traits: api('stickers'), attributes: label },
  { name: 'TenantRow', table: 'tenant_rows', traits: { ...api('tenant-rows'), belongsToTenant: { required: true } }, attributes: label },
]

it('runs the model\'s delete lifecycle and stays inside the tenant', () => {
  mkdirSync(join(project, 'app', 'Models'), { recursive: true })
  mkdirSync(join(project, 'config'), { recursive: true })
  writeFileSync(join(project, 'package.json'), '{"name":"generated-delete-fixture"}\n')
  const source = JSON.stringify(join(import.meta.dir, '..', 'src', 'define-model.ts'))
  for (const model of models)
    writeFileSync(join(project, 'app', 'Models', `${model.name}.ts`), `import { defineModel } from ${source}\nexport default defineModel(${JSON.stringify({ ownership: false, ...model })})\n`)

  const result = Bun.spawnSync([process.execPath, join(import.meta.dir, 'fixtures', 'generated-delete-lifecycle.ts')], {
    cwd: project,
    env: { ...process.env, DB_CONNECTION: 'sqlite', DB_DATABASE_PATH: join(project, 'test.sqlite') },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const output = `${result.stdout}${result.stderr}`
  expect(output).toContain('generated delete lifecycle OK')
  expect(result.exitCode).toBe(0)
}, 60_000)

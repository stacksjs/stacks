/**
 * The generated POST and PUT/PATCH routes wrote straight to the table: no
 * create or update hook, observer or `<model>:created` / `<model>:updated`
 * listener ran, so a rule kept in one held for code and not for the API.
 */
import { afterAll, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

const project = mkdtempSync(join(tmpdir(), 'stacks-generated-write-'))
afterAll(() => rmSync(project, { recursive: true, force: true }))

const useApi = (uri: string) => `useApi: { uri: '${uri}', routes: ['store', 'update'], middleware: [] }`
const models: Record<string, string> = {
  // Hooks of its own, every write-side feature the handlers apply, and events.
  Gadget: `{
    name: 'Gadget', table: 'gadgets', ownership: false,
    traits: { ${useApi('gadgets')}, observe: true, useUuid: true, useTimestamps: true },
    casts: { active: 'boolean', meta: 'json' },
    attributes: {
      name: { type: 'string', fillable: true },
      shortCode: { type: 'string', fillable: true },
      active: { type: 'boolean', fillable: true },
      meta: { type: 'json', fillable: true },
      status: { type: 'string', fillable: true, default: 'draft' },
      internal: { type: 'string', guarded: true },
      stamp: { type: 'string' },
    },
    set: { shortCode: attrs => String(attrs.shortCode).toUpperCase() },
    hooks: {
      beforeCreate(data) { globalThis.gadgetHook?.('beforeCreate', data) },
      afterCreate(model) { globalThis.gadgetHook?.('afterCreate', model) },
      beforeUpdate(model, data) { globalThis.gadgetHook?.('beforeUpdate', model, data) },
      afterUpdate(model) { globalThis.gadgetHook?.('afterUpdate', model) },
    },
  }`,
  Ticket: `{
    name: 'Ticket', table: 'tickets', ownership: false,
    traits: { ${useApi('tickets')}, useTimestamps: true },
    states: { status: { initial: 'open', transitions: { open: ['closed'], closed: [] } } },
    attributes: { label: { type: 'string', fillable: true }, status: { type: 'string', fillable: true } },
  }`,
  Secret: `{
    name: 'Secret', table: 'secrets', ownership: false,
    traits: { ${useApi('secrets')}, observe: true, useTimestamps: true },
    attributes: { label: { type: 'string', fillable: true }, token: { type: 'string', fillable: true, encrypted: true } },
  }`,
  Versioned: `{
    name: 'Versioned', table: 'versioneds', ownership: false,
    traits: { ${useApi('versioneds')}, observe: true, optimisticLocking: true, useTimestamps: true },
    attributes: { label: { type: 'string', fillable: true } },
  }`,
  Audited: `{
    name: 'Audited', table: 'auditeds', ownership: false,
    traits: { ${useApi('auditeds')}, useAudit: { transactional: true }, useTimestamps: true },
    attributes: { label: { type: 'string', fillable: true } },
  }`,
  Owned: `{
    name: 'Owned', table: 'owneds',
    ownership: { field: 'user_id', resolve: user => user.id },
    traits: { ${useApi('owneds')}, observe: true, useTimestamps: true },
    attributes: { label: { type: 'string', fillable: true } },
  }`,
  TenantNote: `{
    name: 'TenantNote', table: 'tenant_notes', ownership: false,
    traits: { ${useApi('tenant-notes')}, observe: true, belongsToTenant: { required: true }, useTimestamps: true },
    attributes: { label: { type: 'string', fillable: true } },
  }`,
}

it('runs the model\'s create and update lifecycle once for a generated write', () => {
  mkdirSync(join(project, 'app', 'Models'), { recursive: true })
  mkdirSync(join(project, 'config'), { recursive: true })
  writeFileSync(join(project, 'package.json'), '{"name":"generated-write-fixture"}\n')
  const source = JSON.stringify(join(import.meta.dir, '..', 'src', 'define-model.ts'))
  for (const [name, definition] of Object.entries(models))
    writeFileSync(join(project, 'app', 'Models', `${name}.ts`), `import { defineModel } from ${source}\nexport default defineModel(${definition} as any)\n`)

  const result = Bun.spawnSync([process.execPath, join(import.meta.dir, 'fixtures', 'generated-write-lifecycle.ts')], {
    cwd: project,
    env: { ...process.env, APP_ENV: 'test', APP_KEY: 'base64:Z2VuZXJhdGVkLXdyaXRlLWxpZmVjeWNsZS1rZXktMDE=', DB_CONNECTION: 'sqlite', DB_DATABASE_PATH: join(project, 'test.sqlite') },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const output = `${result.stdout}${result.stderr}`
  expect(output).toContain('generated write lifecycle OK')
  expect(result.exitCode).toBe(0)
}, 60_000)

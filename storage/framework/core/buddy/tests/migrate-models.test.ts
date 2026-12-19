import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'

const framework = resolve(import.meta.dir, '../../../../..')
let root: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'buddy-migration-models-'))
  for (const directory of ['config', 'app/Models', 'database/migrations'])
    await mkdir(join(root, directory), { recursive: true })
  await symlink(join(framework, 'node_modules'), join(root, 'node_modules'), 'junction')
  await writeFile(join(root, 'bunfig.toml'), 'preload = []\n')
  await writeFile(join(root, 'package.json'), '{"name":"migration-models-fixture"}')
  await writeFile(join(root, 'config/database.ts'), `export default {
    default: 'sqlite', connections: { sqlite: { database: 'database/app.sqlite', prefix: '' } },
    models: { include: ['Report'] },
  }`)
  await writeFile(join(root, 'app/Models/Report.ts'), `export default { name: 'Report', table: 'published_reports', attributes: {} }`)
  await writeFile(join(root, 'app/Models/Excluded.ts'), `export default { name: 'Excluded', table: 'excluded', attributes: {} }`)
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

async function buddy(...args: string[]): Promise<{ code: number, output: string }> {
  const env: Record<string, string | undefined> = { ...process.env, APP_ENV: 'local', DB_CONNECTION: 'sqlite', STACKS_HOME: join(root, 'state') }
  for (const key of ['DB_DATABASE_PATH', 'DB_MIGRATIONS_PATH', 'DB_SNAPSHOT_PATH', 'DB_MIGRATIONS_FORMAT', 'STACKS_MIGRATE_STRICT'])
    delete env[key]
  const child = Bun.spawn([process.execPath, '--no-env-file', `--config=${join(root, 'bunfig.toml')}`, join(framework, 'storage/framework/core/buddy/src/cli.ts'), ...args], { cwd: root, env, stdout: 'pipe', stderr: 'pipe' })
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
  return { code, output: `${stdout}\n${stderr}` }
}

test('migrate:verify-models checks only active model tables and reports missing coverage', async () => {
  const help = await buddy('migrate:verify-models', '--help')
  expect(help.code, help.output).toBe(0)
  expect(help.output).toContain('migrate:verify-models')
  const file = join(root, 'database/migrations/0000000001-create-reports.sql')
  await writeFile(file, '-- qb:generated\nCREATE TABLE published_reports(id INTEGER);')
  const clean = await buddy('migrate:verify-models')
  expect(clean.code, clean.output).toBe(0)
  await writeFile(file, '-- qb:generated\nCREATE TABLE excluded(id INTEGER);')
  const missing = await buddy('migrate:verify-models')
  expect(missing.code, missing.output).toBe(1)
  expect(missing.output).toContain('published_reports')
}, 60_000)

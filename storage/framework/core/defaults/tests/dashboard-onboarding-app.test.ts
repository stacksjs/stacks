import { expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { DashboardOnboardingAppData } from '../../../defaults/app/Actions/Dashboard/Onboarding/onboarding-app'

const buddy = fileURLToPath(new URL('../../buddy/src/cli.ts', import.meta.url))
const reader = fileURLToPath(new URL('../../../defaults/app/Actions/Dashboard/Onboarding/onboarding-app.ts', import.meta.url))
const modules = fileURLToPath(new URL('../../../../../node_modules', import.meta.url))
const migrations = new URL('../../../../../database/migrations/', import.meta.url)

test.each(['empty', 'cms', 'broken-mail', 'configured'])('Your app matches buddy features and checks setup in a %s project', async (kind) => {
  const root = await mkdtemp(join(tmpdir(), 'stacks-onboarding-app-'))
  try {
    const configs = join(root, 'config')
    const database = join(root, 'fixture.sqlite')
    await mkdir(configs)
    await symlink(modules, join(root, 'node_modules'), 'junction')
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'onboarding-app-fixture' }))
    await writeFile(join(configs, 'app.ts'), "export default { env: 'development', name: 'Onboarding test' }")
    for (const feature of ['dashboard', 'commerce', 'cms', 'forms', 'marketing', 'monitoring', 'realtime', 'queue', 'auth', 'email'])
      await writeFile(join(configs, `${feature}.ts`), `export default { enabled: ${kind === 'configured' || (kind === 'cms' && feature === 'cms')} }`)
    if (kind === 'broken-mail')
      await writeFile(join(configs, 'email.ts'), "throw new Error('private-token-that-must-not-be-returned'); export default {}")
    if (kind === 'cms')
      await writeFile(join(configs, 'compliance.ts'), "export default { profile: 'soc2' }")
    if (kind === 'configured') {
      using db = new Database(database)
      for (const migration of ['0000000034-create-jobs-table.sql', '0000000012-create-failed_jobs-table.sql'])
        db.exec(await Bun.file(new URL(migration, migrations)).text())
      await Promise.all(Object.entries({
        database: `{ default: 'sqlite', connections: { sqlite: { database: ${JSON.stringify(database)} } } }`,
        queue: "{ enabled: true, default: 'database', connections: { database: { driver: 'database' } } }",
        email: "{ enabled: true, default: 'sendgrid' }",
        services: "{ sendgrid: { apiKey: 'fixture-mail-key' }, stripe: { secretKey: 'sk_test_fixture' } }",
        'search-engine': "{ driver: 'collection' }",
        compliance: "{ profile: 'hipaa' }",
      }).map(([name, settings]) => writeFile(join(configs, `${name}.ts`), `export default ${settings}`)))
    }

    async function run(args: string[]): Promise<string> {
      const proc = Bun.spawn([process.execPath, '--no-env-file', ...args], {
        cwd: root,
        env: { PATH: process.env.PATH, APP_ENV: 'development', DB_DATABASE_PATH: database },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()])
      expect(code, `${stdout}\n${stderr}`).toBe(0)
      return stdout
    }

    const cli = await run([buddy, 'features'])
    const output = await run(['-e', `import { readDashboardOnboardingApp } from ${JSON.stringify(reader)}; console.log('ONBOARDING:' + JSON.stringify(await readDashboardOnboardingApp()))`])
    const data: DashboardOnboardingAppData = JSON.parse(output.split('\n').find(line => line.startsWith('ONBOARDING:'))!.slice('ONBOARDING:'.length))
    const cliState = Object.fromEntries([...cli.matchAll(/^\s*([✓·])\s+(\w+)\s/gm)].map(([, mark, name]) => [name, mark === '✓']))
    expect(Object.fromEntries(data.features.map(feature => [feature.id, feature.enabled]))).toEqual({ ...cliState, ...(kind === 'broken-mail' ? { email: null } : {}) })
    expect(data.features.find(feature => feature.id === 'cms')?.install).toBe(kind === 'cms' || kind === 'configured' ? undefined : 'buddy cms:install')
    expect(data.services.map(service => service.id)).toEqual(['database', 'cache', 'queue', 'mail', 'storage', 'search', 'payments'])
    expect(data.services.find(service => service.id === 'cache')?.status).toBe('set-up')
    expect(data.services.find(service => service.id === 'queue')?.status).toBe(kind === 'configured' ? 'set-up' : 'not-needed')
    expect(data.compliance).toBe(kind === 'cms' ? 'soc2' : kind === 'configured' ? 'hipaa' : null)
    if (kind === 'configured') {
      expect(data.services.map(service => service.status)).toEqual(Array(7).fill('set-up'))
      expect(output).not.toContain('fixture-mail-key')
      expect(output).not.toContain('sk_test_fixture')
    }
    if (kind === 'broken-mail') {
      expect(data.services.find(service => service.id === 'mail')).toMatchObject({ status: 'could-not-check', detail: 'config/email.ts could not be loaded.' })
      expect(output).not.toContain('private-token-that-must-not-be-returned')
    }
  }
  finally {
    await rm(root, { recursive: true, force: true })
  }
}, 25000)

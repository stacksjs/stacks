import { afterEach, describe, expect, it } from 'bun:test'
import { execSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { seedCsrfPageResponse } from '../src/dev/csrf'
import { hasAction, isValidActionName, publishedActionCandidates, resolveActionFile, runAction } from '../src/helpers/utils'
import { generateProjectKeys } from '../src/key-generate'
import { lintableFiles } from '../src/lint/lint'
import { createAction, createComponent, createFactory, createFunction, createLanguage, createMiddleware, createModel, createNotification, createPage, setDryRun } from '../src/make'
import { makeCommand } from '../src/make-command'
import { makeJob } from '../src/make-job'
import { makePolicy, registerPolicyInGatesContent } from '../src/make-policy'
import { makeResource } from '../src/make-resource'
import { buildCrudMigrationSql, buildCrudMigrationTs, scaffoldCrud } from '../src/scaffold-crud'
import { modelTableName, parseScaffoldName, pluralizeWord, renderStubTemplate, resolveScaffoldPath, validateDomainName } from '../src/scaffold-utils'
import { CODE_TEMPLATES } from '../src/templates'
import { installBinaryAtomically } from '../src/upgrade/binary'
import { updateZshrcPlugins } from '../src/upgrade/shell'

const tempDirs: string[] = []
const createdFiles: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  setDryRun(false)
  for (const file of createdFiles.splice(0)) {
    rmSync(file, { recursive: true, force: true })
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('key-generate secret isolation', () => {
  it('writes DOTENV_PRIVATE_KEY ONLY to .env.keys with mode 0o600 and never to .env', async () => {
    const dir = makeTempDir('stacks-keygen-')
    writeFileSync(join(dir, '.env.example'), 'APP_NAME=TestApp\nAPP_KEY=\n', 'utf-8')

    const first = await generateProjectKeys({ cwd: dir, env: {} })
    expect(first.generatedKeypair).toBe(true)
    expect(first.appKey.length).toBeGreaterThan(10)

    const envContent = readFileSync(join(dir, '.env'), 'utf-8')
    const envKeysContent = readFileSync(join(dir, '.env.keys'), 'utf-8')
    const mode = statSync(join(dir, '.env.keys')).mode & 0o777

    expect(envContent).toContain(`APP_KEY=${first.appKey}`)
    expect(envContent).toContain('DOTENV_PUBLIC_KEY=')
    expect(envContent).not.toContain('DOTENV_PRIVATE_KEY')

    expect(envKeysContent).toContain('DOTENV_PRIVATE_KEY=')
    expect(mode).toBe(0o600)

    // Re-running refreshes APP_KEY without regenerating DOTENV_* keys
    const second = await generateProjectKeys({ cwd: dir, env: {} })
    expect(second.generatedKeypair).toBe(false)
    expect(second.appKey).not.toBe(first.appKey)
    expect(readFileSync(join(dir, '.env.keys'), 'utf-8')).toBe(envKeysContent)
    expect(readFileSync(join(dir, '.env'), 'utf-8')).not.toContain('DOTENV_PRIVATE_KEY')
  })
})

describe('action path traversal blocking & name-based discovery', () => {
  it('rejects traversal, null bytes, backslashes, and leading slashes in action names', async () => {
    const badNames = [
      '../../etc/passwd',
      '../secret',
      'foo/../../bar',
      '/etc/passwd',
      'foo\\bar',
      'foo\0bar',
      '.',
      '..',
      '',
      '   ',
      'foo//bar',
    ]

    for (const bad of badNames) {
      expect(isValidActionName(bad)).toBe(false)
      expect(publishedActionCandidates(bad)).toEqual([])
      expect(await resolveActionFile(bad)).toBeNull()
      expect(hasAction(bad)).toBe(false)
      const res = await runAction(bad)
      expect(res.isErr).toBe(true)
    }

    expect(isValidActionName('dev/api')).toBe(true)
    expect(isValidActionName('UserStoreAction')).toBe(true)
  })

  it('discovers user actions by exported default.name when filename differs', async () => {
    const dir = makeTempDir('stacks-action-discovery-')
    const actionsDir = join(dir, 'app', 'Actions')
    mkdirSync(actionsDir, { recursive: true })
    writeFileSync(
      join(actionsDir, 'CustomFileName.ts'),
      `export default {
  name: 'CustomNamedAction',
  async handle() {
    return { ok: true, from: 'name-discovery' }
  },
}
`,
      'utf-8',
    )

    const result = await runAction('CustomNamedAction', { cwd: dir })
    expect(result).toEqual({ ok: true, from: 'name-discovery' } as any)
  })
})

describe('scaffold name validation, containment & pluralization', () => {
  it('blocks path traversal across parseScaffoldName, resolveScaffoldPath, and all make:* generators', async () => {
    const bad = ['../../evil', '../escape', '/abs/path', 'a\\b', 'a\0b', '.']
    for (const input of bad) {
      expect(() => parseScaffoldName(input)).toThrow()
    }

    const base = makeTempDir('stacks-scaffold-base-')
    expect(() => resolveScaffoldPath(base, '../../escape.ts')).toThrow()
    expect(() => resolveScaffoldPath(base, '/etc/passwd')).toThrow()

    await expect(createAction({ name: '../../evil' })).rejects.toThrow()
    await expect(createComponent({ name: '../../evil' })).rejects.toThrow()
    await expect(createFactory({ name: '../../evil' })).rejects.toThrow()
    await expect(createPage({ name: '../../evil' })).rejects.toThrow()
    await expect(createFunction({ name: '../../evil' })).rejects.toThrow()
    await expect(createLanguage({ name: '../../evil' })).rejects.toThrow()
    await expect(createNotification({ name: '../../evil' })).rejects.toThrow()
    await expect(createModel({ name: '../../evil' })).rejects.toThrow()
    await expect(createMiddleware({ name: '../../evil' })).rejects.toThrow()
    await expect(makeCommand({ name: '../../evil', register: false })).rejects.toThrow()
    await expect(makeJob({ name: '../../evil' })).rejects.toThrow()
    await expect(makePolicy({ name: '../../evil', register: false })).rejects.toThrow()
    await expect(makeResource({ name: '../../evil' })).rejects.toThrow()
    await expect(scaffoldCrud('../../evil', {})).rejects.toThrow()
  })

  it('pluralizes English model table names accurately', () => {
    expect(modelTableName('Category')).toBe('categories')
    expect(modelTableName('Company')).toBe('companies')
    expect(modelTableName('BlogPost')).toBe('blog_posts')
    expect(modelTableName('ApiKey')).toBe('api_keys')
    expect(modelTableName('Address')).toBe('addresses')
    expect(pluralizeWord('box')).toBe('boxes')
    expect(pluralizeWord('batch')).toBe('batches')
  })

  it('validates domain names safely before passing to tlsx', () => {
    expect(validateDomainName('stacks.localhost')).toBe('stacks.localhost')
    expect(validateDomainName('https://my-app.local:3000/path')).toBe('my-app.local')
    expect(() => validateDomainName('example.com; rm -rf /')).toThrow()
    expect(() => validateDomainName('--flag')).toThrow()
    expect(() => validateDomainName('$(whoami).com')).toThrow()
  })

  it('renders custom stubs from stubs/<type>.stub when published', () => {
    const dir = makeTempDir('stacks-custom-stubs-')
    mkdirSync(join(dir, 'stubs'), { recursive: true })
    writeFileSync(join(dir, 'stubs', 'model.stub'), '// custom model {{Name}} table={{table}}\n', 'utf-8')

    const rendered = renderStubTemplate('model', { Name: 'Invoice', table: 'invoices' }, dir)
    expect(rendered).not.toBeNull()
    expect(rendered!.usedCustomStub).toBe(true)
    expect(rendered!.content).toBe('// custom model Invoice table=invoices\n')
    expect(renderStubTemplate('action', { Name: 'Foo' }, dir)).toBeNull()
  })
})

describe('templates, scaffold-crud SQL, make-resource & make-policy fixes', () => {
  it('ships valid, unescaped, up-to-date CODE_TEMPLATES', () => {
    expect(CODE_TEMPLATES.actionWithValidation).toContain('validate<Payload>()')
    expect(CODE_TEMPLATES.actionWithValidation).not.toContain('&lt;Payload&gt;')
    expect(CODE_TEMPLATES.job).toContain("from '@stacksjs/queue'")
    expect(CODE_TEMPLATES.job).not.toContain('@stacksjs/jobs')
    expect(CODE_TEMPLATES.event).toContain("from '@stacksjs/events'")
    expect(CODE_TEMPLATES.event).toContain('dispatch')
    expect(CODE_TEMPLATES.listener).toContain('defineListener')
    expect(CODE_TEMPLATES.command).toContain('defineCommand')
    expect(CODE_TEMPLATES.notification).toContain('export function content()')
    expect(CODE_TEMPLATES.notification).toContain('export function send()')
    expect(CODE_TEMPLATES.notification).toContain('EmailMessage')
    expect(CODE_TEMPLATES.notification).not.toContain('EmailOptions')
    expect(CODE_TEMPLATES.notificationChat).toContain('ChatMessage')
    expect(CODE_TEMPLATES.notificationSms).toContain('SmsMessage')
    expect(CODE_TEMPLATES.model).not.toContain('import { schema }')
  })

  it('emits clean Laravel-like Schema.create TS migrations in buildCrudMigrationTs', () => {
    const fields = [
      { name: 'title', type: 'string' as const },
      { name: 'views', type: 'number' as const },
      { name: 'published', type: 'boolean' as const },
      { name: 'body', type: 'text' as const },
      { name: 'published_at', type: 'date' as const },
      { name: 'meta', type: 'json' as const },
    ]

    const ts = buildCrudMigrationTs('Category', fields)
    expect(ts).toContain("import { Schema } from '@stacksjs/database'")
    expect(ts).toContain("await Schema.create('categories', (table) => {")
    expect(ts).toContain('table.id()')
    expect(ts).toContain("table.string('title').nullable()")
    expect(ts).toContain("table.integer('views').nullable()")
    expect(ts).toContain("table.boolean('published').default(false)")
    expect(ts).toContain("table.text('body').nullable()")
    expect(ts).toContain("table.timestamp('published_at').nullable()")
    expect(ts).toContain("table.json('meta').nullable()")
    expect(ts).toContain('table.timestamps()')

    const defaultTs = buildCrudMigrationTs('Note', [])
    expect(defaultTs).toContain("await Schema.create('notes', (table) => {")
    expect(defaultTs).toContain("table.string('title')\n")
  })

  it('emits dialect-aware SQL migrations in buildCrudMigrationSql', () => {
    const fields = [
      { name: 'title', type: 'string' as const },
      { name: 'views', type: 'number' as const },
      { name: 'published', type: 'boolean' as const },
      { name: 'meta', type: 'json' as const },
    ]

    const sqlite = buildCrudMigrationSql('Category', fields, 'sqlite')
    expect(sqlite).toContain('CREATE TABLE IF NOT EXISTS "categories"')
    expect(sqlite).toContain('"id" INTEGER PRIMARY KEY AUTOINCREMENT')
    expect(sqlite).toContain('"published" INTEGER NOT NULL DEFAULT 0')

    const pg = buildCrudMigrationSql('Category', fields, 'postgres')
    expect(pg).toContain('CREATE TABLE IF NOT EXISTS "categories"')
    expect(pg).toContain('"id" BIGSERIAL PRIMARY KEY')
    expect(pg).toContain('"meta" JSONB')
    expect(pg).toContain('"published" BOOLEAN NOT NULL DEFAULT FALSE')

    const mysql = buildCrudMigrationSql('Category', fields, 'mysql')
    expect(mysql).toContain('CREATE TABLE IF NOT EXISTS `categories`')
    expect(mysql).toContain('`id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY')
    expect(mysql).toContain('`meta` JSON')
  })

  it('generates distinct UserCollection and UserResource classes when --collection is set', async () => {
    const p = await import('@stacksjs/path')
    const filePath = p.appPath('Resources/Round5TestUserCollection.ts')
    createdFiles.push(filePath)

    const ok = await makeResource({ name: 'Round5TestUser', collection: true })
    expect(ok).toBe(true)
    expect(existsSync(filePath)).toBe(true)

    const content = readFileSync(filePath, 'utf-8')
    expect(content).toContain('class Round5TestUserResource extends JsonResource<Round5TestUser>')
    expect(content).toContain('export default class Round5TestUserCollection extends ResourceCollection<Round5TestUser, Round5TestUserResource>')
  })

  it('registers policies cleanly inside modern defineGates({ policies: { ... } })', () => {
    const gatesSource = `import { defineGates } from '@stacksjs/auth'

export default defineGates({
  gates: {},
  policies: {
    // Post: 'PostPolicy',
  },
})
`
    const first = registerPolicyInGatesContent(gatesSource, 'Invoice', 'InvoicePolicy')
    expect(first.status).toBe('added')
    expect(first.updated).toContain("'Invoice': 'InvoicePolicy',")

    const duplicate = registerPolicyInGatesContent(first.updated, 'Invoice', 'InvoicePolicy')
    expect(duplicate.status).toBe('exists')
  })
})

describe('csrf, upgrade, lint, serve, migrate:fresh, deploy & build fixes', () => {
  it('forwards _stxContext.csrf as the minted cookie token on first-visit HTML responses', async () => {
    const req = new Request('http://localhost/login')
    ;(req as { _stxContext?: { csrf?: string } })._stxContext = { csrf: 'minted-page-token-abc123' }

    const res = await seedCsrfPageResponse(
      req,
      new Response('<form><input name="_token" value="minted-page-token-abc123"></form>', {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      }),
    )

    const setCookie = res?.headers.get('set-cookie') || ''
    expect(setCookie).toContain('X-CSRF-Token=minted-page-token-abc123')
  })

  it('preserves line prefix before plugins=( in updateZshrcPlugins', () => {
    const input = 'export FOO=1; plugins=(git docker)\n'
    const res = updateZshrcPlugins(input)
    expect(res.changed).toBe(true)
    expect(res.updated).toContain('export FOO=1; plugins=(\n    git\n    docker\n    buddy\n)')

    const second = updateZshrcPlugins(res.updated)
    expect(second.changed).toBe(false)
    expect(second.found).toBe(true)
  })

  it('installs binary atomically with 0o755 permissions', async () => {
    const dir = makeTempDir('stacks-atomic-bin-')
    const src = join(dir, 'src-bin')
    const dest = join(dir, 'nested', 'bin', 'stacks')
    writeFileSync(src, '#!/bin/sh\necho ok\n', { mode: 0o644 })

    await installBinaryAtomically(src, dest)
    expect(existsSync(dest)).toBe(true)
    expect(readFileSync(dest, 'utf-8')).toBe('#!/bin/sh\necho ok\n')
    expect(statSync(dest).mode & 0o777).toBe(0o755)
  })

  it('filters deleted-in-worktree tracked files out of lintableFiles()', () => {
    const dir = makeTempDir('stacks-lint-deleted-')
    execSync('git init -q', { cwd: dir })
    execSync('git config user.email "test@example.com"', { cwd: dir })
    execSync('git config user.name "Test"', { cwd: dir })
    writeFileSync(join(dir, 'keep.ts'), 'export const a = 1\n')
    writeFileSync(join(dir, 'deleted.ts'), 'export const b = 2\n')
    execSync('git add keep.ts deleted.ts && git commit -q -m "init"', { cwd: dir })
    rmSync(join(dir, 'deleted.ts'))

    const files = lintableFiles(dir)
    expect(files).toContain('keep.ts')
    expect(files).not.toContain('deleted.ts')
  })

  it('verifies build/server.ts, fresh.ts, serve/api.ts, migrate/fresh.ts, and deploy/index.ts hardening', () => {
    const buildServerSrc = readFileSync(join(import.meta.dir, '../src/build/server.ts'), 'utf-8')
    expect(buildServerSrc).toContain("frameworkPath('server')")
    expect(buildServerSrc).not.toContain("frameworkPath('cloud')")

    const freshSrc = readFileSync(join(import.meta.dir, '../src/fresh.ts'), 'utf-8')
    expect(freshSrc).toContain("'--linker', 'hoisted'")

    const serveApiSrc = readFileSync(join(import.meta.dir, '../src/serve/api.ts'), 'utf-8')
    expect(serveApiSrc).toContain('await registerServerPulseQueryBridge()')
    expect(serveApiSrc).not.toContain("process.on('SIGTERM', drain)")
    // One shutdown path: the process lifecycle stops the server itself, and the
    // relay worker's restart reuses it rather than racing a second drain.
    expect(serveApiSrc).toContain('const lifecycle = installProcessLifecycle({')
    expect(serveApiSrc).toContain('installServeRelayWorker(() => { void lifecycle.shutdown(\'SIGTERM\') })')
    expect(serveApiSrc).not.toContain('function drain(')

    const migrateFreshSrc = readFileSync(join(import.meta.dir, '../src/migrate/fresh.ts'), 'utf-8')
    expect(migrateFreshSrc).toContain('migrateFrameworkFeatureTables')
    expect(migrateFreshSrc).toContain('migrateEnabledImpersonationTables')
    expect(migrateFreshSrc).toContain('ensureUsersAuthColumns')
    expect(migrateFreshSrc).toContain('ensureUuidColumns')
    expect(migrateFreshSrc).toContain('ensureUtcTimestampDefaults')
    expect(migrateFreshSrc).toContain('ENUM_ALIGN_KINDS')

    const deployIndexSrc = readFileSync(join(import.meta.dir, '../src/deploy/index.ts'), 'utf-8')
    expect(deployIndexSrc).toContain('decryptEnvValue')
    expect(deployIndexSrc).toContain('--allow-partial')
    expect(deployIndexSrc).toContain('cloudFrontCallerReference')
    expect(deployIndexSrc).not.toContain('CampmateScript-Regular.woff2')
    expect(deployIndexSrc).not.toContain('SequoiaSans-Regular.woff2')
  })
})

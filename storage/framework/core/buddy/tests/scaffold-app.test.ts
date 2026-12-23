// What a generated app is called.
//
// `buddy new` copies this repository's `.env.example` to the app's `.env`, and
// that file named the app Stacks: `APP_NAME=Stacks`, `APP_URL=stacks.localhost`,
// a `stacks` database and mail from `no-reply@stacksjs.com`. The starter page,
// the maintenance page and the mail sender name all read those, so a new app
// introduced itself as the framework until someone edited `.env` by hand.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { defaults } from '../../config/src/defaults'
import { USER_CONFIG_FILES } from '../../config/src/sources'
import { APP_PUBLISH_RULE } from '../src/agents-guidance'
import { APP_REGISTRY_LINE, appEnvValues, appIdentity, applyAppAgentsTemplate, applyAppChangelogTemplate, applyAppEnvTemplate, applyAppGeneratedFilesTemplate, applyAppPackageTemplate, applyAppRegistryTemplate, DEAD_SCAFFOLD_FILES, DEFAULTS_ONLY_CONFIG, ENV_DEFAULTS_ONLY_CONFIG, installMinimalSchemaMigration, MINIMAL_BOILERPLATE_FILES, MINIMAL_DEFAULTS_ONLY_CONFIG, MINIMAL_DEMO_ASSETS, MINIMAL_GITHUB_FILES, MINIMAL_INITIAL_MIGRATION_FILE, MINIMAL_OPTIONAL_CONFIG, pruneDefaultsOnlyConfig, removeFrameworkLicense, renderTemplate, SCAFFOLD_DEFAULTS_ONLY_CONFIG } from '../src/scaffold-app'

const REPO = join(import.meta.dir, '../../../../..')
const CREATE_COMMAND = join(import.meta.dir, '../src/commands/create.ts')

describe('appIdentity', () => {
  test('derives every spelling from the directory name', () => {
    expect(appIdentity('/Users/me/Code/my-app')).toEqual({
      slug: 'my-app',
      displayName: 'My App',
      kebab: 'my-app',
      snake: 'my_app',
      bundleId: 'com.example.my-app',
    })
  })

  test('keeps hostnames and tags valid whatever the directory is called', () => {
    // A custom-element tag and a hostname label must start with a letter and
    // hold only lowercase letters, digits and hyphens.
    const identity = appIdentity('/tmp/2026_Launch.Site/')

    expect(identity.slug).toBe('2026_Launch.Site')
    expect(identity.displayName).toBe('2026 Launch Site')
    expect(identity.kebab).toBe('launch-site')
    expect(identity.snake).toBe('launch_site')
  })

  test('renders every placeholder', () => {
    const rendered = renderTemplate('__APP_NAME__|__APP_SLUG__|__APP_TAG_PREFIX__|__APP_BUNDLE_ID__|__APP_PACKAGE_NAME__', appIdentity('/tmp/acme-shop'))
    expect(rendered).toBe('Acme Shop|acme-shop|acme-shop|com.example.acme-shop|com.example.acme_shop')
  })
})

describe('the app .env.example', () => {
  let app: string
  let original: string
  let rendered: string
  let changed: string[]

  beforeAll(() => {
    app = mkdtempSync(join(tmpdir(), 'stacks-scaffold-env-'))
    copyFileSync(join(REPO, '.env.example'), join(app, '.env.example'))
    original = readFileSync(join(app, '.env.example'), 'utf8')
    changed = applyAppEnvTemplate(app, appIdentity('/tmp/mario-adrion'))
    rendered = readFileSync(join(app, '.env.example'), 'utf8')
  })

  afterAll(() => {
    rmSync(app, { recursive: true, force: true })
  })

  test('names the app, not Stacks', () => {
    expect(rendered).toContain('APP_NAME="Mario Adrion"\n')
    expect(rendered).toContain('APP_URL=mario-adrion.localhost\n')
    expect(rendered).toContain('DB_DATABASE=mario_adrion\n')
    expect(rendered).toContain('QUEUE_PREFIX=mario_adrion:queue\n')
    expect(rendered).not.toContain('stacksjs.com')
    expect(rendered).not.toMatch(/^APP_NAME=Stacks$/m)
  })

  test('drops what only the stacks box uses', () => {
    expect(rendered).not.toContain('PREDICTHQ')
  })

  test('touches nothing else', () => {
    // Every key it knows about is in the real file, so a rename upstream shows
    // up here rather than as a value that silently stops being rewritten.
    expect(changed.sort()).toEqual(Object.keys(appEnvValues(appIdentity('/tmp/x'))).sort())

    const untouched = (text: string) => text.split('\n')
      .filter(line => !Object.keys(appEnvValues(appIdentity('/tmp/x'))).some(key => line.startsWith(`${key}=`)))
    expect(untouched(rendered)).toEqual(untouched(original))
  })
})

describe('the app package.json', () => {
  // Run over the repository's real package.json, which is what the download
  // gives every app: until this step existed, each one was named `stacks`, at
  // the framework's version, with the framework's repository and funding links.
  let app: string
  let pkg: Record<string, any>
  let changed: string[]

  beforeAll(() => {
    app = mkdtempSync(join(tmpdir(), 'stacks-app-pkg-'))
    copyFileSync(join(REPO, 'package.json'), join(app, 'package.json'))
    changed = applyAppPackageTemplate(app, appIdentity(join(app, 'Uplink')))
    pkg = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8'))
  })

  afterAll(() => rmSync(app, { recursive: true, force: true }))

  test('names the app and starts it at 0.0.0', () => {
    expect(pkg.name).toBe('uplink')
    expect(pkg.version).toBe('0.0.0')
    expect(pkg.description).toBe('Uplink')
    expect(changed).toContain('name')
  })

  test('drops every link and credit that points at the framework', () => {
    const text = JSON.stringify({ ...pkg, dependencies: undefined, devDependencies: undefined, scripts: undefined, overrides: undefined })
    expect(text).not.toContain('github.com/stacksjs/stacks')
    expect(text).not.toContain('chrisbbreuer')
    for (const key of ['repository', 'bugs', 'homepage', 'funding', 'contributors', 'author', 'license'])
      expect(pkg).not.toHaveProperty(key)
  })

  test('leaves out the checks of the framework repository itself', () => {
    expect(pkg.scripts).not.toHaveProperty('check:push')
    expect(pkg.scripts).not.toHaveProperty('prepare')
    expect(pkg['git-hooks']).not.toHaveProperty('pre-push')
    expect(pkg['git-hooks']).toHaveProperty('pre-commit')
  })

  test('keeps what the app runs on, in its original order', () => {
    const original = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'))
    const { prepare: _prepare, 'check:push': _checkPush, ...scripts } = original.scripts
    expect(pkg.scripts).toEqual(scripts)
    expect(pkg.dependencies).toEqual(original.dependencies)
    expect(pkg.engines).toEqual(original.engines)
    expect(Object.keys(pkg).slice(0, 2)).toEqual(Object.keys(original).slice(0, 2))
  })
})

describe('the app CHANGELOG.md', () => {
  test('starts empty instead of as the framework\'s release history', () => {
    const app = mkdtempSync(join(tmpdir(), 'stacks-app-changelog-'))
    try {
      copyFileSync(join(REPO, 'CHANGELOG.md'), join(app, 'CHANGELOG.md'))
      expect(readFileSync(join(app, 'CHANGELOG.md'), 'utf8')).toStartWith('# Stacks Changelog')

      expect(applyAppChangelogTemplate(app, appIdentity(join(app, 'my-app')))).toBe(true)
      expect(readFileSync(join(app, 'CHANGELOG.md'), 'utf8')).toBe('# My App Changelog\n')
    }
    finally {
      rmSync(app, { recursive: true, force: true })
    }
  })

  test('leaves a project without one alone', () => {
    const app = mkdtempSync(join(tmpdir(), 'stacks-app-changelog-'))
    expect(applyAppChangelogTemplate(app, appIdentity(app))).toBe(false)
    rmSync(app, { recursive: true, force: true })
  })
})

describe('buddy new wiring', () => {
  const source = readFileSync(CREATE_COMMAND, 'utf8')

  test('names the app in package.json too', () => {
    expect(source).toContain('applyAppPackage(path)')
  })

  test('points the app at the Pantry registry before anything is installed', () => {
    expect(source).toContain('applyAppRegistry(path)')
    expect(source.indexOf('applyAppRegistry(path)'))
      .toBeLessThan(source.indexOf('await ensureEnv(path, options)'))
  })

  test('names the app before .env is copied from the example', () => {
    expect(source).toContain('applyAppEnv(path)')
    expect(source.indexOf('applyAppEnv(path)'))
      .toBeLessThan(source.indexOf('await install(path, options)'))
  })

  test('adds the postinstall after its own installs, and ignores the generated files before the first commit', () => {
    const step = source.indexOf('applyAppGeneratedFiles(path)')
    expect(step).toBeGreaterThan(source.indexOf('await unvendorCore(path, options'))
    expect(step).toBeLessThan(source.indexOf('recordScaffold(path)'))
  })

  test('leaves out the config files that only repeat the framework defaults', () => {
    expect(source).toContain('trimDefaultsOnlyConfig(path, [...DEFAULTS_ONLY_CONFIG, ...ENV_DEFAULTS_ONLY_CONFIG, ...SCAFFOLD_DEFAULTS_ONLY_CONFIG])')
    expect(source).toContain('pruneDefaultsOnlyConfig(path, DEAD_SCAFFOLD_FILES)')
  })

  test('leaves out what the --minimal strip reduced to the framework defaults', () => {
    expect(source).toContain('await stripFeatures(path)\n    trimDefaultsOnlyConfig(path, [...MINIMAL_DEFAULTS_ONLY_CONFIG, ...MINIMAL_OPTIONAL_CONFIG])\n    pruneDefaultsOnlyConfig(path, [...MINIMAL_DEMO_ASSETS, ...MINIMAL_BOILERPLATE_FILES, ...MINIMAL_GITHUB_FILES])')
  })

  test('turns features off and drops their migrations before provisioning migrates and seeds', () => {
    expect(source).toContain('await stripFeatures(path)')
    expect(source).toContain('await dropDisabledFeatureMigrations(path)')
    const provisioning = source.indexOf('await ensureEnv(path, options)')
    expect(source.indexOf('await stripFeatures(path)')).toBeLessThan(provisioning)
    expect(source.indexOf('await dropDisabledFeatureMigrations(path)')).toBeLessThan(provisioning)
  })

  test('installs minimal TypeScript schema migration for --minimal and squashes SQL for full apps', () => {
    const installMinimal = source.indexOf('installMinimalSchemaMigration(path)')
    const squash = source.indexOf('await squashStarterMigrations(path)')
    expect(installMinimal).toBeGreaterThan(source.indexOf('await unvendorCore(path, options'))
    expect(installMinimal).toBeLessThan(source.indexOf('await regenerateAutoImports(path, options)'))
    expect(squash).toBeGreaterThan(source.indexOf('await unvendorCore(path, options'))
    expect(squash).toBeLessThan(source.indexOf('await regenerateAutoImports(path, options)'))
    expect(squash).toBeLessThan(source.indexOf('recordScaffold(path)'))
  })

  test('installMinimalSchemaMigration replaces SQL migrations & snapshot with a clean TS Schema migration and preserves sample demo files', () => {
    const app = mkdtempSync(join(tmpdir(), 'stacks-minimal-schema-'))
    try {
      mkdirSync(join(app, 'database', 'migrations'), { recursive: true })
      mkdirSync(join(app, 'database', 'schema'), { recursive: true })
      mkdirSync(join(app, 'storage', 'framework', 'database'), { recursive: true })
      mkdirSync(join(app, 'config'), { recursive: true })
      writeFileSync(join(app, 'database', 'migrations', '0000000001-create-users-table.sql'), 'CREATE TABLE users (id INTEGER);\n')
      writeFileSync(join(app, 'database', 'migrations', '0000000002-create-teams-table.sql'), 'CREATE TABLE teams (id INTEGER);\n')
      writeFileSync(join(app, 'database', 'schema', 'sqlite-schema.sql'), 'CREATE TABLE legacy (id INTEGER);\n')
      writeFileSync(join(app, 'database', 'stacks.sqlite'), 'stale-sqlite-from-ensureEnv')
      writeFileSync(join(app, 'database', 'stacks.sqlite-wal'), 'stale-wal')
      writeFileSync(join(app, 'database', 'stacks.sqlite-shm'), 'stale-shm')
      writeFileSync(join(app, 'storage', 'framework', 'database', 'model-snapshot.sqlite.json'), '{"tables":{}}\n')
      writeFileSync(join(app, 'config', 'database.ts'), `export default {\n  default: 'sqlite',\n}\n`)

      const result = installMinimalSchemaMigration(app)
      expect(result).toEqual({
        migrationFile: MINIMAL_INITIAL_MIGRATION_FILE,
        removedSqlCount: 2,
        removedSnapshot: true,
        updatedDatabaseConfig: true,
      })

      expect(readdirSync(join(app, 'database', 'migrations'))).toEqual(['0000000001-create-users-table.ts'])
      expect(existsSync(join(app, 'database', 'schema'))).toBe(false)
      expect(existsSync(join(app, 'database', 'stacks.sqlite'))).toBe(false)
      expect(existsSync(join(app, 'database', 'stacks.sqlite-wal'))).toBe(false)
      expect(existsSync(join(app, 'database', 'stacks.sqlite-shm'))).toBe(false)
      expect(existsSync(join(app, 'storage', 'framework', 'database', 'model-snapshot.sqlite.json'))).toBe(false)

      const tsMig = readFileSync(join(app, MINIMAL_INITIAL_MIGRATION_FILE), 'utf8')
      expect(tsMig).toContain(`await Schema.create('users', (table) => {`)
      expect(tsMig).not.toContain('up(')
      expect(tsMig).not.toContain('down(')

      const dbConfig = readFileSync(join(app, 'config', 'database.ts'), 'utf8')
      expect(dbConfig).toContain(`migrationsFormat: 'ts'`)

      // Sample demo files must stay untouched by minimal pruning lists.
      const minimalPruned = new Set<string>([...MINIMAL_DEMO_ASSETS, ...MINIMAL_BOILERPLATE_FILES, ...MINIMAL_GITHUB_FILES, ...MINIMAL_OPTIONAL_CONFIG])
      for (const keep of [
        'app/Actions/NotifyUser.ts',
        'app/Actions/SendWelcomeEmail.ts',
        'app/Mail/SubscriptionConfirmation.ts',
        'resources/functions/counter.ts',
        'resources/functions/dark.ts',
        'storage/private/logo.png',
      ]) {
        expect(minimalPruned.has(keep), `${keep} should be preserved`).toBe(false)
      }
    }
    finally {
      rmSync(app, { recursive: true, force: true })
    }
  })
})

describe('the app generated files', () => {
  // Run over the real files, so a reshaped .gitignore or package.json fails here.
  test('stay out of the repository, and the postinstall script rebuilds them', () => {
    const app = mkdtempSync(join(tmpdir(), 'stacks-app-generated-'))
    try {
      copyFileSync(join(REPO, '.gitignore'), join(app, '.gitignore'))
      copyFileSync(join(REPO, 'package.json'), join(app, 'package.json'))
      for (const file of [
        'storage/framework/auto-imports/models.ts',
        'storage/framework/auto-imports/routes.ts',
        'storage/framework/server-auto-imports.json',
        'storage/framework/types/server-auto-imports.d.ts',
        'storage/framework/types/browser-auto-imports.d.ts',
        'database/types.d.ts',
        'database/migrations/0001-create-posts-table.sql',
        'storage/framework/database/model-snapshot.sqlite.json',
      ]) {
        mkdirSync(join(app, file, '..'), { recursive: true })
        writeFileSync(join(app, file), '')
      }

      expect(applyAppGeneratedFilesTemplate(app)).toEqual(['package.json', '.gitignore'])
      expect(JSON.parse(readFileSync(join(app, 'package.json'), 'utf8')).scripts.postinstall).toBe('./buddy generate:types')

      Bun.spawnSync(['git', 'init', '--quiet'], { cwd: app })
      const committable = Bun.spawnSync(['git', '-c', 'core.excludesFile=/dev/null', 'ls-files', '--others', '--exclude-standard'], { cwd: app })
        .stdout.toString().trim().split('\n').sort()
      // The model snapshot and browser-auto-imports.d.ts (pruned, not regenerated) stay.
      expect(committable).toEqual([
        '.gitignore',
        'database/migrations/0001-create-posts-table.sql',
        'package.json',
        'storage/framework/database/model-snapshot.sqlite.json',
        'storage/framework/types/browser-auto-imports.d.ts',
      ])

      expect(applyAppGeneratedFilesTemplate(app)).toEqual([])
    }
    finally {
      rmSync(app, { recursive: true, force: true })
    }
  })
})

describe('config files that only repeat the framework defaults', () => {
  test('hold nothing a new app would lose', async () => {
    // By the time --minimal leaves its files out, its strip has switched their bundle off.
    const cases = [
      ...DEFAULTS_ONLY_CONFIG.map(file => [file, {}] as const),
      ...MINIMAL_DEFAULTS_ONLY_CONFIG.map(file => [file, { enabled: false }] as const),
    ]
    for (const [file, stripped] of cases) {
      expect(readFileSync(join(REPO, file), 'utf8')).not.toMatch(/@stacksjs\/env|process\.env/)
      const key = USER_CONFIG_FILES.find(([, ...names]) => names.includes(basename(file, '.ts')))?.[0]
      expect(key).toBeDefined()
      const { default: values } = await import(join(REPO, file))
      expect((defaults as Record<string, unknown>)[key!]).toMatchObject({ ...values, ...stripped })
    }
  })

  test('are left out of a new app, and no other config file is', () => {
    const app = mkdtempSync(join(tmpdir(), 'stacks-app-config-'))
    try {
      mkdirSync(join(app, 'config'))
      for (const file of [...DEFAULTS_ONLY_CONFIG, 'config/app.ts'])
        writeFileSync(join(app, file), 'export default {}\n')

      expect(pruneDefaultsOnlyConfig(app, DEFAULTS_ONLY_CONFIG)).toEqual([...DEFAULTS_ONLY_CONFIG])
      expect(readdirSync(join(app, 'config'))).toEqual(['app.ts'])
      expect(pruneDefaultsOnlyConfig(app, DEFAULTS_ONLY_CONFIG)).toEqual([])
    }
    finally {
      rmSync(app, { recursive: true, force: true })
    }
  })

  test('env-driven defaults-only configs match framework defaults under unset env', async () => {
    for (const file of ENV_DEFAULTS_ONLY_CONFIG) {
      const key = USER_CONFIG_FILES.find(([, ...names]) => names.includes(basename(file, '.ts')))?.[0]
      expect(key).toBeDefined()
      const { default: values } = await import(join(REPO, file))
      expect((defaults as Record<string, unknown>)[key!]).toMatchObject(values)
    }
  })

  test('scaffold-only defaults configs match framework defaults too', async () => {
    // The defaults name the framework, and the checkout's directory may not: a
    // git worktree is called after its branch.
    const identity = appIdentity('stacks')
    const renderValues = (value: unknown): unknown => {
      if (typeof value === 'string') return renderTemplate(value, identity)
      if (Array.isArray(value)) return value.map(renderValues)
      if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, renderValues(v)]))
      }
      return value
    }
    for (const file of SCAFFOLD_DEFAULTS_ONLY_CONFIG) {
      const template = join(REPO, 'storage/framework/defaults/scaffold', file)
      const key = USER_CONFIG_FILES.find(([, ...names]) => names.includes(basename(file, '.ts')))?.[0]
      expect(key).toBeDefined()
      const { default: rawValues } = await import(template)
      const values = renderValues(rawValues) as Record<string, unknown>
      expect((defaults as Record<string, unknown>)[key!]).toMatchObject(values)
    }
  })

  test('dead scaffold files, minimal optional configs, and boilerplate files all exist in the repo', () => {
    for (const file of [...DEAD_SCAFFOLD_FILES, ...MINIMAL_OPTIONAL_CONFIG])
      expect(existsSync(join(REPO, file)), file).toBe(true)
    // `config/git.ts` is omitted as defaults-only, so `config/commit.ts` must read
    // `git` from `@stacksjs/config` rather than a relative `./git` import.
    expect(readFileSync(join(REPO, 'config/commit.ts'), 'utf8')).not.toMatch(/from\s+['"]\.\/git['"]/)
    for (const file of [...MINIMAL_BOILERPLATE_FILES, ...MINIMAL_GITHUB_FILES]) {
      const existsInRepo = existsSync(join(REPO, file))
        || (file.startsWith('.github/') && existsSync(join(REPO, 'storage/framework/defaults/vcs/github', file.slice('.github/'.length))))
      expect(existsInRepo, file).toBe(true)
    }
  })

  test('minimal demo assets all exist in the repository and prune cleanly', () => {
    expect(MINIMAL_DEMO_ASSETS.filter(path => !existsSync(join(REPO, path)))).toEqual([])
    const app = mkdtempSync(join(tmpdir(), 'stacks-app-demo-assets-'))
    try {
      mkdirSync(join(app, 'public/images/avatars'), { recursive: true })
      mkdirSync(join(app, 'public/images/screenshots'), { recursive: true })
      mkdirSync(join(app, 'public/images/logos'), { recursive: true })
      writeFileSync(join(app, 'public/images/avatars/avatar-1.png'), '')
      writeFileSync(join(app, 'public/images/screenshots/payroll.webp'), '')
      writeFileSync(join(app, 'public/images/background-call-to-action.jpg'), '')
      writeFileSync(join(app, 'public/images/background-faqs.jpg'), '')
      writeFileSync(join(app, 'public/images/logos/favicon.svg'), '')

      expect(pruneDefaultsOnlyConfig(app, MINIMAL_DEMO_ASSETS)).toEqual([...MINIMAL_DEMO_ASSETS])
      expect(existsSync(join(app, 'public/images/avatars'))).toBe(false)
      expect(existsSync(join(app, 'public/images/screenshots'))).toBe(false)
      expect(existsSync(join(app, 'public/images/logos/favicon.svg'))).toBe(true)
    }
    finally {
      rmSync(app, { recursive: true, force: true })
    }
  })

  test('include config/marketing.ts for a minimal app only', () => {
    const app = mkdtempSync(join(tmpdir(), 'stacks-app-config-'))
    try {
      mkdirSync(join(app, 'config'))
      writeFileSync(join(app, 'config/marketing.ts'), 'export default {}\n')

      expect(pruneDefaultsOnlyConfig(app, DEFAULTS_ONLY_CONFIG)).toEqual([])
      expect(pruneDefaultsOnlyConfig(app, MINIMAL_DEFAULTS_ONLY_CONFIG)).toEqual(['config/marketing.ts'])
      expect(existsSync(join(app, 'config/marketing.ts'))).toBe(false)
    }
    finally {
      rmSync(app, { recursive: true, force: true })
    }
  })
})

describe('the app licence', () => {
  test('is not the framework\'s', () => {
    const app = mkdtempSync(join(tmpdir(), 'stacks-app-license-'))
    try {
      copyFileSync(join(REPO, 'LICENSE.md'), join(app, 'LICENSE.md'))
      expect(removeFrameworkLicense(app)).toBe(true)
      expect(existsSync(join(app, 'LICENSE.md'))).toBe(false)

      // An app's own licence is left alone.
      writeFileSync(join(app, 'LICENSE.md'), 'Copyright (c) 2026 Someone Else\n')
      expect(removeFrameworkLicense(app)).toBe(false)
      expect(existsSync(join(app, 'LICENSE.md'))).toBe(true)
    }
    finally {
      rmSync(app, { recursive: true, force: true })
    }
  })
})

describe('the app AGENTS.md', () => {
  // The framework's own tells agents to publish as its author. Run over the
  // real file, so a reworded rule fails here instead of shipping again.
  test('does not tell an agent to publish as the framework\'s author', () => {
    const app = mkdtempSync(join(tmpdir(), 'stacks-app-agents-'))
    try {
      copyFileSync(join(REPO, 'AGENTS.md'), join(app, 'AGENTS.md'))
      const original = readFileSync(join(app, 'AGENTS.md'), 'utf8')

      expect(applyAppAgentsTemplate(app)).toBe(true)
      const agents = readFileSync(join(app, 'AGENTS.md'), 'utf8')
      expect(agents).not.toContain('chris@stacksjs.com')
      expect(agents).not.toMatch(/\bas Chris\b/)
      expect(agents).toContain(APP_PUBLISH_RULE)
      // Only that rule: the rest of the guidance is the app's too.
      expect(original.length - agents.length).toBeLessThan(400)
      expect(agents).toContain('### Requirements')
      expect(applyAppAgentsTemplate(app)).toBe(false)

      // The download carries the app starter, and then the app gets that whole.
      const starter = join('storage/framework/defaults/ai', 'AGENTS.md')
      mkdirSync(join(app, 'storage/framework/defaults/ai'), { recursive: true })
      copyFileSync(join(REPO, starter), join(app, starter))
      expect(applyAppAgentsTemplate(app)).toBe(true)
      expect(readFileSync(join(app, 'AGENTS.md'), 'utf8')).toBe(readFileSync(join(REPO, starter), 'utf8'))
      expect(readFileSync(join(app, 'AGENTS.md'), 'utf8')).toContain(APP_PUBLISH_RULE)
      expect(applyAppAgentsTemplate(app)).toBe(false)
    }
    finally {
      rmSync(app, { recursive: true, force: true })
    }
  })
})

describe('the app install registry', () => {
  const pantry = 'https://registry.pantry.dev/npm/'

  // Run over the real file, so a reshaped [install] table fails here.
  test('installs from the Pantry registry, without the framework\'s publish token', () => {
    const app = mkdtempSync(join(tmpdir(), 'stacks-app-registry-'))
    try {
      copyFileSync(join(REPO, 'bunfig.toml'), join(app, 'bunfig.toml'))

      expect(applyAppRegistryTemplate(app)).toEqual(['bunfig.toml', '.npmrc'])
      const bunfig = readFileSync(join(app, 'bunfig.toml'), 'utf8')
      expect(APP_REGISTRY_LINE).toBe(`registry = "${pantry}"`)
      expect(bunfig).not.toContain('registry.npmjs.org')
      expect(bunfig).not.toContain('BUN_AUTH_TOKEN')
      // The preloads and the hoisted linker stay.
      expect(bunfig).toContain('linker = "hoisted"')
      expect(bunfig).toContain('preload = [')
      const parsed = Bun.TOML.parse(bunfig) as { install: Record<string, unknown> }
      expect(parsed.install.registry).toBe(pantry)
      // Named too: a user-level .npmrc scope outranks a project's default registry.
      expect(parsed.install.scopes).toEqual({ '@stacksjs': pantry })
      // Pantry's installer reads .npmrc, not bunfig.toml.
      expect(readFileSync(join(app, '.npmrc'), 'utf8')).toBe(`registry=${pantry}\n@stacksjs:registry=${pantry}\n`)
      expect(applyAppRegistryTemplate(app)).toEqual([])
    }
    finally {
      rmSync(app, { recursive: true, force: true })
    }
  })

  test('adds the tables it needs and keeps every other setting', () => {
    const app = mkdtempSync(join(tmpdir(), 'stacks-app-registry-'))
    try {
      writeFileSync(join(app, 'bunfig.toml'), '[install]\nlinker = "hoisted"\n\n[install.scopes]\n"@acme" = "https://npm.acme.dev/"\n\n[test]\nroot = "tests"\n')
      writeFileSync(join(app, '.npmrc'), 'save-exact=true\nregistry=https://registry.npmjs.org/\n@stacksjs:registry=https://registry.npmjs.org/')
      expect(applyAppRegistryTemplate(app)).toEqual(['bunfig.toml', '.npmrc'])
      expect(Bun.TOML.parse(readFileSync(join(app, 'bunfig.toml'), 'utf8'))).toEqual({
        install: { registry: pantry, linker: 'hoisted', scopes: { '@stacksjs': pantry, '@acme': 'https://npm.acme.dev/' } },
        test: { root: 'tests' },
      })
      expect(readFileSync(join(app, '.npmrc'), 'utf8')).toBe(`save-exact=true\nregistry=${pantry}\n@stacksjs:registry=${pantry}`)

      writeFileSync(join(app, 'bunfig.toml'), 'preload = ["./a.ts"]\n')
      expect(applyAppRegistryTemplate(app)).toEqual(['bunfig.toml'])
      expect(Bun.TOML.parse(readFileSync(join(app, 'bunfig.toml'), 'utf8'))).toEqual({ preload: ['./a.ts'], install: { registry: pantry, scopes: { '@stacksjs': pantry } } })

      rmSync(join(app, 'bunfig.toml'))
      expect(applyAppRegistryTemplate(app)).toEqual([])
    }
    finally {
      rmSync(app, { recursive: true, force: true })
    }
  })
})

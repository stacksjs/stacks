import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PANTRY_NPM_REGISTRY } from '@stacksjs/actions/framework-registry'
import { APP_PUBLISH_RULE, FRAMEWORK_PUBLISH_RULE } from './agents-guidance'

/** The names a new app goes by, all derived from the directory `buddy new` created. */
export interface AppIdentity {
  /** The directory name, as typed: `my-app`. */
  slug: string
  /** For people: `My App`. APP_NAME, page titles, mail sender name. */
  displayName: string
  /** For hostnames and custom-element tags: lowercase letters, digits and hyphens, starting with a letter. */
  kebab: string
  /** For SQL identifiers and key prefixes: `my_app`. */
  snake: string
  /** An iOS bundle id that is valid but plainly a placeholder: `com.example.my-app`. */
  bundleId: string
}

export function appIdentity(path: string): AppIdentity {
  const slug = path.replace(/\/+$/, '').split('/').pop() || 'stacks-app'

  const words = slug.split(/[^a-z0-9]+/i).filter(Boolean)
  const displayName = words
    .map(word => `${word.charAt(0).toUpperCase()}${word.slice(1)}`)
    .join(' ') || 'My App'

  const kebab = words.join('-').toLowerCase().replace(/^[^a-z]+/, '') || 'app'

  return {
    slug,
    displayName,
    kebab,
    snake: kebab.replaceAll('-', '_'),
    bundleId: `com.example.${kebab}`,
  }
}

/** The placeholders `defaults/scaffold/config/*.ts` may use, and what each becomes. */
export function templatePlaceholders(identity: AppIdentity): Record<string, string> {
  return {
    __APP_NAME__: identity.displayName,
    __APP_SLUG__: identity.slug,
    __APP_TAG_PREFIX__: identity.kebab,
    __APP_BUNDLE_ID__: identity.bundleId,
    __APP_PACKAGE_NAME__: `com.example.${identity.snake}`,
  }
}

export function renderTemplate(source: string, identity: AppIdentity): string {
  let rendered = source
  for (const [placeholder, value] of Object.entries(templatePlaceholders(identity)))
    rendered = rendered.replaceAll(placeholder, value)
  return rendered
}

/** Config files that only repeat the framework defaults, so a new app is the same without them. */
export const DEFAULTS_ONLY_CONFIG = [
  'config/cms.ts',
  'config/commerce.ts',
  'config/compliance.ts',
  'config/debugbar.ts',
  'config/errors.ts',
  'config/feature-flags.ts',
  'config/forms.ts',
  'config/git.ts',
  'config/hashing.ts',
  'config/images.ts',
] as const

/**
 * Env-driven optional subsystem configs whose `plainEnv(...)` reads are already
 * built into `@stacksjs/config`'s framework defaults, so a new app behaves
 * identically without committing them and can run `./buddy config:publish <name>`
 * whenever it wants to customize them.
 */
export const ENV_DEFAULTS_ONLY_CONFIG = [
  'config/malware.ts',
  'config/maps.ts',
  'config/search-engine.ts',
] as const

/**
 * Config files whose app scaffold template (`defaults/scaffold/config/*.ts`)
 * only repeats the framework defaults (the framework repository's own copy
 * carries stacksjs.com settings, which `applyAppConfigTemplate` replaces first).
 */
export const SCAFFOLD_DEFAULTS_ONLY_CONFIG = [
  'config/analytics.ts',
  'config/dns.ts',
  'config/sites.ts',
  'config/socials.ts',
  'config/team.ts',
] as const

/** Dead commented-only scaffold files that `buddy doctor` warns about out of the box. */
export const DEAD_SCAFFOLD_FILES = [
  'routes/users.ts',
] as const

/** Bundle configs that only repeat the defaults once `--minimal` has switched their bundle off. */
export const MINIMAL_DEFAULTS_ONLY_CONFIG = [
  'config/marketing.ts',
] as const

/**
 * Optional subsystem and disabled-bundle configs omitted by `buddy new --minimal`
 * so a fresh minimal app starts lean. Every one can be added on demand with
 * `./buddy config:publish <name>` (or `./buddy <feature>:install` for bundles).
 */
export const MINIMAL_OPTIONAL_CONFIG = [
  'config/ai.ts',
  'config/blog.ts',
  'config/buddy-bot.ts',
  'config/cli.ts',
  'config/commit.ts',
  'config/dashboard.ts',
  'config/docs.ts',
  'config/library.ts',
  'config/logging.ts',
  'config/mobile.ts',
  'config/monitoring.ts',
  'config/notification.ts',
  'config/payment.ts',
  'config/phone.ts',
  'config/ports.ts',
  'config/query-builder.ts',
  'config/queue.ts',
  'config/realtime.ts',
  'config/remote.ts',
  'config/saas.ts',
  'config/sms.ts',
  'config/stacks.ts',
] as const

/**
 * Marketing and dashboard demo images that `scaffold-site` keeps for apps
 * shipping those bundles, but a `--minimal` app with every bundle off does not use.
 */
export const MINIMAL_DEMO_ASSETS = [
  'public/images/avatars',
  'public/images/background-call-to-action.jpg',
  'public/images/background-faqs.jpg',
  'public/images/screenshots',
] as const

/** Placeholder READMEs, empty media folders, unused docs/library stubs, and unregistered example routes dropped under `--minimal`. */
export const MINIMAL_BOILERPLATE_FILES = [
  'routes/v1.ts',
  'public/audio',
  'public/videos',
  'public/README.md',
  'public/images/README.md',
  'public/svgs/README.md',
  'app/README.md',
  'config/README.md',
  'database/README.md',
  'locales/README.md',
  'locales/de.yml',
  'routes/README.md',
  'storage/README.md',
  '.github/workflows/README.md',
  'cloud/recipes',
  '.devcontainer',
  'resources/assets/styles/docs',
  'storage/framework/browser-auto-imports.json',
  'storage/framework/libs',
  'storage/framework/types/billing.ts',
  'storage/framework/types/git.ts',
] as const

/**
 * Extra GitHub templates and optional workflows omitted under `--minimal`,
 * leaving only the core `ci.yml`, `deploy.yml`, and `buddy-bot.yml` workflows.
 */
export const MINIMAL_GITHUB_FILES = [
  '.github/ISSUE_TEMPLATE',
  '.github/labeler.yml',
  '.github/stale.yml',
  '.github/workflows/codeql.yml',
  '.github/workflows/dependency-review.yml',
  '.github/workflows/labeler.yml',
  '.github/workflows/preview.yml',
  '.github/workflows/release.yml',
] as const

export const MINIMAL_INITIAL_MIGRATION_FILE = 'database/migrations/0000000001-create-users-table.ts'

export const MINIMAL_INITIAL_MIGRATION_CONTENT = `import { Schema } from '@stacksjs/database'

export default async () => {
  await Schema.create('users', (table) => {
    table.id()
    table.uuid().nullable().unique()
    table.string('name')
    table.string('email').unique()
    table.string('password')
    table.string('avatar').nullable()
    table.timestamp('email_verified_at').nullable()
    table.rememberToken()
    table.timestamp('password_changed_at').nullable()
    table.timestamp('last_login_at').nullable()
    table.timestamp('disabled_at').nullable()
    table.timestamp('password_change_required_at').nullable()
    table.string('two_factor_secret').nullable()
    table.boolean('two_factor_enabled').default(false)
    table.bigInteger('two_factor_last_used_step').nullable()
    table.timestamps()
  })
}
`

/**
 * Replace the framework's historical SQL migration chain and 400+ KB model
 * snapshot with a single, readable, dialect-agnostic TypeScript `Schema`
 * migration (`0000000001-create-users-table.ts`) for `--minimal` apps.
 *
 * Also sets `migrationsFormat: 'ts'` in `config/database.ts` so subsequent
 * `buddy make:migration` calls generate the same clean TypeScript style.
 */
export function installMinimalSchemaMigration(root: string): {
  migrationFile: string
  removedSqlCount: number
  removedSnapshot: boolean
  updatedDatabaseConfig: boolean
} {
  const migrationsDir = join(root, 'database', 'migrations')
  let removedSqlCount = 0

  if (existsSync(migrationsDir)) {
    for (const file of readdirSync(migrationsDir)) {
      if (file.endsWith('.sql') || file.endsWith('.sql.unsupported')) {
        rmSync(join(migrationsDir, file), { force: true })
        removedSqlCount++
      }
    }
  }
  else {
    mkdirSync(migrationsDir, { recursive: true })
  }

  // Drop any SQLite schema dump and pre-minimal SQLite database left behind by
  // ensureEnv()'s pantry post-database-setup migration against the old SQL chain.
  // Without clearing the stale sqlite file, the first `./buddy migrate` after
  // `buddy new --minimal` fails with `table "users" already exists`.
  rmSync(join(root, 'database', 'schema'), { recursive: true, force: true })
  for (const sqliteFile of ['stacks.sqlite', 'stacks.sqlite-wal', 'stacks.sqlite-shm']) {
    rmSync(join(root, 'database', sqliteFile), { force: true })
  }

  // Drop the framework's 407 KB 119-model snapshot so minimal apps start clean.
  const snapshotPath = join(root, 'storage', 'framework', 'database', 'model-snapshot.sqlite.json')
  let removedSnapshot = false
  if (existsSync(snapshotPath)) {
    rmSync(snapshotPath, { force: true })
    removedSnapshot = true
  }

  writeFileSync(join(root, MINIMAL_INITIAL_MIGRATION_FILE), MINIMAL_INITIAL_MIGRATION_CONTENT, 'utf8')

  let updatedDatabaseConfig = false
  const dbConfigPath = join(root, 'config', 'database.ts')
  if (existsSync(dbConfigPath)) {
    const raw = readFileSync(dbConfigPath, 'utf8')

    if (!/\bmigrationsFormat\s*:/.test(raw) && /default:\s*[^\n]+\n/.test(raw)) {
      const next = raw.replace(
        /(default:\s*[^\n]+\n)/,
        '$1  migrationsFormat: \'ts\',\n',
      )

      if (next !== raw) {
        writeFileSync(dbConfigPath, next, 'utf8')
        updatedDatabaseConfig = true
      }
    }
  }

  return {
    migrationFile: MINIMAL_INITIAL_MIGRATION_FILE,
    removedSqlCount,
    removedSnapshot,
    updatedDatabaseConfig,
  }
}

export function pruneDefaultsOnlyConfig(root: string, files: readonly string[]): string[] {
  const removed: string[] = []

  for (const path of files) {
    const full = join(root, path)
    if (!existsSync(full))
      continue

    rmSync(full, { recursive: true, force: true })
    removed.push(path)
  }

  return removed
}

/**
 * The `.env.example` values that name stacksjs.com rather than the app, and
 * what a new app gets instead. `null` drops the line: those variables only
 * mean something on the stacks box.
 *
 * `.env` is copied from `.env.example` a step later, so rewriting the example
 * fixes both, and the example the app commits describes the app.
 */
export function appEnvValues(identity: AppIdentity): Record<string, string | null> {
  return {
    APP_NAME: `"${identity.displayName.replaceAll('"', '')}"`,
    APP_URL: `${identity.kebab}.localhost`,
    DB_DATABASE: identity.snake,
    AWS_PROFILE: '',
    MAIL_FROM_ADDRESS: `"no-reply@${identity.kebab}.localhost"`,
    QUEUE_PREFIX: `${identity.snake}:queue`,
    PREDICTHQ_DB_PASSWORD: null,
  }
}

/**
 * Rewrite `.env.example` for the new app. Only the keys `appEnvValues` names
 * are touched, and only where they are set (`KEY=...` at the start of a line),
 * so comments and every other default survive as written.
 *
 * Returns the keys it changed.
 */
export function applyAppEnvTemplate(root: string, identity: AppIdentity): string[] {
  const file = join(root, '.env.example')
  if (!existsSync(file))
    return []

  const values = appEnvValues(identity)
  const changed: string[] = []

  const lines = readFileSync(file, 'utf8').split('\n').flatMap((line) => {
    const key = /^([A-Z0-9_]+)=/.exec(line)?.[1]
    if (!key || !(key in values))
      return [line]

    changed.push(key)
    const value = values[key]
    return value === null ? [] : [`${key}=${value}`]
  })

  writeFileSync(file, lines.join('\n'))
  return changed
}

/**
 * The `package.json` keys that describe the Stacks repository rather than the
 * app, since the download IS that repository. Every app was named `stacks` at
 * the framework's version, credited its maintainer, and pointed `repository`,
 * `bugs`, `homepage` and `funding` at stacksjs/stacks - so tooling that reads
 * them (npm, GitHub's dependency graph, buddy-bot's PR links) described the
 * framework instead. `undefined` removes the key.
 */
export function appPackageValues(identity: AppIdentity): Record<string, unknown> {
  return {
    name: identity.kebab,
    version: '0.0.0',
    description: identity.displayName,
    author: undefined,
    contributors: undefined,
    funding: undefined,
    homepage: undefined,
    repository: undefined,
    bugs: undefined,
    // The app's licence is its owner's call. MIT was the framework's.
    license: undefined,
  }
}

/**
 * Rewrite `package.json` for the new app, touching only the keys
 * `appPackageValues` names and keeping the rest (scripts, dependencies,
 * engines, git hooks) in their original order. Returns the keys it changed.
 */
export function applyAppPackageTemplate(root: string, identity: AppIdentity): string[] {
  const file = join(root, 'package.json')
  if (!existsSync(file))
    return []

  const pkg = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
  const changed: string[] = []

  for (const [key, value] of Object.entries(appPackageValues(identity))) {
    if (value === undefined) {
      if (key in pkg) {
        delete pkg[key]
        changed.push(key)
      }
    }
    else if (pkg[key] !== value) {
      pkg[key] = value
      changed.push(key)
    }
  }

  // These check the framework repository's own generated files and lockfiles.
  const scripts = pkg.scripts as Record<string, string> | undefined
  const hooks = pkg['git-hooks'] as Record<string, unknown> | undefined

  for (const [group, name] of [[scripts, 'prepare'], [scripts, 'check:push'], [hooks, 'pre-push']] as const) {
    if (group && name in group) {
      delete group[name]
      changed.push(name)
    }
  }

  writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`)
  return changed
}

/**
 * Drop the framework's LICENSE.md: "MIT License, Copyright (c) 2023 Open Web
 * Foundation", which every app then claimed as its own terms and copyright
 * holder. Only that file - an app that already has its own licence keeps it.
 * Returns whether it was removed.
 */
export function removeFrameworkLicense(root: string): boolean {
  const file = join(root, 'LICENSE.md')
  if (!existsSync(file) || !readFileSync(file, 'utf8').includes('Open Web Foundation'))
    return false

  rmSync(file)
  return true
}

/**
 * Give the app the starter `AGENTS.md` instead of the framework repository's.
 *
 * The download carries the framework's own, which is about working on Stacks:
 * it tells agents to publish "to `origin/main` as Chris", to run the
 * framework's docs checks, and to test `storage/framework/core`. Every app
 * inherited it, along with its size, in every agent session. The starter
 * `buddy setup:ai` writes is about building an app.
 *
 * A download without the starter keeps the file and loses only the publishing
 * rule. Returns whether it changed the file.
 */
export function applyAppAgentsTemplate(root: string): boolean {
  const file = join(root, 'AGENTS.md')
  if (!existsSync(file))
    return false

  const raw = readFileSync(file, 'utf8')
  const starter = join(root, 'storage/framework/defaults/ai/AGENTS.md')
  const next = existsSync(starter)
    ? readFileSync(starter, 'utf8')
    : raw.replace(FRAMEWORK_PUBLISH_RULE, APP_PUBLISH_RULE)
  if (next === raw)
    return false

  writeFileSync(file, next)
  return true
}

/**
 * Replace the framework's CHANGELOG.md with an empty one for the app.
 *
 * The download carried "# Stacks Changelog": about a megabyte of the
 * framework's own release history, which every app then committed, and which
 * the app's first `release` appended its own notes onto. Returns whether a
 * changelog was replaced.
 */
export function applyAppChangelogTemplate(root: string, identity: AppIdentity): boolean {
  const file = join(root, 'CHANGELOG.md')
  if (!existsSync(file))
    return false

  writeFileSync(file, `# ${identity.displayName} Changelog\n`)
  return true
}

/** The registry line a new app's `bunfig.toml` carries. */
export const APP_REGISTRY_LINE: string = `registry = "${PANTRY_NPM_REGISTRY}/"`

/** The framework's scope, pinned to Pantry in a new app's install config. */
export const FRAMEWORK_SCOPE = '@stacksjs'

/**
 * Install the app's packages from the Pantry registry.
 *
 * The framework publishes every release to Pantry (and to npm), and Pantry's
 * `/npm/` endpoint speaks npm's registry protocol: it serves the framework's
 * packages and redirects every other name to npm. The registry itself moves,
 * because the app also depends on the unscoped `stacks` package, and the
 * `@stacksjs` scope is named as well: a user-level `.npmrc` that pins the
 * scope to npm (`@stacksjs:registry=...`, common on a machine that has
 * published Stacks packages) outranks a project's default registry but not
 * its scope entry.
 *
 * Two files, because the app has two installers. Bun reads `bunfig.toml`,
 * whose template is the framework repository's and points at npm with the
 * token the framework's release publishes with (an app has no use for it).
 * Pantry's installer reads `.npmrc`, not `bunfig.toml`. Returns the files it
 * changed.
 */
export function applyAppRegistryTemplate(root: string): string[] {
  const changed: string[] = []
  const registry = `${PANTRY_NPM_REGISTRY}/`

  const bunfigFile = join(root, 'bunfig.toml')

  if (existsSync(bunfigFile)) {
    const raw = readFileSync(bunfigFile, 'utf8')
    let next = setTomlKey(raw, 'install', 'registry', `"${registry}"`)
    next = setTomlKey(next, 'install.scopes', `"${FRAMEWORK_SCOPE}"`, `"${registry}"`)

    if (next !== raw) {
      writeFileSync(bunfigFile, next)
      changed.push('bunfig.toml')
    }
  }

  const npmrcFile = join(root, '.npmrc')
  const npmrc = existsSync(npmrcFile) ? readFileSync(npmrcFile, 'utf8') : ''
  let nextNpmrc = setNpmrcKey(npmrc, 'registry', registry)
  nextNpmrc = setNpmrcKey(nextNpmrc, `${FRAMEWORK_SCOPE}:registry`, registry)

  if (nextNpmrc !== npmrc) {
    writeFileSync(npmrcFile, nextNpmrc)
    changed.push('.npmrc')
  }

  return changed
}

// Unlike `generate:auto-imports`, it also writes `auto-imports/routes.ts` and `database/types.d.ts`.
const POSTINSTALL_SCRIPT = './buddy generate:types'

/** Rebuild the generated files on every `bun install` instead of committing them. Returns the files it changed. */
export function applyAppGeneratedFilesTemplate(root: string): string[] {
  const changed: string[] = []

  const packageFile = join(root, 'package.json')

  if (existsSync(packageFile)) {
    const pkg = JSON.parse(readFileSync(packageFile, 'utf8')) as { scripts?: Record<string, string> }

    if (pkg.scripts?.postinstall !== POSTINSTALL_SCRIPT) {
      pkg.scripts = { ...pkg.scripts, postinstall: POSTINSTALL_SCRIPT }
      writeFileSync(packageFile, `${JSON.stringify(pkg, null, 2)}\n`)
      changed.push('package.json')
    }
  }

  const gitignoreFile = join(root, '.gitignore')
  const gitignore = existsSync(gitignoreFile) ? readFileSync(gitignoreFile, 'utf8') : ''
  const missing = [
    '/storage/framework/auto-imports/',
    '/storage/framework/server-auto-imports.json',
    '/storage/framework/types/server-auto-imports.d.ts',
    '/database/types.d.ts',
  ]
    .filter(entry => !gitignore.split('\n').some(line => line.trim() === entry))

  if (missing.length > 0) {
    appendFileSync(gitignoreFile, `${gitignore === '' || gitignore.endsWith('\n') ? '' : '\n'}\n# Rebuilt by \`${POSTINSTALL_SCRIPT}\` on every \`bun install\`.\n${missing.join('\n')}\n`)
    changed.push('.gitignore')
  }

  return changed
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Set `key = value` in `[table]`, adding the key, or the table, when missing. */
function setTomlKey(raw: string, table: string, key: string, value: string): string {
  const line = `${key} = ${value}`
  const header = new RegExp(`^\\[${escapeRegExp(table)}\\][^\\n]*\\n(?:(?!\\[)[^\\n]*\\n?)*`, 'm')
  const section = raw.match(header)
  if (!section)
    return `${raw.endsWith('\n') || raw === '' ? raw : `${raw}\n`}\n[${table}]\n${line}\n`

  const existing = new RegExp(`^${escapeRegExp(key)}\\s*=.*$`, 'm')
  const body = existing.test(section[0])
    ? section[0].replace(existing, line)
    : section[0].replace(/^[^\n]*\n/, match => `${match}${line}\n`)
  return raw.replace(section[0], body)
}

/** Set `key=value` in an `.npmrc`, keeping every other line. */
function setNpmrcKey(raw: string, key: string, value: string): string {
  const existing = new RegExp(`^${escapeRegExp(key)}\\s*=.*$`, 'm')
  return existing.test(raw) ? raw.replace(existing, `${key}=${value}`) : `${raw}${raw === '' || raw.endsWith('\n') ? '' : '\n'}${key}=${value}\n`
}

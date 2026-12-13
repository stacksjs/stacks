import type { MakeOptions } from '@stacksjs/types'
import type { TemplateKey } from './templates'
import process from 'node:process'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { italic, runCommand } from '@stacksjs/cli'
import { ExitCode } from '@stacksjs/types'
import { localUrl } from '@stacksjs/config'
import { Action } from '@stacksjs/enums'
import { handleError } from '@stacksjs/error-handling'
import { log } from '@stacksjs/logging'
import { path as p, resolve } from '@stacksjs/path'
import { createFolder, doesFolderExist, writeTextFile } from '@stacksjs/storage'
import { camelCase, kebabCase, pascalCase, template } from '@stacksjs/strings'
import { runAction } from './helpers'
import {
  modelTableName,
  parseScaffoldName,
  renderStubTemplate,
  resolveScaffoldPath,
  validateDomainName,
} from './scaffold-utils'
import { CODE_TEMPLATES } from './templates'

/**
 * Tracks whether the active `make:*` invocation is a dry-run. Set by
 * the buddy-cli dispatcher before calling into any scaffolder, read by
 * `writeOrPreview()` so every file write goes through the same gate.
 */
let isDryRun = false

/**
 * Toggle dry-run mode. The buddy CLI flips this on before invoking a
 * scaffolder when the user passed `--dry-run`. Stays a module-level
 * flag (rather than threading through every signature) so existing
 * scaffolders can opt in just by switching their write call.
 */
export function setDryRun(enabled: boolean): void {
  isDryRun = Boolean(enabled)
}

export function isDryRunActive(): boolean {
  return isDryRun
}

/**
 * Helper function to generate code from templates
 */
function generateCode(templateKey: TemplateKey, ...args: any[]): string {
  return template(CODE_TEMPLATES[templateKey], ...args)
}

/**
 * Write `data` to `path`, OR — when dry-run is active — print a diff-
 * style preview to stdout without touching disk. Scaffolders should
 * funnel all file writes through this helper so a single `--dry-run`
 * flag flips them all consistently.
 */
async function writeOrPreview(path: string, data: string): Promise<void> {
  if (isDryRun) {
    const lines = data.split('\n')
    const preview = lines.slice(0, 60).map(l => `  ${l}`).join('\n')
    const truncated = lines.length > 60 ? `\n  ${italic(`… ${lines.length - 60} more lines elided`)}` : ''
    log.info(`[dry-run] would write ${path} (${lines.length} lines)`)
    process.stdout.write(`${preview}${truncated}\n\n`)
    return
  }
  mkdirSync(dirname(path), { recursive: true })
  await writeTextFile({ path, data })
}

/**
 * Helper function to create a file with generated code
 */
async function createFileWithTemplate(
  path: string,
  templateKey: TemplateKey,
  ...args: any[]
): Promise<void> {
  await writeOrPreview(path, generateCode(templateKey, ...args))
}

export async function invoke(options: MakeOptions): Promise<void> {
  if (options.component)
    await makeComponent(options)
  if (options.database)
    makeDatabase(options)
  if (options.function)
    await makeFunction(options)
  if (options.language)
    await makeLanguage(options)

  if (options.middleware)
    await createMiddleware(options)

  // if (options.migration)
  //   await migration(options)

  if (options.notification)
    await makeNotification(options)
  if (options.page)
    await makePage(options)
  if (options.stack)
    await makeStack(options)
}

export async function make(options: MakeOptions): Promise<void> {
  return await invoke(options)
}

/**
 * The `--name` a `make:*` command cannot proceed without.
 *
 * Every function here reads `options.name` and hands it straight to a path
 * builder or a log line. `MakeOptions` used to declare its flags as required,
 * which no parsed options object ever satisfied, so callers passed
 * `options` and a missing `--name` reached `italic(undefined)` and
 * wrote a file called `undefined`. The flags are optional now, which is what a
 * CLI flag is, and this is where that becomes a clear failure instead.
 */
function requireName(options: MakeOptions, what: string): string {
  const name = options.name?.trim()

  if (!name) {
    console.error(`A name is required to create a ${what}. Pass one with --name.`)
    process.exit(ExitCode.InvalidArgument)
  }

  return name
}

export async function makeAction(options: MakeOptions): Promise<void> {
  try {
    const name = requireName(options, 'action')
    log.info('Creating your action...')
    await createAction(options)
    log.success(`Created ${italic(name)} action`)
  }
  catch (error) {
    await log.error('There was an error creating your action', error)
    process.exit(ExitCode.FatalError)
  }
}

export async function makeComponent(options: MakeOptions): Promise<void> {
  try {
    const name = requireName(options, 'component')
    log.info('Creating your component...')
    await createComponent(options)
    log.success(`Created ${italic(name)} component`)
  }
  catch (error) {
    await log.error('There was an error creating your component', error)
    process.exit(ExitCode.FatalError)
  }
}

export async function createAction(options: MakeOptions): Promise<void> {
  const rawName = requireName(options, 'action')
  const parsed = parseScaffoldName(rawName, { preserveCase: true })
  const targetPath = resolveScaffoldPath(p.userActionsPath(), `${parsed.relativeStem}.ts`)

  // Honor published custom stub (`stubs/action.stub`) when present
  const customStub = renderStubTemplate('action', {
    Name: parsed.className,
    name: parsed.fileStem,
  })
  if (customStub) {
    await writeOrPreview(targetPath, customStub.content)
    return
  }

  // Pick the variant based on opt-in flags. Falls back to the bare
  // action stub when neither is set so the existing `buddy make:action
  // Foo` behavior is unchanged.
  const opts = options as MakeOptions & { withValidation?: boolean, withAuth?: boolean }
  const wantsValidation = Boolean(opts.withValidation || (options)['with-validation'])
  const wantsAuth = Boolean(opts.withAuth || (options)['with-auth'])
  const templateKey: TemplateKey = wantsValidation && wantsAuth
    ? 'actionWithBoth'
    : wantsValidation
      ? 'actionWithValidation'
      : wantsAuth
        ? 'actionWithAuth'
        : 'action'

  // `.ts`, like every other maker. Without it the scaffold wrote
  // `app/Actions/Foo` with no extension - valid TypeScript that
  // `resolveActionFile` cannot find, since it looks for `${action}.ts` or
  // `.js`. `buddy make:action Foo` therefore reported success and produced an
  // action nothing could run.
  await createFileWithTemplate(targetPath, templateKey, parsed.fileStem)
}

/**
 * Only `name` is read here, so only `name` is required. Taking the full
 * `MakeOptions` - whose members are all mandatory - meant a caller with just a
 * name (the dashboard's "new component" button) could not call this at all.
 */
export async function createComponent(options: Pick<MakeOptions, 'name'>): Promise<void> {
  const rawName = requireName(options, 'component')
  const parsed = parseScaffoldName(rawName, { preserveCase: true })
  const targetPath = resolveScaffoldPath(p.userComponentsPath(), componentFileName(parsed.relativeStem))
  await createFileWithTemplate(targetPath, 'component', parsed.fileStem)
}

export function componentFileName(name: string): string {
  return `${name}.stx`
}

export function makeDatabase(options: MakeOptions): void {
  try {
    createDatabase(options)
  }
  catch (error) {
    console.error('There was an error creating your database', error)
    process.exit(ExitCode.FatalError)
  }
}

export function createDatabase(options: MakeOptions): void {
  const name = pascalCase(options.name || 'MyModel')

  // Stacks has no standalone "create a database" step: the default SQLite
  // connection is a single file that `buddy migrate` creates on demand, and
  // every table is derived from a model. Report the real workflow instead of
  // printing a fake success message (stacksjs/stacks#2001). Uses console.log
  // (sync, flushes before exit) rather than log.info (async-buffered, can be
  // dropped by the process.exit in the umbrella `buddy make` command).
  // eslint-disable-next-line no-console
  console.log(`
  Stacks manages the database through models and migrations, so there is no separate database to create.

  To add a "${name}" table:
    1. buddy make:model ${name}
    2. buddy generate:migrations
    3. buddy migrate

  To use a different database engine or file, edit the connections in \`config/database.ts\`.
`)
}

export async function factory(options: MakeOptions): Promise<void> {
  try {
    const name = requireName(options, 'factory')
    log.info(`Creating your ${italic(name)} factory...`)
    await createFactory(options)
  }
  catch (error) {
    await log.error('There was an error creating your factory', error)
    process.exit(ExitCode.FatalError)
  }
}

export async function createFactory(options: MakeOptions): Promise<void> {
  const rawName = options.name || 'MyFactory'
  const parsed = parseScaffoldName(rawName, { suffix: 'Factory' })
  const factoryName = parsed.className

  try {
    const { path: pathHelper } = await import('@stacksjs/path')
    const factoryDir = pathHelper.userDatabasePath('factories')
    const factoryPath = resolveScaffoldPath(factoryDir, `${parsed.relativeStem}.ts`)

    // Check if factory already exists
    const file = Bun.file(factoryPath)
    if (await file.exists()) {
      log.warn(`Factory ${factoryName} already exists at ${factoryPath}`)
      return
    }

    const modelName = factoryName.replace(/Factory$/, '')
    const content = `import type { ${modelName}Model } from '@stacksjs/orm'

export function ${factoryName}(): Partial<${modelName}Model> {
  return {
    // Define your factory attributes here
  }
}

export default ${factoryName}
`

    await writeOrPreview(factoryPath, content)
    log.success(`Created factory: ${factoryPath}`)
  }
  catch (error) {
    log.error(`Failed to create factory ${factoryName}`, error)
    throw error
  }
}

export async function makeNotification(options: MakeOptions): Promise<void> {
  try {
    const name = requireName(options, 'notification')
    log.info(`Creating your ${italic(name)} notification...`)
    await createNotification(options)
    log.success(`Created ${italic(name)} notification`)
  }
  catch (error) {
    await log.error('There was an error creating your notification', error)
    process.exit(ExitCode.FatalError)
  }
}

/**
 * Scaffold a Mailable + companion stx template
 * (stacksjs/stacks#1899, A2 from #1904). Pairs:
 *
 *   app/Mail/<PascalName>.ts          ← Mailable subclass
 *   resources/emails/<kebab-name>.stx ← stx template the Mailable resolves
 *
 * The name flows through both files: PascalCase for the class, kebab-case
 * for the template (matching the convention the framework's bundled
 * emails use — `welcome.stx`, `password-reset.stx`, etc.).
 *
 * Idempotent — refuses to overwrite either file when it already exists
 * unless `options.force` is true. The reason: an accidental
 * `buddy make:mail Welcome` against a project that already has a
 * customized `Welcome` mailable would silently nuke the customization
 * otherwise.
 */
export async function createMail(options: MakeOptions & { force?: boolean }): Promise<boolean> {
  const rawName = String(options.name || '').trim()
  if (!rawName) {
    log.error('A mail name is required (e.g. `buddy make:mail OrderShipped`).')
    return false
  }
  const parsed = parseScaffoldName(rawName)
  const className = pascalCase(parsed.fileStem)
  const kebabName = kebabCase(parsed.fileStem)

  const mailRel = parsed.relDir ? `${parsed.relDir}/${className}.ts` : `${className}.ts`
  const templateRel = parsed.relDir ? `${parsed.relDir}/${kebabName}.stx` : `${kebabName}.stx`
  const mailPath = resolveScaffoldPath(p.userMailPath(), mailRel)
  const templatePath = resolveScaffoldPath(p.userEmailsPath(), templateRel)

  // Bail BEFORE writing either file so a partial scaffold can't leave
  // an orphaned class without its template (or vice versa) when the
  // user re-runs against a project that already has one of the two.
  // `console.error` (not log.error) so the message lands on stderr
  await log.flush()
  // before the upstream process.exit fires — the framework logger
  // batches via timers and can lose the final write on rapid exit.
  if (!options.force) {
    if (existsSync(mailPath)) {
      console.error(`${italic(mailPath)} already exists - re-run with --force to overwrite.`)
      return false
    }
    if (existsSync(templatePath)) {
      console.error(`${italic(templatePath)} already exists - re-run with --force to overwrite.`)
      return false
    }
  }

  if (!doesFolderExist(p.userMailPath()))
    await createFolder(p.userMailPath())
  if (!doesFolderExist(p.userEmailsPath()))
    await createFolder(p.userEmailsPath())

  try {
    await createFileWithTemplate(mailPath, 'mail', className, kebabName)
    await createFileWithTemplate(templatePath, 'mailTemplate', className, kebabName)
    return true
  }
  catch (error) {
    handleError('Error creating mailable', error)
    return false
  }
}

export async function makeMail(options: MakeOptions & { force?: boolean }): Promise<void> {
  try {
    const name = requireName(options, 'mail')
    log.info(`Creating your ${italic(name)} mailable...`)
    const ok = await createMail(options)
    if (!ok) process.exit(ExitCode.FatalError)
    log.success(`Created ${italic(pascalCase(name))} mailable + ${italic(kebabCase(name))}.stx template`)
  }
  catch (error) {
    await log.error('There was an error creating your mailable', error)
    process.exit(ExitCode.FatalError)
  }
}

export async function makePage(options: MakeOptions): Promise<void> {
  try {
    const name = requireName(options, 'page')
    log.info('Creating your page...')
    await createPage(options)
    log.success(`Created ${name} page`)
  }
  catch (error) {
    await log.error('There was an error creating your page', error)
    process.exit(ExitCode.FatalError)
  }
}

export async function createPage(options: MakeOptions): Promise<void> {
  const rawName = requireName(options, 'page')
  const parsed = parseScaffoldName(rawName, { preserveCase: true })
  const targetPath = resolveScaffoldPath(p.userViewsPath(), pageFileName(parsed.relativeStem))
  await createFileWithTemplate(targetPath, 'page', parsed.relativeStem)
}

export function pageFileName(name: string): string {
  return `${name}.stx`
}

export async function makeFunction(options: MakeOptions): Promise<void> {
  try {
    const name = requireName(options, 'function')
    log.info('Creating your function...')
    await createFunction(options)
    log.success(`Created ${name} function`)
  }
  catch (error) {
    await log.error('There was an error creating your function', error)
    process.exit(ExitCode.FatalError)
  }
}

/** As `createComponent`: the name is the only option this reads. */
export async function createFunction(options: Pick<MakeOptions, 'name'>): Promise<void> {
  const rawName = requireName(options, 'function')
  const parsed = parseScaffoldName(rawName, { preserveCase: true })
  const targetPath = resolveScaffoldPath(p.userFunctionsPath(), `${parsed.relativeStem}.ts`)
  // The template interpolates the name as a JS identifier, so a kebab-case
  // name like `hello-world` would produce invalid code (`const hello-world`).
  // The file keeps the kebab name; the identifier is camelCased.
  await createFileWithTemplate(targetPath, 'function', camelCase(parsed.fileStem))
}

export async function makeLanguage(options: MakeOptions): Promise<void> {
  try {
    const name = requireName(options, 'language')
    log.info('Creating your translation file...')
    await createLanguage(options)
    log.success(`Created ${name} translation file`)
  }
  catch (error) {
    await log.error('There was an error creating your language.', error)
    process.exit(ExitCode.FatalError)
  }
}

export async function createLanguage(options: MakeOptions): Promise<void> {
  const rawName = requireName(options, 'language')
  const parsed = parseScaffoldName(rawName, { preserveCase: true })
  const targetPath = resolveScaffoldPath(p.resourcesPath('lang'), `${parsed.relativeStem}.yml`)
  await createFileWithTemplate(targetPath, 'language', parsed.fileStem)
}

export async function makeStack(options: MakeOptions): Promise<void> {
  try {
    const rawName = requireName(options, 'stack')
    const parsed = parseScaffoldName(rawName, { preserveCase: true, allowScopedPackage: true })
    const name = parsed.relativeStem
    log.info(`Creating your ${name} stack...`)
    const stackDir = resolveScaffoldPath(process.cwd(), name)

    if (doesFolderExist(stackDir)) {
      await log.error(`Directory "${name}" already exists`)
      process.exit(ExitCode.FatalError)
    }

    // Create directory structure
    await createFolder(stackDir)
    const dirs = ['app/Actions', 'app/Models', 'config', 'database/migrations', 'resources/views', 'resources/components', 'resources/functions', 'resources/partials', 'routes', 'public']
    for (const dir of dirs) {
      await createFolder(resolve(stackDir, dir))
    }

    // Derive a short name from the package name
    const shortName = name.replace(/^@[^/]+\//, '').replace(/-stack$/, '')

    // Create package.json
    await createFileWithTemplate(resolve(stackDir, 'package.json'), 'stackPackageJson', name, shortName)

    log.success(`Successfully scaffolded your "${name}" stack`)
    log.info('')
    log.info(`  cd ${name}`)
    log.info('  # Add your models, actions, views, etc.')
    log.info('  # Push the repository, then submit its GitHub source to the Stacks registry.')
    log.info('')
    log.info('  Users install it with:')
    log.info(`  buddy add ${shortName}`)
  }
  catch (error) {
    await log.error('There was an error creating your stack', error)
    process.exit(ExitCode.FatalError)
  }
}

export async function createNotification(options: MakeOptions): Promise<boolean> {
  const rawName = requireName(options, 'notification')
  const parsed = parseScaffoldName(rawName, { preserveCase: true })
  const targetPath = resolveScaffoldPath(p.userNotificationsPath(), `${parsed.relativeStem}.ts`)
  try {
    if (options.chat)
      await createFileWithTemplate(targetPath, 'notificationChat', parsed.className)
    else if (options.sms)
      await createFileWithTemplate(targetPath, 'notificationSms', parsed.className)
    else
      await createFileWithTemplate(targetPath, 'notification', parsed.className)

    return true
  }
  catch (error) {
    handleError('Error creating notification', error)
    return false
  }
}

export function inferMigrationIntent(
  optionName: string,
  options: Pick<MakeOptions, 'create' | 'table'> = {},
): { mode: 'create' | 'table', table: string } {
  if (typeof options.create === 'string' && options.create.trim())
    return { mode: 'create', table: options.create.trim() }

  if (typeof options.table === 'string' && options.table.trim())
    return { mode: 'table', table: options.table.trim() }

  const snake = kebabCase(optionName).replace(/-/g, '_')

  const createMatch = /^create_(.+?)(?:_table)?$/.exec(snake)
  if (createMatch?.[1])
    return { mode: 'create', table: createMatch[1] }

  const alterPrepositionMatch = /^(?:add|update|alter|modify|change|drop|remove|rename)_.+_(?:to|from|in|on)_(.+?)(?:_table)?$/.exec(snake)
  if (alterPrepositionMatch?.[1])
    return { mode: 'table', table: alterPrepositionMatch[1] }

  const alterTableMatch = /^(?:update|alter|modify)_(.+?)(?:_table)?$/.exec(snake)
  if (alterTableMatch?.[1])
    return { mode: 'table', table: alterTableMatch[1] }

  return { mode: 'create', table: 'table_name' }
}

export async function resolveMigrationFormat(options: Pick<MakeOptions, 'ts' | 'schema' | 'sql'> = {}): Promise<'ts' | 'sql'> {
  if (options.ts || options.schema)
    return 'ts'
  if (options.sql)
    return 'sql'

  const envFmt = process.env.DB_MIGRATIONS_FORMAT?.trim().toLowerCase()
  if (envFmt === 'ts' || envFmt === 'typescript' || envFmt === 'schema')
    return 'ts'
  if (envFmt === 'sql')
    return 'sql'

  try {
    const { config, overridesReady } = await import('@stacksjs/config')
    await overridesReady.catch(() => {})
    const configured = (config?.database as { migrationsFormat?: string } | undefined)?.migrationsFormat?.toLowerCase()
    if (configured === 'ts')
      return 'ts'
  }
  catch { /* config unavailable in isolated tests: default to sql */ }

  return 'sql'
}

export async function createMigration(options: MakeOptions): Promise<void> {
  const optionName = options.name

  // Guarded on the value, not on `optionName[0]`: indexing an absent name
  // throws "Cannot read properties of undefined" before this line's own,
  // clearer error can be raised.
  if (!optionName)
    throw new Error('options.name is required and cannot be empty')

  parseScaffoldName(optionName, { preserveCase: true })
  const useTs = (await resolveMigrationFormat(options)) === 'ts'
  const intent = inferMigrationIntent(optionName, options)

  if (useTs) {
    const fileName = `${Date.now()}-${kebabCase(optionName)}.ts`
    const filePath = resolveScaffoldPath(p.userMigrationsPath(), fileName)
    const templateKey = intent.mode === 'table' ? 'migrationTsTable' : 'migrationTsCreate'

    try {
      await createFileWithTemplate(filePath, templateKey, intent.table)
      log.success(`Migration created: ${italic(`database/migrations/${fileName}`)}`)
    }
    catch (error: any) {
      log.error(error)
      throw error
    }
    return
  }

  const fileName = `${Date.now()}-${kebabCase(optionName)}.sql`
  const path = resolveScaffoldPath(p.userMigrationsPath(), fileName)

  // Derive the stub table from `create_<table>_table` style names or `--create`.
  // Anything else gets a placeholder the user edits before running `buddy migrate`.
  const table = intent.table
  const driver = (process.env.DB_CONNECTION || 'sqlite').toLowerCase()
  const mysqlLike = driver === 'mysql' || driver === 'singlestore'
  const tableIdentifier = mysqlLike ? `\`${table}\`` : `"${table}"`
  const primaryKey = driver === 'postgres'
    ? '"id" BIGSERIAL PRIMARY KEY'
    : mysqlLike
      ? '`id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY'
      : '"id" INTEGER PRIMARY KEY AUTOINCREMENT'

  try {
    await createFileWithTemplate(path, 'migration', tableIdentifier, primaryKey)

    log.success(`Migration created: ${italic(`database/migrations/${fileName}`)}`)

    // Said now, while the file is fresh: a global `*.sql` ignore would keep
    // it out of every commit without a word (see ignored-migrations.ts).
    const { findIgnoredMigrations, formatIgnoredMigrations } = await import('@stacksjs/database')
    if (findIgnoredMigrations().includes(fileName))
      log.warn(formatIgnoredMigrations([fileName]))
  }
  catch (error: any) {
    log.error(error)
    throw error
  }
}

export async function makeQueueTable(): Promise<void> {
  await runAction(Action.QueueTable)
}

export async function makeCertificate(): Promise<void> {
  const rawDomain = await localUrl()
  const domain = validateDomainName(rawDomain)

  log.info(`Creating SSL certificate...`)
  const created = await runCommand(['tlsx', domain], {
    cwd: p.storagePath('keys'),
  })
  if (created.isErr)
    throw created.error

  log.success('Certificate created')

  log.info(`Installing SSL certificate...`)
  const installed = await runCommand(['tlsx', '-install'], {
    cwd: p.storagePath('keys'),
  })
  if (installed.isErr)
    throw installed.error

  log.success('Certificate installed')
}

export async function createModel(options: MakeOptions): Promise<void> {
  const optionName = options.name

  // Guarded on the value, not on `optionName[0]`: indexing an absent name
  // throws "Cannot read properties of undefined" before this line's own,
  // clearer error can be raised.
  if (!optionName)
    throw new Error('options.name is required and cannot be empty')

  const parsed = parseScaffoldName(optionName)
  const name = parsed.className
  const tableName = modelTableName(name)
  const path = resolveScaffoldPath(p.userModelsPath(), `${parsed.relativeStem}.ts`)

  try {
    const customStub = renderStubTemplate('model', {
      Name: name,
      name,
      table: tableName,
    })
    if (customStub)
      await writeOrPreview(path, customStub.content)
    else
      await createFileWithTemplate(path, 'model', name, tableName)

    log.success(`Model created: ${italic(`app/Models/${parsed.relativeStem}.ts`)}`)
  }
  catch (error: any) {
    log.error(error)
    throw error
  }
}

export async function createMiddleware(options: MakeOptions): Promise<void> {
  const rawName = requireName(options, 'middleware')
  const parsed = parseScaffoldName(rawName, { preserveCase: true })
  const targetPath = resolveScaffoldPath(p.userMiddlewarePath(), `${parsed.relativeStem}.ts`)
  await createFileWithTemplate(targetPath, 'middleware', parsed.fileStem)
}

import type { ModelSource } from './model-sources'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { loadRegisteredActionResolver } from '@stacksjs/path/module-resolution'
import { path } from '@stacksjs/path'
import { getLiveTables } from './fk-audit'
import { resolveMigrationDirectory } from './migration-path'
import { declaredTableName, excludedFrameworkModels } from './model-sources'
import { extractUpSql } from './rollback'

/**
 * Model names never installed as server globals, because they would shadow a
 * JavaScript builtin. A bare `Error` in an action is the builtin, so it says
 * nothing about the `Error` model. Mirrors the blocklist in
 * `@stacksjs/server`'s auto-import generator.
 */
const BUILTIN_NAMES = new Set(['Error', 'Request', 'Response', 'URL', 'Map', 'Set', 'Object', 'Array', 'Number', 'String', 'Date', 'Promise', 'Symbol'])

/** How long boot waits for the table list before registering everything. */
const LIVE_TABLES_TIMEOUT_MS = 3000

interface MissingModel {
  name: string
  table: string
}

let assumedTables: Set<string> | undefined

/**
 * Decide which framework routes register from these tables instead of the
 * connected database's.
 *
 * For listing the routes of an app deployed somewhere else: the machine doing
 * the listing has a database of its own, and its tables say nothing about
 * production's. An empty or missing set goes back to reading the database.
 */
export function assumeRouteTables(tables: Set<string> | undefined): void {
  assumedTables = tables && tables.size > 0 ? tables : undefined
}

/**
 * The tables an app's migrations leave behind for a database, lowercased.
 *
 * Read in order, so a table that is dropped is gone and one rebuilt through a
 * temporary name keeps its own.
 */
export async function migratedTables(connection: string, from?: string): Promise<Set<string>> {
  const directory = from ?? resolveMigrationDirectory(connection, { cwd: path.projectPath() })
  const tables = new Set<string>()
  if (!existsSync(directory))
    return tables

  const name = '(?:[`"\']?\\w+[`"\']?\\.)?[`"\']?(\\w+)[`"\']?'
  const statement = new RegExp(
    `\\bCREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${name}`
    + `|\\bDROP\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?${name}`
    + `|\\bALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?${name}\\s+RENAME\\s+TO\\s+${name}`,
    'gi',
  )

  for (const file of readdirSync(directory).filter(entry => entry.endsWith('.sql')).sort()) {
    const sql = extractUpSql(readFileSync(join(directory, file), 'utf8'))
      .replace(/--[^\n]*/g, ' ')
      .replace(/\/\*[\s\S]*?\*\//g, ' ')

    for (const [, created, dropped, renamed, to] of sql.matchAll(statement)) {
      if (created) {
        tables.add(created.toLowerCase())
      }
      else if (dropped) {
        tables.delete(dropped.toLowerCase())
      }
      else if (renamed && to) {
        tables.delete(renamed.toLowerCase())
        tables.add(to.toLowerCase())
      }
    }
  }

  return tables
}

/**
 * Decide, per framework default route, whether its action can work in this app.
 *
 * `database.models.includeFrameworkDefaults: false` takes the framework's
 * models out of an app's schema, and the default route bundles went on
 * registering actions that query them. `POST /api/email/subscribe` reads
 * `Subscriber`, so in an app without a `subscribers` table it answered 500 with
 * nothing at boot, build or migrate saying why (stacksjs/stacks#2943).
 *
 * A route is withheld only when both are true: the model is out of the schema,
 * AND the live database has no table for it. Schema alone is not enough, because
 * an app that created those tables before #2220 still has them, and its routes
 * work. When the table list cannot be read, nothing is withheld and the routes
 * register exactly as they did before.
 *
 * The dependency is read from the framework action's own source: a model it
 * imports from `@stacksjs/orm` or names as a global, or a missing table it names
 * in quotes. An action the app overrides in `app/Actions` is the app's, and is
 * always admitted.
 */
export async function frameworkRouteAdmission(options: {
  excluded?: ModelSource[]
  liveTables?: () => Promise<Set<string>>
  appActionsRoot?: string
  frameworkActionsRoot?: string
  actionRegistryDirectory?: string
} = {}): Promise<((handler: string) => string | undefined) | undefined> {
  const excluded = options.excluded ?? excludedFrameworkModels()
  if (excluded.length === 0)
    return undefined

  const readTables = options.liveTables ?? (assumedTables ? async () => assumedTables! : getLiveTables)
  const live = await withTimeout(readTables(), LIVE_TABLES_TIMEOUT_MS).catch(() => undefined)
  if (!live || live.size === 0)
    return undefined

  const missing: MissingModel[] = excluded
    .map(model => ({ name: model.name, table: declaredTableName(model).toLowerCase() }))
    .filter(model => !live.has(model.table))
  if (missing.length === 0)
    return undefined

  const appActionsRoot = options.appActionsRoot ?? path.appPath('Actions')
  const frameworkActionsRoot = options.frameworkActionsRoot ?? path.frameworkPath('defaults/app/Actions')
  const registryDirectory = options.actionRegistryDirectory ?? (options.frameworkActionsRoot ? undefined : path.storagePath('framework/auto-imports'))
  const resolveRegisteredAction = registryDirectory
    ? await loadRegisteredActionResolver(registryDirectory).catch(() => undefined)
    : undefined
  const transpiler = new Bun.Transpiler({ loader: 'ts', trimUnusedImports: false })
  const verdicts = new Map<string, string | undefined>()

  return (handler: string): string | undefined => {
    if (verdicts.has(handler))
      return verdicts.get(handler)

    const verdict = judge(handler)
    verdicts.set(handler, verdict)
    return verdict
  }

  function isAppAction(file: string): boolean {
    const local = relative(appActionsRoot, file)
    return Boolean(local) && local !== '..' && !local.startsWith(`..${sep}`) && !isAbsolute(local)
  }

  function judge(handler: string): string | undefined {
    if (!handler.startsWith('Actions/'))
      return undefined

    const actionName = handler.slice('Actions/'.length).replace(/\.ts$/, '')
    if (existsSync(`${appActionsRoot}/${actionName}.ts`) || existsSync(`${appActionsRoot}/${actionName}.js`))
      return undefined

    let code: string

    try {
      // The router prefers a registered action to the vendored defaults file.
      const registered = resolveRegisteredAction?.(`Actions/${actionName}`)
      if (registered && isAppAction(registered))
        return undefined

      const file = registered ?? `${frameworkActionsRoot}/${actionName}.ts`
      code = transpiler.transformSync(readFileSync(file, 'utf8'))
    }
    catch {
      return undefined
    }

    const fromOrm = ormImports(code)
    const needs = missing.filter(model =>
      fromOrm.has(model.name)
      || (!BUILTIN_NAMES.has(model.name) && namesModel(code, model.name))
      || new RegExp(`['"\`]${escapeRegExp(model.table)}['"\`]`).test(code),
    )
    if (needs.length === 0)
      return undefined

    return needs.map(model => `${model.name} (table "${model.table}" does not exist)`).join(', ')
  }
}

/**
 * Whether transpiled code uses the name as a value. `Product:` is a key in an
 * object, such as the dashboard search's icon for each model, and queries
 * nothing; the transpiler writes a ternary's as `Product :`.
 */
function namesModel(code: string, name: string): boolean {
  return new RegExp(`\\bcase ${name}:|\\b${name}\\b(?!:)`).test(code)
}

/** Names an action imports from `@stacksjs/orm` or one of its subpaths. */
function ormImports(code: string): Set<string> {
  const names = new Set<string>()

  for (const match of code.matchAll(/import\s*\{([^}]*)\}\s*from\s*["']@stacksjs\/orm(?:\/[^"']*)?["']/g)) {
    for (const specifier of (match[1] ?? '').split(',')) {
      const name = specifier.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0]?.trim()
      if (name)
        names.add(name)
    }
  }

  return names
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let cancel = (): void => {}
  const timeout = new Promise<undefined>((resolve) => {
    const timer = setTimeout(resolve, ms)
    cancel = () => clearTimeout(timer)
  })
  return Promise.race([promise, timeout]).finally(() => cancel())
}

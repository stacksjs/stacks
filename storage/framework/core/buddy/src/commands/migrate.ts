import type { CLI, MigrateOptions } from '@stacksjs/types'
import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { dirname, relative } from 'node:path'
import process from 'node:process'
import { confirm, intro, log, onUnknownSubcommand, outro, text } from "@stacksjs/cli"
import { Action } from '@stacksjs/enums'
import { hasTTY, isCI } from '@stacksjs/env'
import { appPath, frameworkPath, frameworkRuntimePath } from '@stacksjs/path'
import { ExitCode } from '@stacksjs/types'
import { preflightDatabase } from '../database-preflight'
import { loadSeeders } from '../seeding'
import { DDL_CONSTRAINT_OVERRIDE_ENV, DIALECT_OVERRIDE_ENV, auditDdlConstraints, auditMigrationCorpus, dialectCapabilities, formatDdlConstraintError, formatMigrationDialectError, isLibsqlDriver, relativeMigrationDirectory, resolveMigrationDirectory, stripSqlNoise } from '@stacksjs/database'
import { resultFailed } from '../result'

// Lazy-load @stacksjs/actions to keep `buddy --help` cheap. The barrel
// pulls in the database driver setup transitively, which we don't want
// happening just to render the help screen.
let _runAction: typeof import('@stacksjs/actions').runAction | undefined

async function runAction(...args: Parameters<typeof import('@stacksjs/actions').runAction>): ReturnType<typeof import('@stacksjs/actions').runAction> {
  if (!_runAction) _runAction = (await import('@stacksjs/actions')).runAction
  return _runAction(...args)
}

/**
 * File-based migration lock so two `buddy migrate` runs can't race each
 * other on the same database. Returns a `release()` callback even when
 * the lock isn't acquired so callers don't have to special-case.
 *
 * O_EXCL guarantees we either create the lockfile atomically or fail —
 * this is the standard "single-writer" pattern that doesn't depend on
 * any DB-level advisory lock and works on every supported OS.
 */
function reclaimStaleMigrateLock(lockFile: string): boolean {
  try {
    const raw = readFileSync(lockFile, 'utf8')
    const parsed = JSON.parse(raw) as { pid?: unknown, host?: unknown }

    if (parsed.host === hostname() && typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
      try {
        process.kill(parsed.pid, 0)
        return false // Owner is alive on this host
      }
      catch (err) {
        if ((err as { code?: string }).code === 'EPERM')
          return false

        rmSync(lockFile, { force: true })
        return true
      }
    }
    // Legacy/empty or foreign lock older than 10 minutes
    if (Date.now() - statSync(lockFile).mtimeMs > 10 * 60_000) {
      rmSync(lockFile, { force: true })
      return true
    }
  }
  catch {
    try {
      if (Date.now() - statSync(lockFile).mtimeMs > 10 * 60_000) {
        rmSync(lockFile, { force: true })
        return true
      }
    }
    catch {
      return true
    }
  }

  return false
}

function acquireMigrationLock(): { acquired: boolean, release: () => void } {
  const overridePath = process.env.STACKS_MIGRATIONS_LOCK_PATH?.trim()
  const lockFile = overridePath || `${frameworkRuntimePath()}/migrations.lock`
  const lockDir = dirname(lockFile)
  const token = `${process.pid}-${Date.now()}-${randomUUID()}`

  const tryOpen = (): boolean => {
    if (!existsSync(lockDir)) mkdirSync(lockDir, { recursive: true })
    const fd = openSync(lockFile, 'wx')

    try {
      writeFileSync(fd, JSON.stringify({ pid: process.pid, host: hostname(), token, startedAt: new Date().toISOString() }))
    }
    finally {
      try { closeSync(fd) } catch { /* ignore */ }
    }

    return true
  }

  let acquired = false

  try {
    acquired = tryOpen()
  }
  catch {
    if (reclaimStaleMigrateLock(lockFile)) {
      try {
        acquired = tryOpen()
      }
      catch {
        acquired = false
      }
    }
  }

  if (!acquired) {
    return {
      acquired: false,
      release: () => {/* never acquired, nothing to free */},
    }
  }

  let released = false
  const release = (): void => {
    if (released) return

    released = true
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
    process.off('exit', release)

    try {
      const parsed = JSON.parse(readFileSync(lockFile, 'utf8')) as { token?: unknown }
      if (parsed.token === token)
        rmSync(lockFile, { force: true })
    }
    catch {
      /* already removed or unreadable */
    }
  }
  const onSignal = (): void => {
    release()
    process.exit(ExitCode.FatalError)
  }
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)
  process.on('exit', release)

  return { acquired: true, release }
}

/**
 * Bootstrap the database once, in the parent process, before any command that
 * needs one touches the server.
 *
 * `migrate` reaches the database from several independent places (the auth
 * tables, the notification tables, the RBAC tables, and the numbered
 * migrations in the action subprocess). Each one used to discover a missing or
 * unreachable database on its own and report it separately, so a single root
 * cause produced a wall of near-identical errors with no obvious first line.
 * Doing it here means the user gets exactly one message, and it arrives before
 * anything destructive is attempted.
 *
 * Fatal by design: there is nothing useful any of those steps can do without a
 * database, and continuing only buries the real reason.
 */
async function ensureDatabaseOrExit(): Promise<void> {
  try {
    const { ensureDatabaseReady } = await import('@stacksjs/database')
    await ensureDatabaseReady()
  }
  catch (error) {
    // syncError, not the async log.error: process.exit fires before an async
    // logger flushes, which would exit 1 with no message at all.
    log.syncError(error instanceof Error ? error.message : String(error))
    process.exit(ExitCode.FatalError)
  }
}

/**
 * Read + clear the marker file the migration subprocess wrote to
 * communicate how many migrations actually ran. Returns `null` when
 * the file is missing or malformed — callers fall back to the
 * generic outro in that case.
 *
 * The subprocess writes this from `runDatabaseMigration` in
 * `@stacksjs/database`. We delete after reading so a later command
 * doesn't see stale state.
 */
function readMigrateMarker(): { appliedCount: number } | null {
  const file = frameworkRuntimePath('last-migrate-result.json')
  if (!existsSync(file)) return null

  try {
    const raw = readFileSync(file, 'utf8')
    const parsed = JSON.parse(raw) as { appliedCount?: unknown }
    const n = typeof parsed.appliedCount === 'number' ? parsed.appliedCount : null
    if (n === null || !Number.isFinite(n)) return null

    return { appliedCount: Math.max(0, Math.floor(n)) }
  }
  catch {
    return null
  }
  finally {
    try { rmSync(file, { force: true }) } catch { /* ignore */ }
  }
}

/**
 * Count model files in a directory (recursively)
 */
function countModelFiles(dir: string): number {
  if (!existsSync(dir)) {
    return 0
  }

  let count = 0
  const entries = readdirSync(dir, { withFileTypes: true })

  for (const entry of entries) {
    if (entry.isDirectory()) {
      count += countModelFiles(`${dir}/${entry.name}`)
    }
    else if (entry.name.endsWith('.ts') && !entry.name.startsWith('.') && !entry.name.startsWith('index')) {
      count++
    }
  }

  return count
}

/**
 * Check if models exist in either user directory or defaults directory
 */
function validateModelsExist(): { valid: boolean, error?: string } {
  const userModelsPath = appPath('Models')
  const defaultModelsPath = frameworkPath('defaults/app/Models')

  const userModelCount = countModelFiles(userModelsPath)
  const defaultModelCount = countModelFiles(defaultModelsPath)

  if (userModelCount === 0 && defaultModelCount === 0) {
    return {
      valid: false,
      error: 'No models found. Please create models in app/Models or ensure framework defaults exist.',
    }
  }

  return { valid: true }
}

/**
 * Refuse to replay a migration corpus against a database it was not written
 * for.
 *
 * Stacks ships ONE set of migration files under `database/migrations`, emitted
 * for a single dialect, and `buddy new` copies them verbatim into every new
 * project. Setting DB_CONNECTION=postgres therefore used to fail with a raw
 * `syntax error at or near "AUTOINCREMENT"` on file 1 of 121, which says
 * nothing about the actual cause.
 *
 * Checked in the parent, before the migrate:fresh drop confirmation and before
 * any action subprocess starts, so a mismatch cannot drop the framework tables
 * and only then discover it has nothing to rebuild them with.
 */
export function validateMigrationDialect(
  cwd: string = process.cwd(),
  options: { driver?: string, only?: readonly string[] } = {},
): { valid: boolean, error?: string } {
  // `driver` is passed explicitly by the deploy preflight, which has to audit
  // the connection each SITE will run with (resolved from its env and
  // .env.<environment>) rather than whatever DB_CONNECTION happens to be set in
  // the operator's shell. Defaults to the ambient value for every other caller.
  const driver = String(options.driver || process.env.DB_CONNECTION || 'sqlite').toLowerCase()
  const dir = resolveMigrationDirectory(driver, { cwd })
  const relativeDir = relativeMigrationDirectory(dir, cwd)

  // Check 1: is this corpus written for a different DATABASE?
  //
  // Every MySQL-wire dialect (singlestore, vitess) shares MySQL's syntax, so
  // they collapse onto the mysql marker set. Anything without a SQL migration
  // target (dynamodb, browser) resolves to neither branch and is skipped.
  if (process.env[DIALECT_OVERRIDE_ENV] !== '1') {
    const caps = dialectCapabilities(driver)
    const target = caps.wire === 'mysql' ? 'mysql' : caps.wire === 'postgres' ? 'postgres' : 'sqlite'

    if (driver === 'sqlite' || driver === 'postgres' || caps.wire === 'mysql' || isLibsqlDriver(driver)) {
      // `only` scopes the audit to what this run will execute. Absent for
      // `migrate:fresh`, which re-runs the corpus from an empty database, and
      // for the deploy preflight, which cannot read the target's ledger.
      const audit = auditMigrationCorpus({ dir, target, only: options.only })
      if (!audit.empty && audit.incompatible.length > 0)
        return { valid: false, error: formatMigrationDialectError(audit, target, relativeDir) }
    }
  }

  // Check 2: does this corpus use a FEATURE the engine does not implement?
  //
  // Distinct from check 1 and invisible to it. `FOREIGN KEY` is valid MySQL
  // syntax, so a MySQL corpus pointed at Vitess or SingleStore passes the
  // dialect audit cleanly and then fails mid-migration on the first
  // constraint, with tables already created.
  if (process.env[DDL_CONSTRAINT_OVERRIDE_ENV] !== '1') {
    const constraints = auditDdlConstraints({ dir, dialect: driver })
    if (!constraints.empty && constraints.violations.length > 0)
      return { valid: false, error: formatDdlConstraintError(constraints, driver, relativeDir) }
  }

  return { valid: true }
}

/**
 * Post-migrate schema drift probe.
 *
 * The companion to {@link reportMissingForeignKeys}, and the one that catches
 * the quieter failure. `migrate` decides what to do by asking which migration
 * FILES have not executed, never whether the database resembles the models. A
 * database created from an older, wrong migration set therefore reports
 * "nothing to migrate — your database is already up to date" on every run while
 * its columns are wrong, and a corrected `CREATE TABLE IF NOT EXISTS` deploys
 * as a no-op against it.
 *
 * Two of those reached production on one app: a JSON column in varchar(255) and
 * a money column in integer, which stored 99.5 as 100. Nothing in the stack
 * said a word.
 *
 * A warning rather than a failure. Drift is usually the operator's to schedule
 * — repairing it can mean rewriting a table — and a migrate that refuses to
 * exit 0 over it would block deploys that are otherwise fine. The point is that
 * it is no longer invisible.
 */
async function reportSchemaDrift(): Promise<boolean> {
  try {
    const { auditSchemaDrift, formatSchemaDrift } = await import('@stacksjs/database')

    const drift = await auditSchemaDrift()
    if (drift.skipped || drift.clean)
      return true

    log.warn(await formatSchemaDrift(drift))
    return false
  }
  catch (err) {
    log.debug(`[migrate] schema drift check skipped: ${err instanceof Error ? err.message : String(err)}`)
    return true
  }
}

/**
 * Tables the recorded migrations created that the database no longer has.
 *
 * The model probe above only knows `app/Models`; this asks the ledger, so a
 * framework table, or any table in an app without models of its own, cannot
 * go missing unreported (stacksjs/stacks#2860). Returns whether none are.
 */
async function reportMissingRecordedTables(): Promise<boolean> {
  try {
    const { missingRecordedTables } = await import('@stacksjs/database')
    const missing = await missingRecordedTables()
    if (missing.length === 0)
      return true

    log.warn(
      `${missing.length} table${missing.length === 1 ? '' : 's'} the migrations table says ${missing.length === 1 ? 'was' : 'were'} created ${missing.length === 1 ? 'is' : 'are'} missing from the database: `
      + `${missing.slice(0, 10).join(', ')}${missing.length > 10 ? `, +${missing.length - 10} more` : ''}.`,
    )
    return false
  }
  catch (err) {
    log.debug(`[migrate] recorded-table check skipped: ${err instanceof Error ? err.message : String(err)}`)
    return true
  }
}

/**
 * What to do about drift that a plain `buddy migrate` will not repair.
 *
 * Said wherever drift is reported, so neither the preview nor the run ends on
 * a line that reads as "all good" (stacksjs/stacks#2860).
 */
function logDriftRemedy(): void {
  log.info('`buddy migrate` only runs files the migrations table does not list, so it will not repair this on its own.')
  log.info('  A table that is missing although its migration is recorded: `./buddy migrate:status --reconcile --requeue-reverted`, then `./buddy migrate`.')
  log.info('  Anything else: `./buddy migrate:status` compares the corpus, the ledger and the live schema. Pass --strict to fail on drift in CI.')
}

/**
 * Migration files git ignores, and so will never reach CI or the deploy —
 * typically through a global `*.sql` ignore. See ignored-migrations.ts.
 * Returns whether none are.
 */
async function reportIgnoredMigrations(): Promise<boolean> {
  try {
    const { findIgnoredMigrations, formatIgnoredMigrations } = await import('@stacksjs/database')
    const ignored = findIgnoredMigrations()
    if (!ignored.length)
      return true

    log.warn(formatIgnoredMigrations(ignored))
    return false
  }
  catch (err) {
    log.debug(`[migrate] ignored-migration check skipped: ${err instanceof Error ? err.message : String(err)}`)
    return true
  }
}

/**
 * Migration files that share an ordinal. `--strict` refuses any; otherwise a
 * group with a generated file in it is a warning, since that is two branches
 * that each generated the same number, and the runner will order them by the
 * alphabet rather than by intent. Returns whether the command may go on.
 */
async function reportDuplicateMigrationNumbers(options: { strict: boolean }): Promise<boolean> {
  try {
    const { activeMigrationDirectory, duplicateMigrationOrdinalsIn } = await import('@stacksjs/database')
    const groups = duplicateMigrationOrdinalsIn(await activeMigrationDirectory())
    const reported = options.strict ? groups : groups.filter(group => group.generated)
    if (reported.length === 0)
      return true

    const lines = reported.slice(0, 10).map(group => `  • ${group.ordinal}: ${group.files.join(', ')}`)
    if (reported.length > 10)
      lines.push(`  • … +${reported.length - 10} more`)
    const message = `${reported.length} migration number${reported.length === 1 ? ' is' : 's are'} used by more than one file:\n${lines.join('\n')}`
    const remedy = '  The runner orders same-numbered files alphabetically, not by intent. Renumber the file(s) nothing has applied yet past the highest number, or regenerate them with `./buddy generate:migrations`.'

    if (options.strict) {
      log.syncError(`--strict: ${message}\n${remedy}`)
      return false
    }

    log.warn(message)
    log.info(remedy)
    return true
  }
  catch (err) {
    log.debug(`[migrate] duplicate migration number check skipped: ${err instanceof Error ? err.message : String(err)}`)
    return true
  }
}

/**
 * Migration files no generator wrote. Every schema change is meant to come
 * from the models; a hand-written file is drift the models cannot see. Listed
 * in full by `migrate:status`; here, one line. Returns whether there are none.
 */
async function reportHandWrittenMigrations(options: { list?: boolean } = {}): Promise<boolean> {
  try {
    const { handWrittenMigrations } = await import('@stacksjs/database')
    const { files } = await handWrittenMigrations()
    if (files.length === 0)
      return true

    log.warn(
      `${files.length} hand-written migration${files.length === 1 ? '' : 's'} - no \`-- qb:generated\` marker, so the models do not describe ${files.length === 1 ? 'it' : 'them'}`
      + `${options.list ? `:\n${files.slice(0, 20).map(file => `  • ${file}`).join('\n')}${files.length > 20 ? `\n  • … +${files.length - 20} more` : ''}` : ' (`./buddy migrate:status` lists them).'}`,
    )
    log.info('  Move the change into app/Models and regenerate (`./buddy migrate:regenerate`), or allow the file in database.safety.allowHandWrittenMigrations.')
    return false
  }
  catch (err) {
    log.debug(`[migrate] hand-written migration check skipped: ${err instanceof Error ? err.message : String(err)}`)
    return true
  }
}

/**
 * `--strict` (or STACKS_MIGRATE_STRICT=1): drift, ignored or hand-written
 * migrations, and two files sharing a number fail the command instead of
 * warning. For CI, where a missing table is a build
 * to stop rather than a message to scroll past. Deploys keep the warning:
 * repairing drift is the operator's to schedule.
 */
/**
 * Whether a `buddy migrate` run derives new migrations from the models.
 *
 * `--generate` and `--no-generate` decide outright. With neither, only an
 * interactive run generates: there a developer sees the files appear and
 * commits them, while in CI or on a deploy box a generated file is a schema
 * change nobody reviewed, applied in the same breath (stacksjs/stacks#2948).
 */
export function generatesMigrations(flag: boolean | undefined, interactive: boolean): boolean {
  return flag ?? interactive
}

/**
 * Every ledger row a reconcile changed, by name.
 *
 * Counts alone hid what happened: a run reported "Repointed 1" and "Pruned 1"
 * while the ledger lost four rows and gained six (stacksjs/stacks#3163). A
 * change to the ledger decides what the next migrate runs, so each one is
 * named, never summarised.
 */
function logLedgerChanges(fixed: {
  retired: readonly string[]
  remapped: ReadonlyArray<{ from: string, to: string }>
  recorded: readonly string[]
  pruned: readonly string[]
  requeued: readonly string[]
}, level: 'success' | 'info'): void {

  const changes: Array<[string, string[]]> = [
    [`Retired ${fixed.retired.length} ledger row(s) for migrations a regeneration replaced:`, [...fixed.retired]],
    [`Repointed ${fixed.remapped.length} ledger row(s) at their renumbered file:`, fixed.remapped.map(r => `${r.from} -> ${r.to}`)],
    [`Recorded ${fixed.recorded.length} migration(s) the schema already reflects, so they will not run:`, [...fixed.recorded]],
    [`Pruned ${fixed.pruned.length} duplicate ledger row(s); each stays recorded under its current name:`, [...fixed.pruned]],
    [`Un-recorded ${fixed.requeued.length} migration(s) so the next \`./buddy migrate\` rebuilds the missing table(s):`, [...fixed.requeued]],
  ]

  for (const [heading, rows] of changes) {
    if (rows.length === 0) continue

    log[level](heading)
    for (const row of rows) log.info(`      ${row}`)
  }
}

function strictMode(options: { strict?: boolean }): boolean {
  return options.strict === true || process.env.STACKS_MIGRATE_STRICT === '1'
}

/**
 * Add the enum labels the models declare and the database lacks.
 *
 * `migrate` decides what to run by file name, so a label added to a migration
 * after it ran never reaches a database that already ran it, and the column
 * drift probe compares types, not labels. ReviewOS lived with this for ten
 * weeks: `workflows_state_type` had no 'removed', and listing a repository's
 * workflows was a 500. Adding a label cannot lose data, so it is made here
 * rather than reported; the rest of `migrate:align`'s plan stays opt-in.
 */
async function addMissingEnumLabels(): Promise<void> {
  try {
    const { alignSchema, ensureDatabaseConfigLoaded, ENUM_ALIGN_KINDS, resolvedDatabaseConfig } = await import('@stacksjs/database')
    await ensureDatabaseConfigLoaded()
    if (resolvedDatabaseConfig().driver !== 'postgres') return

    const result = await alignSchema({ apply: true, only: ENUM_ALIGN_KINDS })
    for (const action of result.plan.actions)
      log.info(`  ${action.detail}`)
    if (result.applied.length > 0)
      log.success(`Added ${result.applied.length} enum label${result.applied.length === 1 ? '' : 's'} the models declare and the database was missing.`)
  }
  catch (err) {
    log.warn(`Could not check enum labels against the models: ${err instanceof Error ? err.message : String(err)}`)
  }
}

/**
 * Post-migrate FK integrity probe (stacksjs/stacks#1915 D-5).
 *
 * Catches the silent "you flipped DB_CONNECTION but the FKs didn't
 * follow" failure mode while the user is still at the `migrate` step,
 * which is the highest-context moment to surface it. Treats audit
 * failure as a non-fatal warning so a misconfigured DB driver or a
 * missing introspection permission doesn't break the migrate command —
 * the user can always run `buddy doctor` for the structured view.
 */
async function reportMissingForeignKeys(): Promise<void> {
  try {
    const { auditForeignKeys } = await import('@stacksjs/database')
    const result = await auditForeignKeys()

    // FKs on tables that were never created are not a migrate-time finding:
    // the commonest cause is a disabled feature, whose migrations this very
    // command gated out and already logged. Kept at debug so the set is still
    // reachable when something else is going on.
    if (result.absentTable.length > 0) {
      log.debug(
        `[migrate] ${result.absentTable.length} declared foreign key(s) belong to tables that are not in this database `
        + `(${[...new Set(result.absentTable.map(fk => fk.fromTable))].join(', ')}); not reported as missing.`,
      )
    }

    if (result.missing.length === 0) return

    const sample = result.missing
      .slice(0, 5)
      .map(fk => `  • ${fk.fromTable}.${fk.fromColumn} → ${fk.toTable}.${fk.toColumn} (${fk.model})`)
      .join('\n')
    const more = result.missing.length > 5 ? `\n  + ${result.missing.length - 5} more - run \`./buddy doctor\` for the full list.` : ''
    log.warn(
      `${result.missing.length} of ${result.declared.length} declared foreign keys are missing from the live schema:\n${sample}${more}\n`
      + `The model-backed create migrations may be stale for this database - run \`./buddy migrate:fresh\` to regenerate and replay them from the model attributes (this resets data).`,
    )
  }
  catch (err) {
    log.debug(`[migrate] FK integrity check skipped: ${err instanceof Error ? err.message : String(err)}`)
  }
}

/**
 * Post-migrate orphan-row scan (stacksjs/stacks#1951, follow-up from #1957).
 *
 * SQLite now boots with `foreign_keys = ON`, so a database written under the
 * old `foreign_keys = OFF` default can carry child rows pointing at parents
 * that no longer exist. Those orphans turn previously-working deletes/inserts
 * into runtime FK failures. `buddy doctor` already surfaces them, but migrate
 * is the highest-context moment — it's the step that first flips enforcement on
 * against the legacy data — so warn here too. Read-only (`PRAGMA
 * foreign_key_check`) and non-fatal: a failed scan must never break migrate,
 * and we never delete data (the operator cleans up manually).
 */
async function reportFkOrphans(): Promise<void> {
  try {
    const { findFkOrphans } = await import('@stacksjs/database')
    const result = await findFkOrphans()
    if (!result.supported || result.total === 0) return

    const sample = result.orphans
      .slice(0, 5)
      .map(o => `  • ${o.table}.${o.column} → ${o.parent} (${o.count} row${o.count === 1 ? '' : 's'})`)
      .join('\n')
    const more = result.orphans.length > 5 ? `\n  + ${result.orphans.length - 5} more - run \`./buddy doctor\` for the full list.` : ''
    const first = result.orphans[0]!
    log.warn(
      `${result.total} row${result.total === 1 ? '' : 's'} violate foreign keys (orphaned parents), now that SQLite enforces \`foreign_keys = ON\`:\n${sample}${more}\n`
      + `These were written under the old \`foreign_keys = OFF\` default (#1951). Review and clean up manually - e.g. `
      + `DELETE FROM ${first.table} WHERE ${first.column} IS NOT NULL AND ${first.column} NOT IN (SELECT id FROM ${first.parent}). migrate never deletes data.`,
    )
  }
  catch (err) {
    log.debug(`[migrate] FK orphan scan skipped: ${err instanceof Error ? err.message : String(err)}`)
  }
}

interface MigrationOpLike {
  kind: string
  table: string
  column?: string
  from?: string
  to?: string
  destructive: boolean
  /**
   * What the generator changed from what the model asked for, and why - for
   * now, a NOT NULL column with no default added to an existing table, which
   * is emitted nullable because the rows already there have no value for it.
   */
  warning?: string
}

/** Human-readable one-liner for a pending operation. */
function describeOp(op: MigrationOpLike): string {
  switch (op.kind) {
    case 'drop_table':
      return `drop table "${op.table}" (all rows lost)`
    case 'drop_column':
      return `drop column "${op.table}"."${op.column}" (column data lost)`
    case 'modify_column':
      return `change type of "${op.table}"."${op.column}" (possible data loss)`
    case 'rebuild_table':
      // Deliberately not "(type/constraint change)". SQLite rebuilds a table for
      // several reasons — a changed column type, a changed foreign key, or the
      // removal of a constrained column — and nothing here computed which one it
      // was. Asserting the wrong one sent an operator looking for a type change
      // that did not exist, against SQL that rebuilt the table byte-identically
      // (stacksjs/stacks#2351). Name the operation, not a guess at its cause.
      return `rebuild table "${op.table}" (SQLite rebuilds in place; compare the SQL below against the live schema)`
    case 'rename_column':
      return `rename "${op.table}"."${op.from}" → "${op.to}"`
    case 'rename_table':
      return `rename table "${op.from}" → "${op.to}"`
    case 'add_enum_value':
      return `add value(s) to the enum type of "${op.table}"."${op.column}"`
    case 'create_enum':
      return `create the enum type for "${op.table}"${op.column ? `."${op.column}"` : ''}`
    default:
      return `${op.kind} on "${op.table}"${op.column ? `."${op.column}"` : ''}`
  }
}

/**
 * Explain a proposed change when there is no baseline to have proposed it from.
 *
 * The differ compares models against `<snapshotDir>/model-snapshot.<dialect>.json`.
 * With that file absent it re-derives the baseline every run, so the same change
 * is proposed on every deploy and applying it fixes exactly one release. On a
 * Capistrano-style layout the snapshot is absent by construction: each deploy is a
 * fresh `releases/<sha>` directory and the default path lives inside it.
 *
 * Nothing named the file, so the failure looked like a schema that would not
 * converge rather than a baseline that was never there (stacksjs/stacks#2351).
 */
async function missingBaselineNote(): Promise<string | undefined> {
  try {
    const { resolveSnapshotDirectory, snapshotDirectoryIsShared } = await import('@stacksjs/database')
    const dir = resolveSnapshotDirectory()
    if (existsSync(dir) && readdirSync(dir).some(f => /^model-snapshot\.\w+\.json$/.test(f)))
      return undefined

    return `No model snapshot in ${dir}, so this change was derived without a baseline and will be `
      + `proposed again on the next run.${snapshotDirectoryIsShared()
        ? ' DB_SNAPSHOT_PATH points there; check the directory exists and is writable.'
        : ' If each deploy runs from a new directory, point DB_SNAPSHOT_PATH at a shared one that survives the release.'}`
  }
  catch (error) {
    log.debug(`[migrate] baseline check skipped: ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
}

/**
 * Decide what happens to destructive schema changes. `apply` includes them;
 * `hold` generates and applies everything else and leaves them pending.
 *
 * Runs in the interactive PARENT process (the migrate action subprocess has no
 * TTY), previewing the pending operations without applying.
 *
 * Declining, or having nobody to ask, used to cancel the whole migration, so
 * a leftover table no model describes blocked every later change until
 * someone agreed to delete it. The safe part now goes ahead either way.
 */
async function confirmDestructiveMigrations(opts: { force?: boolean, fromDb?: boolean, applyRenames?: boolean }): Promise<'apply' | 'hold'> {
  let operations: MigrationOpLike[] = []

  try {
    const { previewPendingMigrations } = await import('@stacksjs/database')
    operations = (await previewPendingMigrations({ fromDb: opts.fromDb, applyRenames: opts.applyRenames })) as MigrationOpLike[]
  }
  catch (error) {
    // If preview fails we can't classify changes — don't block; the real
    // generate runs next with full error handling.
    log.debug(`Migration preview unavailable: ${error instanceof Error ? error.message : String(error)}`)
    return 'apply'
  }

  // Report data-preserving renames so the user knows data was kept.
  const renames = operations.filter(o => o.kind === 'rename_column' || o.kind === 'rename_table')
  for (const r of renames)
    log.info(`Detected ${describeOp(r)} - applying as a rename (data preserved). Use --no-rename to drop + add instead.`)

  // Where the generated SQL differs from what the model asked for - a NOT NULL
  // column added nullable - say so before it is written, not after.
  for (const op of operations.filter(o => o.warning))
    log.warn(`${describeOp(op)}: ${op.warning}`)

  const destructive = operations.filter(o => o.destructive)
  if (destructive.length === 0)
    return 'apply'

  log.warn(`This migration includes ${destructive.length} potentially destructive change${destructive.length === 1 ? '' : 's'}:`)
  for (const op of destructive)
    log.warn(`  • ${describeOp(op)}`)

  const baseline = await missingBaselineNote()
  if (baseline)
    log.warn(baseline)

  if (opts.force)
    return 'apply'

  // Non-interactive (CI or no TTY): never silently drop data, and never let
  // that hold up the changes that drop nothing.
  if (isCI || !hasTTY) {
    log.warn('Nobody to ask in a non-interactive environment, so these are held back and the rest of the migration goes ahead. Re-run with --force to apply them.')
    return 'hold'
  }

  const approved = await confirm({ message: 'Apply these destructive changes? (No applies everything else and keeps these pending)', initial: false })
  if (!approved)
    log.info('Held back. The rest of the migration goes ahead; these will be proposed again next time.')
  return approved ? 'apply' : 'hold'
}

/**
 * Whether this run is a preview. `--diff` is the migrate flag, but buddy also
 * registers `--dry-run` for every command ("Preview actions without making
 * changes"), and `migrate` used to ignore it: `buddy migrate --dry-run` ran a
 * full migrate, generating files, advancing the model snapshot and applying
 * everything. A flag promising to change nothing has to change nothing.
 * `--pretend` is Laravel's name for the same thing.
 */
export function isMigratePreview(options: { diff?: boolean, dryRun?: boolean, pretend?: boolean }, argv: readonly string[] = process.argv): boolean {
  return options.diff === true
    || options.dryRun === true
    || options.pretend === true
    || argv.includes('--dry-run')
    || argv.includes('--pretend')
}

type FreshGuard = 'allow' | 'confirm' | 'disabled'

interface MigrationGuards {
  confirmMigrate: boolean
  migrateFresh: FreshGuard
}

/** Coerce an env string like "0"/"false"/"no" to a boolean, else undefined. */
function parseGuardBool(raw: string | undefined): boolean | undefined {
  if (raw == null || raw === '') return undefined

  const v = raw.toLowerCase().trim()
  if (v === '1' || v === 'true' || v === 'yes' || v === 'on') return true
  if (v === '0' || v === 'false' || v === 'no' || v === 'off') return false

  return undefined
}

function parseFreshGuard(raw: string | undefined): FreshGuard | undefined {
  const v = raw?.toLowerCase().trim()
  return v === 'allow' || v === 'confirm' || v === 'disabled' ? v : undefined
}

/**
 * Resolve the effective migration safety guards. Precedence (highest first):
 *   1. env var override (DB_MIGRATE_CONFIRM / DB_MIGRATE_FRESH) — the CI escape hatch
 *   2. config/database.ts `safety` block
 *   3. built-in default (confirm on; migrate:fresh disabled in prod, allow elsewhere)
 *
 * Config is read via `awaitConfig()` so the user's `config/database.ts` has
 * definitely merged over the framework defaults before we look. A failure to
 * load config falls back to the safe built-in defaults rather than throwing —
 * a broken config must not turn the guards off.
 */
async function resolveMigrationGuards(): Promise<MigrationGuards> {
  const isProd = /^prod/i.test(process.env.APP_ENV || 'local')

  let cfg: { confirmMigrate?: boolean, migrateFresh?: FreshGuard } = {}

  try {
    const { awaitConfig } = await import('@stacksjs/config')
    const resolved = await awaitConfig()
    cfg = (resolved.database as { safety?: typeof cfg })?.safety ?? {}
  }
  catch (error) {
    log.debug(`[migrate] safety config unavailable, using defaults: ${error instanceof Error ? error.message : String(error)}`)
  }

  const confirmMigrate = parseGuardBool(process.env.DB_MIGRATE_CONFIRM)
    ?? cfg.confirmMigrate
    ?? true

  const migrateFresh = parseFreshGuard(process.env.DB_MIGRATE_FRESH)
    ?? cfg.migrateFresh
    ?? (isProd ? 'disabled' : 'allow')

  return { confirmMigrate, migrateFresh }
}

/** Human-friendly label for the database `migrate:fresh` is about to drop. */
function currentDatabaseLabel(): string {
  const driver = (process.env.DB_CONNECTION || 'sqlite').toLowerCase()
  if (driver === 'sqlite')
    return process.env.DB_DATABASE_PATH || 'database/stacks.sqlite'
  // The URL names the database; the token never leaves the env.
  if (isLibsqlDriver(driver))
    return process.env.TURSO_DATABASE_URL || 'the Turso database'

  return process.env.DB_DATABASE || 'stacks'
}

async function executeSeedersAfterRefresh(): Promise<void> {
  const { seed } = await loadSeeders()
  await seed()
}

export function migrate(buddy: CLI): void {
  const descriptions = {
    migrate: 'Migrates your database',
    fresh: 'Drop all tables and re-run every migration (destroys all data)',
    project: 'Target a specific project',
    verbose: 'Enable verbose output',
    auth: 'Also migrate auth tables (oauth_clients, oauth_access_tokens, oauth_refresh_tokens, password_resets)',
    force: 'Apply destructive changes (drop column/table, lossy type change) without confirmation. Without it they are held back and everything else is applied',
    fromDb: 'Diff against the live database schema instead of the snapshot (self-heal drift)',
    noRename: 'Treat renamed columns as drop + add instead of a data-preserving rename',
    generate: 'Generate migrations from your models before applying them. The default in an interactive terminal; a non-interactive run (CI, a deploy) applies committed files only unless this is passed. --no-generate never generates',
  }

  buddy
    .command('migrate', descriptions.migrate)
    .alias('db:migrate')
    .option('-d, --diff', 'Show the SQL that would be run', { default: false })
    .option('--pretend', 'Same as --diff (and --dry-run): preview, change nothing', { default: false })
    .option('--dry-run', 'Same as --diff: preview, change nothing', { default: false })
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('-a, --auth', descriptions.auth, { default: true })
    .option('--no-auth', 'Skip auth/oauth table migrations')
    .option('-f, --force', descriptions.force, { default: false })
    .option('--create-database', 'Create the database if it does not exist, without asking', { default: false })
    .option('--from-db', descriptions.fromDb, { default: false })
    .option('--no-rename', descriptions.noRename)
    // `--generate` alone, not also `--no-generate`: declaring both makes clapp
    // default the value to true, and "not passed" has to stay distinguishable
    // from "asked for" (see `generatesMigrations`). `--no-generate` still
    // parses, to false.
    .option('--generate', descriptions.generate)
    .option('--strict', 'Fail when the schema has drifted from the models, a migration is git-ignored or hand-written, or two migrations share a number (for CI)', { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: MigrateOptions & { auth?: boolean, createDatabase?: boolean, force?: boolean, fromDb?: boolean, rename?: boolean, generate?: boolean, strict?: boolean, dryRun?: boolean, pretend?: boolean }) => {
      log.debug('Running `buddy migrate` ...', options)

      const perf = await intro('buddy migrate')

      // Validate models exist before running migrations
      const validation = validateModelsExist()

      if (!validation.valid) {
        console.error(`\n❌ Error: ${validation.error!}\n`)
        process.exit(ExitCode.FatalError)
      }

      // Before the drop confirmation, the database bootstrap, and the action
      // subprocess: a corpus that cannot run must not get as far as dropping
      // tables it has no way to recreate.
      //
      // Scoped to the files this run will execute. `migrate` skips what the
      // ledger records and what a disabled feature owns, so their dialect
      // cannot decide whether this run is safe (stacksjs/stacks#2968). An
      // unreadable ledger yields no list, which audits the whole corpus.
      const { pendingMigrationFiles: pendingForDialect } = await import('@stacksjs/database')
      let willRun: string[] | undefined

      try {
        willRun = await pendingForDialect()
      }
      catch {
        willRun = undefined
      }

      const dialectCheck = validateMigrationDialect(process.cwd(), { only: willRun })

      if (!dialectCheck.valid) {
        console.error(`\n❌ Error: ${dialectCheck.error!}\n`)
        process.exit(ExitCode.FatalError)
      }

      // Before anything runs: under --strict a corpus whose order is decided by
      // the alphabet is refused outright, not after it has been applied.
      if (!(await reportDuplicateMigrationNumbers({ strict: strictMode(options) })))
        process.exit(ExitCode.FatalError)

      // Thread the rename / from-db decisions across the action subprocess
      // boundary via env (the child inherits process.env). cac maps
      // `--no-rename` to `rename === false` and `--from-db` to `fromDb`.
      const applyRenames = options.rename === false ? false : undefined
      if (options.fromDb)
        process.env.STACKS_MIGRATE_FROM_DB = '1'
      if (applyRenames === false)
        process.env.STACKS_MIGRATE_NO_RENAME = '1'
      // `--no-generate`: apply what is committed, invent nothing.
      //
      // For a deploy this is the difference between running the migrations a
      // human reviewed and running whatever the box derives from the models it
      // happens to be holding. Those are not always the same SQL — a model
      // diff can produce a column type, a nullability or a default that nobody
      // looked at — and a production database is the wrong place to find out.
      //
      // Not passed at all, it follows whether a person is at the terminal: a
      // non-interactive `migrate` authored migration files on a production box
      // and applied them in the same run, so a schema change nobody reviewed
      // reached production and its file vanished with the release directory
      // (stacksjs/stacks#2948).
      const generate = generatesMigrations(options.generate, hasTTY && !isCI)
      if (!generate)
        process.env.STACKS_MIGRATE_NO_GENERATE = '1'
      if (options.generate === undefined && !generate)
        log.info('Applying committed migrations only: this run is not interactive, so nothing is generated from your models. Run `./buddy generate:migrations` and commit the result, or pass --generate.')
      // The runner in the action subprocess fails a batch that leaves the
      // schema short of the models (bun-query-builder's post-migrate audit).
      if (options.strict)
        process.env.STACKS_MIGRATE_STRICT = '1'

      // --diff: dry-run only. Preview the pending operations + SQL and exit
      // without writing files or applying anything. `--dry-run` and
      // `--pretend` mean the same (see isMigratePreview).
      if (isMigratePreview(options)) {
        // Three sources, because each one alone has said "nothing to do" about
        // a database that was missing tables (stacksjs/stacks#2860): committed
        // files the ledger has not recorded, the model diff, and the live
        // schema. The real run checks all three, so the preview does too.
        const { auditSchemaDrift, formatSchemaDrift, pendingMigrationFiles, pendingMigrationOperations } = await import('@stacksjs/database')
        let failed = false

        let files: string[] = []

        try {
          files = await pendingMigrationFiles()
        }
        catch (error) {
          failed = true
          await log.error('Could not read the migrations table:', error)
        }

        if (files.length > 0) {
          log.info(`${files.length} committed migration file${files.length === 1 ? '' : 's'} not applied yet - \`buddy migrate\` will run ${files.length === 1 ? 'it' : 'them'}:`)
          for (const file of files.slice(0, 10))
            log.info(`  • ${file}`)
          if (files.length > 10)
            log.info(`  • … +${files.length - 10} more`)
        }

        let ops: MigrationOpLike[] = []

        try {
          ops = await pendingMigrationOperations({ fromDb: options.fromDb, applyRenames }) as MigrationOpLike[]
        }
        catch (error) {
          // A preview that failed is not a preview that found nothing.
          failed = true
          await log.error('Failed to diff the models against the migration snapshot:', error)
        }

        if (ops.length > 0) {
          log.info(`${ops.length} model change${ops.length === 1 ? '' : 's'} not in a migration file yet:`)

          for (const op of ops) {
            log.info(`  • ${describeOp(op)}${op.destructive ? '  [destructive]' : ''}`)
            if (op.warning)
              log.warn(`    ${op.warning}`)
          }
        }

        const drift = await auditSchemaDrift()
        const modelsDrifted = !drift.skipped && !drift.clean
        if (modelsDrifted)
          log.warn(await formatSchemaDrift(drift))
        const drifted = modelsDrifted || !(await reportMissingRecordedTables())

        if (failed) {
          await outro('Diff incomplete - see the errors above. No changes applied.', { startTime: perf, useSeconds: true, type: 'error' })
          process.exit(ExitCode.FatalError)
        }

        if (files.length === 0 && ops.length === 0 && !drifted) {
          log.info('No pending schema changes - your models match the database.')
          await outro('Diff complete - no changes applied.', { startTime: perf, useSeconds: true })
          process.exit(ExitCode.Success)
        }

        // Drift with something pending may be what the pending files fix; drift
        // with nothing pending is what `migrate` will report and leave alone.
        if (drifted && files.length === 0 && ops.length === 0)
          logDriftRemedy()

        await outro('Diff complete - no changes applied.', { startTime: perf, useSeconds: true, type: drifted ? 'warning' : 'success' })
        process.exit(drifted && strictMode(options) ? ExitCode.FatalError : ExitCode.Success)
      }

      // Ask about a missing database FIRST, while we still have the terminal.
      // Must happen in the parent: the migrate action runs in a subprocess
      // sharing this stdin, so a prompt down there can hang unseen. Ordered
      // ahead of the confirmMigrate guard below so a first run reads
      // "create it?" then "migrate into it?", rather than asking permission
      // to migrate against a database that does not exist yet. Placed after
      // the --diff branch above, which previews and exits: a dry run must
      // never provision infrastructure.
      await preflightDatabase({ createDatabase: options.createDatabase, command: 'migrate' })

      // Safety guard: confirm before touching the database at all. This is
      // separate from (and runs before) the destructive-change gate below —
      // it catches "wrong database / wrong env" mistakes even for additive
      // migrations. `--force` bypasses it, and non-interactive runs (CI /
      // no TTY) proceed automatically so deploy pipelines aren't blocked.
      const guards = await resolveMigrationGuards()

      if (guards.confirmMigrate && !options.force) {
        if (isCI || !hasTTY) {
          log.debug('[migrate] confirmMigrate guard skipped - non-interactive environment.')
        }
        else {
          const APP_ENV = process.env.APP_ENV || 'local'
          // Flush buffered async logs (e.g. the intro banner) so they paint
          // before this prompt instead of under it (see migrate:fresh below).
          await log.flush()
          const proceed = await confirm({
            message: `Run migrations against the ${APP_ENV} database "${currentDatabaseLabel()}"?`,
            initial: true,
          })

          if (!proceed) {
            await outro('Migration cancelled - no changes applied.', { startTime: perf, useSeconds: true })
            process.exit(ExitCode.Success)
          }
        }
      }

      await ensureDatabaseOrExit()

      // Acquire a project-local migration lock to prevent two concurrent
      // runs from interleaving DDL on the same database. Two parallel
      // `buddy migrate` invocations on the same project used to corrupt
      // the migration table by both inserting the same row name.
      const lock = acquireMigrationLock()

      if (!lock.acquired) {
        // syncError, not the async log.error: process.exit below fires before
        // an async logger flushes, so an async call would exit 1 with no
        // message — leaving a stale lockfile looking like a silent crash.
        log.syncError('Another migration is already running (storage/framework/runtime/migrations.lock exists). Wait for it to finish, or remove the lockfile if it is stale.')
        process.exit(ExitCode.FatalError)
      }

      // Guarantee lock release on any prompt cancel, throw, or early exit.
      let result: Awaited<ReturnType<typeof runAction>>

      try {
        try {
          const { catchUpFrameworkRenames } = await import('@stacksjs/database')
          await catchUpFrameworkRenames()
        }
        catch (error) {
          log.syncError(error instanceof Error ? error.message : String(error))
          process.exit(ExitCode.FatalError)
        }

        if (generate) {
          const decision = await confirmDestructiveMigrations({ force: options.force, fromDb: options.fromDb, applyRenames })
          if (decision === 'hold')
            process.env.STACKS_MIGRATE_HOLD_DESTRUCTIVE = '1'
          else
            delete process.env.STACKS_MIGRATE_HOLD_DESTRUCTIVE
        }

        if (options.auth !== false) {
          log.debug('Migrating auth tables...')

          try {
            const { migrateAuthTables } = await import('@stacksjs/database')
            const authResult = await migrateAuthTables({ verbose: options.verbose })

            if (!authResult.success) {
              log.error(`Failed to migrate auth tables: ${authResult.error}`)
            }
          }
          catch (error) {
            log.error('Failed to migrate auth tables:', error)
          }
        }

        result = await runAction(Action.Migrate, options)
      }
      finally {
        lock.release()
      }

      if (resultFailed(result)) {
        log.error('Model migrations failed - applying notification/RBAC table guarantees before exiting.')
      }

      // Notification, RBAC, and polymorphic-trait guarantees run AFTER model
      // migrations so an app model with the same table name remains
      // authoritative. In particular,
      // pre-creating `notification_preferences` used to suppress the generated
      // model migration and silently discard its user_id foreign key. These
      // guarantees are still attempted before the failure exit below (#1952).
      let traitMigrationError: string | undefined

      if (options.auth !== false) {
        try {
          const { ensureUtcDatetimeColumns, ensureUtcTimestampDefaults, migrateAuditChains, migrateFrameworkFeatureTables, migrateNotificationTables, migrateRbacTables, migrateTraitTables } = await import('@stacksjs/database')
          const notifResult = await migrateNotificationTables({ verbose: options.verbose })

          if (!notifResult.success) {
            log.error(`Failed to migrate notification tables: ${notifResult.error}`)
          }

          const rbacResult = await migrateRbacTables({ verbose: options.verbose })

          if (!rbacResult.success) {
            log.error(`Failed to migrate RBAC tables: ${rbacResult.error}`)
          }

          const featureTablesResult = await migrateFrameworkFeatureTables({ verbose: options.verbose })

          if (!featureTablesResult.success) {
            log.error(`Failed to migrate framework feature tables: ${featureTablesResult.error}`)
          }

          const { migrateEnabledImpersonationTables } = await import('@stacksjs/auth/impersonation-store')
          await migrateEnabledImpersonationTables()

          const traitResult = await migrateTraitTables({ verbose: options.verbose })

          if (!traitResult.success) {
            traitMigrationError = traitResult.error || 'Polymorphic trait table migration failed'
            log.error(`Failed to migrate polymorphic trait tables: ${traitMigrationError}`)
          }

          // Audit tables are hash chains (stacksjs/stacks#3611). After the
          // trait and impersonation tables, which hold the rows it chains.
          const chainResult = await migrateAuditChains({ verbose: options.verbose })
          if (!chainResult.success)
            log.error(`Failed to set up the audit hash chains: ${chainResult.error}`)

          // MySQL TIMESTAMP columns convert through the session timezone;
          // repair any left over from before the tables declared DATETIME.
          const datetimeResult = await ensureUtcDatetimeColumns({ verbose: options.verbose })

          if (!datetimeResult.success) {
            log.error(`Failed to convert TIMESTAMP columns to DATETIME: ${datetimeResult.error}`)
          }

          // Every framework table is `CREATE TABLE IF NOT EXISTS`, so a database
          // created before those defaults were pinned to UTC still writes the
          // session's local clock into a column with no zone to record it in.
          const defaultsResult = await ensureUtcTimestampDefaults({ verbose: options.verbose })

          if (!defaultsResult.success) {
            log.error(`Failed to pin timestamp defaults to UTC: ${defaultsResult.error}`)
          }
        }
        catch (error) {
          traitMigrationError = error instanceof Error ? error.message : String(error)
          log.error('Failed to migrate notification/RBAC/trait tables:', error)
        }
      }

      // Surface the model-migration failure only after the guarantee
      // tables above have had their chance to run (#1952).
      if (resultFailed(result) || traitMigrationError) {
        await outro(
          'While running the migrate command, there was an issue',
          { startTime: perf, useSeconds: true },
          resultFailed(result) ? result.error : traitMigrationError,
        )
        await log.flush()
        process.exit(ExitCode.FatalError)
      }

      // `users` doesn't exist yet when migrateAuthTables() runs above
      // (that step intentionally runs BEFORE model migrations — other
      // numbered migrations reference oauth_access_tokens, see #1952)
      // — so its users.* guarantee-column ALTERs (email_verified_at,
      // password_changed_at, two_factor_secret, two_factor_enabled) all
      // fail harmlessly against a table that isn't there yet. Run them
      // again now that the numbered migration creating `users` has had
      // its chance. Only when a project's model migrations actually run
      // `users` through (still gated behind --auth, same flag as above).
      if (options.auth !== false) {
        try {
          const { ensureUsersAuthColumns, sqlHelpers } = await import('@stacksjs/database')
          const driver = process.env.DB_CONNECTION || 'sqlite'
          await ensureUsersAuthColumns(sqlHelpers(driver), { verbose: options.verbose })
        }
        catch (error) {
          log.error('Failed to ensure users auth columns post-migration:', error)
        }
      }

      // uuid guarantee — every model with `useUuid: true` needs a `uuid`
      // column, but most committed create-table migrations were generated
      // before the trait was added to their model (or predate the model
      // entirely) and nothing ever regenerates them (stacksjs/status#1
      // Phase 9, see uuid-columns.ts). Unlike the block above this isn't
      // gated behind --auth: the affected models span the whole app, not
      // just `users`.
      try {
        const { ensureUuidColumns, sqlHelpers } = await import('@stacksjs/database')
        const driver = process.env.DB_CONNECTION || 'sqlite'
        await ensureUuidColumns(sqlHelpers(driver), { verbose: options.verbose })
      }
      catch (error) {
        log.error('Failed to ensure uuid columns post-migration:', error)
      }

      // stripe_id on every billable model's table besides `users` (a Team
      // that is its own Stripe customer): nothing in codegen creates it,
      // see billable-columns.ts.
      try {
        const { ensureBillableColumns } = await import('@stacksjs/database')
        const billable = await ensureBillableColumns({ verbose: options.verbose })
        if (!billable.success)
          log.error('Failed to ensure billable columns post-migration:', billable.error)
      }
      catch (error) {
        log.error('Failed to ensure billable columns post-migration:', error)
      }

      await addMissingEnumLabels()

      // Post-migrate FK integrity check (stacksjs/stacks#1915 D-5).
      // Surfaces the "you flipped DB_CONNECTION and the FKs didn't
      // follow" failure mode while the user is still at the migrate
      // command — the highest-context moment to warn.
      await reportMissingForeignKeys()

      // Post-migrate schema drift probe. Catches a database whose columns no
      // longer match the models — which `migrate` cannot see, because it only
      // tracks which files have run.
      const modelsMatch = await reportSchemaDrift()
      const tablesPresent = await reportMissingRecordedTables()
      const schemaMatches = modelsMatch && tablesPresent

      // Migrations git ignores run here and nowhere else.
      const allCommittable = await reportIgnoredMigrations()
      const allGenerated = await reportHandWrittenMigrations({ list: strictMode(options) })

      if (strictMode(options) && (!schemaMatches || !allCommittable || !allGenerated)) {
        const why = !allCommittable
          ? 'a migration is git-ignored'
          : !allGenerated
              ? 'a migration was written by hand rather than generated from the models'
              : 'the live schema does not match the models'
        console.error(`\n❌ --strict: ${why} (see above).\n`)
        process.exit(ExitCode.FatalError)
      }

      // Post-migrate orphan-row scan (stacksjs/stacks#1951). migrate is the
      // step that flips `foreign_keys = ON` against legacy data, so it's the
      // right place to surface pre-existing orphans (read-only, non-fatal).
      // migrate:fresh rebuilds from scratch, so it can't have orphans — this
      // scan is intentionally only on the plain `migrate` path.
      await reportFkOrphans()

      const APP_ENV = process.env.APP_ENV || 'local'

      // Pick a message that tells the user what actually happened.
      // Pre-fix the outro always said "Migrated your <env> database"
      // even when zero migrations ran — common when re-issuing the
      // command after `migrate:fresh` or another `migrate`. The
      // subprocess writes the applied count to a marker file we read
      // here.
      const marker = readMigrateMarker()
      const authSuffix = options.auth !== false ? ' (including auth tables)' : ''
      // "Up to date" is only said about a database that is. A run that applied
      // nothing while the drift probe above found missing tables used to end on
      // that line, two lines under the warning, with exit 0 (stacksjs/stacks#2860).
      const applied = marker == null
        ? `Migrated your ${APP_ENV} database.${authSuffix}`
        : marker.appliedCount === 0
          ? (schemaMatches
              ? `Nothing to migrate - your ${APP_ENV} database is already up to date.${authSuffix}`
              : `Nothing to migrate${authSuffix}.`)
          : `Applied ${marker.appliedCount} migration${marker.appliedCount === 1 ? '' : 's'} to your ${APP_ENV} database.${authSuffix}`
      const outroMessage = schemaMatches
        ? applied
        : `${applied} The database is still not in the state its migrations and models describe - see above.`

      if (!schemaMatches)
        logDriftRemedy()

      await outro(outroMessage, {
        startTime: perf,
        useSeconds: true,
        type: schemaMatches ? 'success' : 'warning',
      })
      process.exit(ExitCode.Success)
    })

  buddy
    .command('migrate:fresh', descriptions.fresh)
    .alias('db:fresh')
    .option('-d, --diff', 'Show what would be dropped and replayed, and change nothing', { default: false })
    .option('--pretend', 'Same as --diff (and --dry-run): preview, change nothing', { default: false })
    .option('--dry-run', 'Same as --diff: preview, change nothing', { default: false })
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('-s, --seed', 'Run database seeders after migration', { default: false })
    .option('-a, --auth', descriptions.auth, { default: true })
    .option('--no-auth', 'Skip auth/oauth table migrations')
    // `--generate` alone (not also `--no-generate`): declaring both makes clapp
    // default `options.generate` to true, whereas "not passed" must stay
    // distinguishable so existing committed migrations replay without generating.
    // `--no-generate` still parses to false.
    .option('--generate', 'Regenerate migrations from models before replaying (default: replay existing committed migrations when present)')
    .option('--create-database', 'Create the database if it does not exist, without asking', { default: false })
    .option('-f, --force', 'Skip the drop-database confirmation (only honored when the migrateFresh guard is "allow")', { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: MigrateOptions & { seed?: boolean, auth?: boolean, generate?: boolean, createDatabase?: boolean, force?: boolean, dryRun?: boolean, pretend?: boolean }) => {
      log.debug('Running `buddy migrate:fresh` ...', options)

      const perf = await intro('buddy migrate:fresh')

      // Validate models exist before running migrations
      const validation = validateModelsExist()

      if (!validation.valid) {
        console.error(`\n❌ Error: ${validation.error!}\n`)
        process.exit(ExitCode.FatalError)
      }

      // Before the drop confirmation, the database bootstrap, and the action
      // subprocess: a corpus that cannot run must not get as far as dropping
      // tables it has no way to recreate.
      //
      // Unscoped, unlike `migrate`: this drops the database and runs the whole
      // corpus from nothing, so every file's dialect is about to matter again.
      const dialectCheck = validateMigrationDialect()

      if (!dialectCheck.valid) {
        console.error(`\n❌ Error: ${dialectCheck.error!}\n`)
        process.exit(ExitCode.FatalError)
      }

      // A preview drops nothing. `--diff` was declared here and never read, so
      // `migrate:fresh --diff --force` dropped every table - as did the global
      // `--dry-run`. Say what a real run would do, and stop.
      if (isMigratePreview(options)) {
        let files = 0

        try {
          const { isMigrationFile } = await import('@stacksjs/database')
          const dir = resolveMigrationDirectory(String(process.env.DB_CONNECTION || 'sqlite').toLowerCase())
          files = readdirSync(dir).filter(file => isMigrationFile(file)).length
        }
        catch { /* no corpus yet */ }
        log.info(`Would drop every table in the ${process.env.APP_ENV || 'local'} database "${currentDatabaseLabel()}" and replay ${files} migration file${files === 1 ? '' : 's'}${options.seed ? ', then seed it' : ''}.`)
        await outro('Dry run - nothing was dropped or migrated.', { startTime: perf, useSeconds: true })
        process.exit(ExitCode.Success)
      }

      // Safety guard. migrate:fresh DROPS every table, so it is gated far
      // more strictly than `migrate`: a hard kill-switch plus a typed
      // confirmation that no accidental keystroke can satisfy.
      const guards = await resolveMigrationGuards()
      const dbLabel = currentDatabaseLabel()
      const APP_ENV = process.env.APP_ENV || 'local'

      // Hard kill-switch — the command refuses to run at all.
      if (guards.migrateFresh === 'disabled') {
        // await: this carries the actionable detail (how to re-enable); the
        // outro one-liner below isn't enough on its own, so guarantee it flushes.
        await log.error(
          `\`buddy migrate:fresh\` is disabled by your migration safety guards (it DROPS every table).\n`
          + `  Target: ${APP_ENV} database "${dbLabel}"\n`
          + `  To allow it, set database.safety.migrateFresh to 'allow' in config/database.ts,\n`
          + `  or run once with: DB_MIGRATE_FRESH=allow ./buddy migrate:fresh`,
        )
        await outro('migrate:fresh refused - the migrateFresh guard is set to "disabled".', { startTime: perf, useSeconds: true, type: 'error' })
        process.exit(ExitCode.FatalError)
      }

      // Typed confirmation. `--force` bypasses it ONLY when the guard is
      // 'allow'; under 'confirm' a human must always type the name.
      const canBypass = guards.migrateFresh === 'allow' && options.force === true

      if (!canBypass) {
        if (isCI || !hasTTY) {
          const hint = guards.migrateFresh === 'confirm'
            ? 'Guard is "confirm": migrate:fresh must be run interactively.'
            : 'Re-run with --force to drop the database non-interactively.'
          await log.error(`Refusing to drop the ${APP_ENV} database "${dbLabel}" in a non-interactive environment. ${hint}`)
          await outro('migrate:fresh cancelled.', { startTime: perf, useSeconds: true, type: 'warning' })
          process.exit(ExitCode.FatalError)
        }

        log.warn(`This will DROP ALL TABLES in the ${APP_ENV} database "${dbLabel}" and rebuild them from scratch. All data will be lost.`)
        // Drain buffered async log writes (this warn + the intro banner) so they
        // paint BEFORE the synchronous prompt below. The ts-logs logger flushes
        // on its own tick, so without this the warning lands *under* clapp's
        // text() prompt and the command looks hung waiting for input.
        await log.flush()
        const typed = await text({ message: `Type the database name "${dbLabel}" to confirm (blank to cancel):` })

        if (typed.trim() !== dbLabel) {
          await outro('migrate:fresh cancelled - confirmation did not match.', { startTime: perf, useSeconds: true })
          process.exit(ExitCode.Success)
        }
      }

      // Bootstrap AFTER the typed confirmation, so cancelling at the prompt
      // cannot leave a freshly provisioned database behind.
      await preflightDatabase({ createDatabase: options.createDatabase, command: 'migrate:fresh' })
      await ensureDatabaseOrExit()

      let existingMigrationCount = 0

      try {
        const { isMigrationFile } = await import('@stacksjs/database')
        const dir = resolveMigrationDirectory(String(process.env.DB_CONNECTION || 'sqlite').toLowerCase())
        existingMigrationCount = readdirSync(dir).filter(file => isMigrationFile(file)).length
      }
      catch { /* no corpus directory yet */ }

      const shouldGenerate = options.generate === true
        ? true
        : options.generate === false
          ? false
          : existingMigrationCount === 0

      const result = await runAction(Action.MigrateFresh, {
        ...options,
        // False flags are omitted from action argv. Carry the opt-out through
        // the native subprocess environment so child guarantees agree with us.
        env: {
          ...options.env,
          STACKS_MIGRATE_NO_AUTH: options.auth === false ? '1' : '0',
          STACKS_MIGRATE_NO_GENERATE: shouldGenerate ? '0' : '1',
        },
      })

      if (resultFailed(result)) {
        // Same ordering rule as `buddy migrate` (#1952): the guarantee
        // tables below are independent, idempotent SQL — a failed model
        // migration must not skip them. Exit comes after they ran.
        log.error('Model migrations failed - applying auth/notification/RBAC table guarantees before exiting.')
      }

      // Auth/oauth tables migrate by default. Pass --no-auth to opt out.
      let traitMigrationError: string | undefined

      if (options.auth !== false) {
        // Step-progress at debug — the auth-tables SQL is all
        // `CREATE TABLE IF NOT EXISTS`, so re-runs are no-ops and the
        // user shouldn't see an "ℹ Migrating auth tables..." line
        // every time. Errors still surface via log.error below.
        log.debug('Migrating auth tables...')

        try {
          const { migrateAuditChains, migrateAuthTables, migrateNotificationTables, migrateRbacTables, migrateTraitTables } = await import('@stacksjs/database')
          const authResult = await migrateAuthTables({ verbose: options.verbose })

          if (!authResult.success) {
            log.error(`Failed to migrate auth tables: ${authResult.error}`)
          }

          // Notification tables (stacksjs/stacks#1937) — the `database`
          // channel + preference layer need these; previously unshipped.
          const notifResult = await migrateNotificationTables({ verbose: options.verbose })

          if (!notifResult.success) {
            log.error(`Failed to migrate notification tables: ${notifResult.error}`)
          }

          // RBAC tables (stacksjs/stacks#1941 Phase A) — roles,
          // permissions, and the three pivot tables the RBAC store
          // reads. Schema was documented in rbac-store-bqb.ts but the
          // migration never shipped.
          const rbacResult = await migrateRbacTables({ verbose: options.verbose })

          if (!rbacResult.success) {
            log.error(`Failed to migrate RBAC tables: ${rbacResult.error}`)
          }

          // Polymorphic trait tables — commentables/taggables/categorizables
          // and comment upvotes. None has a model, so the model-derived
          // generator never produced them and every trait call hit a
          // missing table.
          const { migrateEnabledImpersonationTables } = await import('@stacksjs/auth/impersonation-store')
          await migrateEnabledImpersonationTables()

          const traitResult = await migrateTraitTables({ verbose: options.verbose })

          if (!traitResult.success) {
            traitMigrationError = traitResult.error || 'Polymorphic trait table migration failed'
            log.error(`Failed to migrate polymorphic trait tables: ${traitMigrationError}`)
          }

          // Audit hash chains (stacksjs/stacks#3611), as `buddy migrate` does.
          const chainResult = await migrateAuditChains({ verbose: options.verbose })
          if (!chainResult.success)
            log.error(`Failed to set up the audit hash chains: ${chainResult.error}`)
        }
        catch (error) {
          traitMigrationError = error instanceof Error ? error.message : String(error)
          log.error('Failed to migrate auth/notification/RBAC/trait tables:', error)
        }
      }

      // uuid guarantee (stacksjs/status#1 Phase 9, see uuid-columns.ts) —
      // not gated behind --auth, same reasoning as the `buddy migrate` call
      // site above.
      try {
        const { ensureUuidColumns, sqlHelpers } = await import('@stacksjs/database')
        const driver = process.env.DB_CONNECTION || 'sqlite'
        await ensureUuidColumns(sqlHelpers(driver), { verbose: options.verbose })
      }
      catch (error) {
        log.error('Failed to ensure uuid columns post-migration:', error)
      }

      // stripe_id on every billable model's table besides `users` (a Team
      // that is its own Stripe customer): nothing in codegen creates it,
      // see billable-columns.ts.
      try {
        const { ensureBillableColumns } = await import('@stacksjs/database')
        const billable = await ensureBillableColumns({ verbose: options.verbose })
        if (!billable.success)
          log.error('Failed to ensure billable columns post-migration:', billable.error)
      }
      catch (error) {
        log.error('Failed to ensure billable columns post-migration:', error)
      }

      // Surface the model-migration failure only after the guarantee
      // tables above have had their chance to run (#1952).
      if (resultFailed(result) || traitMigrationError) {
        await outro(
          'While running the migrate:fresh command, there was an issue',
          { startTime: perf, useSeconds: true },
          resultFailed(result) ? result.error : traitMigrationError,
        )
        await log.flush()
        process.exit(ExitCode.FatalError)
      }

      // Post-migrate FK integrity check (stacksjs/stacks#1915 D-5).
      await reportMissingForeignKeys()

      // Post-migrate schema drift probe. Catches a database whose columns no
      // longer match the models — which `migrate` cannot see, because it only
      // tracks which files have run.
      await reportSchemaDrift()

      // Run seeders if --seed flag is provided.
      //
      // `migrate:fresh` truncates the database, so passing `fresh: true`
      // to the seeder here lifts the protected-model guard
      // (stacksjs/stacks#1852) — there are no live tokens to invalidate.
      let seedFailed = false

      if (options.seed) {
        log.info('Running database seeders...')

        try {
          // With the server globals installed, as `buddy seed` does (#2952).
          const { runApplicationSeeders, seed } = await loadSeeders()
          const seedResult = await seed({ verbose: options.verbose, fresh: true })
          const applicationSeedResult = await runApplicationSeeders({ verbose: options.verbose })

          const failures = seedResult.failed + applicationSeedResult.failed

          if (failures > 0) {
            seedFailed = true
            // Model failures are named by seed() itself, which always reports them.
            log.warn(`Seeding completed with ${failures} failure(s)`)

            for (const r of applicationSeedResult.results) {
              if (!r.success)
                await log.error(`  - ${r.seeder}: ${r.error}`)
            }
          }
          else {
            log.success(`Seeded ${seedResult.successful} model(s) and ran ${applicationSeedResult.successful} application seeder(s)`)
          }
        }
        catch (error) {
          seedFailed = true
          await log.error('Failed to run seeders:', error)
        }
      }

      const parts: string[] = []
      if (options.auth !== false) parts.push('auth tables')
      if (options.seed && !seedFailed) parts.push('seeded')
      const suffix = parts.length > 0 ? ` & ${parts.join(' & ')}` : ''

      // Surface the applied count when the marker file is available
      // — `migrate:fresh` drops the schema before migrating, so this
      // is effectively the total migration count for the project.
      // Useful confirmation that the rebuild matched expectations.
      const marker = readMigrateMarker()
      const countPhrase = marker == null
        ? ''
        : marker.appliedCount === 0
          ? ' (0 applied - no migration files found?)'
          : ` (${marker.appliedCount} migration${marker.appliedCount === 1 ? '' : 's'} applied)`

      if (seedFailed) {
        await outro(`Migrations completed${countPhrase}, but seeding failed`, {
          startTime: perf,
          useSeconds: true,
          type: 'error',
        })
        await log.flush()
        process.exit(ExitCode.FatalError)
      }

      await outro(`All tables dropped successfully & migrated successfully${countPhrase}${suffix}`, {
        startTime: perf,
        useSeconds: true,
      })

      process.exit(ExitCode.Success)
    })

  // `buddy migrate:switch <driver>` — pre-flight + plan for flipping
  // DB_CONNECTION between sqlite / mysql / vitess / postgres
  // (stacksjs/stacks#1915 D-4).
  //
  // Intentionally does NOT mutate .env or auto-run migrations. The
  // intent here is to surface the silent traps documented in #1915
  // (timestamp TZ drift, auth-table boolean mismatch, FK migration
  // files that need replaying on the new dialect) BEFORE the user
  // commits to the switch. The output is a checklist they walk
  // through manually — the actual migration is still `buddy migrate`
  // (or `migrate:fresh`) once the env is updated.
  buddy
    .command('migrate:switch <driver>', 'Pre-flight check + plan for switching DB_CONNECTION between sqlite / mysql / vitess / postgres')
    .action(async (driver: string) => {
      log.debug(`Running \`buddy migrate:switch ${driver}\` ...`)
      const perf = await intro('buddy migrate:switch')

      const target = driver.toLowerCase()
      const allowed = new Set(['sqlite', 'mysql', 'vitess', 'postgres'])

      if (!allowed.has(target)) {
        // eslint-disable-next-line no-console
        console.log(`\n  Unknown target driver "${driver}". Allowed: sqlite, mysql, vitess, postgres.\n`)
        await outro(`Aborted.`, { startTime: perf, useSeconds: true, type: 'warning' })
        process.exit(ExitCode.FatalError)
      }

      const current = (process.env.DB_CONNECTION || 'sqlite').toLowerCase()

      if (current === target) {
        // eslint-disable-next-line no-console
        console.log(`\n  DB_CONNECTION is already "${target}". Nothing to switch.\n`)
        await outro(`No-op.`, { startTime: perf, useSeconds: true })
        process.exit(ExitCode.Success)
      }

      // Pre-flight: the target driver's env vars must be present
      // before the user kicks off `buddy migrate` against it.
      const requiredEnv: Record<string, string[]> = {
        sqlite: ['DB_DATABASE'],
        mysql: ['DB_HOST', 'DB_PORT', 'DB_USERNAME', 'DB_PASSWORD', 'DB_DATABASE'],
        vitess: ['DB_HOST', 'DB_PORT', 'DB_USERNAME', 'DB_PASSWORD', 'DB_DATABASE'],
        postgres: ['DB_HOST', 'DB_PORT', 'DB_USERNAME', 'DB_PASSWORD', 'DB_DATABASE'],
        turso: ['TURSO_DATABASE_URL'],
      }
      const missingEnv = (requiredEnv[target] ?? []).filter(k => !process.env[k])

      // Count migration files that exist on disk for replay. The
      // FK ALTER / unique-index files that the SQLite preprocessing
      // pass skipped (stacksjs/stacks#1916) are exactly the ones
      // that will run when migrate is re-invoked against the new
      // driver.
      let alterCount = 0
      let uniqueIdxCount = 0

      try {
        const migrationsDir = resolveMigrationDirectory(target)

        if (existsSync(migrationsDir)) {
          const files = readdirSync(migrationsDir).filter(f => f.endsWith('.sql'))

          for (const f of files) {
            // stripSqlNoise first. Matching raw content counted the words
            // inside `-- Skipped: SQLite does not support ALTER TABLE ADD
            // CONSTRAINT`, so this reported 40 foreign-key migrations that are
            // all `SELECT 1;` no-ops. The real count against this corpus is 0,
            // and the plan then told the user to run `./buddy migrate`.
            const content = stripSqlNoise(readFileSync(`${migrationsDir}/${f}`, 'utf-8')).toLowerCase()
            if (/alter\s+table[\s\S]*add\s+constraint/.test(content)) alterCount++
            if (/^\s*create\s+unique\s+index/m.test(content)) uniqueIdxCount++
          }
        }
      }
      catch { /* directory missing — fine */ }

      // The corpus is emitted for ONE dialect, so "switch" is not a thing the
      // shipped migrations can survive. Say so here rather than letting the
      // checklist send the user into `buddy migrate` and a syntax error.
      // Vitess uses MySQL DDL; topology-specific constraints are emitted by
      // its own generator, while the static corpus audit checks MySQL syntax.
      const auditTarget = target === 'vitess' ? 'mysql' : target as 'sqlite' | 'postgres' | 'mysql'
      const switchAudit = auditMigrationCorpus({ dir: resolveMigrationDirectory(target), target: auditTarget })
      const switchBlocked = switchAudit.incompatible.length > 0
      const blockedFiles = new Set(switchAudit.incompatible.map(m => m.file)).size
      const dialectNote = switchBlocked
        ? `\n  ⛔ ${blockedFiles} of ${switchAudit.total} migration files are ${switchAudit.inferred ?? 'another dialect'}-flavoured and will NOT run on ${target}.`
          + `\n     Regenerate them against ${target} before migrating, or this switch will fail on the first file.`
        : ''

      // The plan is rendered with `console.log` (sync, flushes
      // before `process.exit`) rather than `log.info` (async-
      // buffered, can drop on early exit). The `log.*` helpers are
      // great for the long-running migrate command but the wrong
      // tool for this short-lived static report.
      const sqliteFkNote = current === 'sqlite' && alterCount > 0
        ? `\n    (These were skipped on SQLite per stacksjs/stacks#1916 and survive on disk for replay.)`
        : ''
      const boolNote = current === 'sqlite' && (target === 'postgres' || target === 'mysql' || target === 'vitess')
        ? `\n  • Booleans land as 0/1 on SQLite; ${target} stores them as ${target === 'postgres' ? 'true/false' : '0/1 (compatible)'}.`
        : ''
      const tzNote = target === 'postgres'
        ? `\n  • PostgreSQL uses timestamptz (with TZ) where SQLite/MySQL store plain TIMESTAMP. Existing rows do NOT auto-upgrade - they ride the column's stored type.`
        : ''
      const envExtras = target !== 'sqlite' ? `, plus DB_HOST / DB_PORT / DB_USERNAME / DB_PASSWORD / DB_DATABASE` : ``
      const missingNote = missingEnv.length > 0
        ? `\n  ⚠ Missing env vars for ${target}: ${missingEnv.join(', ')}`
        : ''

      // eslint-disable-next-line no-console
      console.log(`
  Switch plan: ${current} → ${target}
  ─────────────────────────────────────────────
  • ${alterCount} ALTER TABLE ADD CONSTRAINT migration(s) will be applied against ${target}.${sqliteFkNote}
  • ${uniqueIdxCount} CREATE UNIQUE INDEX migration(s) will be applied against ${target}.
  • Auth tables (oauth_clients, oauth_access_tokens, oauth_refresh_tokens, password_resets) will be CREATE TABLE IF NOT EXISTS — they re-create cleanly under the new dialect.${boolNote}${tzNote}
  • Existing row data does NOT auto-migrate. Use \`mysqldump\` / \`pg_dump\` (or your own export) to move it.${missingNote}${dialectNote}
  ─────────────────────────────────────────────

  Next steps:
    1. Update .env:  DB_CONNECTION=${target}${envExtras}
    2. (Optional) Export data from the current ${current} database.
    3. ${switchBlocked ? `Regenerate the migration files for ${target} FIRST - \`./buddy migrate\` will refuse until then.` : `Run \`./buddy migrate\` (or \`migrate:fresh\` to start clean).`}
    4. The post-migrate FK audit will report any constraints that didn't replay.
`)

      await outro(`Plan rendered. Re-run after updating .env to actually switch.`, {
        startTime: perf,
        useSeconds: true,
      })
      process.exit(ExitCode.Success)
    })

  // `buddy migrate:regenerate [dialect]` — rebuild the whole migration corpus
  // from the models, for one dialect.
  //
  // Stacks ships ONE corpus and it is emitted for a single dialect, so a
  // project that switches DB_CONNECTION has SQL it cannot run. Translating the
  // committed SQLite DDL was never viable: that emission threw away varchar
  // lengths, numeric scale and every foreign key (40 are `SELECT 1;` stubs).
  // The intent still lives in the models, so this recovers it rather than
  // guessing.
  buddy
    .command('migrate:regenerate [dialect]', 'Rebuild database/migrations from your models for a given dialect')
    .option('--dry-run', 'Show what would change without writing anything', { default: false })
    .option('-f, --force', 'Regenerate even though the database already has migrations recorded', { default: false })
    .option('--replace-unmarked', 'Also delete migrations carrying no @generated marker (pre-marker corpora only)', { default: false })
    .option('--only-existing-tables', 'Rebuild exactly the tables already in the corpus, for changing dialect without adopting the framework schema', { default: false })
    .action(async (dialect: string | undefined, options: { dryRun?: boolean, force?: boolean, replaceUnmarked?: boolean, onlyExistingTables?: boolean }) => {
      const perf = await intro('buddy migrate:regenerate')

      const target = (dialect || process.env.DB_CONNECTION || 'sqlite').toLowerCase()
      const allowed = new Set(['sqlite', 'mysql', 'vitess', 'postgres', 'singlestore'])

      if (!allowed.has(target)) {
        log.syncError(`Unknown dialect "${target}". Allowed: sqlite, mysql, vitess, postgres, singlestore.`)
        process.exit(ExitCode.FatalError)
      }

      const { countAppliedMigrations, regenerateMigrationCorpus } = await import('@stacksjs/database')

      // Renumbering is safe only against a database with no bookkeeping. The
      // migrations table keys on filename, so renaming files makes applied
      // migrations look pending, and 0000000098 is a hard token wipe.
      let applied = 0
      try { applied = await countAppliedMigrations() }
      catch { applied = 0 }

      if (applied > 0 && !options.force && !options.dryRun) {
        log.syncError(`This database already has ${applied} migration(s) recorded.`)
        log.syncError('Regenerating renumbers every file, and the migrations table keys on the filename,')
        log.syncError('so already-applied migrations would look pending and run a second time.')
        log.syncError('  Point at an empty database, or re-run with --force if you know it is safe.')
        process.exit(ExitCode.FatalError)
      }

      const plan = await regenerateMigrationCorpus({
        dialect: target,
        dryRun: true,
        replaceUnmarked: options.replaceUnmarked,
        onlyExistingTables: options.onlyExistingTables,
      })

      if (resultFailed(plan)) {
        log.syncError(plan.error.message)
        process.exit(ExitCode.FatalError)
      }

      const { files, removed, removedObsolete, removedDataOnly, preserved, preservedOutOfScope, preservedData, relocated, models, modelRoots, unrebuildable } = plan.value
      // Where the corpus actually is: DB_MIGRATIONS_PATH, or a per-dialect
      // directory, can put it somewhere other than database/migrations.
      const corpusDir = relativeMigrationDirectory(plan.value.dir)

      // Preserved files are the ones no rerun can recreate, so they are the
      // only part of this plan a user cannot undo by running the command
      // again. List them by name rather than as a count (stacksjs/stacks#2234),
      // and split the reasons. A protected history file either predates
      // the marker or follows a CREATE migration that must retain its original
      // chronology. An out-of-scope file describes a table this app's models
      // no longer describe (stacksjs/stacks#2255). A data file inserts rows no
      // model describes.
      const dataKept = new Set(preservedData)
      const outOfScope = new Set(preservedOutOfScope)
      const protectedHistory = preserved.filter(f => !outOfScope.has(f) && !dataKept.has(f))
      const outOfScopeKept = preservedOutOfScope.filter(f => !dataKept.has(f))
      const movedTo = new Map(relocated.map(r => [r.from, r.to]))

      const protectedHistoryBlock = protectedHistory.length === 0
        ? ''
        : `
  • ${protectedHistory.length} protected history file(s) will be KEPT:
${protectedHistory.map(f => `      ${f}`).join('\n')}
    These files either cannot be regenerated safely or follow a preserved
    CREATE migration whose chronology must remain stable. --replace-unmarked
    only replaces files that genuinely lack the @generated marker.`

      // Named, because each is someone's decision being reversed: worth
      // reading before agreeing, even though none of them changes what a
      // database built from the new corpus looks like.
      const obsoleteBlock = removedObsolete.length === 0
        ? ''
        : `
  • ${removedObsolete.length} of those describe nothing the regenerated corpus lacks (enum types it declares, drops of indexes it never builds):
${removedObsolete.map(f => `      ${f}`).join('\n')}`

      const dataOnlyBlock = removedDataOnly.length === 0
        ? ''
        : `
  • ${removedDataOnly.length} of those are data-only migrations, no-ops on a fresh database:
${removedDataOnly.map(f => `      ${f}`).join('\n')}
    They only DELETE or UPDATE rows, and every table the corpus builds starts
    empty. A database that already ran them keeps their effect.`

      const dataBlock = preservedData.length === 0
        ? ''
        : `
  • ${preservedData.length} data migration(s) insert rows (INSERT ... VALUES / COPY) and will be KEPT:
${preservedData.map(f => `      ${f}${movedTo.has(f) ? `  -> renumbered to ${movedTo.get(f)}` : ''}`).join('\n')}
    That can be reference data no model describes, so no flag removes it.${relocated.length > 0
      ? `
    Renumbered ones fill a table the corpus now creates, so they move after it;
    their logical name is unchanged, so a database that ran them will not again.`
      : ''}`

      // Capped, unlike the unmarked list: an app that narrowed its model scope
      // can have seventy of these, and scrolling the confirmation prompt off
      // the screen is its own kind of unreadable.
      const OUT_OF_SCOPE_SHOWN = 20
      const outOfScopeMore = outOfScopeKept.length - OUT_OF_SCOPE_SHOWN
      const outOfScopeBlock = outOfScopeKept.length === 0
        ? ''
        : `
  • ${outOfScopeKept.length} file(s) describe tables this corpus does not rebuild, and will be KEPT:
${outOfScopeKept.slice(0, OUT_OF_SCOPE_SHOWN).map(f => `      ${f}`).join('\n')}${outOfScopeMore > 0 ? `\n      ... and ${outOfScopeMore} more` : ''}
    Nothing in scope regenerates these, so removing them would leave the app
    with no definition for those tables at all. If they belong to framework
    models your app relies on without declaring (users, jobs, payments, ...),
    either publish them with \`buddy publish:model <Name>\` or
    re-run with --only-existing-tables to rebuild just these tables in the
    target dialect. database.models.includeFrameworkDefaults also works, but it
    adopts the framework's ENTIRE schema: every framework model becomes a
    migration in your app, which for an app declaring a handful of models is
    dozens of files it never asked for.`

      // The roots that actually contributed. Saying "app/Models and the
      // framework defaults" unconditionally was wrong for every app that has
      // models of its own (stacksjs/stacks#2255).
      // Tables --only-existing-tables could not re-emit. Their files keep the
      // old dialect, so a corpus that looks converted is not, and saying so is
      // the difference between a clear result and a migration that fails later.
      const unrebuildableBlock = unrebuildable.length === 0
        ? ''
        : `
  • ${unrebuildable.length} table(s) in this corpus have no model behind them and will KEEP their current files:
${unrebuildable.map(t => `      ${t}`).join('\n')}
    Nothing can regenerate them, so those files stay in their existing dialect.
    Publish the models with \`buddy publish model <Name>\` to convert them too.`

      const rootList = modelRoots.length === 0
        ? 'no model directory'
        : modelRoots.map(root => relative(process.cwd(), root) || root).join(' and ')

      // eslint-disable-next-line no-console
      console.log(`
  Regenerate plan: ${target}
  ─────────────────────────────────────────────
  • ${models} model(s) read from ${rootList}
  • ${files.length} migration file(s) will be written to ${corpusDir}
  • ${removed.length} existing file(s) will be removed${obsoleteBlock}${dataOnlyBlock}${dataBlock}${protectedHistoryBlock}${outOfScopeBlock}${unrebuildableBlock}
  • These files are tracked in git, so review with \`git diff\` afterwards
  ─────────────────────────────────────────────
`)

      if (options.dryRun) {
        await outro('Dry run. Nothing was written.', { startTime: perf, useSeconds: true })
        process.exit(ExitCode.Success)
      }

      if (!isCI && hasTTY && process.stdin.isTTY) {
        await log.flush()
        const proceed = await confirm({ message: `Replace ${removed.length} migration file(s) with ${files.length} generated for ${target}?`, initial: false })

        if (!proceed) {
          await outro('Cancelled. Nothing was written.', { startTime: perf, useSeconds: true })
          process.exit(ExitCode.Success)
        }
      }

      const result = await regenerateMigrationCorpus({
        dialect: target,
        replaceUnmarked: options.replaceUnmarked,
        onlyExistingTables: options.onlyExistingTables,
      })

      if (resultFailed(result)) {
        log.syncError(result.error.message)
        process.exit(ExitCode.FatalError)
      }

      log.success(`Wrote ${result.value.files.length} ${target} migration file(s) to ${relativeMigrationDirectory(result.value.dir)}.`)

      // Regeneration just renumbered every file, and the ledger keys on the
      // filename — so without this, every migration this database had already
      // applied now reads as pending and re-runs on the next `migrate`
      // (stacksjs/stacks#2203). Reconciling is only reachable here after the
      // guard above, i.e. an empty ledger or an explicit --force, and it is
      // strictly safer than leaving the rows pointing at files that no longer
      // exist.
      //
      // Counted again rather than trusting the count taken before: regenerating
      // loads the app's database config, and a ledger read before that may have
      // been a different database's.
      const recordedNow = applied > 0 ? applied : await countAppliedMigrations().catch(() => 0)

      if (recordedNow > 0) {
        const { reconcileMigrationLedger } = await import('@stacksjs/database')
        const fixed = await reconcileMigrationLedger({
          regenerated: { removed: result.value.removed, written: result.value.files.map(file => file.name) },
        })
        logLedgerChanges(fixed, 'info')

        if (fixed.skipped.length > 0) {
          log.warn(`${fixed.skipped.length} ledger entr(ies) need a look:`)
          for (const entry of fixed.skipped.slice(0, 10))
            log.info(`      ${entry.file} - ${entry.reason}`)
          if (fixed.skipped.length > 10)
            log.info(`      … +${fixed.skipped.length - 10} more - run \`./buddy migrate:status\``)
        }

        // A regenerated file is recorded only when the database already has
        // everything it creates. One that is still pending will run, and its
        // `CREATE ... IF NOT EXISTS` matches by NAME: an index the database
        // holds under an older name gets built a second time. Aligning first
        // renames those, adds what is genuinely missing, and leaves the rest
        // provably present, so the reconcile after it records them.
        log.info('This database has history. Before `./buddy migrate`, bring its schema in line with the models:')
        log.info('  ./buddy migrate:align            # what differs, and what can be repaired safely')
        log.info('  ./buddy migrate:align --apply    # rename legacy indexes, add missing indexes and foreign keys')
        log.info('  ./buddy migrate:status --reconcile   # record the regenerated files the schema now satisfies')
      }

      log.info('Review the change with `git diff`, then run `./buddy migrate`.')
      await outro('Regenerated.', { startTime: perf, useSeconds: true })
      process.exit(ExitCode.Success)
    })

  // `buddy migrate:align` — make a live database match the models without
  // writing a migration file.
  //
  // For the database that drifted from its history: hand-written migrations
  // that named indexes their own way, skipped foreign keys, or sized columns
  // smaller than the models now say. Neither `migrate` (it only runs files the
  // ledger lacks) nor a regenerated corpus (`CREATE ... IF NOT EXISTS` is a
  // no-op against a taken name) can repair that. Plans by default; `--apply`
  // runs the safe repairs as one transaction. See schema-align.ts.
  buddy
    .command('migrate:align', 'Repair model/schema drift without writing migrations (PostgreSQL, local SQLite missing columns)')
    .option('--apply', 'Run the safe repairs, in one transaction', { default: false })
    .option('--widen-integers', 'Also widen integer columns the models declare as bigint (rewrites those tables)', { default: false })
    .option('--relax-constraints', 'Also remove obsolete NOT NULL constraints, polymorphic foreign keys, and conflicting keys with an enforced model reference', { default: false })
    .option('-f, --force', 'With --apply, skip the confirmation', { default: false })
    .option('--json', 'Emit the plan as JSON', { default: false })
    .action(async (options: { apply?: boolean, widenIntegers?: boolean, relaxConstraints?: boolean, force?: boolean, json?: boolean }) => {
      const perf = options.json ? undefined : await intro('buddy migrate:align')
      const { alignSchema } = await import('@stacksjs/database')

      let planned: Awaited<ReturnType<typeof alignSchema>>

      try {
        planned = await alignSchema({ widenIntegers: options.widenIntegers, relaxConstraints: options.relaxConstraints })
      }
      catch (error) {
        log.syncError(`Could not compare the database with the models: ${error instanceof Error ? error.message : String(error)}`)
        process.exit(ExitCode.FatalError)
      }

      if (options.json) {
        // eslint-disable-next-line no-console
        console.log(JSON.stringify(planned, null, 2))
        process.exit(ExitCode.Success)
      }

      if (!planned.supported) {
        await log.info(`migrate:align is not supported for "${planned.dialect}" yet. Supported: PostgreSQL and missing columns in existing local SQLite files. Nothing was compared.`)
        await outro('Skipped.', { startTime: perf!, useSeconds: true })
        process.exit(ExitCode.Success)
      }

      const { actions, reports, refused } = planned.plan
      const report: string[] = ['', `  Align plan: ${planned.dialect}`, '  ─────────────────────────────────────────────']
      if (planned.dialect === 'sqlite')
        report.push('  SQLite scope: safe missing columns only. Existing constraints, indexes, triggers and extra data are preserved; broader changes are not applied.', '')

      if (actions.length > 0) {
        report.push(`  ${actions.length} safe repair(s)${options.apply ? '' : ' - run with --apply to make them, in one transaction'}:`)
        for (const action of actions)
          report.push(`      • ${action.detail}`, `          ${action.sql};`)
        report.push('')
      }

      if (refused.length > 0) {
        report.push(`  ${refused.length} repair(s) REFUSED - the data would violate them:`)
        for (const action of refused)
          report.push(`      • ${action.detail}: ${action.reason}`)
        report.push('')
      }

      if (reports.length > 0) {
        report.push(`  ${reports.length} difference(s) left for you to decide - destructive or ambiguous, never applied:`)
        for (const item of reports.slice(0, 40))
          report.push(`      • [${item.kind}] ${item.detail}`)
        if (reports.length > 40)
          report.push(`      … +${reports.length - 40} more (--json lists all)`)
        report.push('')
      }

      if (actions.length === 0 && refused.length === 0 && reports.length === 0)
        report.push(planned.dialect === 'sqlite' ? '  No missing-column repairs or inspected metadata differences. Other SQLite constraints are outside this alignment slice.' : '  The database matches the models.', '')

      // eslint-disable-next-line no-console
      console.log(report.join('\n'))

      if (!options.apply || actions.length === 0) {
        await outro(options.apply ? 'Nothing to repair.' : 'Plan only. Nothing was changed.', { startTime: perf!, useSeconds: true })
        process.exit(refused.length > 0 ? ExitCode.FatalError : ExitCode.Success)
      }

      if (!options.force && !isCI && hasTTY && process.stdin.isTTY) {
        await log.flush()
        const proceed = await confirm({ message: `Apply ${actions.length} repair(s) to the ${process.env.APP_ENV || 'local'} database "${currentDatabaseLabel()}"?`, initial: false })

        if (!proceed) {
          await outro('Cancelled. Nothing was changed.', { startTime: perf!, useSeconds: true })
          process.exit(ExitCode.Success)
        }
      }

      try {
        // Planned again rather than replaying the plan above: the database may
        // have moved while the prompt waited.
        const applied = await alignSchema({ apply: true, widenIntegers: options.widenIntegers, relaxConstraints: options.relaxConstraints })
        await log.success(`Applied ${applied.applied.length} repair(s).`)
        for (const action of applied.plan.refused)
          await log.warn(`Refused: ${action.detail}: ${action.reason}`)
      }
      catch (error) {
        log.syncError(`Nothing was changed - the repairs run as one transaction and it failed: ${error instanceof Error ? error.message : String(error)}`)
        process.exit(ExitCode.FatalError)
      }

      await log.info('Migrations whose every table, index and type now exists can be recorded without running:')
      await log.info('  ./buddy migrate:status --reconcile')
      await outro('Aligned.', { startTime: perf!, useSeconds: true })
      process.exit(ExitCode.Success)
    })

  buddy
    .command('migrate:verify-models', 'Check generated migrations for coverage of the active model tables')
    .action(async () => {
      const { activeMigrationDirectory, appOwnedAuthTables, declaredTableName, listModelSources, runtimeOwnedTables } = await import('@stacksjs/database')
      const { verifyModelDrivenMigrationCorpus } = await import('@stacksjs/database/model-verify')
      const migrationsDir = await activeMigrationDirectory()
      const runtimeOwned = new Set(runtimeOwnedTables(appOwnedAuthTables().keys()))
      const expectedTables = new Set<string>()

      for (const model of listModelSources() ?? []) {
        // Respect re-exports and computed table names just as generation does.
        const definition = (await import(model.file)).default
        const table = typeof definition?.table === 'string' ? definition.table.toLowerCase() : declaredTableName(model)
        if (!runtimeOwned.has(table))
          expectedTables.add(table)
      }

      const report = verifyModelDrivenMigrationCorpus({ migrationsDir, expectedTables: [...expectedTables].sort() })
      if (!report.checkedFiles)
        await log.error(`No migrations found in ${relativeMigrationDirectory(migrationsDir)}`)
      if (report.handWrittenFiles.length)
        await log.error(`Hand-written migrations: ${report.handWrittenFiles.join(', ')}`)
      if (report.missingTables.length)
        await log.error(`Missing model tables: ${report.missingTables.join(', ')}`)
      if (report.ok)
        await log.success(`Verified ${expectedTables.size} model tables in ${report.checkedFiles} generated migrations`)
      process.exit(report.ok ? ExitCode.Success : ExitCode.FatalError)
    })

  // `buddy migrate:status` — compare the corpus on disk, the `migrations`
  // ledger, and the live schema.
  //
  // The ledger alone cannot be trusted to describe itself: it keys on the
  // filename, regeneration renumbers files, and a renumbered migration then
  // reads as pending forever. In the reported case (stacksjs/stacks#2203) the
  // ledger claimed 6 applied while the schema reflected 22, and the first
  // symptom was a 500 from an unrelated feature weeks later. Reading the schema
  // is what tells "applied, row lost" apart from "genuinely never ran".
  buddy
    .command('migrate:status', 'Compare database/migrations, the migrations ledger, and the live schema')
    .option('--reconcile', 'Repair the ledger where the schema proves what happened', { default: false })
    .option('--include-partial', 'With --reconcile, also record half-applied migrations', { default: false })
    .option('--requeue-reverted', 'With --reconcile, un-record the migrations of a table that is missing so the next migrate rebuilds it', { default: false })
    .option('--json', 'Emit the audit as JSON', { default: false })
    .option('--strict', 'Also fail when a migration was written by hand rather than generated from the models', { default: false })
    .option('--require-applied', 'Also fail when the next migrate would run anything, or the database cannot be audited: the check for a deploy, after migrate', { default: false })
    .action(async (options: { reconcile?: boolean, includePartial?: boolean, requeueReverted?: boolean, json?: boolean, strict?: boolean, requireApplied?: boolean }) => {
      const perf = options.json ? undefined : await intro('buddy migrate:status')

      const { auditMigrationLedger, handWrittenMigrations, reconcileMigrationLedger } = await import('@stacksjs/database')
      const audit = await auditMigrationLedger()
      const handWritten = (await handWrittenMigrations()).files
      const strict = strictMode(options)
      const handWrittenFails = strict && handWritten.length > 0
      // Pending is not drift: on a developer machine it means "migrate next".
      // Right after a deploy's migrate it is the failure, and so is a database
      // this cannot audit at all, which proves nothing either way (#3594).
      const requireApplied = options.requireApplied === true
      const notApplied = requireApplied && (audit.behind || !audit.supported)

      if (options.json) {
        // eslint-disable-next-line no-console
        console.log(JSON.stringify({ ...audit, handWritten }, (_k, v) => (v instanceof Set ? [...v] : v), 2))
        process.exit(audit.drift || handWrittenFails || notApplied ? ExitCode.FatalError : ExitCode.Success)
      }

      if (!audit.supported) {
        log.info(`Dialect "${audit.dialect}" is not audited. Nothing to compare.`)

        if (notApplied) {
          await outro('--require-applied: this database cannot be audited, so nothing proves its migrations ran.', { startTime: perf!, useSeconds: true, type: 'error' })
          process.exit(ExitCode.FatalError)
        }

        await outro('Skipped.', { startTime: perf!, useSeconds: true })
        process.exit(ExitCode.Success)
      }

      const { counts, entries, orphans } = audit
      const list = (status: string): string[] => entries.filter(e => e.status === status).map(e => e.file)

      // One buffer, one write. `log.*` is async and `console.log` is not, so
      // interleaving them detaches every heading from the list it introduces.
      const report: string[] = []
      const section = (heading: string, files: string[]): void => {
        if (files.length === 0) return

        if (heading) report.push(`  ${heading}`)
        for (const file of files.slice(0, 8)) report.push(`      ${file}`)
        if (files.length > 8) report.push(`      … +${files.length - 8} more`)
        report.push('')
      }

      report.push('')
      report.push(`  Migration status: ${audit.dialect}`)
      report.push('  ─────────────────────────────────────────────')
      report.push(`  ${entries.length + audit.gated.length} file(s) on disk · ${audit.recordedCount} recorded in the ledger`)
      report.push('')

      if (counts.applied > 0)
        report.push(`  ${counts.applied} applied - recorded, and present in the schema.`, '')
      if (counts.unverifiable > 0)
        report.push(`  ${counts.unverifiable} unverifiable - not recorded, and data migrations leave no schema trace to check. The next \`buddy migrate\` runs them.`, '')
      if (audit.gated.length > 0)
        report.push(`  ${audit.gated.length} skipped - owned by a disabled feature, so \`buddy migrate\` does not run them until it is enabled.`, '')

      section(`${counts.pending} pending - not applied yet, will run on the next \`buddy migrate\`:`, list('pending'))

      if (counts.stranded > 0) {
        report.push(`  ${counts.stranded} STRANDED - already applied to the schema, but missing from the ledger.`)
        report.push('  These re-run on the next `buddy migrate`, which is unsafe for anything not idempotent.')
        section('', list('stranded'))
      }

      section(`${counts.partial} PARTIAL - some effects present, some missing. Needs a human:`, list('partial'))
      section(`${counts.reverted} REVERTED - recorded as applied, but the effects are gone from the schema:`, list('reverted'))

      if (orphans.length > 0) {
        section(
          `${orphans.length} orphaned ledger row(s) - recorded, but no such file on disk:`,
          orphans.map((o) => {
            if (o.renamedTo)
              return `${o.migration}  -> renumbered to ${o.renamedTo}`
            // A superseded row is the SAME migration recorded twice, once under
            // each numbering — saying "migration deleted?" about it sent readers
            // looking for a file that was never missing.
            if (audit.remapPlan.superseded.includes(o.migration))
              return `${o.migration}  (duplicate; already recorded under its current name)`
            if (audit.remapPlan.ambiguous.includes(o.migration))
              return `${o.migration}  (its name matches more than one file; which one is unknowable)`

            return `${o.migration}  (no counterpart; migration deleted?)`
          }),
        )
      }

      // History, not drift: migrations renamed or regenerated long ago. No
      // file of this corpus is what they record, so nothing re-runs because of
      // them, and no reconcile could clear them (stacksjs/stacks#3594).
      if (audit.history.length > 0) {
        section(`${audit.history.length} ledger row(s) for migrations no longer on disk - history, not drift:`, audit.history)
        report.push('  Each is kept so its migration never runs twice if the file comes back.', '')
      }

      // History, not drift: the files are still there, in the corpus this
      // database ran before it had one of its own (stacksjs/stacks#3163).
      if (audit.foreign.length > 0) {
        const corpora = [...new Set(audit.foreign.map(row => relativeMigrationDirectory(row.corpus)))]
        report.push(`  ${audit.foreign.length} ledger row(s) from ${corpora.join(', ')} - history, not drift.`)
        report.push(`  This database ran them before it moved to ${relativeMigrationDirectory(audit.dir)}. They are kept,`)
        report.push('  so those files never run here twice, and nothing matches them to this corpus by name.', '')
      }

      if (handWritten.length > 0) {
        section(`${handWritten.length} hand-written - no \`-- qb:generated\` marker, so no model describes ${handWritten.length === 1 ? 'it' : 'them'}${strict ? ' (fails --strict)' : ''}:`, handWritten)
        report.push('  Move each change into app/Models and regenerate, or allow the file in')
        report.push('  database.safety.allowHandWrittenMigrations (reference data no model can describe).', '')
      }

      // eslint-disable-next-line no-console
      console.log(report.join('\n'))

      if (!audit.drift) {
        if (handWrittenFails) {
          await outro('--strict: hand-written migrations (see above).', { startTime: perf!, useSeconds: true, type: 'error' })
          process.exit(ExitCode.FatalError)
        }

        if (notApplied) {
          const waiting = entries.filter(entry => !entry.recorded).length
          await outro(`--require-applied: ${waiting} migration(s) not applied (see above). Run \`buddy migrate\`.`, { startTime: perf!, useSeconds: true, type: 'error' })
          process.exit(ExitCode.FatalError)
        }

        await outro('Ledger matches the corpus and the schema.', { startTime: perf!, useSeconds: true })
        process.exit(ExitCode.Success)
      }

      if (!options.reconcile) {
        // eslint-disable-next-line no-console
        console.log(`
  Repair with:  ./buddy migrate:status --reconcile
  That repoints renumbered ledger rows and records migrations the schema
  already proves. It never runs SQL from a migration file.

  A table the ledger says exists but the database lacks:
                ./buddy migrate:status --reconcile --requeue-reverted
  That un-records the migrations that built it, only when none of them
  touches a table that is still there, so the next migrate rebuilds it.
`)
        await outro('Drift detected.', { startTime: perf!, useSeconds: true, type: 'error' })
        process.exit(ExitCode.FatalError)
      }

      const fixed = await reconcileMigrationLedger({ includePartial: options.includePartial, requeueReverted: options.requeueReverted })
      logLedgerChanges(fixed, 'success')

      if (fixed.skipped.length > 0) {
        // Through the logger, like the header: `log.*` is async and
        // `console.log` is not, so mixing them printed this list above the
        // line that introduces it.
        log.warn(`Left ${fixed.skipped.length} entr(ies) alone:`)
        for (const entry of fixed.skipped.slice(0, 8))
          log.info(`      ${entry.file} - ${entry.reason}`)
        if (fixed.skipped.length > 8)
          log.info(`      … +${fixed.skipped.length - 8} more`)
      }
      // Pruning counts as a repair. Without it here, a run that deleted four
      // duplicate rows reported "Pruned 4 duplicate ledger row(s)" and then
      // "Nothing could be repaired automatically" two lines later.
      if (fixed.retired.length === 0 && fixed.remapped.length === 0 && fixed.recorded.length === 0 && fixed.pruned.length === 0 && fixed.requeued.length === 0)
        log.info('Nothing could be repaired automatically.')

      // A ledger row whose file is gone is left alone on purpose - pruning it
      // would let the migration run a second time - but saying only that leaves
      // the operator at a dead end: `doctor` keeps failing, the repair it names
      // declines, and nothing says what to do next. Both ways out, once.
      if (fixed.skipped.some(entry => entry.reason.includes('no longer exists on disk'))) {
        log.info('A recorded migration with no file is not repaired automatically: removing the row would let it run again.')
        log.info('  Restore the file if it went missing by accident - a bad merge, a partial checkout.')
        log.info('  Delete the row by hand if the migration is genuinely retired: DELETE FROM migrations WHERE migration = \'<file>\'.')
      }

      // A gate asked whether the database is current, so it is asked again of
      // the repaired ledger rather than answered "Reconciled.".
      if (requireApplied) {
        const after = await auditMigrationLedger()

        if (after.behind || after.drift) {
          await outro('--require-applied: still not current after reconciling (see above).', { startTime: perf!, useSeconds: true, type: 'error' })
          process.exit(ExitCode.FatalError)
        }
      }

      await outro('Reconciled.', { startTime: perf!, useSeconds: true })
      process.exit(handWrittenFails ? ExitCode.FatalError : ExitCode.Success)
    })

  buddy
    .command('migrate:rollback', 'Rollback the last database migration batch (or N steps)')
    .option('--step <n>', 'Number of migrations to rollback')
    .option('--batch <n>', 'Specific migration batch number to rollback')
    .option('--pretend', 'Dump the SQL queries that would be run without executing them', { default: false })
    .option('--allow-irreversible', 'Forget migrations that cannot be undone, leaving their changes in place', { default: false })
    .option('-f, --force', 'Force the rollback to run without interactive prompts', { default: false })
    .option('--json', 'Output rollback results as JSON', { default: false })
    .example('buddy migrate:rollback')
    .example('buddy migrate:rollback --step 2')
    .example('buddy migrate:rollback --batch 3 --pretend')
    .action(async (options: { step?: string | number, batch?: string | number, pretend?: boolean, allowIrreversible?: boolean, force?: boolean, json?: boolean }) => {
      const perf = options.json ? undefined : await intro('buddy migrate:rollback')

      try {
        let step: number | undefined

        if (options.step !== undefined && options.step !== '') {
          step = Number.parseInt(String(options.step), 10)

          if (!Number.isFinite(step) || step < 1) {
            await log.error(`Invalid --step value "${options.step}": expected a positive integer.`)
            process.exit(ExitCode.InvalidArgument)
          }
        }

        let batch: number | undefined

        if (options.batch !== undefined && options.batch !== '') {
          batch = Number.parseInt(String(options.batch), 10)

          if (!Number.isFinite(batch) || batch < 1) {
            await log.error(`Invalid --batch value "${options.batch}": expected a positive integer.`)
            process.exit(ExitCode.InvalidArgument)
          }
        }

        if (!options.pretend) {
          const guards = await resolveMigrationGuards()

          if (guards.confirmMigrate && !options.force) {
            if (isCI || !hasTTY) {
              log.debug('[migrate:rollback] confirmMigrate guard skipped - non-interactive environment.')
            }
            else {
              const APP_ENV = process.env.APP_ENV || 'local'
              await log.flush()
              const proceed = await confirm({
                message: `Rollback migrations on the ${APP_ENV} database "${currentDatabaseLabel()}"?`,
                initial: false,
              })

              if (!proceed) {
                if (!options.json)
                  await outro('Migration rollback cancelled - no changes applied.', { startTime: perf, useSeconds: true })
                process.exit(ExitCode.Success)
              }
            }
          }
        }

        const { rollbackMigrations } = await import('@stacksjs/database')
        const result = await rollbackMigrations({
          step,
          batch,
          pretend: Boolean(options.pretend),
          allowIrreversible: Boolean(options.allowIrreversible),
        })

        if (options.json) {
          process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
          process.exit(ExitCode.Success)
        }

        if (result.rolledBack.length === 0) {
          log.info('Nothing to rollback.')
        }
        else {
          for (const name of result.rolledBack)
            log.info(`  ${result.pretended ? '[pretend]' : 'Rolled back:'} ${name}`)

          if (result.pretended && result.statements.length > 0) {
            for (const stmt of result.statements)
              log.info(`    SQL (${stmt.migration}): ${stmt.sql}`)
          }

          for (const stmt of result.irreversible)
            log.warn(`    ${result.pretended ? 'Cannot be undone' : 'Left in place'} (${stmt.migration}): ${stmt.sql}`)
        }

        await outro(
          result.pretended
            ? `Previewed rollback of ${result.rolledBack.length} migration(s)`
            : `Rolled back ${result.rolledBack.length} migration(s)`,
          { startTime: perf, useSeconds: true },
        )
        process.exit(ExitCode.Success)
      }
      catch (error) {
        await log.error('Migration rollback failed:', error)
        process.exit(ExitCode.FatalError)
      }
    })

  buddy
    .command('migrate:refresh', 'Rollback and re-run migrations (optionally re-seeding)')
    .option('--step <n>', 'Number of migrations to rollback before re-running')
    .option('--seed', 'Run database seeders after refreshing migrations', { default: false })
    .option('-f, --force', 'Force the refresh to run without interactive prompts', { default: false })
    .option('--json', 'Output refresh results as JSON', { default: false })
    .example('buddy migrate:refresh')
    .example('buddy migrate:refresh --step 2 --seed')
    .action(async (options: { step?: string | number, seed?: boolean, force?: boolean, json?: boolean }) => {
      const perf = options.json ? undefined : await intro('buddy migrate:refresh')

      try {
        let step: number | undefined

        if (options.step !== undefined && options.step !== '') {
          step = Number.parseInt(String(options.step), 10)

          if (!Number.isFinite(step) || step < 1) {
            await log.error(`Invalid --step value "${options.step}": expected a positive integer.`)
            process.exit(ExitCode.InvalidArgument)
          }
        }

        const guards = await resolveMigrationGuards()

        if (guards.confirmMigrate && !options.force) {
          if (isCI || !hasTTY) {
            log.debug('[migrate:refresh] confirmMigrate guard skipped - non-interactive environment.')
          }
          else {
            const APP_ENV = process.env.APP_ENV || 'local'
            await log.flush()
            const proceed = await confirm({
              message: `Refresh (rollback and re-run) migrations on the ${APP_ENV} database "${currentDatabaseLabel()}"?`,
              initial: false,
            })

            if (!proceed) {
              if (!options.json)
                await outro('Migration refresh cancelled - no changes applied.', { startTime: perf, useSeconds: true })
              process.exit(ExitCode.Success)
            }
          }
        }

        const runPostRefreshSeeding = Boolean(options.seed)
        const { refreshMigrations } = await import('@stacksjs/database')
        const result = await refreshMigrations({ step })

        if (runPostRefreshSeeding) {
          await executeSeedersAfterRefresh()
          result.seeded = true
        }

        if (options.json) {
          process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
          process.exit(ExitCode.Success)
        }

        log.info(`Rolled back ${result.rolledBack.length} migration(s), re-applied ${result.migrated.length} migration(s)${result.seeded ? ', and seeded database' : ''}.`)
        await outro('Database migrations refreshed', { startTime: perf, useSeconds: true })
        process.exit(ExitCode.Success)
      }
      catch (error) {
        await log.error('Migration refresh failed:', error)
        process.exit(ExitCode.FatalError)
      }
    })

  buddy
    .command('migrate:reset', 'Rollback and reset all database migrations')
    .option('-f, --force', 'Skip the drop-database confirmation (only honored when the migrateFresh guard is "allow")', { default: false })
    .option('--json', 'Output reset result as JSON', { default: false })
    .example('buddy migrate:reset')
    .example('buddy migrate:reset --force')
    .action(async (options: { force?: boolean, json?: boolean }) => {
      const perf = options.json ? undefined : await intro('buddy migrate:reset')

      try {
        const guards = await resolveMigrationGuards()
        const dbLabel = currentDatabaseLabel()
        const APP_ENV = process.env.APP_ENV || 'local'

        if (guards.migrateFresh === 'disabled') {
          await log.error(
            `\`buddy migrate:reset\` is disabled by your migration safety guards (it DROPS every table).\n`
            + `  Target: ${APP_ENV} database "${dbLabel}"\n`
            + `  To allow it, set database.safety.migrateFresh to 'allow' in config/database.ts,\n`
            + `  or run once with: DB_MIGRATE_FRESH=allow ./buddy migrate:reset`,
          )
          if (!options.json)
            await outro('migrate:reset refused - the migrateFresh guard is set to "disabled".', { startTime: perf, useSeconds: true, type: 'error' })
          process.exit(ExitCode.FatalError)
        }

        const canBypass = guards.migrateFresh === 'allow' && options.force === true

        if (!canBypass) {
          if (isCI || !hasTTY) {
            const hint = guards.migrateFresh === 'confirm'
              ? 'Guard is "confirm": migrate:reset must be run interactively.'
              : 'Re-run with --force to drop the database non-interactively.'
            await log.error(`Refusing to drop the ${APP_ENV} database "${dbLabel}" in a non-interactive environment. ${hint}`)
            if (!options.json)
              await outro('migrate:reset cancelled.', { startTime: perf, useSeconds: true, type: 'warning' })
            process.exit(ExitCode.FatalError)
          }

          log.warn(`This will DROP ALL TABLES in the ${APP_ENV} database "${dbLabel}". All data will be lost.`)
          await log.flush()
          const typed = await text({ message: `Type the database name "${dbLabel}" to confirm (blank to cancel):` })

          if (typed.trim() !== dbLabel) {
            if (!options.json)
              await outro('migrate:reset cancelled - confirmation did not match.', { startTime: perf, useSeconds: true })
            process.exit(ExitCode.Success)
          }
        }

        const { resetDatabase } = await import('@stacksjs/database')
        const result = await resetDatabase()

        if (result.isErr) {
          await log.error('Database migration reset failed:', result.error)
          process.exit(ExitCode.FatalError)
        }

        if (options.json) {
          process.stdout.write(`${JSON.stringify({ reset: true, message: result.value }, null, 2)}\n`)
          process.exit(ExitCode.Success)
        }

        log.success(result.value || 'All migrations reset.')
        await outro('Database migrations reset', { startTime: perf, useSeconds: true })
        process.exit(ExitCode.Success)
      }
      catch (error) {
        await log.error('Database migration reset failed:', error)
        process.exit(ExitCode.FatalError)
      }
    })

  onUnknownSubcommand(buddy, "migrate")
}

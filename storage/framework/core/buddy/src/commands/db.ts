import type { CLI } from '@stacksjs/types'
import type { BackupKey } from '../backup-encryption'
import type { BackupManifest } from '../backup-manifest'
import type { BackupDestination, BackupPolicy, BackupTarget } from '../database-backup'
import type { RestoreTestReceipt } from '../restore-test'
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs'
import { basename, isAbsolute, join, resolve } from 'node:path'
import process from 'node:process'
import { bold, confirmOrNull, cyan, dim, formatTable, green, intro, log, outro, red, yellow } from '@stacksjs/cli'
import { ExitCode } from '@stacksjs/types'
import { generateBackupKey, isEncryptedBackup, parseBackupKey, resolveBackupKey } from '../backup-encryption'
import { buildBackupManifest, isEmptyDump, manifestPath, writeBackupManifest } from '../backup-manifest'
import { formatReceipt, newestTestableDump, RECEIPTS_DIR, runRestoreTest, scratchDatabaseName, unrestorableReceipt, writeReceipt } from '../restore-test'
import { formatBytes, inspectDatabase, inspectDatabaseTable, monitorDatabases } from '../database-inspect'
import {
  backupFileName,
  backupPolicyProblems,
  DEFAULT_BACKUP_DIR,
  DEFAULT_DUMP_TIMEOUT_SECONDS,
  DEFAULT_RETAIN,
  describeCommand,
  downloadOffsiteBackup,
  dumpCommand,
  dumpSqlite,
  ensureBackupDir,
  isBackupFileName,
  listOffsiteBackups,
  prunableBackups,
  pruneOffsiteBackups,
  resolveBackupDestination,
  resolveBackupTarget,
  parseBackupDestination,
  readDump,
  resolveBackupDir,
  resolveBackupPolicy,
  resolveBackupRetain,
  resolveBackupTimeout,
  restoreCommand,
  restoreSqlite,
  serverOnlyExtensions,
  tightenBackups,
  UnusableOffsiteBackupError,
  uploadOffsite,
  writeDump,
} from '../database-backup'

/**
 * The database this app actually opens.
 *
 * `@stacksjs/config` merges `config/*.ts` asynchronously and only re-binds its
 * exports once `overridesReady` resolves, so reading `config.database` before
 * then answers with the FRAMEWORK DEFAULT rather than the project's config
 * (stacksjs/stacks#2333). There is no barrier anywhere above this: the CLI
 * does not await it, so this function has to.
 *
 * That matters most where it is least visible. `applyPreMigrationBackup`
 * splices `db:backup --before-migrations` into a site's `preStart` ahead of
 * `migrate`, so an early read means dumping one database while `migrate`
 * changes another - and reporting success. A backup of the wrong database is
 * worse than no backup, because it is one you would restore from.
 *
 * The rejection is swallowed on purpose. `overridesReady` rejects when boot
 * validation finds ANY issue in ANY config file, but that check runs after
 * every config module has already merged into `overrides` in place, so the
 * values here are complete either way. Letting it propagate would mean a typo
 * in an unrelated file - `ports.frontend`, say - aborts the pre-migration
 * backup and therefore the deploy, which is a worse failure than the one it
 * would be reporting. The validator has already printed the issues itself.
 *
 * Deliberately untested, which is worth stating rather than hiding - but not
 * for the reason recorded here before. That reason was that early and late
 * reads agree in this repo, because `database.default` comes from
 * `DB_CONNECTION` and the environment is available synchronously. They do not
 * agree: the framework default is a hardcoded `'sqlite'` that never consults
 * the environment, and only `config/database.ts` reads `DB_CONNECTION`, so the
 * two differ whenever that variable says anything else. Measured directly against the config layer:
 *
 *     early: {"dbDefault":"sqlite"}
 *     late:  {"dbDefault":"postgres"}
 *
 * What is true is the observation that an ordering assertion passes with this
 * barrier removed, and the reason is the boot sequence rather than the value.
 * `bunfig.toml` preloads the framework's own preloader, so the config load is
 * already in flight before `main()` runs and has settled long before commands
 * are registered, let alone run. Instrumented on both edges:
 * `atRegistration=settled`, `atHandlerEntry=already-settled` - with the await
 * here removed.
 *
 * So this await is defence against a boot sequence that stops winning that
 * race, not against `DB_CONNECTION` being synchronous. Cheap enough to keep on
 * a path where being wrong means restoring from a backup of the wrong database,
 * and a test could only assert an ordering the preload already guarantees.
 */
export async function backupTarget(): Promise<BackupTarget | null> {
  const { config, overridesReady } = await import('@stacksjs/config')
  await overridesReady.catch(() => {})
  const target = resolveBackupTarget((config)?.database)
  if (!target || target.engine === 'sqlite')
    return target
  // The dump tools reach the server the app does, under the app connection's
  // TLS rule (stacksjs/stacks#3616): DB_SSL, and the compliance profile's
  // where the app is deployed.
  const { resolveDatabaseTls } = await import('@stacksjs/database')
  return resolveDatabaseTls({ driver: target.engine, host: target.host }).ssl ? { ...target, ssl: true } : target
}

/**
 * The configured offsite destination, behind the same config barrier as
 * {@link backupTarget} and for the same reason: read early and an app that
 * configured `backups.destination` in `config/database.ts` looks like an app
 * that configured nothing, so the dump quietly stays on one disk.
 */
export async function backupDestination(override?: string): Promise<BackupDestination | null> {
  if (override?.trim())
    return parseBackupDestination(override)

  const { config, overridesReady } = await import('@stacksjs/config')
  await overridesReady.catch(() => {})
  return resolveBackupDestination((config)?.database, process.env)
}

/**
 * How many dumps to keep, behind the same config barrier as
 * {@link backupTarget}: read early, `backups.retain` in `config/database.ts`
 * would look unset and the default would quietly win.
 */
export async function backupRetain(flag?: string): Promise<number> {
  const { config, overridesReady } = await import('@stacksjs/config')
  await overridesReady.catch(() => {})
  return resolveBackupRetain((config)?.database, process.env, flag)
}

/**
 * Copy a dump to its destination.
 *
 * Streamed rather than read into memory: a dump is the whole database, and the
 * boxes this runs on are sized for the web process.
 *
 * Failure is thrown, not logged. The caller is `db:backup`, whose whole
 * contract is that a dump exists somewhere the instance is not — reporting
 * success after the upload failed would leave exactly the belief this feature
 * exists to correct.
 */
export async function backupTimeout(flag?: string): Promise<number> {
  const { config, overridesReady } = await import('@stacksjs/config')
  await overridesReady.catch(() => {})
  return resolveBackupTimeout((config)?.database, process.env, flag)
}

/** `config.database`, behind the same barrier as {@link backupTarget}. */
async function loadedDatabaseConfig(): Promise<unknown> {
  const { config, overridesReady } = await import('@stacksjs/config')
  await overridesReady.catch(() => {})
  return (config)?.database
}

/**
 * The backup key (`DB_BACKUP_KEY`, then `backups.key`), or null. One that is
 * set but malformed throws: a dump is never written in plaintext because its
 * key was mistyped.
 */
export async function backupKey(): Promise<BackupKey | null> {
  return resolveBackupKey(await loadedDatabaseConfig(), process.env)
}

/** What the app, or its compliance profile, requires of a backup. */
export async function backupPolicy(): Promise<BackupPolicy> {
  return resolveBackupPolicy(await loadedDatabaseConfig())
}

/** Is this a production deploy, where the policy asks for an offsite copy? */
function isProduction(): boolean {
  return (process.env.APP_ENV ?? '').trim().toLowerCase() === 'production'
}

/** Copy a dump, a manifest or a receipt to the destination: the disk, or the very bucket, it names. */
function uploadBackup(destination: BackupDestination, file: string, fileName: string): Promise<string> {
  return uploadOffsite(destination, file, fileName)
}

/** Where dumps are written and looked for, as an absolute path: see {@link resolveBackupDir}. */
async function backupDir(out?: string): Promise<string> {
  const dir = resolveBackupDir(await loadedDatabaseConfig(), process.env, out)
  return isAbsolute(dir) ? dir : resolve(process.cwd(), dir)
}

/** Every dump in `dir`, oldest first. Missing directory means none yet. */
function existingBackups(dir: string): string[] {
  if (!existsSync(dir))
    return []

  return readdirSync(dir).filter(isBackupFileName).sort()
}

/**
 * Is there actually a database to dump?
 *
 * A first deploy runs `migrate` against nothing, and failing it because there
 * was no database to back up would mean an app could never take its first
 * release. Only SQLite can be answered locally; a server engine is answered by
 * whether the dump tool can connect, which is the dump itself.
 */
function sqliteDatabaseExists(target: BackupTarget): boolean {
  const path = sqliteFile(target)
  return existsSync(path) && statSync(path).size > 0
}

/** The SQLite file this app opens, as an absolute path. */
function sqliteFile(target: BackupTarget): string {
  return isAbsolute(target.database) ? target.database : resolve(process.cwd(), target.database)
}

/** Delete the oldest dumps, and their manifests, until only `retain` remain. */
function prune(dir: string, retain: number): string[] {
  const removed = prunableBackups(existingBackups(dir), retain)

  for (const name of removed) {
    rmSync(join(dir, name), { force: true })
    rmSync(manifestPath(join(dir, name)), { force: true })
  }

  return removed
}

export function db(buddy: CLI): void {
  buddy
    .command('db:backup', 'Dump the application database to a file')
    .option('--out [dir]', `Where to write the dump (default: DB_BACKUP_DIR, backups.dir, or ${DEFAULT_BACKUP_DIR})`)
    // No default here: a default would always be "set" and shadow
    // DB_BACKUP_RETAIN and backups.retain, which the deploy relies on (#3079).
    .option('--retain [count]', `How many dumps to keep (default: DB_BACKUP_RETAIN, backups.retain, or ${DEFAULT_RETAIN})`)
    // No default, for the reason --retain has none.
    .option('--timeout [seconds]', `Stop a dump that runs longer than this and fail (default: DB_BACKUP_TIMEOUT, backups.timeout, or ${DEFAULT_DUMP_TIMEOUT_SECONDS})`)
    .option('--before-migrations', 'Deploy mode: succeed quietly when there is no database yet', { default: false })
    .option('--destination [uri]', 'Copy the dump offsite: s3://bucket/prefix or disk://name/prefix')
    .option('--verbose', 'Enable verbose output', { default: false })
    .example('buddy db:backup')
    .example('buddy db:backup --out /var/backups/app --retain 30')
    .example('buddy db:backup --destination disk://backups/daily')
    .action(async (options: { out?: string, retain?: string, timeout?: string, beforeMigrations?: boolean, destination?: string, verbose?: boolean }) => {
      const perf = await intro('buddy db:backup')

      try {
        const target = await backupTarget()

        if (!target) {
          // Not an error. An app on an engine we will not pretend to dump
          // (vitess, dynamodb) should not have its deploy fail over it.
          await outro('No dumpable database is configured; nothing to back up.', { startTime: perf, useSeconds: true })
          process.exit(ExitCode.Success)
        }

        if (target.engine === 'sqlite' && !sqliteDatabaseExists(target)) {
          const message = `No database at ${target.database} yet; nothing to back up.`

          if (options.beforeMigrations) {
            await outro(message, { startTime: perf, useSeconds: true })
            process.exit(ExitCode.Success)
          }

          log.warn(message)
          await outro('Nothing backed up.', { startTime: perf, useSeconds: true })
          process.exit(ExitCode.Success)
        }

        // Read before the dump, so a retention nobody can parse fails the
        // backup before it costs a dump's worth of time and disk.
        const retain = await backupRetain(options.retain)
        const timeoutMs = await backupTimeout(options.timeout)

        // The key and the policy are read before the dump too: a dump the
        // policy forbids is never written, so it is never written in plaintext.
        const key = await backupKey()
        const policy = await backupPolicy()
        const production = isProduction()
        // Resolved early only when the policy needs it. Otherwise a malformed
        // destination must not stop a pre-migration dump from existing at all.
        const requiredOffsite = policy.requireDestination && production ? await backupDestination(options.destination) : undefined
        const problems = backupPolicyProblems(policy, { hasKey: Boolean(key), hasDestination: Boolean(requiredOffsite), production })
        if (problems.length)
          throw new Error(problems.join('\n'))

        const dir = await backupDir(options.out)
        ensureBackupDir(dir)
        // Dumps from before they were written private, closed now rather than
        // when retention reaches them.
        const tightened = tightenBackups(dir)
        if (tightened.length)
          log.info(`Made ${tightened.length} older dump(s) readable by their owner only.`)

        const createdAt = new Date()
        const name = backupFileName(target, createdAt, { encrypted: Boolean(key) })
        const destination = join(dir, name)

        // Extensions the app role could not create are left out, so the dump
        // restores as that role (see SERVER_ONLY_EXTENSIONS_SQL).
        const serverOnly = await serverOnlyExtensions(target)
        if (serverOnly.extensions.length)
          log.info(`Leaving out the server's extension(s) ${serverOnly.extensions.join(', ')}: only a superuser can create them, and nothing of the app's uses them.`)
        else if (serverOnly.skipped)
          log.warn(`Not checking for server-only extensions: ${serverOnly.skipped}. A restore as the app's role may stop at one.`)
        const command = dumpCommand(target, { excludeExtensions: serverOnly.extensions })
        let tables: Record<string, number> | undefined

        if (command) {
          if (options.verbose)
            log.info(describeCommand(command))
          await writeDump(command, destination, target.password, key ? { timeoutMs, encrypt: key } : { timeoutMs })
        }
        else {
          tables = await dumpSqlite(sqliteFile(target), destination, key ?? undefined)
        }

        // The manifest reads a server dump back to count its rows, so a dump
        // that does not decrypt or inflate fails here, not at the restore.
        let manifest: BackupManifest

        try {
          manifest = await buildBackupManifest({ dump: destination, target, createdAt, key, tables })
        }
        catch (error) {
          throw new Error(`${destination} was written but does not read back: ${error instanceof Error ? error.message : String(error)}`)
        }
        // Before a server's first migration its database exists but holds no
        // tables, so there is nothing for this dump to make recoverable: the
        // same case as a SQLite file that does not exist yet. Kept, it would
        // be the newest dump on the box and offsite, which is the one a
        // restore of `latest` and the daily restore test pick, and copying it
        // off a box with no storage credentials yet would fail the deploy.
        if (options.beforeMigrations && isEmptyDump(manifest)) {
          rmSync(destination, { force: true })
          await outro(`${target.database} has no tables yet; nothing to back up.`, { startTime: perf, useSeconds: true })
          process.exit(ExitCode.Success)
        }

        const manifestFile = await writeBackupManifest(destination, manifest)
        const rows = Object.values(manifest.tables).reduce((sum, count) => sum + count, 0)
        log.success(`Wrote ${destination} (${(manifest.bytes / 1024).toFixed(1)} KB, ${Object.keys(manifest.tables).length} tables, ${rows} rows${key ? `, encrypted with backup key ${key.id}` : ''})`)

        const removed = prune(dir, retain)
        if (removed.length)
          log.info(`Pruned ${removed.length} older dump(s), keeping ${retain}.`)

        // The offsite half. Resolved BEFORE the dump would be nicer for a bad
        // URI, but the dump is what the deploy is waiting on and a malformed
        // destination should not be the thing that stops a pre-migration
        // backup from existing at all.
        const offsite = requiredOffsite ?? await backupDestination(options.destination)

        if (offsite) {
          const uploaded = await uploadBackup(offsite, destination, name)
          // The manifest second, so one offsite always has its dump beside it.
          await uploadBackup(offsite, manifestFile, basename(manifestFile))
          log.success(`Copied to ${uploaded}, with its manifest`)

          const prunedOffsite = await pruneOffsiteBackups(offsite, retain)
          if (prunedOffsite.length)
            log.info(`Pruned ${prunedOffsite.length} older offsite dump(s), keeping ${retain}.`)
        }
        else {
          // Said on every dump rather than once in the docs: a file on the same
          // disk as the database is not a backup of the box (#2313).
          log.info(
            'This dump is on the same disk as the database. Set `backups.destination` in config/database.ts '
            + '(or DB_BACKUP_DESTINATION) to copy it off the box.',
          )
        }

        await outro('Database backed up', { startTime: perf, useSeconds: true })
      }
      catch (error) {
        // Deliberately fatal. The caller is usually a deploy about to run
        // `migrate` against production, and continuing would do the exact thing
        // this command exists to make recoverable.
        //
        // AWAITED. `log.error` is async, so `await log.error(...)` immediately
        // followed by `process.exit()` kills the process before the logger
        // flushes and the command exits 1 having printed nothing. Measured on
        // this exact command against a live Postgres: a real `pg_dump` version
        // mismatch produced a silent exit 1. A backup step whose failures are
        // invisible is worse than no backup step at all.
        await log.error('Database backup failed:', error)
        process.exit(ExitCode.FatalError)
      }

      process.exit(ExitCode.Success)
    })

  buddy
    .command('db:backups', 'List the database dumps that have been taken')
    .option('--out [dir]', `Where dumps are kept (default: DB_BACKUP_DIR, backups.dir, or ${DEFAULT_BACKUP_DIR})`)
    .option('--destination [uri]', 'List backups stored at an offsite destination (s3://bucket/prefix or disk://name/prefix)')
    .option('--json', 'Output backup list as JSON', { default: false })
    .example('buddy db:backups')
    .example('buddy db:backups --destination disk://backups/daily')
    .action(async (options: { out?: string, destination?: string | boolean, json?: boolean }) => {
      if (options.destination !== undefined && options.destination !== false) {
        try {
          const override = typeof options.destination === 'string' ? options.destination : undefined
          const dest = await backupDestination(override)

          if (!dest) {
            await log.error('No offsite backup destination configured. Pass --destination <uri> or set DB_BACKUP_DESTINATION.')
            process.exit(ExitCode.FatalError)
          }

          const remote = await listOffsiteBackups(dest)
          const label = `${dest.kind}://${dest.target}${dest.prefix ? `/${dest.prefix}` : ''}`

          if (options.json) {
            process.stdout.write(`${JSON.stringify({ destination: label, backups: remote }, null, 2)}\n`)
            process.exit(ExitCode.Success)
          }

          if (!remote.length) {
            log.info(`No dumps at ${label}.`)
            await log.flush()
            process.exit(ExitCode.Success)
          }

          log.info(`${remote.length} dump(s) at ${label}, oldest first:`)

          for (const entry of remote) {
            const sizeStr = entry.size !== undefined ? `  ${(entry.size / 1024).toFixed(1)} KB` : ''
            log.info(`  ${entry.name}${sizeStr}`)
          }

          await log.flush()
          process.exit(ExitCode.Success)
        }
        catch (error) {
          await log.error('Failed to list offsite backups:', error)
          process.exit(ExitCode.FatalError)
        }
      }

      const dir = await backupDir(options.out)
      const backups = existingBackups(dir)

      if (options.json) {
        const items = backups.map(name => ({
          name,
          path: join(dir, name),
          size: statSync(join(dir, name)).size,
        }))
        process.stdout.write(`${JSON.stringify({ dir, backups: items }, null, 2)}\n`)
        process.exit(ExitCode.Success)
      }

      if (!backups.length) {
        log.info(`No dumps in ${dir}.`)
        await log.flush()
        process.exit(ExitCode.Success)
      }

      log.info(`${backups.length} dump(s) in ${dir}, oldest first:`)

      for (const name of backups) {
        const size = statSync(join(dir, name)).size
        log.info(`  ${name}  ${(size / 1024).toFixed(1)} KB`)
      }

      await log.flush()
      process.exit(ExitCode.Success)
    })

  buddy
    .command('db:restore [file]', 'Restore the application database from a dump')
    .option('--out [dir]', `Where dumps are kept (default: DB_BACKUP_DIR, backups.dir, or ${DEFAULT_BACKUP_DIR})`)
    .option('--from [uri]', 'Stream and restore a dump from offsite storage (s3://bucket/prefix or disk://name/prefix, supports .../latest)')
    .option('--force', 'Skip the confirmation prompt', { default: false })
    .option('--verbose', 'Enable verbose output', { default: false })
    .example('buddy db:restore')
    .example('buddy db:restore 2026-08-13T09-00-00-000.sqlite.sqlite --force')
    .example('buddy db:restore --from disk://backups/daily/latest --force')
    .action(async (file: string | undefined, options: { out?: string, from?: string, force?: boolean, verbose?: boolean }) => {
      const perf = await intro('buddy db:restore')

      let stagedOffsite: Awaited<ReturnType<typeof downloadOffsiteBackup>> | null = null

      try {
        const { assertDestructiveCommandAllowed } = await import('@stacksjs/database/runtime')
        assertDestructiveCommandAllowed('db:restore')
        const target = await backupTarget()

        if (!target) {
          await log.error('No restorable database is configured.')
          process.exit(ExitCode.FatalError)
        }

        let name: string
        let source: string

        if (options.from) {
          stagedOffsite = await downloadOffsiteBackup(options.from)
          name = stagedOffsite.name
          source = stagedOffsite.file
          if (stagedOffsite.manifest)
            log.info(`Verified offsite backup ${name} (sha256=${stagedOffsite.manifest.sha256.slice(0, 12)}…)`)
        }
        else {
          const dir = await backupDir(options.out)
          const backups = existingBackups(dir)

          // No argument means the newest, which is what someone typing this in a
          // hurry almost always wants.
          const selected = file ?? backups[backups.length - 1]

          if (!selected) {
            await log.error(`No dumps found in ${dir}.`)
            process.exit(ExitCode.FatalError)
          }

          name = selected
          source = isAbsolute(name) ? name : join(dir, name)

          if (!existsSync(source)) {
            await log.error(`No such dump: ${source}`)
            process.exit(ExitCode.FatalError)
          }
        }

        if (!options.force) {
          // confirmOrNull, not confirm: `confirm` maps EOF to its default, so a
          // non-interactive shell would answer "yes" to overwriting a
          // production database on the operator's behalf.
          const answer = await confirmOrNull({
            message: `Replace ${target.engine} database "${target.database}" with ${name}? The current contents are lost.`,
            initial: false,
          })

          if (answer !== true) {
            await outro('Restore cancelled.', { startTime: perf, useSeconds: true })
            process.exit(ExitCode.Success)
          }
        }

        // Only an encrypted dump needs the key, so only then can a malformed
        // one stop a restore.
        const key = isEncryptedBackup(name) ? await backupKey() : null

        // The database is replaced, not added to: it usually has the schema
        // already (the live one, or a new host the deploy has migrated).
        const command = restoreCommand(target, { replace: true })

        if (command) {
          if (options.verbose)
            log.info(describeCommand(command))
          await readDump(command, source, target.password, key ? { key } : {})
        }
        else {
          const displaced = await restoreSqlite(source, sqliteFile(target), Date.now(), key ?? undefined)
          if (displaced)
            log.info(`The database that was there is kept at ${displaced}`)
        }

        log.success(`Restored ${target.database} from ${name}`)
        await outro('Database restored', { startTime: perf, useSeconds: true })
      }
      catch (error) {
        await log.error('Database restore failed:', error)
        process.exit(ExitCode.FatalError)
      }
      finally {
        stagedOffsite?.cleanup()
      }

      process.exit(ExitCode.Success)
    })

  buddy
    .command('db:restore-test', 'Restore the newest dump into a scratch database and check its row counts')
    .option('--out [dir]', `Where dumps are kept (default: DB_BACKUP_DIR, backups.dir, or ${DEFAULT_BACKUP_DIR})`)
    .option('--from [uri]', 'Stream and verify a dump from offsite storage (s3://bucket/prefix or disk://name/prefix, supports .../latest)')
    .option('--json', 'Print the receipt as JSON', { default: false })
    .example('buddy db:restore-test')
    .example('buddy db:restore-test --from disk://backups/daily/latest')
    .action(async (options: { out?: string, from?: string, json?: boolean }) => {
      let passed = false
      let stagedOffsite: Awaited<ReturnType<typeof downloadOffsiteBackup>> | null = null
      let target: BackupTarget | null = null
      let dir: string | null = null
      // Writes the receipt beside the dumps and copies it offsite, so the
      // freshness check reads this test's outcome, whatever it was.
      const record = async (receipt: RestoreTestReceipt): Promise<void> => {
        ensureBackupDir(dir!)
        const written = await writeReceipt(dir!, receipt)
        // Evidence that is only on the box goes with the box, so the receipt
        // follows the dumps offsite.
        const offsite = await backupDestination()
        const uploaded = offsite ? await uploadBackup(offsite, written, `${RECEIPTS_DIR}/${basename(written)}`) : null

        if (options.json) {
          process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`)
        }
        else {
          process.stdout.write(formatReceipt(receipt))
          process.stdout.write(`Receipt: ${written}${uploaded ? `, copied to ${uploaded}` : ''}\n`)
        }
      }

      try {
        target = await backupTarget()
        if (!target)
          throw new Error('No restorable database is configured.')

        dir = await backupDir(options.out)
        let found: { file: string, manifest: BackupManifest } | null = null

        if (options.from) {
          stagedOffsite = await downloadOffsiteBackup(options.from, { requireManifest: true })
          found = { file: stagedOffsite.file, manifest: stagedOffsite.manifest! }
        }
        else {
          found = await newestTestableDump(dir, existingBackups(dir))
          if (!found)
            throw new Error(`No dump in ${dir} has a manifest yet. Take one with \`buddy db:backup\`.`)
        }

        const key = isEncryptedBackup(found.file) ? await backupKey() : null
        const configured = (await loadedDatabaseConfig() as { backups?: { restoreTestDatabase?: unknown } } | null)?.backups?.restoreTestDatabase
        const receipt = await runRestoreTest({ target, file: found.file, manifest: found.manifest, key, scratch: scratchDatabaseName(target, configured) })
        await record(receipt)
        passed = receipt.passed
      }
      catch (error) {
        await log.error('The restore test could not run:', error)
        // The newest offsite dump was there and could not be used: that is
        // the failure this test exists to catch, so it is recorded as one.
        // Without a receipt the freshness check would keep reporting the last
        // test that passed.
        if (error instanceof UnusableOffsiteBackupError && target && dir) {
          try {
            const configured = (await loadedDatabaseConfig() as { backups?: { restoreTestDatabase?: unknown } } | null)?.backups?.restoreTestDatabase
            await record(unrestorableReceipt({ target, file: error.file, manifest: error.manifest, reason: error.message, scratch: scratchDatabaseName(target, configured) }))
          }
          catch (recordError) {
            await log.error('The failed restore test could not be recorded:', recordError)
          }
        }
      }
      finally {
        stagedOffsite?.cleanup()
      }

      await log.flush()
      process.exit(passed ? ExitCode.Success : ExitCode.FatalError)
    })

  buddy
    .command('db:backup-key', 'Print a new key for encrypting database dumps')
    .example('buddy db:backup-key')
    .example('buddy db:backup-key | buddy env:set DB_BACKUP_KEY --stdin --file .env.production')
    .action(async () => {
      const written = generateBackupKey()
      // The key alone on standard output, so it can be piped into env:set;
      // what to do with it goes to standard error.
      process.stdout.write(`${written}\n`)
      process.stderr.write([
        `Backup key ${parseBackupKey(written).id}. Set it as DB_BACKUP_KEY wherever backups are taken and restored:`,
        '  buddy db:backup-key | buddy env:set DB_BACKUP_KEY --stdin --file .env.production',
        'Keep a copy somewhere other than the backups and the server, such as a password manager.',
        'A dump cannot be restored without the key it was made with.',
        '',
      ].join('\n'))
      process.exit(ExitCode.Success)
    })

  buddy
    .command('db:show', 'Display information about the active database, version, connections, and tables')
    .option('--counts', 'Include exact row counts for each table', { default: false })
    .option('--connection [name]', 'Inspect a specific database connection')
    .option('--json', 'Output database information as JSON', { default: false })
    .example('buddy db:show')
    .example('buddy db:show --counts')
    .example('buddy db:show --json')
    .action(async (options: { counts?: boolean, connection?: string, json?: boolean }) => {
      try {
        const info = await inspectDatabase({
          counts: Boolean(options.counts),
          connection: options.connection || undefined,
        })

        if (options.json) {
          process.stdout.write(`${JSON.stringify(info, null, 2)}\n`)
          process.exit(ExitCode.Success)
        }

        const border = process.stdout.isTTY ? 'unicode' : 'compact'
        const summary = formatTable(
          ['Property', 'Value'],
          [
            ['Driver', cyan(info.driver)],
            ['Database', info.database],
            ['Version', info.version],
            ['Open Connections', info.openConnections !== null ? String(info.openConnections) : '-'],
            ['Total Size', formatBytes(info.sizeBytes)],
            ['Destructive Commands', info.destructiveCommandsProhibited ? yellow('prohibited') : green('allowed')],
          ],
          { border },
        )
        process.stdout.write(`${bold('Database Overview')}\n${summary}\n`)

        if (info.tables.length > 0) {
          process.stdout.write(`\n${bold('Tables')} ${dim(`(${info.tables.length})`)}\n`)
          const headers = options.counts ? ['Table', 'Rows', 'Size'] : ['Table', 'Size']
          const rows = info.tables.map(t =>
            options.counts
              ? [cyan(t.name), t.rows !== null ? String(t.rows) : '-', formatBytes(t.sizeBytes)]
              : [cyan(t.name), formatBytes(t.sizeBytes)],
          )
          process.stdout.write(`${formatTable(headers, rows, { border })}\n`)
        }
        else {
          process.stdout.write(`\n${dim('No tables found.')}\n`)
        }

        process.exit(ExitCode.Success)
      }
      catch (error) {
        await log.error('Failed to inspect database:', error)
        process.exit(ExitCode.FatalError)
      }
    })

  buddy
    .command('db:table <table>', 'Display detailed schema information (columns, indexes, foreign keys, row count) for a table')
    .option('--connection [name]', 'Inspect a specific database connection')
    .option('--json', 'Output table information as JSON', { default: false })
    .example('buddy db:table users')
    .example('buddy db:table orders --json')
    .action(async (tableName: string, options: { connection?: string, json?: boolean }) => {
      try {
        const info = await inspectDatabaseTable(tableName, {
          connection: options.connection || undefined,
        })

        if (options.json) {
          process.stdout.write(`${JSON.stringify(info, null, 2)}\n`)
          process.exit(ExitCode.Success)
        }

        process.stdout.write(`${bold(`Table: ${info.table}`)} ${dim(`(${info.driver} · ${info.rowCount} row${info.rowCount === 1 ? '' : 's'})`)}\n\n`)

        const border = process.stdout.isTTY ? 'unicode' : 'compact'
        process.stdout.write(`${bold('Columns')}\n`)
        process.stdout.write(`${formatTable(
          ['Name', 'Type', 'Nullable', 'Default', 'Primary Key'],
          info.columns.map(c => [
            cyan(c.name),
            c.type,
            c.nullable ? 'yes' : 'no',
            c.default ?? '-',
            c.primaryKey ? green('PK') : '-',
          ]),
          { border },
        )}\n`)

        if (info.indexes.length > 0) {
          process.stdout.write(`\n${bold('Indexes')}\n`)
          process.stdout.write(`${formatTable(
            ['Name', 'Columns', 'Unique', 'Primary'],
            info.indexes.map(idx => [
              cyan(idx.name),
              idx.columns.join(', ') || '-',
              idx.unique ? 'yes' : 'no',
              idx.primary ? 'yes' : 'no',
            ]),
            { border },
          )}\n`)
        }

        if (info.foreignKeys.length > 0) {
          process.stdout.write(`\n${bold('Foreign Keys')}\n`)
          process.stdout.write(`${formatTable(
            ['Column', 'References', 'On Update', 'On Delete'],
            info.foreignKeys.map(fk => [
              cyan(fk.column),
              `${fk.referencesTable}.${fk.referencesColumn}`,
              fk.onUpdate,
              fk.onDelete,
            ]),
            { border },
          )}\n`)
        }

        process.exit(ExitCode.Success)
      }
      catch (error) {
        await log.error(`Failed to inspect table "${tableName}":`, error)
        process.exit(ExitCode.FatalError)
      }
    })

  buddy
    .command('db:monitor', 'Monitor database connection status and active connection counts')
    .option('--databases [databases]', 'Comma-separated database connection names to monitor')
    .option('--max [max]', 'Maximum allowed open connections before warning', { default: '100' })
    .option('--json', 'Output monitor report as JSON', { default: false })
    .example('buddy db:monitor')
    .example('buddy db:monitor --databases sqlite,postgres --max 50')
    .action(async (options: { databases?: string, max?: string, json?: boolean }) => {
      try {
        const max = Number.parseInt(String(options.max ?? '100'), 10)

        if (!Number.isFinite(max) || max < 0) {
          await log.error(`Invalid --max value "${options.max}": expected a non-negative integer.`)
          process.exit(ExitCode.InvalidArgument)
        }

        const databases = options.databases
          ? options.databases.split(',').map(s => s.trim()).filter(Boolean)
          : undefined

        const report = await monitorDatabases({ databases, max })

        if (options.json) {
          process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
        }
        else {
          const rows = report.databases.map(entry => [
            cyan(entry.connection),
            entry.driver,
            entry.status === 'ok' ? green('OK') : (entry.status === 'warning' ? yellow('WARNING') : red('ERROR')),
            entry.connections !== null ? `${entry.connections}/${entry.maxConnections}` : '-',
            `${entry.latencyMs}ms`,
            entry.message,
          ])
          const border = process.stdout.isTTY ? 'unicode' : 'compact'
          process.stdout.write(`${formatTable(['Connection', 'Driver', 'Status', 'Connections', 'Latency', 'Message'], rows, { border })}\n`)
        }

        process.exit(report.healthy ? ExitCode.Success : ExitCode.FatalError)
      }
      catch (error) {
        await log.error('Database monitor failed:', error)
        process.exit(ExitCode.FatalError)
      }
    })

  buddy
    .command('db:wipe', 'Drop all tables (and optionally views) from the active database')
    .option('--drop-views', 'Also drop database views', { default: false })
    .option('-f, --force', 'Skip interactive confirmation before dropping all tables', { default: false })
    .option('--json', 'Output wipe result as JSON', { default: false })
    .example('buddy db:wipe')
    .example('buddy db:wipe --drop-views --force --json')
    .action(async (options: { dropViews?: boolean, force?: boolean, json?: boolean }) => {
      const perf = options.json ? undefined : await intro('buddy db:wipe')

      try {
        if (!options.force) {
          if (options.json || !process.stdin.isTTY) {
            await log.error('Refusing to wipe database without --force in non-interactive mode.')
            process.exit(ExitCode.FatalError)
          }

          const confirmed = await confirmOrNull({
            message: 'Drop ALL tables from the active database? This cannot be undone.',
            initial: false,
          })

          if (confirmed !== true) {
            await log.info('Database wipe cancelled.')
            process.exit(ExitCode.Success)
          }
        }

        const { wipeDatabase } = await import('@stacksjs/database')
        const result = await wipeDatabase({ dropViews: Boolean(options.dropViews) })

        if (options.json) {
          process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
          process.exit(ExitCode.Success)
        }

        log.success(
          `Dropped ${result.droppedTables.length} table(s)`
          + `${result.droppedViews.length > 0 ? ` and ${result.droppedViews.length} view(s)` : ''}.`,
        )
        await outro('Database wiped successfully', { startTime: perf, useSeconds: true })
        process.exit(ExitCode.Success)
      }
      catch (error) {
        await log.error('Database wipe failed:', error)
        process.exit(ExitCode.FatalError)
      }
    })

  buddy
    .command('schema:dump', 'Dump the active database schema to a deterministic SQL or TypeScript Schema file. On SQLite, `buddy migrate` loads it first into a fresh database')
    .option('--output <path>', 'Custom output path for the schema dump')
    .option('--ts', 'Dump schema as a TypeScript Schema builder file instead of SQL', { default: false })
    .option('--sql', 'Dump schema as a raw SQL file even when database.migrationsFormat is "ts"', { default: false })
    .option('--prune', 'Delete the recorded migration files after dumping (SQLite only). Run it only after every database has migrated: one that has not would never run them', { default: false })
    .option('--json', 'Output schema dump metadata as JSON', { default: false })
    .example('buddy schema:dump')
    .example('buddy schema:dump --ts')
    .example('buddy schema:dump --output database/schema/sqlite-schema.sql --prune')
    .action(async (options: { output?: string, ts?: boolean, sql?: boolean, prune?: boolean, json?: boolean }) => {
      const perf = options.json ? undefined : await intro('buddy schema:dump')

      try {
        let format: 'sql' | 'ts' = 'sql'

        if (options.ts) {
          format = 'ts'
        }
        else if (options.sql) {
          format = 'sql'
        }
        else if (options.output?.toLowerCase().endsWith('.ts')) {
          format = 'ts'
        }
        else if (options.output?.toLowerCase().endsWith('.sql')) {
          format = 'sql'
        }
        else {
          const envFmt = process.env.DB_MIGRATIONS_FORMAT?.trim().toLowerCase()

          if (envFmt === 'ts' || envFmt === 'typescript' || envFmt === 'schema') {
            format = 'ts'
          }
          else if (envFmt !== 'sql') {
            try {
              const { config, overridesReady } = await import('@stacksjs/config')
              await overridesReady.catch(() => {})
              if ((config?.database as { migrationsFormat?: string } | undefined)?.migrationsFormat?.toLowerCase() === 'ts')
                format = 'ts'
            }
            catch { /* default to sql */ }
          }
        }

        const { activeMigrationDirectory, dumpDatabaseSchema } = await import('@stacksjs/database')
        const result = await dumpDatabaseSchema({
          format,
          outputPath: options.output || undefined,
          prune: Boolean(options.prune),
          migrationsDir: await activeMigrationDirectory(),
        })

        if (options.json) {
          process.stdout.write(`${JSON.stringify({
            path: result.path,
            dialect: result.dialect,
            format: result.format,
            tableCount: result.tableCount,
            migrationCount: result.migrationCount,
            prunedMigrations: result.prunedMigrations,
          }, null, 2)}\n`)
          process.exit(ExitCode.Success)
        }

        log.success(
          `Dumped ${result.dialect} schema (${result.tableCount} table(s), ${result.migrationCount} recorded migration(s)) to ${result.path}`,
        )
        if (result.prunedMigrations.length > 0)
          log.info(`Pruned ${result.prunedMigrations.length} migration file(s).`)

        await outro('Database schema dumped successfully', { startTime: perf, useSeconds: true })
        process.exit(ExitCode.Success)
      }
      catch (error) {
        await log.error('Schema dump failed:', error)
        process.exit(ExitCode.FatalError)
      }
    })

  buddy
    .command('db:verify-backup', 'Verify the newest SQLite backup checksum, integrity_check, and foreign_key_check')
    .option('--out <path>', `Inspect this directory (default: DB_BACKUP_DIR, then backups.dir, then ${DEFAULT_BACKUP_DIR})`)
    .option('--dir <path>', 'Alias for --out')
    .option('--json', 'Output JSON receipt', { default: false })
    .action(async (options: { out?: string, dir?: string, json?: boolean }) => {
      try {
        const { verifyLatestSqliteBackup } = await import('@stacksjs/database')
        const dir = await backupDir(options.out ?? options.dir)
        const receipt = verifyLatestSqliteBackup(dir)

        if (options.json) {
          process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`)
        }
        else if (receipt.ok) {
          log.success(`[db:verify-backup] Verified ${receipt.backupFile} (sha256=ok, integrity=ok, fk=0)`)
        }
        else {
          await log.error(`[db:verify-backup] Verification failed: ${receipt.error ?? receipt.sqliteIntegrity}`)
        }

        process.exit(receipt.ok ? ExitCode.Success : ExitCode.FatalError)
      }
      catch (error) {
        await log.error('Backup verification failed:', error)
        process.exit(ExitCode.FatalError)
      }
    })

  buddy
    .command('db:connections', 'List configured database connections for this project')
    .option('--json', 'Output connections as JSON', { default: false })
    .option('--reveal-secrets', 'Include connection passwords in output (use only over a trusted pipe)', { default: false })
    .example('buddy db:connections --json')
    .action(async (options: { json?: boolean, revealSecrets?: boolean }) => {
      try {
        const { config, overridesReady } = await import('@stacksjs/config')
        await overridesReady.catch(() => {})
        const summary = describeDatabaseConnections(
          (config?.database ?? {}) as Record<string, unknown>,
          Boolean(options.revealSecrets),
          process.cwd(),
        )

        if (options.json) {
          process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
        }
        else {
          process.stdout.write(`${formatTable(
            ['Name', 'Driver', 'Target', 'Default'],
            summary.connections.map(c => [
              cyan(c.name),
              c.driver,
              c.database || (c.host ? `${c.host}:${c.port ?? ''}` : '-'),
              c.isDefault ? green('yes') : '-',
            ]),
          )}\n`)
        }

        process.exit(ExitCode.Success)
      }
      catch (error) {
        await log.error('Failed to list database connections:', error)
        process.exit(ExitCode.FatalError)
      }
    })

  buddy
    .command('db:open [table]', 'Open the project database or table in QueryBird')
    .option('--print', 'Print the querybird:// URI without launching QueryBird', { default: false })
    .example('buddy db:open')
    .example('buddy db:open orders')
    .action(async (table: string | undefined, options: { print?: boolean }) => {
      const uri = querybirdOpenUri(process.cwd(), table)

      if (options.print) {
        process.stdout.write(`${uri}\n`)
        process.exit(ExitCode.Success)
      }

      try {
        const opener = process.platform === 'darwin'
          ? ['open', uri]
          : process.platform === 'win32'
            ? ['cmd', '/c', 'start', '', uri]
            : ['xdg-open', uri]
        const proc = Bun.spawn(opener, { stdout: 'ignore', stderr: 'ignore' })
        const code = await proc.exited

        if (code !== 0) {
          await log.info(`Could not open QueryBird automatically. Open this URI directly: ${uri}`)
        }
        else {
          await log.success(`Opening ${table ? `${table} ` : ''}in QueryBird...`)
        }

        process.exit(ExitCode.Success)
      }
      catch {
        await log.info(`Open this URI in QueryBird: ${uri}`)
        process.exit(ExitCode.Success)
      }
    })
}

export interface DescribedDatabaseConnection {
  name: string
  driver: string
  isDefault: boolean
  host?: string
  port?: number
  database?: string
  username?: string
  password?: string
  hasPassword: boolean
  prefix?: string
}

export function describeDatabaseConnections(
  dbConfig: Record<string, unknown>,
  revealSecrets = false,
  projectRoot: string = process.cwd(),
): { default: string, connections: DescribedDatabaseConnection[] } {
  const defaultName = String(dbConfig.default ?? 'sqlite')
  const rawConnections = (dbConfig.connections && typeof dbConfig.connections === 'object')
    ? dbConfig.connections as Record<string, Record<string, unknown>>
    : {}
  const connections: DescribedDatabaseConnection[] = []

  for (const [name, entry] of Object.entries(rawConnections)) {
    if (!entry || typeof entry !== 'object')
      continue

    const driver = String(entry.driver ?? name)
    const rawDb = typeof entry.database === 'string' ? entry.database : (typeof entry.name === 'string' ? entry.name : '')
    const database = (driver === 'sqlite' && rawDb && rawDb !== ':memory:' && !isAbsolute(rawDb))
      ? resolve(projectRoot, rawDb)
      : rawDb
    const rawPassword = typeof entry.password === 'string' ? entry.password : ''
    const portNum = entry.port !== undefined && entry.port !== '' ? Number(entry.port) : undefined
    connections.push({
      name,
      driver,
      isDefault: name === defaultName,
      ...(typeof entry.host === 'string' && entry.host ? { host: entry.host } : {}),
      ...(portNum && Number.isFinite(portNum) ? { port: portNum } : {}),
      ...(database ? { database } : {}),
      ...(typeof entry.username === 'string' && entry.username ? { username: entry.username } : {}),
      ...(revealSecrets && rawPassword ? { password: rawPassword } : {}),
      hasPassword: Boolean(rawPassword),
      ...(typeof entry.prefix === 'string' && entry.prefix ? { prefix: entry.prefix } : {}),
    })
  }

  return { default: defaultName, connections }
}

export function querybirdOpenUri(projectRoot: string, table?: string): string {
  const params = new URLSearchParams({ project: resolve(projectRoot) })
  if (table && table.trim())
    params.set('table', table.trim())
  return `querybird://open?${params.toString()}`
}

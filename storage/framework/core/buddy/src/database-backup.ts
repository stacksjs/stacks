/**
 * Taking a dump of the application database, and putting one back.
 *
 * ## Why this exists
 *
 * `buddy deploy` runs `migrate` on every deploy, against the production
 * database, with no way to undo it (stacksjs/stacks#2313). The most likely way
 * an app loses data is not a disk failure - it is a migration that did
 * something nobody meant, applied automatically, to the only copy.
 *
 * #2318 made the framework SAY so (`buddy doctor`, and a warning before
 * `deploy` runs). This is the half that does something about it: a dump taken
 * immediately before the schema changes, written outside the release tree so it
 * survives the release being pruned, and a restore path - because a backup
 * nobody has ever restored is a hypothesis, not a backup.
 *
 * ## What this is NOT
 *
 * It is not offsite. A dump on the same disk as the database survives a bad
 * migration and does not survive losing the box, so the `doctor` warning stays
 * exactly as it is until something copies these files somewhere else. Nothing
 * here should be read as "this app has backups".
 *
 * ## Why the commands are built here rather than in ts-cloud
 *
 * ts-cloud carries a full backup subsystem, but its logical database source
 * runs `pg_dumpall` through `runtime.exec()` against a **data container** and
 * throws for anything else, while `managedServices` installs the engine from
 * pantry as a boot-time systemd service. There is no container, so none of that
 * machinery can reach a Stacks box.
 *
 * The one thing that made a local implementation look unwise was the admin
 * connection: pantry's postgres grants `trust` on the unix socket but requires
 * md5 over TCP loopback, where the `postgres` superuser has no password, and
 * ts-cloud encodes that rule in an unexported `pgAdminCommand()`. This module
 * sidesteps it entirely by connecting as the **application's own user** with the
 * application's own password - the credentials the app already has, for the one
 * database it owns. No superuser, so no copy of that rule to drift.
 */

import type { BackupEngine } from '@stacksjs/database/backup-metadata'
import type { ComplianceProfile } from '@stacksjs/types'
import type { BackupKey } from './backup-encryption'
import type { TableCounts } from './backup-manifest'
import { Buffer } from 'node:buffer'
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { isBackupFileName } from '@stacksjs/database/backup-metadata'
import { BackupEncryptor, decryptedChunks, decryptFile, ENCRYPTED_BACKUP_SUFFIX, encryptFile, isEncryptedBackup } from './backup-encryption'
import { countSqliteRows } from './backup-manifest'

export type { BackupEngine } from '@stacksjs/database/backup-metadata'
export { isBackupFileName } from '@stacksjs/database/backup-metadata'

/**
 * Who may read a dump: the user that took it, and nobody else.
 *
 * A dump is a full copy of the database, and it sits on a disk the app shares
 * with whoever else is on the box. Left to the process's umask it was written
 * `-rw-r--r--`, so on a shared host every other tenant's user could read it,
 * while the manifest beside it, which holds only table names and counts, was
 * `-rw-------`. Encrypted or not, on every engine, a dump is written with this
 * mode from its first byte: a file that is tightened after it is written is
 * readable for as long as the dump takes.
 */
export const BACKUP_FILE_MODE = 0o600

/** The mode of a backup directory this command creates. One that already exists is left as it is. */
export const BACKUP_DIR_MODE = 0o700

/**
 * Make sure the directory dumps are written to exists.
 *
 * Only the directory itself is created private. Its parents are made the
 * ordinary way: on a deploy the dumps live under the site's shared directory,
 * which the app's own user has to be able to enter.
 */
export function ensureBackupDir(dir: string): void {
  if (existsSync(dir))
    return

  mkdirSync(dirname(dir), { recursive: true })

  try {
    mkdirSync(dir, { mode: BACKUP_DIR_MODE })
    // The umask can only take bits away, and a directory its owner cannot
    // enter is no use to the dump about to be written into it.
    chmodSync(dir, BACKUP_DIR_MODE)
  }
  catch (error) {
    // Two backups starting at once: the other one made it.
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST')
      throw error
  }
}

/**
 * Tighten the dumps already in `dir` that anyone else can read.
 *
 * Dumps taken before {@link BACKUP_FILE_MODE} stay readable until retention
 * removes them, which is `retain` more backups away. They are this command's
 * own files, the same ones it prunes, so the next backup closes them. Returns
 * the names it changed.
 */
export function tightenBackups(dir: string): string[] {
  if (!existsSync(dir))
    return []

  const tightened: string[] = []

  for (const name of readdirSync(dir)) {
    if (!isBackupFileName(name))
      continue

    const path = join(dir, name)

    try {
      const stat = lstatSync(path)
      if (!stat.isFile() || (stat.mode & 0o077) === 0)
        continue

      chmodSync(path, BACKUP_FILE_MODE)
      tightened.push(name)
    }
    catch {
      // Another user's file, or one pruned meanwhile: not this backup's to fail over.
    }
  }

  return tightened
}

/** Everything needed to dump one database. */
export interface BackupTarget {
  engine: BackupEngine
  /** SQLite: the file path. Server engines: the database name. */
  database: string
  host?: string
  port?: number
  username?: string
  password?: string
  /**
   * Require TLS to the server, as the app's own connection does
   * (stacksjs/stacks#3616). `backupTarget()` sets it from the same rule.
   */
  ssl?: boolean
}

/** An external dump command, ready to spawn. */
export interface DumpCommand {
  /** The binary, e.g. `pg_dump`. */
  bin: string
  args: string[]
  /** Extra environment, kept out of argv so the password never hits `ps`. */
  env: Record<string, string>
}

/**
 * Dialects that speak a wire protocol we know how to dump.
 *
 * `vitess` and `singlestore` are deliberately absent even though the framework
 * supports them. Both speak MySQL, but a `mysqldump` against a vtgate is not a
 * restorable backup of a sharded keyspace, and shipping one would be worse than
 * shipping nothing: it would look like a backup right up until the restore.
 */
const ENGINES: Record<string, BackupEngine> = {
  sqlite: 'sqlite',
  postgres: 'postgres',
  postgresql: 'postgres',
  mysql: 'mysql',
  mariadb: 'mysql',
}

/**
 * The dump target for a database config (`config.database`), or `null` when the
 * engine is one we will not pretend to back up.
 *
 * Reads the loaded config rather than `process.env` so an app that configured
 * its database in `config/database.ts` without env vars is dumped from what it
 * actually connects with.
 */
export function resolveBackupTarget(databaseConfig: unknown): BackupTarget | null {
  // Narrowed to what this function reads. The parameter is `unknown` on
  // purpose - it is handed whatever config was loaded - so the narrowing
  // belongs here rather than in a cast at each read.
  const cfg = databaseConfig as { default?: unknown, connections?: Record<string, unknown> } | null | undefined
  const dialect = String(cfg?.default ?? '').trim().toLowerCase()
  const engine = ENGINES[dialect]
  if (!engine)
    return null

  const connection = cfg?.connections?.[dialect] as {
    database?: unknown
    name?: unknown
    host?: unknown
    port?: unknown
    username?: unknown
    password?: unknown
  } | undefined
  if (!connection)
    return null

  if (engine === 'sqlite') {
    const database = String(connection.database ?? '').trim()
    return database ? { engine, database } : null
  }

  // `name` is what the mysql/postgres connection blocks call it; `database` is
  // accepted too so a hand-written config is not silently skipped.
  const database = String(connection.name ?? connection.database ?? '').trim()
  if (!database)
    return null

  return {
    engine,
    database,
    host: String(connection.host ?? '127.0.0.1'),
    port: Number(connection.port) || (engine === 'postgres' ? 5432 : 3306),
    username: String(connection.username ?? ''),
    password: String(connection.password ?? ''),
  }
}

/**
 * The dump file name for a moment in time.
 *
 * Sorts lexicographically in chronological order, which is what makes
 * {@link prunableBackups} and "restore the newest" a string sort rather than a
 * stat of every file.
 */
export function backupFileName(target: BackupTarget, at: Date, options: { encrypted?: boolean } = {}): string {
  const stamp = at.toISOString().replace(/[:.]/g, '-').replace('Z', '')
  // A server dump is SQL text, which gzip shrinks five to ten times, and
  // retention keeps several of them beside the live database: seven
  // uncompressed dumps of a 15 GB database filled a box (#3079). A SQLite
  // dump stays a database file, so it opens as one and restores by copying.
  const extension = target.engine === 'sqlite' ? 'sqlite' : 'sql.gz'
  // An encrypted dump says so in its name, so a restore knows it needs the key.
  return `${stamp}.${target.engine}.${extension}${options.encrypted ? ENCRYPTED_BACKUP_SUFFIX : ''}`
}

/** Is this dump gzipped, under any encryption, so it has to be inflated on its way back in? */
export function isCompressedBackup(name: string): boolean {
  return name.replace(/\.enc$/, '').endsWith('.gz')
}

/**
 * The external command that writes a dump of `target` to its stdout, for
 * {@link writeDump} to compress on the way to disk. Neither tool can gzip
 * a plain dump itself on every version we meet, and mysqldump not at all.
 *
 * `null` for SQLite, which is copied in-process with `VACUUM INTO` rather than
 * shelled out to a `sqlite3` binary that may not be installed.
 *
 * The password goes in the environment, never in argv: every user on the box
 * can read another process's command line out of `ps`, and a deploy that leaked
 * the production database password to the process table on every release would
 * be a worse bug than the one this file is fixing.
 */
/**
 * What makes a client tool require TLS: `PGSSLMODE=require` for pg_dump and
 * psql, which otherwise try TLS and fall back to plaintext, and
 * `--ssl-mode=REQUIRED` for the MySQL tools, which the host backup passes
 * them too. `require` encrypts without checking the certificate, as the app's
 * own connection does (stacksjs/stacks#3616).
 */
export function clientTls(target: BackupTarget): { args: string[], env: Record<string, string> } {
  if (!target.ssl)
    return { args: [], env: {} }

  return target.engine === 'postgres'
    ? { args: [], env: { PGSSLMODE: 'require' } }
    : { args: ['--ssl-mode=REQUIRED'], env: {} }
}

/**
 * The extensions in a Postgres database that its application role could not
 * create, and that nothing of the application's uses: monitoring and admin
 * extensions such as `pg_stat_statements` that a server's operator installs
 * into every database as superuser.
 *
 * They are the server's setup, not the app's data, as ownership and grants
 * are. In a dump they are `CREATE EXTENSION` and `COMMENT ON EXTENSION`
 * statements that only a superuser can run, so a restore as the application
 * role, into a fresh box or into the restore test's scratch database, stops
 * at the first of them. An extension that one of the app's own objects uses
 * (a column of its type, a view on its functions) is kept: leaving it out
 * would only move the failure to that object. Objects inside the extension,
 * such as the rules of its own views, do not count as uses.
 *
 * Empty when the role is a superuser, which can create any of them.
 */
export const SERVER_ONLY_EXTENSIONS_SQL = `SELECT e.extname
FROM pg_extension e
JOIN pg_available_extension_versions v ON v.name = e.extname AND v.version = e.extversion
WHERE v.superuser AND NOT v.trusted
  AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user)
  AND NOT EXISTS (
    SELECT 1
    FROM pg_depend member
    JOIN pg_depend dep ON dep.refclassid = member.classid AND dep.refobjid = member.objid
    WHERE member.refclassid = 'pg_extension'::regclass
      AND member.refobjid = e.oid
      AND member.deptype = 'e'
      AND dep.deptype IN ('n', 'a')
      AND NOT EXISTS (
        SELECT 1 FROM pg_depend own
        WHERE own.classid = dep.classid AND own.objid = dep.objid
          AND (own.deptype = 'e' OR (own.deptype IN ('i', 'a') AND EXISTS (
            SELECT 1 FROM pg_depend part
            WHERE part.classid = own.refclassid AND part.objid = own.refobjid
              AND part.deptype = 'e' AND part.refobjid = e.oid
          )))
      )
  )
ORDER BY 1`

/** The first pg_dump that takes `--exclude-extension`. */
export const PG_DUMP_EXCLUDE_EXTENSION_SINCE = 17

/** The major version `pg_dump --version` reports, or null when it reports none. */
export function pgDumpMajor(versionText: string): number | null {
  const match = /\b(\d+)(?:\.\d+)?/.exec(versionText.replace(/^[^)]*\)/, ''))
  return match ? Number(match[1]) : null
}

/**
 * {@link SERVER_ONLY_EXTENSIONS_SQL} against the target, as the role that
 * takes the dump. Empty, with the reason in `skipped`, when the dump cannot
 * leave them out: an engine other than Postgres, a pg_dump before
 * {@link PG_DUMP_EXCLUDE_EXTENSION_SINCE}, or a query that failed. The dump is
 * still taken then, as it always was.
 */
export async function serverOnlyExtensions(target: BackupTarget): Promise<{ extensions: string[], skipped?: string }> {
  if (target.engine !== 'postgres')
    return { extensions: [] }

  const tls = clientTls(target)
  const env = { ...process.env, ...(target.password ? { PGPASSWORD: target.password } : {}), ...tls.env }
  const version = Bun.spawnSync(['pg_dump', '--version'], { env, stdout: 'pipe', stderr: 'pipe' })
  const major = version.exitCode === 0 ? pgDumpMajor(version.stdout.toString()) : null
  if (major === null)
    return { extensions: [], skipped: 'pg_dump did not report its version' }
  if (major < PG_DUMP_EXCLUDE_EXTENSION_SINCE)
    return { extensions: [], skipped: `pg_dump ${major} cannot leave extensions out (pg_dump ${PG_DUMP_EXCLUDE_EXTENSION_SINCE} or later can)` }

  const query = Bun.spawnSync([
    'psql',
    '--host', String(target.host),
    '--port', String(target.port),
    '--username', String(target.username),
    '--no-psqlrc',
    '--tuples-only',
    '--no-align',
    '--set', 'ON_ERROR_STOP=1',
    '--command', SERVER_ONLY_EXTENSIONS_SQL,
    target.database,
  ], { env, stdout: 'pipe', stderr: 'pipe' })
  if (query.exitCode !== 0)
    return { extensions: [], skipped: `the extension query failed: ${withoutPassword(query.stderr.toString().trim(), target.password)}` }

  return { extensions: query.stdout.toString().split('\n').map(line => line.trim()).filter(Boolean) }
}

export function dumpCommand(target: BackupTarget, options: { excludeExtensions?: string[] } = {}): DumpCommand | null {
  if (target.engine === 'sqlite')
    return null

  if (target.engine === 'postgres') {
    return {
      bin: 'pg_dump',
      args: [
        '--host', String(target.host),
        '--port', String(target.port),
        '--username', String(target.username),
        // No ownership/ACL statements: they reference roles that need not exist
        // wherever the dump is restored, and restoring into a fresh box is the
        // case that matters.
        '--no-owner',
        '--no-acl',
        // For the same reason, no extensions the app role could not create
        // ({@link SERVER_ONLY_EXTENSIONS_SQL}). Quoted, so a name is matched
        // as itself and never as a pattern.
        ...(options.excludeExtensions ?? []).map(name => `--exclude-extension="${name.replace(/"/g, '""')}"`),
        target.database,
      ],
      env: { ...(target.password ? { PGPASSWORD: target.password } : {}), ...clientTls(target).env },
    }
  }

  return {
    bin: 'mysqldump',
    args: [
      `--host=${target.host}`,
      `--port=${target.port}`,
      `--user=${target.username}`,
      ...clientTls(target).args,
      // Without this a dump of an InnoDB database is taken table-by-table and
      // can capture a half-applied transaction.
      '--single-transaction',
      target.database,
    ],
    env: target.password ? { MYSQL_PWD: target.password } : {},
  }
}

/**
 * The command that reads a dump back in, from its stdin, which
 * {@link readDump} feeds (inflating a gzipped dump on the way).
 *
 * Restoring SQLite is a file copy, so this returns `null` for it, exactly as
 * {@link dumpCommand} does.
 *
 * `replace` is for restoring over a database that already has a schema (the
 * live one after a bad migration, or a new host the deploy has migrated).
 * A Postgres dump is a script of CREATE statements, so read into such a
 * database it stops at the first object that exists. With `replace`, the
 * objects the app's role owns are dropped first, in the same transaction as
 * the restore: if any statement fails, the whole restore rolls back and the
 * database is left as it was. Objects other roles own (an extension a
 * superuser installed) are not the dump's and are left alone. A MySQL dump
 * already drops each table before it creates it.
 */
export function restoreCommand(target: BackupTarget, options: { replace?: boolean } = {}): DumpCommand | null {
  if (target.engine === 'sqlite')
    return null

  if (target.engine === 'postgres') {
    return {
      bin: 'psql',
      args: [
        '--host', String(target.host),
        '--port', String(target.port),
        '--username', String(target.username),
        // Stop at the first error rather than plough on and leave a database
        // that is neither the old one nor the new one.
        '--set', 'ON_ERROR_STOP=1',
        ...(options.replace
          // psql runs a --command and exits without reading stdin, so the
          // dump is named as `--file -` after it; --single-transaction wraps
          // both in one transaction.
          ? ['--single-transaction', '--command', 'DROP OWNED BY CURRENT_USER', '--file', '-']
          : []),
        target.database,
      ],
      env: { ...(target.password ? { PGPASSWORD: target.password } : {}), ...clientTls(target).env },
    }
  }

  return {
    bin: 'mysql',
    args: [
      `--host=${target.host}`,
      `--port=${target.port}`,
      `--user=${target.username}`,
      ...clientTls(target).args,
      `--database=${target.database}`,
    ],
    env: target.password ? { MYSQL_PWD: target.password } : {},
  }
}

/** How long a dump may run before it is stopped, when nothing says otherwise. */
export const DEFAULT_DUMP_TIMEOUT_SECONDS = 3600

/** How {@link writeDump} and {@link readDump} move the bytes. */
export interface DumpStreamOptions {
  /**
   * Stop the dump and fail once it has run this long. A deploy waits on the
   * pre-migration dump, so one that never finishes has to become an error
   * somebody reads rather than a job that sits until CI cancels it.
   * Defaults to {@link DEFAULT_DUMP_TIMEOUT_SECONDS}. Only dumps have one: a
   * restore stopped halfway leaves a database that is neither old nor new.
   */
  timeoutMs?: number
  /**
   * Which plumbing to use. Left unset, the kernel pipe is used wherever bash
   * and gzip are both on PATH and the in-process path everywhere else. Tests
   * set it to hold each path to the same contract.
   */
  via?: 'pipe' | 'process'
  /**
   * Encrypt the dump with this backup key as it is written (stacksjs/stacks#3617).
   * An encrypted dump is always written in-process: the kernel pipe has no step
   * that encrypts, and the dump must never reach the disk as plaintext.
   */
  encrypt?: BackupKey
}

const BASH = 'bash'
const GZIP = 'gzip'

/** The in-process path compresses the dump in batches of at least this much. */
const GZIP_BATCH_BYTES = 1024 * 1024

/** Bash for "the exit code of every member of the pipeline that just ran". */
const PIPE_STATUS = ['echo "$', '{PIPESTATUS[*]}"'].join('')

/**
 * `tool | gzip > $DUMP_OUT`, with the two exit codes printed on stdout.
 *
 * The tool and its arguments arrive as positional parameters and the output
 * path in the environment, so nothing is interpolated into the script and the
 * password stays where {@link dumpCommand} put it. gzip's own complaints go to
 * stdout, apart from the tool's stderr, so a failure is reported as whose it
 * was.
 *
 * `set -m` puts the pipeline in a process group of its own. That is what lets
 * the deadline stop pg_dump and gzip themselves: signalling only bash would
 * leave both running, writing a dump nobody is waiting for.
 */
const DUMP_PIPELINE = [
  // The redirect below creates the dump, so the shell's umask is its mode.
  'umask 077',
  'set -m',
  `( "$0" "$@" | gzip -c 2>&1 > "$DUMP_OUT"; ${PIPE_STATUS} ) &`,
  'job=$!',
  'trap \'kill -TERM -- "-$job" 2>/dev/null\' TERM INT HUP',
  'wait "$job"',
].join('\n')

/** `gzip -dc < $DUMP_IN | tool`, reported the same way as {@link DUMP_PIPELINE}. */
const RESTORE_PIPELINE = [
  'exec 3>&1',
  'gzip -dc < "$DUMP_IN" 2>&3 | "$0" "$@" > /dev/null 3>&-',
  PIPE_STATUS,
].join('\n')

/** A pipeline member killed for writing to a reader that had already gone. */
const SIGPIPE_EXIT = 141

function canPipe(): boolean {
  return process.platform !== 'win32' && Boolean(Bun.which(BASH)) && Boolean(Bun.which(GZIP))
}

/** Split a pipeline's stdout into what gzip said and the trailing exit codes. */
function pipelineOutcome(stdout: string): { said: string, codes: number[] | null } {
  const lines = stdout.split('\n').map(l => l.trim()).filter(Boolean)
  const last = lines[lines.length - 1] ?? ''
  if (!/^\d+ \d+$/.test(last))
    return { said: lines.join('\n'), codes: null }

  return { said: lines.slice(0, -1).join('\n'), codes: last.split(' ').map(Number) }
}

function toolError(command: DumpCommand, stderr: string, code: number | null, password?: string): Error {
  return new Error(withoutPassword(`${command.bin}: ${toolFailureDetail(stderr, command.bin) || `exit code ${code}`}`, password))
}

function gzipError(detail: string, code: number | string, password?: string): Error {
  return new Error(withoutPassword(`${GZIP}: ${toolFailureDetail(detail, GZIP) || `exit code ${code}`}`, password))
}

function deadlineError(command: DumpCommand, timeoutMs: number): Error {
  const seconds = Math.round(timeoutMs / 100) / 10
  return new Error(
    `${command.bin} had not finished after ${seconds}s, so it was stopped and no dump was written. `
    + 'If this database needs longer, raise the limit (in seconds) with --timeout, DB_BACKUP_TIMEOUT or backups.timeout.',
  )
}

/**
 * Run `command` and gzip what it prints into `destination`.
 *
 * Written beside the destination under a `.partial` name and renamed only once
 * the tool has exited cleanly, so a dump that fails halfway never takes the
 * place of the newest good one, which is the one a hurried restore picks.
 *
 * The bytes do not pass through a web stream. This used to be
 * `Bun.write(partial, new Response(proc.stdout.pipeThrough(new CompressionStream('gzip'))))`,
 * which never resolves on Bun 1.3: every deploy of an app with a server
 * database hung at its pre-migration backup, holding the whole dump in memory.
 * So the kernel does the piping wherever bash and gzip exist, and this process
 * only waits. Where they do not, the dump is read and compressed here with
 * synchronous calls, which cannot outrun the disk. Both hold memory flat
 * whatever the size of the dump, on Bun 1.3 and on current Bun;
 * `tests/database-backup-min-bun.test.ts` runs them under the oldest Bun.
 */
export async function writeDump(
  command: DumpCommand,
  destination: string,
  password?: string,
  options: DumpStreamOptions = {},
): Promise<void> {
  const { renameSync, rmSync } = await import('node:fs')

  const partial = `${destination}.partial`
  const timeoutMs = options.timeoutMs ?? DEFAULT_DUMP_TIMEOUT_SECONDS * 1000
  if (options.encrypt && options.via === 'pipe')
    throw new Error('An encrypted dump is written in-process; the kernel pipe cannot encrypt it.')

  const piped = !options.encrypt && (options.via ? options.via === 'pipe' : canPipe())

  // A partial left by a dump that was killed keeps the mode it was made with,
  // and opening it again would not change that.
  rmSync(partial, { force: true })

  try {
    if (piped)
      await pipeDump(command, partial, timeoutMs, password)
    else
      await compressDump(command, partial, timeoutMs, password, options.encrypt)
    renameSync(partial, destination)
  }
  finally {
    rmSync(partial, { force: true })
  }
}

/** {@link writeDump} through a kernel pipe: this process is not in the data path. */
async function pipeDump(command: DumpCommand, partial: string, timeoutMs: number, password?: string): Promise<void> {
  const proc = Bun.spawn([BASH, '-c', DUMP_PIPELINE, command.bin, ...command.args], {
    env: { ...process.env, ...command.env, DUMP_OUT: partial },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })

  let expired = false
  let hardStop: ReturnType<typeof setTimeout> | undefined
  const deadline = setTimeout(() => {
    expired = true
    // TERM reaches the trap, which stops the pipeline's own process group.
    // KILL follows for a bash that cannot run its trap.
    proc.kill('SIGTERM')
    hardStop = setTimeout(() => proc.kill('SIGKILL'), 5000)
  }, timeoutMs)

  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    if (expired)
      throw deadlineError(command, timeoutMs)

    const { said, codes } = pipelineOutcome(stdout)
    if (!codes)
      throw toolError(command, stderr, code, password)

    const [toolCode = 1, gzipCode = 1] = codes
    // A tool killed by SIGPIPE died because gzip did, so gzip's failure is the
    // one worth reading (a full disk, a directory that cannot be written).
    if (gzipCode !== 0 && (toolCode === 0 || toolCode === SIGPIPE_EXIT))
      throw gzipError(said || stderr, gzipCode, password)
    if (toolCode !== 0)
      throw toolError(command, stderr, toolCode, password)
  }
  finally {
    clearTimeout(deadline)
    clearTimeout(hardStop)
  }
}

/**
 * {@link writeDump} without bash or gzip on the box.
 *
 * Reads the tool's stdout and writes each batch with `Bun.gzipSync` and
 * `writeSync`. Synchronous on purpose: nothing is queued between the pipe and
 * the disk, so the tool is held back by the kernel pipe filling rather than by
 * a stream's backpressure, which is the part that differs between Bun
 * versions. Each batch is its own gzip member. A file of several members is a
 * valid gzip file, and gzip, zlib and {@link readDump} all read it as one.
 */
async function compressDump(command: DumpCommand, partial: string, timeoutMs: number, password?: string, key?: BackupKey): Promise<void> {
  // Opened before the tool starts, so a directory that cannot be written
  // fails here rather than leaving a dump running with nowhere to go.
  const fd = openSync(partial, 'w', BACKUP_FILE_MODE)
  const writeAll = (bytes: Uint8Array): void => {
    for (let offset = 0; offset < bytes.length;)
      offset += writeSync(fd, bytes, offset)
  }
  // Each gzip member is encrypted before it is written, so only ciphertext
  // reaches the disk.
  const encryptor = key ? new BackupEncryptor(key) : undefined

  const proc = Bun.spawn([command.bin, ...command.args], {
    env: { ...process.env, ...command.env },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const stderrText = new Response(proc.stderr).text()

  let expired = false
  const startedAt = Date.now()
  const expire = (): void => {
    expired = true
    proc.kill('SIGKILL')
  }
  const deadline = setTimeout(expire, timeoutMs)

  let failure: unknown

  try {
    if (encryptor)
      writeAll(encryptor.header())
    const flush = (batch: Uint8Array[]): void => {
      const packed = Bun.gzipSync(Buffer.concat(batch))
      writeAll(encryptor ? encryptor.write(packed) : packed)
    }

    const reader = proc.stdout.getReader()
    let batch: Uint8Array[] = []
    let batched = 0
    let members = 0

    for (;;) {
      const { done, value } = await reader.read()
      if (done)
        break

      batch.push(value)
      batched += value.length

      if (batched >= GZIP_BATCH_BYTES) {
        flush(batch)
        members++
        batch = []
        batched = 0
      }
      // A stream that never pauses never lets the timer run, so the deadline
      // is read off the clock here as well.
      if (!expired && Date.now() - startedAt > timeoutMs)
        expire()
    }
    // An empty dump is still written as a gzip file, never as zero bytes.
    if (batched > 0 || members === 0)
      flush(batch)
    if (encryptor)
      writeAll(encryptor.end())
  }
  catch (error) {
    failure = error
    proc.kill('SIGKILL')
  }
  finally {
    clearTimeout(deadline)
    closeSync(fd)
  }

  const [code, stderr] = await Promise.all([proc.exited, stderrText])
  if (expired)
    throw deadlineError(command, timeoutMs)
  if (failure !== undefined)
    throw gzipError(failure instanceof Error ? failure.message : String(failure), 'unknown', password)
  if (code !== 0)
    throw toolError(command, stderr, code, password)
}

/**
 * Feed the dump at `source` to `command`'s stdin, inflating it first when it
 * is gzipped, so dumps taken before #3079 restore exactly as they did.
 *
 * An uncompressed dump is handed over as a file, which the tool reads itself.
 * A gzipped one is inflated by `gzip -dc` through a kernel pipe where bash and
 * gzip exist, and by zlib here otherwise, one chunk at a time. It used to be
 * `Bun.file(source).stream().pipeThrough(new DecompressionStream('gzip'))` as
 * the tool's stdin. On Bun 1.3 that has no backpressure: a restore held the
 * whole inflated dump in memory while psql worked through it.
 *
 * A dump that does not inflate is an error here even when the tool exits 0.
 * The tool only sees its input end, and a restore that stopped at a truncated
 * dump would otherwise report success.
 */
export async function readDump(
  command: DumpCommand,
  source: string,
  password?: string,
  options: Pick<DumpStreamOptions, 'via'> & { key?: BackupKey } = {},
): Promise<void> {
  if (isEncryptedBackup(source)) {
    if (!options.key)
      throw new Error(`${source} is encrypted. Set DB_BACKUP_KEY to the backup key it was made with.`)

    await decryptRestore(command, source, options.key, password)
    return
  }

  if (!isCompressedBackup(source)) {
    const proc = Bun.spawn([command.bin, ...command.args], {
      env: { ...process.env, ...command.env },
      stdin: Bun.file(source),
      stdout: 'ignore',
      stderr: 'pipe',
    })
    const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()])
    if (code !== 0)
      throw toolError(command, stderr, code, password)

    return
  }

  if (options.via ? options.via === 'pipe' : canPipe())
    await pipeRestore(command, source, password)
  else
    await inflateRestore(command, source, password)
}

/** {@link readDump} through a kernel pipe. */
async function pipeRestore(command: DumpCommand, source: string, password?: string): Promise<void> {
  const proc = Bun.spawn([BASH, '-c', RESTORE_PIPELINE, command.bin, ...command.args], {
    env: { ...process.env, ...command.env, DUMP_IN: source },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })

  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])

  const { said, codes } = pipelineOutcome(stdout)
  if (!codes)
    throw toolError(command, stderr, code, password)

  // The tool first: when it stops early gzip is killed by SIGPIPE, and that is
  // a consequence rather than the cause.
  const [gzipCode = 1, toolCode = 1] = codes
  if (toolCode !== 0)
    throw toolError(command, stderr, toolCode, password)
  if (gzipCode !== 0)
    throw gzipError(said || stderr, gzipCode, password)
}

/** {@link readDump} without bash or gzip on the box. */
async function inflateRestore(command: DumpCommand, source: string, password?: string): Promise<void> {
  const { createReadStream } = await import('node:fs')
  const { createGunzip } = await import('node:zlib')

  const proc = Bun.spawn([command.bin, ...command.args], {
    env: { ...process.env, ...command.env },
    stdin: 'pipe',
    stdout: 'ignore',
    stderr: 'pipe',
  })
  const stderrText = new Response(proc.stderr).text()

  let inflating = true
  let failure: unknown

  try {
    // Iterating takes one chunk at a time and the flush waits for the tool to
    // have read it, so the inflated dump never accumulates here.
    for await (const chunk of createReadStream(source).pipe(createGunzip())) {
      inflating = false
      // Awaited: on Bun 1.3 a write to a tool that has gone rejects later,
      // outside this try, unless the promise it returns is the one waited on.
      await proc.stdin.write(chunk as Uint8Array)
      await proc.stdin.flush()
      inflating = true
    }
  }
  catch (error) {
    failure = error
  }

  try {
    await proc.stdin.end()
  }
  catch {
    // The tool has gone; its exit code and stderr say why.
  }

  const [code, stderr] = await Promise.all([proc.exited, stderrText])
  if (code !== 0)
    throw toolError(command, stderr, code, password)
  // Only a failure to inflate is gzip's. A failed write to a tool that still
  // exited 0 means it stopped reading, which the tool is entitled to do.
  if (failure !== undefined && inflating)
    throw gzipError(failure instanceof Error ? failure.message : String(failure), 'unknown', password)
}

/**
 * {@link readDump} for an encrypted dump: decrypted a frame at a time,
 * inflated, and fed to the tool, so neither the plaintext nor the inflated
 * dump is ever on disk or whole in memory. `pipeline` waits for the tool to
 * take each chunk before the next frame is read.
 *
 * A frame that does not authenticate is reported as itself, even when the
 * tool exits 0: the tool has seen everything before that frame and nothing
 * after, and a restore that stopped there must not report success.
 */
async function decryptRestore(command: DumpCommand, source: string, key: BackupKey, password?: string): Promise<void> {
  const { Readable } = await import('node:stream')
  const { pipeline } = await import('node:stream/promises')
  const { createGunzip } = await import('node:zlib')

  // Every frame is checked before the tool starts, so a wrong key or a
  // changed file is reported with the database untouched, rather than after
  // the tool has applied the frames before it.
  // eslint-disable-next-line no-unused-vars
  for await (const _ of decryptedChunks(source, key)) { /* authenticate only */ }

  const proc = Bun.spawn([command.bin, ...command.args], {
    env: { ...process.env, ...command.env },
    stdin: 'pipe',
    stdout: 'ignore',
    stderr: 'pipe',
  })
  const stderrText = new Response(proc.stderr).text()

  let decryptFailure: unknown
  let writing = false

  async function* frames(): AsyncGenerator<Buffer> {
    try {
      yield* decryptedChunks(source, key)
    }
    catch (error) {
      decryptFailure = error
      throw error
    }
  }

  let failure: unknown

  try {
    await pipeline(
      Readable.from(frames()),
      ...(isCompressedBackup(source) ? [createGunzip()] : []),
      async (chunks: AsyncIterable<Uint8Array>) => {
        for await (const chunk of chunks) {
          writing = true
          await proc.stdin.write(chunk)
          await proc.stdin.flush()
          writing = false
        }
      },
    )
  }
  catch (error) {
    failure = error
  }

  try {
    await proc.stdin.end()
  }
  catch {
    // The tool has gone; its exit code and stderr say why.
  }

  const [code, stderr] = await Promise.all([proc.exited, stderrText])
  if (decryptFailure !== undefined)
    throw decryptFailure
  if (code !== 0)
    throw toolError(command, stderr, code, password)
  // As in inflateRestore: a failed write to a tool that exited 0 means it
  // stopped reading. Anything else failed while inflating.
  if (failure !== undefined && !writing)
    throw gzipError(failure instanceof Error ? failure.message : String(failure), 'unknown', password)
}

/**
 * Which dumps to delete to keep the `retain` newest.
 *
 * Takes the file list rather than reading the directory so the policy is
 * testable without a filesystem, and returns names in the order they should be
 * removed (oldest first).
 */
export function prunableBackups(existing: string[], retain: number): string[] {
  if (!Number.isFinite(retain) || retain < 1)
    return []

  const backups = existing.filter(isBackupFileName).sort()
  const excess = backups.length - retain

  return excess > 0 ? backups.slice(0, excess) : []
}

/**
 * Dump a SQLite database with `VACUUM INTO`.
 *
 * Not a file copy. A running app keeps a write-ahead log beside the database,
 * so `cp` can capture a file whose most recently committed transactions live
 * only in the WAL - a backup that silently lacks the newest writes, which is
 * the worst kind to discover during a restore. `VACUUM INTO` asks SQLite for a
 * consistent snapshot instead, and needs no `sqlite3` binary on the box.
 *
 * It refuses to overwrite, so the destination is always a new file.
 *
 * SQLite creates a database file readable by everyone the umask allows, takes
 * no mode, and will not fill in a file made for it beforehand. So the snapshot
 * is taken inside a directory only this user can enter, closed to everyone
 * else, and only then moved to where a dump is looked for. The plaintext
 * snapshot of an encrypted dump never leaves that directory.
 */
export async function dumpSqlite(source: string, destination: string, key?: BackupKey): Promise<TableCounts> {
  const { Database } = await import('bun:sqlite')
  const { mkdtempSync, renameSync, rmSync } = await import('node:fs')

  if (existsSync(destination))
    throw new Error(`${destination} already exists.`)

  // Beside the destination, so the move at the end is a rename on one disk.
  const staging = mkdtempSync(`${destination}.snapshot-`)
  const snapshot = join(staging, 'snapshot.sqlite')
  const partial = `${destination}.partial`

  try {
    chmodSync(staging, BACKUP_DIR_MODE)
    const database = new Database(source, { readonly: true })

    try {
      database.exec(`VACUUM INTO '${snapshot.replace(/'/g, '\'\'')}'`)
    }
    finally {
      database.close()
    }

    chmodSync(snapshot, BACKUP_FILE_MODE)
    // Counted from the snapshot, so the counts are exactly what the dump holds.
    const tables = await countSqliteRows(snapshot)

    if (key) {
      // Encrypted into the destination; the snapshot goes with its directory.
      await encryptFile(snapshot, partial, key)
      renameSync(partial, destination)
    }
    else {
      renameSync(snapshot, destination)
    }

    return tables
  }
  finally {
    rmSync(staging, { recursive: true, force: true })
    rmSync(partial, { force: true })
  }
}

/**
 * Put a SQLite dump back, moving the live file aside first.
 *
 * Restoring the wrong dump is a mistake someone makes exactly once, at the
 * worst possible moment, so the file being replaced is kept rather than
 * truncated. Returns where it was kept, or `null` if there was nothing there.
 *
 * `mode` is for a restore that is a copy and not the app's database: the
 * restore test's scratch file is a whole database beside the dumps, and is
 * created with the mode a dump has.
 */
export async function restoreSqlite(source: string, live: string, stamp: number, key?: BackupKey, mode?: number): Promise<string | null> {
  const { renameSync } = await import('node:fs')

  // An encrypted dump is decrypted in full before the live file is touched,
  // so a wrong key or a damaged file leaves the database where it was.
  let restored = source

  if (isEncryptedBackup(source)) {
    if (!key)
      throw new Error(`${source} is encrypted. Set DB_BACKUP_KEY to the backup key it was made with.`)

    restored = `${live}.restoring-${stamp}`
    await decryptFile(source, restored, key)
  }

  let displaced: string | null = null

  if (existsSync(live)) {
    displaced = `${live}.replaced-${stamp}`
    renameSync(live, displaced)
  }

  if (restored !== source)
    renameSync(restored, live)
  else if (mode === undefined)
    await Bun.write(live, Bun.file(source))
  else
    copyFileWithMode(source, live, mode)
  if (mode !== undefined)
    chmodSync(live, mode)
  return displaced
}

/** Copy `source` to a new file that has `mode` before it holds a byte. */
function copyFileWithMode(source: string, destination: string, mode: number): void {
  const input = openSync(source, 'r')
  let output: number | undefined

  try {
    output = openSync(destination, 'wx', mode)
    const buffer = Buffer.alloc(1024 * 1024)

    for (;;) {
      const got = readSync(input, buffer, 0, buffer.length, null)
      if (got === 0)
        break

      for (let offset = 0; offset < got;)
        offset += writeSync(output, buffer, offset, got - offset)
    }
  }
  finally {
    closeSync(input)
    if (output !== undefined)
      closeSync(output)
  }
}

/** Redact a password that appears in text meant for a log or an error. */
export function withoutPassword(text: string, password: string | undefined): string {
  return password ? text.split(password).join('***') : text
}

/** Render a {@link DumpCommand} for a human, with the password left out. */
export function describeCommand(command: DumpCommand): string {
  return [command.bin, ...command.args].join(' ')
}

/**
 * Turn a dump tool's stderr into the part worth printing.
 *
 * Not simply the last line. `pg_dump` reports a failure across several, and the
 * last one is the least useful half:
 *
 *   pg_dump: error: aborting because of server version mismatch
 *   pg_dump: detail: server version: 17.10; pg_dump version: 16.14 (Homebrew)
 *
 * Taking the last line alone loses "server version mismatch" and keeps only the
 * numbers - measured on a real run, which is how this was found. So the `error:`
 * line leads and any `detail:`/`hint:` lines follow it.
 *
 * Each line's own `<bin>: ` prefix is stripped, because the caller adds one and
 * `pg_dump: pg_dump: detail: …` is what you get otherwise.
 */
export function toolFailureDetail(stderr: string | Buffer, bin?: string): string {
  const lines = String(stderr)
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean)
    .map(l => (bin && l.startsWith(`${bin}: `) ? l.slice(bin.length + 2) : l))

  if (!lines.length)
    return ''

  const errorAt = lines.findIndex(l => /^error\b|\berror:/i.test(l))
  if (errorAt === -1)
    return lines[lines.length - 1] ?? ''

  const kept = [lines[errorAt]]

  for (const line of lines.slice(errorAt + 1)) {
    if (/^(?:detail|hint):/i.test(line))
      kept.push(line)
  }

  return kept.join(' ')
}

/**
 * Where a dump is copied so that losing the instance does not lose the data.
 *
 * `buddy db:backup` writes to instance-local disk, which survives a bad
 * migration and nothing else — the command has said so on every run since it
 * shipped, and `unbacked-data.ts` warns about it on every deploy. This is the
 * other half: a destination the dump is copied to once it exists.
 *
 * Two forms, because the two situations are genuinely different:
 *
 *   `s3://bucket/prefix`   the bucket it names, reached with the region,
 *                          endpoint and credentials of the app's s3 disk in
 *                          config/filesystems.ts (see {@link backupBucketConfig})
 *   `disk://name/prefix`   a disk the app already configured, by name. The
 *                          scaffolded `config/cloud.ts` provisions an encrypted
 *                          versioned `backups` bucket, so `disk://backups` is
 *                          usually what an app wants and needs no new secrets.
 *
 * A local path is deliberately NOT accepted. `--out` already writes locally,
 * and accepting `/mnt/whatever` here would let an app configure a "destination"
 * that is still one disk failure from nothing — which is the exact belief this
 * whole area exists to correct. stacksjs/stacks#2313.
 */
export interface BackupDestination {
  kind: 's3' | 'disk'
  /** Bucket name for `s3://`, disk name for `disk://`. */
  target: string
  /** Key prefix within the bucket or disk. Empty when the URI had none. */
  prefix: string
}

/**
 * Parse a destination URI, or throw with what was wrong.
 *
 * Throws rather than returning null: a destination that was configured and
 * cannot be understood is a backup that silently stays on one disk, and the
 * whole point here is that nobody finds that out at restore time.
 */
export function parseBackupDestination(uri: string): BackupDestination {
  const trimmed = uri.trim()

  const match = trimmed.match(/^(s3|disk):\/\/([^/]+)(?:\/(.*))?$/)
  if (!match) {
    throw new Error(
      `Backup destination must be \`s3://bucket/prefix\` or \`disk://name/prefix\`, got ${JSON.stringify(uri)}. `
      + 'A local path is not accepted here — `--out` already writes locally, and a second copy on the same disk '
      + 'is not a backup of the box.',
    )
  }

  const [, kind, target, rawPrefix = ''] = match
  const prefix = rawPrefix.replace(/^\/+|\/+$/g, '')

  if (!target) {
    throw new Error(`Backup destination ${JSON.stringify(uri)} names no ${kind === 's3' ? 'bucket' : 'disk'}.`)
  }

  return { kind: kind as 's3' | 'disk', target, prefix }
}

/** The key a dump is stored under at its destination. */
export function backupObjectKey(destination: BackupDestination, fileName: string): string {
  return destination.prefix ? `${destination.prefix}/${fileName}` : fileName
}

/** How many dumps are kept when nothing says otherwise. */
export const DEFAULT_RETAIN = 7

/**
 * How many dumps to keep: the `--retain` flag, then `DB_BACKUP_RETAIN`, then
 * `config/database.ts`'s `backups.retain`, then {@link DEFAULT_RETAIN}.
 *
 * The same precedence {@link resolveBackupDestination} uses, so the deploy's
 * pre-migration backup, which passes no flag, can be tuned per app (#3079).
 * A value that is not a whole number of at least one throws, as an unreadable
 * destination does: a deploy that silently kept the default after being told
 * otherwise would be the disk filling up again.
 */
export function resolveBackupRetain(
  databaseConfig: unknown,
  env: Record<string, string | undefined> = {},
  flag?: string,
): number {
  const configured = (databaseConfig as { backups?: { retain?: unknown } } | null | undefined)?.backups?.retain
  const sources: Array<[string, unknown]> = [
    ['--retain', flag],
    ['DB_BACKUP_RETAIN', env.DB_BACKUP_RETAIN],
    ['backups.retain', configured],
  ]

  for (const [name, value] of sources) {
    if (value === undefined || value === null || String(value).trim() === '')
      continue

    const count = Number(String(value).trim())
    if (!Number.isInteger(count) || count < 1)
      throw new Error(`${name} must be a whole number of dumps to keep, at least 1; got ${JSON.stringify(value)}.`)

    return count
  }

  return DEFAULT_RETAIN
}

/**
 * How long a dump may run, in milliseconds: the `--timeout` flag, then
 * `DB_BACKUP_TIMEOUT`, then `config/database.ts`'s `backups.timeout`, then
 * {@link DEFAULT_DUMP_TIMEOUT_SECONDS}. Each is given in seconds.
 *
 * There is no way to switch it off. A dump with no deadline is what held every
 * deploy of an app until CI cancelled it six hours later, and a database that
 * needs longer than the default can say how long.
 */
export function resolveBackupTimeout(
  databaseConfig: unknown,
  env: Record<string, string | undefined> = {},
  flag?: string,
): number {
  const configured = (databaseConfig as { backups?: { timeout?: unknown } } | null | undefined)?.backups?.timeout
  const sources: Array<[string, unknown]> = [
    ['--timeout', flag],
    ['DB_BACKUP_TIMEOUT', env.DB_BACKUP_TIMEOUT],
    ['backups.timeout', configured],
  ]

  for (const [name, value] of sources) {
    if (value === undefined || value === null || String(value).trim() === '')
      continue

    const seconds = Number(String(value).trim())
    if (!Number.isFinite(seconds) || seconds <= 0)
      throw new Error(`${name} must be a number of seconds greater than 0; got ${JSON.stringify(value)}.`)

    return Math.round(seconds * 1000)
  }

  return DEFAULT_DUMP_TIMEOUT_SECONDS * 1000
}

/**
 * The configured offsite destination, or null.
 *
 * Env first so a deploy can set it without editing config, then
 * `config/database.ts`'s `backups.destination`. Returning null is the ordinary
 * case and is not an error — it is what the deploy warning is about.
 */
export function resolveBackupDestination(
  databaseConfig: unknown,
  env: Record<string, string | undefined> = {},
): BackupDestination | null {
  const configured = env.DB_BACKUP_DESTINATION
    ?? (databaseConfig as { backups?: { destination?: unknown } } | null | undefined)?.backups?.destination

  if (typeof configured !== 'string' || !configured.trim())
    return null

  return parseBackupDestination(configured)
}

/** Where dumps go when nothing says otherwise, relative to the project. */
export const DEFAULT_BACKUP_DIR = 'storage/backups/database'

/**
 * Where dumps are written and looked for: `--out`, then `DB_BACKUP_DIR`, then
 * `backups.dir`, then {@link DEFAULT_BACKUP_DIR}. `buddy deploy` sets
 * `DB_BACKUP_DIR` to the project's shared backups directory, so a scheduled
 * dump lands beside the ones the deploy takes, outside every release.
 */
export function resolveBackupDir(
  databaseConfig: unknown,
  env: Record<string, string | undefined> = {},
  flag?: string,
): string {
  const configured = (databaseConfig as { backups?: { dir?: unknown } } | null | undefined)?.backups?.dir

  for (const candidate of [flag, env.DB_BACKUP_DIR, configured]) {
    if (typeof candidate === 'string' && candidate.trim())
      return candidate.trim()
  }

  return DEFAULT_BACKUP_DIR
}

/** What is required of backups: the app's own `backups` settings, then the compliance profile's. */
export interface BackupPolicy {
  /** Fail a backup without a backup key, rather than write plaintext. */
  encrypt: boolean
  /** In production, fail a backup with no offsite destination. */
  requireDestination: boolean
  /** The scheduler takes a backup every day. */
  schedule: boolean
  /** The scheduler runs `db:restore-test` every month. */
  restoreTest: boolean
}

/**
 * The {@link BackupPolicy} for a database config. A setting the app wrote
 * wins, one it left unset takes the compliance profile's value, and with no
 * profile every one is off. `profile` defaults to the app's.
 */
export async function resolveBackupPolicy(databaseConfig: unknown, profile?: ComplianceProfile): Promise<BackupPolicy> {
  const backups = (databaseConfig as { backups?: Record<string, unknown> } | null | undefined)?.backups ?? {}
  const flag = (value: unknown): boolean | undefined => typeof value === 'boolean' ? value : undefined
  const { complianceDefault } = await import('@stacksjs/config')
  return {
    encrypt: complianceDefault('encryptedBackups', flag(backups.encrypt), false, profile),
    requireDestination: complianceDefault('offsiteBackups', flag(backups.requireDestination), false, profile),
    schedule: complianceDefault('scheduledBackups', flag(backups.schedule), false, profile),
    restoreTest: complianceDefault('restoreTests', flag(backups.restoreTest), false, profile),
  }
}

/**
 * Why a backup may not be taken as things stand, or nothing. Checked before
 * the dump, so a backup that would break the policy costs no dump's worth of
 * time and disk, and is never written in plaintext.
 */
export function backupPolicyProblems(
  policy: Pick<BackupPolicy, 'encrypt' | 'requireDestination'>,
  state: { hasKey: boolean, hasDestination: boolean, production: boolean },
): string[] {
  const problems: string[] = []

  if (policy.encrypt && !state.hasKey) {
    problems.push(
      'Backups must be encrypted (`backups.encrypt`, on under a compliance profile), and no backup key is set. '
      + 'Make one with `buddy db:backup-key`, keep a copy somewhere other than the backups, and set it as DB_BACKUP_KEY.',
    )
  }

  if (policy.requireDestination && state.production && !state.hasDestination) {
    problems.push(
      'Production backups must be copied offsite (`backups.requireDestination`, on under a compliance profile), and no destination is set. '
      + 'Set `backups.destination` in config/database.ts, or DB_BACKUP_DESTINATION, to s3://bucket/prefix or disk://name/prefix.',
    )
  }

  return problems
}

/** Minimal storage adapter surface needed for streaming offsite backup operations. */
export interface OffsiteDiskLike {
  list: (path: string, options?: { deep?: boolean }) => AsyncIterable<{ path: string, type?: string, size?: number, fileSize?: number }>
  getStream?: (path: string) => Promise<ReadableStream<Uint8Array>>
  putStream?: (path: string, stream: ReadableStream<Uint8Array>) => Promise<unknown>
  deleteFile?: (path: string) => Promise<unknown>
  delete?: (path: string) => Promise<unknown>
  fileExists?: (path: string) => Promise<boolean>
  fileSize?: (path: string) => Promise<number>
}

export interface OffsiteBackupEntry {
  name: string
  key: string
  uri: string
  size?: number
}

export interface ParsedOffsiteBackupSource {
  destination: BackupDestination
  /** Specific dump filename, or `'latest'` to select the newest dump under `destination.prefix`. */
  fileName: string
}

export interface StagedOffsiteBackup {
  file: string
  name: string
  key: string
  manifest: import('./backup-manifest').BackupManifest | null
  cleanup: () => void
}

function formatOffsiteUri(destination: BackupDestination, key: string): string {
  const normalizedKey = key.replace(/^\/+/, '')
  return destination.kind === 'disk'
    ? `disk://${destination.target}/${normalizedKey}`
    : `s3://${destination.target}/${normalizedKey}`
}

/** What `filesystems.s3` in config/filesystems.ts says about reaching S3, whichever bucket is asked for. */
export interface BackupS3Settings {
  region?: string
  endpoint?: string
  usePathStyleEndpoint?: boolean
  credentials?: { accessKeyId?: string, secretAccessKey?: string, sessionToken?: string }
}

/** How the bucket an `s3://` destination names is reached. */
export interface BackupBucketConfig {
  bucket: string
  region: string
  endpoint?: string
  usePathStyleEndpoint: boolean
  credentials?: { accessKeyId: string, secretAccessKey: string, sessionToken?: string }
}

/**
 * The adapter config for the bucket an `s3://bucket/prefix` destination names.
 *
 * The bucket is the destination's, and nothing else's. This used to be the
 * app's `s3` disk, whose bucket is `filesystems.s3.bucket`: with no
 * `AWS_S3_BUCKET` the upload failed with "Disk [s3] is not configured", and
 * with a different one the dump went to the configured bucket while the log
 * named the one in the URI.
 *
 * How to reach it is still the app's: the region, the endpoint and its
 * addressing style (an S3-compatible provider), and the credentials. With no
 * credentials configured none are passed, so the client falls back to the
 * ambient ones, an EC2 instance profile included. The disk's own key prefix is
 * not applied: the destination already says where in the bucket the dump goes.
 */
export function backupBucketConfig(destination: BackupDestination, s3: BackupS3Settings | undefined): BackupBucketConfig {
  if (destination.kind !== 's3')
    throw new TypeError(`${destination.kind}://${destination.target} names a disk, not a bucket.`)

  const credentials = s3?.credentials
  return {
    bucket: destination.target,
    region: s3?.region || 'us-east-1',
    ...(s3?.endpoint ? { endpoint: s3.endpoint } : {}),
    // The rule the app's own s3 disk follows: an endpoint means path-style
    // unless the app said otherwise.
    usePathStyleEndpoint: s3?.usePathStyleEndpoint ?? Boolean(s3?.endpoint),
    ...(credentials?.accessKeyId && credentials.secretAccessKey
      ? { credentials: { accessKeyId: credentials.accessKeyId, secretAccessKey: credentials.secretAccessKey, ...(credentials.sessionToken ? { sessionToken: credentials.sessionToken } : {}) } }
      : {}),
  }
}

/** Where an offsite operation finds its disk: one handed in, or what the destination names. */
export interface OffsiteDiskOptions {
  /** Use this adapter instead of resolving one. */
  disk?: OffsiteDiskLike
  /** Read in place of `filesystems.s3` from config/filesystems.ts. */
  s3?: BackupS3Settings
}

/**
 * The storage a destination names: the disk for `disk://name`, an adapter for
 * that very bucket for `s3://bucket`.
 *
 * Upload, list, prune and download all come through here, so what `db:backup`
 * writes is what `db:backups`, retention and `db:restore --from` then find.
 */
export async function offsiteDisk(destination: BackupDestination, options: OffsiteDiskOptions = {}): Promise<OffsiteDiskLike> {
  if (options.disk)
    return options.disk

  const { createS3Storage, Storage } = await import('@stacksjs/storage')
  if (destination.kind === 'disk')
    return Storage.disk(destination.target) as unknown as OffsiteDiskLike

  let s3 = options.s3

  if (!s3) {
    const { filesystems, overridesReady } = await import('@stacksjs/config')
    // Before the app's own config is layered in, a read answers the framework
    // defaults: no endpoint and no credentials, for a bucket that needs both.
    await overridesReady.catch(() => {})
    s3 = filesystems?.s3 as BackupS3Settings | undefined
  }
  // `null` client: the adapter builds its own from the region on first use.
  return createS3Storage(null, backupBucketConfig(destination, s3)) as unknown as OffsiteDiskLike
}

/**
 * Copy `file` to `destination` as `fileName`, returning where it went.
 *
 * Failure throws rather than warns: the contract of a destination is that the
 * file exists somewhere the box is not, and reporting success after the upload
 * failed leaves exactly the belief this feature corrects.
 */
export async function uploadOffsite(
  destination: BackupDestination,
  file: string,
  fileName: string,
  options: OffsiteDiskOptions & { what?: string } = {},
): Promise<string> {
  const key = backupObjectKey(destination, fileName)
  const disk = await offsiteDisk(destination, options)

  // `putStream` is optional on the adapter interface, and the alternative is
  // reading the whole file into memory on a box sized for the web process.
  // Refusing is the honest answer: an app that has configured a destination
  // needs to know its dumps are not arriving, not to have the deploy OOM.
  if (typeof disk.putStream !== 'function') {
    throw new TypeError(
      `The '${destination.target}' ${destination.kind === 'disk' ? 'disk' : 'bucket'} cannot stream uploads, so ${options.what ?? 'a database dump'} cannot be copied to it. `
      + 'Use an S3-backed disk for the destination.',
    )
  }

  await disk.putStream(key, Bun.file(file).stream())
  return formatOffsiteUri(destination, key)
}

/**
 * Parse an offsite restore source URI such as:
 *   - `s3://bucket/backups/latest`
 *   - `disk://backups/daily/2026-08-13T09-00-00-000.postgres.sql.gz`
 *   - `disk://backups/daily` (implies `latest`)
 */
export function parseOffsiteBackupSource(uri: string): ParsedOffsiteBackupSource {
  const parsed = parseBackupDestination(uri)
  if (!parsed.prefix)
    return { destination: parsed, fileName: 'latest' }

  const segments = parsed.prefix.split('/').filter(Boolean)
  const last = segments[segments.length - 1] ?? ''
  if (last === 'latest' || isBackupFileName(last)) {
    return {
      destination: {
        ...parsed,
        prefix: segments.slice(0, -1).join('/'),
      },
      fileName: last,
    }
  }

  return { destination: parsed, fileName: 'latest' }
}

/**
 * List database dumps stored at an offsite destination, sorted oldest first.
 */
export async function listOffsiteBackups(
  destination: BackupDestination,
  options: OffsiteDiskOptions = {},
): Promise<OffsiteBackupEntry[]> {
  const { basename } = await import('node:path')
  const disk = await offsiteDisk(destination, options)
  const prefix = destination.prefix ? `${destination.prefix}/` : ''
  const entries: OffsiteBackupEntry[] = []

  for await (const entry of disk.list(destination.prefix, { deep: false })) {
    if (entry.type === 'directory')
      continue

    const normalizedPath = entry.path.replace(/^\/+/, '')
    if (prefix && !normalizedPath.startsWith(prefix))
      continue

    const relative = prefix ? normalizedPath.slice(prefix.length) : normalizedPath
    if (relative.includes('/'))
      continue

    const name = basename(relative)
    if (!isBackupFileName(name))
      continue

    const key = backupObjectKey(destination, name)
    let size = entry.size ?? entry.fileSize

    if (size === undefined && typeof disk.fileSize === 'function') {
      try {
        size = await disk.fileSize(key)
      }
      catch {
        // Optional metadata
      }
    }

    entries.push({
      name,
      key,
      uri: formatOffsiteUri(destination, key),
      ...(size !== undefined ? { size } : {}),
    })
  }

  entries.sort((a, b) => a.name.localeCompare(b.name))
  return entries
}

/**
 * Prune older offsite dumps (and their sibling `.json` manifests) so at most
 * `retain` dumps remain at `destination`. Returns removed dump filenames.
 */
export async function pruneOffsiteBackups(
  destination: BackupDestination,
  retain: number,
  options: OffsiteDiskOptions = {},
): Promise<string[]> {
  if (!Number.isFinite(retain) || retain < 1)
    return []

  const disk = await offsiteDisk(destination, options)
  const existing = await listOffsiteBackups(destination, { disk })
  const toRemove = prunableBackups(existing.map(item => item.name), retain)
  if (!toRemove.length)
    return []

  const deleteObject = async (key: string): Promise<void> => {
    if (typeof disk.deleteFile === 'function')
      await disk.deleteFile(key)
    else if (typeof disk.delete === 'function')
      await disk.delete(key)
    else
      throw new TypeError(`Offsite backup disk "${destination.target}" does not support deleting objects.`)
  }

  for (const name of toRemove) {
    const dumpKey = backupObjectKey(destination, name)
    await deleteObject(dumpKey)

    try {
      await deleteObject(backupObjectKey(destination, `${name}.json`))
    }
    catch {
      // Manifest may not exist for older dumps
    }
  }

  return toRemove
}

async function streamToFile(stream: ReadableStream<Uint8Array>, targetPath: string): Promise<void> {
  const fd = openSync(targetPath, 'w', BACKUP_FILE_MODE)
  const reader = stream.getReader()

  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done)
        break
      if (!value || value.length === 0)
        continue

      for (let offset = 0; offset < value.length;)
        offset += writeSync(fd, value, offset)
    }
  }
  finally {
    reader.releaseLock()
    closeSync(fd)
  }
}

/**
 * An offsite dump that was found but cannot be restored: its manifest is
 * missing or unreadable, or the bytes do not match it. Names the dump, so the
 * restore test can record a failed receipt for it rather than nothing.
 */
export class UnusableOffsiteBackupError extends Error {
  constructor(message: string, readonly file: string, readonly manifest: import('./backup-manifest').BackupManifest | null) {
    super(message)
    this.name = 'UnusableOffsiteBackupError'
  }
}

/**
 * Stream a dump (and its manifest, when present) from an offsite URI to a
 * temporary staging directory and verify the downloaded file's SHA-256 and
 * byte size against its manifest before handing it to restore/restore-test.
 */
export async function downloadOffsiteBackup(
  fromUri: string,
  options: OffsiteDiskOptions & { tempDir?: string, requireManifest?: boolean } = {},
): Promise<StagedOffsiteBackup> {
  const { mkdtempSync, rmSync, statSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { fileSha256, manifestPath, readBackupManifest } = await import('./backup-manifest')

  const { destination, fileName } = parseOffsiteBackupSource(fromUri)
  const disk = await offsiteDisk(destination, options)

  if (typeof disk.getStream !== 'function') {
    throw new TypeError(
      `The '${destination.target}' ${destination.kind === 'disk' ? 'disk' : 'bucket'} cannot stream downloads, so an offsite backup cannot be restored from it.`,
    )
  }

  let resolvedName = fileName

  if (resolvedName === 'latest') {
    const listed = await listOffsiteBackups(destination, { disk })
    const newest = listed[listed.length - 1]
    if (!newest) {
      throw new Error(`No backups found at ${formatOffsiteUri(destination, destination.prefix)}.`)
    }

    resolvedName = newest.name
  }

  const dumpKey = backupObjectKey(destination, resolvedName)
  const manifestKey = backupObjectKey(destination, `${resolvedName}.json`)

  const stageDir = mkdtempSync(join(options.tempDir ?? tmpdir(), 'stacks-restore-'))
  const cleanup = (): void => {
    process.off('exit', cleanup)

    try {
      rmSync(stageDir, { recursive: true, force: true })
    }
    catch {
      // Best-effort cleanup
    }
  }
  // A command that ends with `process.exit()` skips its `finally`, and what it
  // would leave in the temp directory is a full copy of the database.
  process.once('exit', cleanup)

  let manifest: import('./backup-manifest').BackupManifest | null = null

  try {
    const localFile = join(stageDir, resolvedName)
    const dumpStream = await disk.getStream(dumpKey)
    await streamToFile(dumpStream, localFile)

    let hasManifest = false

    if (typeof disk.fileExists === 'function') {
      hasManifest = await disk.fileExists(manifestKey).catch(() => false)
    }
    else {
      hasManifest = true
    }

    if (hasManifest) {
      try {
        const mStream = await disk.getStream(manifestKey)
        await streamToFile(mStream, manifestPath(localFile))
        manifest = await readBackupManifest(localFile)
      }
      catch (err) {
        if (options.requireManifest)
          throw new Error(`Failed to fetch or parse offsite manifest ${manifestKey}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    if (options.requireManifest && !manifest) {
      throw new Error(`No manifest found beside offsite backup ${formatOffsiteUri(destination, dumpKey)}.`)
    }

    if (manifest) {
      const actualBytes = statSync(localFile).size
      if (actualBytes !== manifest.bytes) {
        throw new Error(
          `Offsite backup integrity check failed for ${resolvedName}: expected ${manifest.bytes} bytes per manifest, got ${actualBytes} bytes.`,
        )
      }

      const actualSha = await fileSha256(localFile)
      if (actualSha !== manifest.sha256) {
        throw new Error(
          `Offsite backup checksum mismatch for ${resolvedName}: expected sha256=${manifest.sha256}, got ${actualSha}.`,
        )
      }
    }

    return {
      file: localFile,
      name: resolvedName,
      key: dumpKey,
      manifest,
      cleanup,
    }
  }
  catch (error) {
    cleanup()
    // The dump was chosen: whatever stopped it being staged, it is the one a
    // restore would have needed, and it could not be used.
    throw new UnusableOffsiteBackupError(error instanceof Error ? error.message : String(error), resolvedName, manifest)
  }
}

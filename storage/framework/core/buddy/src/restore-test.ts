/**
 * Proving a backup restores (stacksjs/stacks#3617).
 *
 * A backup nobody has restored is a hypothesis. `buddy db:restore-test` takes
 * the newest dump that has a manifest, checks the file against the manifest's
 * checksum, restores it into a scratch database, counts every table, compares
 * the counts with the ones recorded when the dump was taken, and writes a
 * dated receipt either way. The scratch database is dropped afterwards; the
 * live one is never touched.
 *
 * SOC 2 A1.3 and HIPAA 164.308(a)(7)(ii)(D) ask for recovery that has been
 * tested; the receipts are the record that it was.
 */
import type { BackupKey } from './backup-encryption'
import type { BackupManifest, TableCounts } from './backup-manifest'
import type { BackupTarget, DumpCommand } from './database-backup'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import process from 'node:process'
import { isEncryptedBackup } from './backup-encryption'
import { compareRowCounts, countSqliteRows, fileSha256, isPostgresTableName, readBackupManifest } from './backup-manifest'
import { BACKUP_FILE_MODE, clientTls, isBackupFileName, readDump, restoreCommand, restoreSqlite, toolFailureDetail, withoutPassword } from './database-backup'

/** Where receipts go, inside the backups directory. */
export const RECEIPTS_DIR = 'receipts'

export interface RestoreTestReceipt {
  version: 1
  /** When the test ran. */
  testedAt: string
  /** Whether every check passed. */
  passed: boolean
  /** The dump that was restored, and when it was taken. */
  file: string
  createdAt: string
  engine: BackupTarget['engine']
  /** The database the dump was taken of. */
  database: string
  /** The scratch database it was restored into, and dropped. */
  scratch: string
  /** The dump's checksum agreed with its manifest. */
  checksum: boolean
  encrypted: boolean
  keyId: string | null
  /** Each table's rows in the backup, and after the restore (null when it was not there). */
  tables: Record<string, { backup: number, restored: number | null }>
  /** Why it failed, one line each; empty when it passed. */
  problems: string[]
  seconds: number
}

/**
 * The receipt of a test that chose a dump and could not restore it at all:
 * the dump is missing its manifest, truncated, or does not match it. It is a
 * failed test like any other, so the freshness check and the status page go
 * red, rather than keep showing the last receipt that passed.
 */
export function unrestorableReceipt(input: {
  target: BackupTarget
  file: string
  manifest: BackupManifest | null
  reason: string
  scratch: string
  now?: () => Date
}): RestoreTestReceipt {

  const { target, file, manifest } = input
  return {
    version: 1,
    testedAt: (input.now ?? (() => new Date()))().toISOString(),
    passed: false,
    file: basename(file),
    createdAt: manifest?.createdAt ?? '',
    engine: target.engine,
    database: manifest?.database ?? (target.engine === 'sqlite' ? basename(target.database) : target.database),
    scratch: input.scratch,
    checksum: false,
    encrypted: manifest?.encrypted ?? isEncryptedBackup(file),
    keyId: manifest?.keyId ?? null,
    tables: {},
    problems: [`The dump could not be restored: ${input.reason}`],
    seconds: 0,
  }
}

/** The newest dump in `names` that has a manifest beside it, with the manifest. */
export async function newestTestableDump(dir: string, names: string[]): Promise<{ file: string, manifest: BackupManifest } | null> {
  for (const name of [...names].filter(isBackupFileName).sort().reverse()) {
    const manifest = await readBackupManifest(join(dir, name))
    if (manifest)
      return { file: join(dir, name), manifest }
  }

  return null
}

/**
 * The scratch database's name: `backups.restoreTestDatabase`, or the
 * database's with `_restore_test`. For SQLite, a file of that name in the
 * backups directory.
 */
export function scratchDatabaseName(target: BackupTarget, configured?: unknown): string {
  const live = target.engine === 'sqlite' ? basename(target.database) : target.database
  const name = typeof configured === 'string' && configured.trim() ? configured.trim() : `${live}_restore_test`
  if (name === live || (target.engine === 'sqlite' && /[\\/]/.test(name)))
    throw new Error(`The restore test's scratch database cannot be the live one, or a path (${name}). Set backups.restoreTestDatabase to another name.`)

  return name
}

/** A command that runs one statement and prints its rows, tab-separated, with no header. */
export function sqlCommand(target: BackupTarget, sql: string, database: string | null = target.database): DumpCommand {
  if (target.engine === 'postgres') {
    return {
      bin: 'psql',
      args: [
        '--host', String(target.host),
        '--port', String(target.port),
        '--username', String(target.username),
        '--no-psqlrc',
        '--tuples-only',
        '--no-align',
        '--field-separator', '\t',
        '--set', 'ON_ERROR_STOP=1',
        '--command', sql,
        // CREATE and DROP DATABASE run from the live database: the app's user
        // may not reach any other.
        database ?? target.database,
      ],
      env: { ...(target.password ? { PGPASSWORD: target.password } : {}), ...clientTls(target).env },
    }
  }

  if (target.engine === 'mysql') {
    return {
      bin: 'mysql',
      args: [
        `--host=${target.host}`,
        `--port=${target.port}`,
        `--user=${target.username}`,
        ...clientTls(target).args,
        '--batch',
        '--skip-column-names',
        `--execute=${sql}`,
        ...(database ? [`--database=${database}`] : []),
      ],
      env: target.password ? { MYSQL_PWD: target.password } : {},
    }
  }

  throw new Error('SQLite is restored and counted in-process.')
}

/** A database name, quoted for its engine. */
function quotedDatabase(engine: BackupTarget['engine'], name: string): string {
  return engine === 'postgres' ? `"${name.replace(/"/g, '""')}"` : `\`${name.replace(/`/g, '``')}\``
}

/** The statement that counts every table in `names` in one round trip, one `index\tcount` row each. */
export function countRowsSql(engine: BackupTarget['engine'], names: string[]): string {
  return names.map((name, index) => {
    if (engine === 'postgres' && !isPostgresTableName(name))
      throw new Error(`The manifest names a table pg_dump could not have written: ${JSON.stringify(name)}.`)

    const table = engine === 'postgres' ? name : `\`${name.replace(/`/g, '``')}\``
    return `SELECT ${index}, COUNT(*) FROM ${table}`
  }).join(' UNION ALL ')
}

async function runSql(target: BackupTarget, sql: string, database: string | null): Promise<string> {
  const command = sqlCommand(target, sql, database)
  const child = Bun.spawn([command.bin, ...command.args], {
    env: { ...process.env, ...command.env },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  if (code !== 0)
    throw new Error(withoutPassword(`${command.bin}: ${toolFailureDetail(stderr, command.bin) || `exit code ${code}`}`, target.password))

  return stdout
}

/** Rows in each named table of a server database, in one statement. */
async function countServerRows(target: BackupTarget, database: string, names: string[]): Promise<TableCounts> {
  const counts: TableCounts = {}
  // Counted a table at a time when one is missing, so the rest still count.
  try {
    const output = names.length ? await runSql(target, countRowsSql(target.engine, names), database) : ''

    for (const line of output.split('\n').filter(Boolean)) {
      const [index, count] = line.split('\t')
      counts[names[Number(index)]!] = Number(count)
    }

    return counts
  }
  catch {
    for (const name of names) {
      try {
        const [, count] = (await runSql(target, countRowsSql(target.engine, [name]), database)).trim().split('\t')
        counts[name] = Number(count)
      }
      catch {
        // Missing after the restore: compareRowCounts says so.
      }
    }

    return counts
  }
}

/**
 * Restore `file` into a scratch database and check it against `manifest`.
 * Never throws for a check that fails: that is a receipt with `passed: false`.
 * Throws only when the test could not be run at all.
 */
export async function runRestoreTest(input: {
  target: BackupTarget
  file: string
  manifest: BackupManifest
  key: BackupKey | null
  scratch: string
  now?: () => Date
}): Promise<RestoreTestReceipt> {

  const now = input.now ?? (() => new Date())
  const started = now()
  const { target, file, manifest, key } = input
  const problems: string[] = []

  if (manifest.engine !== target.engine)
    throw new Error(`${basename(file)} is a ${manifest.engine} dump, and this app's database is ${target.engine}.`)
  if (isEncryptedBackup(file) && !key)
    throw new Error(`${basename(file)} is encrypted. Set DB_BACKUP_KEY to the backup key it was made with.`)

  const checksum = await fileSha256(file) === manifest.sha256
  if (!checksum)
    problems.push(`${basename(file)} does not match the checksum in its manifest, so it changed after it was written.`)

  let restored: TableCounts = {}

  if (checksum) {
    try {
      if (target.engine === 'sqlite') {
        const scratch = join(dirname(file), input.scratch)
        // Only ever the test's own scratch file, left by a test that was killed.
        rmSync(scratch, { force: true })

        try {
          // A whole database beside the dumps for as long as the count takes:
          // readable by whoever may read a dump, and nobody else.
          await restoreSqlite(file, scratch, started.getTime(), key ?? undefined, BACKUP_FILE_MODE)
          restored = await countSqliteRows(scratch)
        }
        finally {
          for (const suffix of ['', '-wal', '-shm', '-journal'])
            rmSync(`${scratch}${suffix}`, { force: true })
        }
      }
      else {
        await runSql(target, `CREATE DATABASE ${quotedDatabase(target.engine, input.scratch)}`, target.engine === 'postgres' ? target.database : null)

        try {
          await readDump(restoreCommand({ ...target, database: input.scratch })!, file, target.password, key ? { key } : {})
          restored = await countServerRows(target, input.scratch, Object.keys(manifest.tables))
        }
        finally {
          await runSql(target, `DROP DATABASE IF EXISTS ${quotedDatabase(target.engine, input.scratch)}`, target.engine === 'postgres' ? target.database : null)
        }
      }

      problems.push(...compareRowCounts(manifest.tables, restored))
    }
    catch (error) {
      problems.push(`The restore failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const tables: RestoreTestReceipt['tables'] = {}
  for (const name of [...new Set([...Object.keys(manifest.tables), ...Object.keys(restored)])].sort())
    tables[name] = { backup: manifest.tables[name] ?? 0, restored: name in restored ? restored[name]! : null }

  return {
    version: 1,
    testedAt: started.toISOString(),
    passed: problems.length === 0,
    file: basename(file),
    createdAt: manifest.createdAt,
    engine: target.engine,
    database: manifest.database,
    scratch: input.scratch,
    checksum,
    encrypted: manifest.encrypted,
    keyId: manifest.keyId,
    tables,
    problems,
    seconds: Math.round((now().getTime() - started.getTime()) / 100) / 10,
  }
}

/** The receipt's file name: when the test ran, sortable, like a dump's. */
export function receiptFileName(receipt: Pick<RestoreTestReceipt, 'testedAt'>): string {
  return `${receipt.testedAt.replace(/[:.]/g, '-').replace('Z', '')}.json`
}

/** Write a receipt under `<dir>/receipts/`, returning where. */
export async function writeReceipt(dir: string, receipt: RestoreTestReceipt): Promise<string> {
  const receipts = join(dir, RECEIPTS_DIR)
  mkdirSync(receipts, { recursive: true })
  const path = join(receipts, receiptFileName(receipt))
  writeFileSync(path, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 })
  return path
}

/** What a person reads: the outcome, and every problem. */
export function formatReceipt(receipt: RestoreTestReceipt): string {
  const tables = Object.keys(receipt.tables).length
  const rows = Object.values(receipt.tables).reduce((sum, table) => sum + table.backup, 0)
  if (receipt.passed)
    return `Restore test passed: ${receipt.file} restored into ${receipt.scratch}, ${tables} tables and ${rows} rows as recorded, in ${receipt.seconds}s.\n`

  return [`Restore test FAILED for ${receipt.file}:`, ...receipt.problems.map(problem => `  ${problem}`), ''].join('\n')
}

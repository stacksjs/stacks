/**
 * The dump that stands between a bad migration and the only copy of an app's
 * data (stacksjs/stacks#2313).
 *
 * `buddy deploy` runs `migrate` against production on every release. #2318 made
 * the framework say that nothing was backing it up; this covers the half that
 * does something about it - the pre-migration dump, its retention, and the
 * restore path.
 *
 * The SQLite round-trip is a REAL one: rows are written, dumped, destroyed, and
 * read back. A backup nobody has ever restored is a hypothesis, so a test that
 * only checked a file appeared would be testing the same hypothesis.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { Buffer } from 'node:buffer'
import {
  BACKUP_DIR_MODE,
  BACKUP_FILE_MODE,
  backupBucketConfig,
  backupFileName,
  backupPolicyProblems,
  DEFAULT_BACKUP_DIR,
  DEFAULT_DUMP_TIMEOUT_SECONDS,
  DEFAULT_RETAIN,
  downloadOffsiteBackup,
  dumpCommand,
  pgDumpMajor,
  PG_DUMP_EXCLUDE_EXTENSION_SINCE,
  SERVER_ONLY_EXTENSIONS_SQL,
  serverOnlyExtensions,
  dumpSqlite,
  ensureBackupDir,
  isBackupFileName,
  isCompressedBackup,
  listOffsiteBackups,
  prunableBackups,
  pruneOffsiteBackups,
  readDump,
  resolveBackupTarget,
  backupObjectKey,
  parseBackupDestination,
  resolveBackupDestination,
  resolveBackupDir,
  resolveBackupPolicy,
  resolveBackupRetain,
  resolveBackupTimeout,
  restoreCommand,
  restoreSqlite,
  tightenBackups,
  toolFailureDetail,
  uploadOffsite,
  withoutPassword,
  writeDump,
} from '../src/database-backup'
import { verifyLatestSqliteBackup } from '@stacksjs/database/sqlite-backup-verify'
import { buildBackupManifest, fileSha256, writeBackupManifest } from '../src/backup-manifest'
import { generateBackupKey, parseBackupKey } from '../src/backup-encryption'
import { findProjectSelector } from '../src/launcher'
import { getCommandNames, getCommandsToLoad } from '../src/lazy-commands'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'stacks-2313-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function sqliteConfig(database: string): unknown {
  return { default: 'sqlite', connections: { sqlite: { database } } }
}

/** The permission bits of a file or directory. */
function modeOf(path: string): number {
  return statSync(path).mode & 0o777
}

// Permission bits are a POSIX idea; Windows answers 0o666 for every file.
const posix = process.platform !== 'win32'

describe('verifying SQLite backups', () => {
  async function snapshot(year: number) {
    const database = join(dir, 'live.db')
    const db = new Database(database)
    db.exec('CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY)')
    db.close()
    const target = { engine: 'sqlite' as const, database }
    const createdAt = new Date(Date.UTC(year, 0, 1))
    const dump = join(dir, backupFileName(target, createdAt))
    const tables = await dumpSqlite(database, dump)
    const manifest = await buildBackupManifest({ dump, target, createdAt, tables })
    await writeBackupManifest(dump, manifest)
    return { dump, manifest }
  }

  it('checks a schema-only dump against its own manifest, falling back to a legacy checksum only when absent', async () => {
    const { dump, manifest } = await snapshot(2024)
    expect(verifyLatestSqliteBackup(dir)).toMatchObject({ ok: true, backupFile: dump, sha256Match: true, sqliteIntegrity: 'ok' })
    writeFileSync(`${dump}.sha256`, manifest.sha256)
    await writeBackupManifest(dump, { ...manifest, bytes: manifest.bytes + 1 })
    expect(verifyLatestSqliteBackup(dir).ok).toBe(false)
    await writeBackupManifest(dump, { ...manifest, sha256: '0'.repeat(64) })
    expect(verifyLatestSqliteBackup(dir)).toMatchObject({ ok: false, sha256Match: false })
    writeFileSync(`${dump}.json`, '{')
    expect(verifyLatestSqliteBackup(dir).ok).toBe(false)
    rmSync(`${dump}.json`)
    expect(verifyLatestSqliteBackup(dir).ok).toBe(true)
  })

  it('selects the newest managed SQLite timestamp despite copies, renamed files and newer mtimes', async () => {
    const older = await snapshot(2023)
    const latest = await snapshot(2024)
    utimesSync(older.dump, 2000000000, 2000000000)
    copyFileSync(older.dump, join(dir, '2099-renamed.sqlite'))
    writeFileSync(join(dir, 'live.sqlite'), '')
    writeFileSync(join(dir, 'pre-deploy-2099.sqlite'), '')
    writeFileSync(join(dir, '2099-01-01T00-00-00-000.mysql.sql.gz'), '')
    expect(verifyLatestSqliteBackup(dir)).toMatchObject({ ok: true, backupFile: latest.dump })
  })
  it('names a newer encrypted dump instead of passing an older plain one', async () => {
    await snapshot(2024)
    const target = { engine: 'sqlite' as const, database: join(dir, 'live.db') }
    const createdAt = new Date(Date.UTC(2025, 0, 1))
    const dump = join(dir, backupFileName(target, createdAt, { encrypted: true }))
    const key = parseBackupKey(generateBackupKey())
    const tables = await dumpSqlite(target.database, dump, key)
    await writeBackupManifest(dump, await buildBackupManifest({ dump, target, createdAt, key, tables }))
    const result = verifyLatestSqliteBackup(dir)
    expect(result).toMatchObject({ ok: false, backupFile: dump })
    expect(result.error).toContain('encrypted')
  })

  it('accepts legacy dumps with a checksum when there are no managed names', async () => {
    const { dump, manifest } = await snapshot(2024)
    const legacy = join(dir, 'app-2024-01-01.sqlite')
    copyFileSync(dump, legacy)
    writeFileSync(`${legacy}.sha256`, manifest.sha256)
    rmSync(dump)
    expect(verifyLatestSqliteBackup(dir)).toMatchObject({ ok: true, backupFile: legacy })
  })

  it('rejects empty or non-SQLite files even when the legacy checksum matches', async () => {
    const dump = join(dir, '2024-01-01T00-00-00-000.sqlite.sqlite')
    for (const bytes of ['', 'not a database'.repeat(100)]) {
      writeFileSync(dump, bytes)
      writeFileSync(`${dump}.sha256`, await fileSha256(dump))
      expect(verifyLatestSqliteBackup(dir)).toMatchObject({ ok: false, backupFile: dump })
    }
  })
})

describe('which database a dump is taken of', () => {
  it('reads SQLite out of the connection the app actually opens', () => {
    expect(resolveBackupTarget(sqliteConfig('database/stacks.sqlite'))).toEqual({
      engine: 'sqlite',
      database: 'database/stacks.sqlite',
    })
  })

  it('reads a server engine with its credentials', () => {
    const target = resolveBackupTarget({
      default: 'postgres',
      connections: { postgres: { name: 'app', host: 'db.internal', port: 6543, username: 'app', password: 'hunter2' } },
    })

    expect(target).toEqual({
      engine: 'postgres',
      database: 'app',
      host: 'db.internal',
      port: 6543,
      username: 'app',
      password: 'hunter2',
    })
  })

  it('treats mariadb as mysql, because that is the wire protocol and the tool', () => {
    expect(resolveBackupTarget({ default: 'mariadb', connections: { mariadb: { name: 'app' } } })?.engine).toBe('mysql')
  })

  it('refuses vitess rather than take a dump that would not restore', () => {
    // A `mysqldump` through a vtgate is not a restorable backup of a sharded
    // keyspace. Producing one would look like a backup right up to the restore,
    // which is worse than producing nothing.
    expect(resolveBackupTarget({ default: 'vitess', connections: { vitess: { name: 'app' } } })).toBeNull()
  })

  it('refuses an engine it has no dump tool for at all', () => {
    expect(resolveBackupTarget({ default: 'dynamodb', connections: { dynamodb: {} } })).toBeNull()
  })

  it('survives a config with nothing in it', () => {
    // Runs inside a deploy. Throwing here would fail the release rather than
    // the backup.
    expect(resolveBackupTarget(undefined)).toBeNull()
    expect(resolveBackupTarget({})).toBeNull()
    expect(resolveBackupTarget({ default: 'sqlite', connections: {} })).toBeNull()
    expect(resolveBackupTarget({ default: 'sqlite', connections: { sqlite: { database: '' } } })).toBeNull()
  })
})

describe('the dump command', () => {
  const target = resolveBackupTarget({
    default: 'postgres',
    connections: { postgres: { name: 'app', host: '10.0.0.5', port: 5432, username: 'app', password: 's3cret' } },
  })!

  it('keeps the password out of argv, where every user on the box could read it', () => {
    const command = dumpCommand(target)!

    expect(command.args.join(' ')).not.toContain('s3cret')
    expect(command.env.PGPASSWORD).toBe('s3cret')
  })

  it('connects as the application user, so no superuser rule has to be copied here', () => {
    // ts-cloud encodes pantry's postgres trust/md5 asymmetry in an unexported
    // `pgAdminCommand()`. Dumping the one database the app owns, as the app,
    // needs none of it.
    const command = dumpCommand(target)!

    expect(command.bin).toBe('pg_dump')
    expect(command.args).toContain('app')
    expect(command.args).not.toContain('postgres')
  })

  it('drops ownership and ACLs, so the dump restores onto a fresh box', () => {
    const command = dumpCommand(target)!

    expect(command.args).toContain('--no-owner')
    expect(command.args).toContain('--no-acl')
  })

  it('leaves out the extensions it is told to, each matched as its own name', () => {
    const command = dumpCommand(target, { excludeExtensions: ['pg_stat_statements', 'odd"name'] })!

    expect(command.args).toContain('--exclude-extension="pg_stat_statements"')
    expect(command.args).toContain('--exclude-extension="odd""name"')
    // Before the database name, which pg_dump takes last.
    expect(command.args.at(-1)).toBe('app')
  })

  it('leaves every extension in when told of none', () => {
    expect(dumpCommand(target)!.args.some(arg => arg.startsWith('--exclude-extension'))).toBe(false)
  })


  it('dumps mysql in one transaction rather than table by table', () => {
    const mysql = resolveBackupTarget({ default: 'mysql', connections: { mysql: { name: 'app', password: 'pw' } } })!
    const command = dumpCommand(mysql)!

    expect(command.bin).toBe('mysqldump')
    expect(command.args).toContain('--single-transaction')
    expect(command.env.MYSQL_PWD).toBe('pw')
    expect(command.args.join(' ')).not.toContain('pw')
  })

  it('has no external command for SQLite, which is copied in-process', () => {
    expect(dumpCommand({ engine: 'sqlite', database: 'a.sqlite' })).toBeNull()
  })

  it('stops a postgres restore at the first error instead of half-applying it', () => {
    const command = restoreCommand(target)!

    expect(command.bin).toBe('psql')
    expect(command.args.join(' ')).toContain('ON_ERROR_STOP=1')
  })

  it('replaces a postgres database in one transaction: drops what the app owns, then reads the dump', () => {
    const args = restoreCommand(target, { replace: true })!.args
    const at = (arg: string): number => args.indexOf(arg)

    expect(args).toContain('--single-transaction')
    expect(args[at('--command') + 1]).toBe('DROP OWNED BY CURRENT_USER')
    // psql runs --command and exits unless the dump on stdin is named after it.
    expect(args[at('--file') + 1]).toBe('-')
    expect(at('--command')).toBeLessThan(at('--file'))
    expect(args[args.length - 1]).toBe(target.database)
    expect(args.join(' ')).toContain('ON_ERROR_STOP=1')
    // Without replace (the restore test's new scratch database) nothing is dropped.
    expect(restoreCommand(target)!.args).not.toContain('--command')
    // A MySQL dump drops each table itself.
    const mysql = resolveBackupTarget({ default: 'mysql', connections: { mysql: { name: 'app' } } })!
    expect(restoreCommand(mysql, { replace: true })).toEqual(restoreCommand(mysql))
  })

  it('prints the dump rather than writing it, so it can be compressed on the way to disk', () => {
    // A `--file` or `--result-file` here would write an uncompressed copy that
    // writeDump never sees, which is what filled a box (#3079).
    const mysql = resolveBackupTarget({ default: 'mysql', connections: { mysql: { name: 'app' } } })!
    for (const command of [dumpCommand(target)!, dumpCommand(mysql)!, restoreCommand(target)!, restoreCommand(mysql)!]) {
      expect(command.args.some(arg => arg === '--file' || arg.startsWith('--result-file') || arg.startsWith('--execute'))).toBe(false)
    }
  })
})

describe('extensions only the server could create (pg_stat_statements on a shared host)', () => {
  it('reads the major version pg_dump reports', () => {
    expect(pgDumpMajor('pg_dump (PostgreSQL) 19.0 (Ubuntu 19.0-2.pgdg24.04+1)')).toBe(19)
    expect(pgDumpMajor('pg_dump (PostgreSQL) 16.4')).toBe(16)
    expect(pgDumpMajor('pg_dump (PostgreSQL) 17beta1')).toBe(17)
    expect(pgDumpMajor('nothing useful')).toBeNull()
  })

  it('is only asked of a pg_dump that can leave an extension out', () => {
    expect(PG_DUMP_EXCLUDE_EXTENSION_SINCE).toBe(17)
  })

  it('looks only at extensions a non-superuser cannot create, and never for a superuser', () => {
    expect(SERVER_ONLY_EXTENSIONS_SQL).toContain('v.superuser AND NOT v.trusted')
    expect(SERVER_ONLY_EXTENSIONS_SQL).toContain('rolsuper')
  })

  it('keeps an extension the app uses, and does not count the extension\'s own objects as uses', () => {
    // A view or column of the app's depends normally on a member; the rules of
    // the extension's own views depend internally on one of its members.
    expect(SERVER_ONLY_EXTENSIONS_SQL).toContain("dep.deptype IN ('n', 'a')")
    expect(SERVER_ONLY_EXTENSIONS_SQL).toContain("own.deptype IN ('i', 'a')")
  })

  it('asks nothing of an engine other than Postgres', async () => {
    expect(await serverOnlyExtensions({ engine: 'mysql', database: 'app' })).toEqual({ extensions: [] })
    expect(await serverOnlyExtensions({ engine: 'sqlite', database: 'app.sqlite' })).toEqual({ extensions: [] })
  })
})

describe('TLS to the server (stacksjs/stacks#3616)', () => {
  const postgres = { engine: 'postgres' as const, database: 'app', host: 'db.internal', port: 5432, username: 'app', password: 's3cret' }
  const mysql = { engine: 'mysql' as const, database: 'app', host: 'db.internal', port: 3306, username: 'app', password: 's3cret' }

  it('requires it of the postgres tools when the connection does, through the environment', () => {
    for (const command of [dumpCommand({ ...postgres, ssl: true })!, restoreCommand({ ...postgres, ssl: true })!]) {
      expect(command.env).toEqual({ PGPASSWORD: 's3cret', PGSSLMODE: 'require' })
      expect(command.args.join(' ')).not.toContain('ssl')
    }
  })

  it('requires it of the mysql tools when the connection does', () => {
    for (const command of [dumpCommand({ ...mysql, ssl: true })!, restoreCommand({ ...mysql, ssl: true })!])
      expect(command.args).toContain('--ssl-mode=REQUIRED')
  })

  it('leaves the tools as they were when the connection does not', () => {
    for (const command of [dumpCommand(postgres)!, restoreCommand(postgres)!])
      expect(command.env).toEqual({ PGPASSWORD: 's3cret' })
    for (const command of [dumpCommand(mysql)!, restoreCommand(mysql)!])
      expect(command.args.some(arg => arg.startsWith('--ssl'))).toBe(false)
  })
})

/** A stand-in for pg_dump or psql: a real process with real pipes and exit codes. */
function tool(script: string): { bin: string, args: string[], env: Record<string, string> } {
  return { bin: 'sh', args: ['-c', script], env: {} }
}

// Every promise the dump plumbing makes is held to both ways of moving the
// bytes: the kernel pipe a box with bash and gzip gets, and the in-process
// path every other box gets. Neither is the fallback as far as a restore is
// concerned.
const PLUMBING = (process.platform === 'win32' ? ['process'] : ['pipe', 'process']) as Array<'pipe' | 'process'>

describe.each(PLUMBING)('a server dump, compressed and put back (%s)', (via) => {
  const sql = 'INSERT INTO t VALUES (1, \'row\');\n'.repeat(2000)

  it('gzips what the tool prints, and restores it byte for byte', async () => {
    const destination = join(dir, backupFileName({ engine: 'postgres', database: 'app' }, new Date('2026-08-13T09:00:00.000Z')))
    const source = join(dir, 'source.sql')
    writeFileSync(source, sql)

    await writeDump(tool(`cat '${source}'`), destination, undefined, { via })

    const written = await Bun.file(destination).bytes()
    expect([written[0], written[1]]).toEqual([0x1F, 0x8B]) // the gzip magic number
    expect(written.length).toBeLessThan(sql.length / 5)
    expect(new TextDecoder().decode(Bun.gunzipSync(written))).toBe(sql)

    const restored = join(dir, 'restored.sql')
    await readDump(tool(`cat > '${restored}'`), destination, undefined, { via })
    expect(await Bun.file(restored).text()).toBe(sql)
  })

  /*
   * On a shared production box the deploy's dumps were `-rw-r--r--`, beside
   * manifests that were `-rw-------`: every other tenant's user could read a
   * full copy of the database. The kernel-pipe path left the mode to the
   * shell's umask.
   */
  it.skipIf(!posix)('writes a dump only its owner can read', async () => {
    const destination = join(dir, backupFileName({ engine: 'postgres', database: 'app' }, new Date('2026-08-13T09:00:00.000Z')))
    // A partial left by a dump that was killed, with the mode dumps used to have.
    writeFileSync(`${destination}.partial`, 'left behind')
    chmodSync(`${destination}.partial`, 0o644)

    await writeDump(tool(`printf '%s' "${sql.slice(0, 64)}"`), destination, undefined, { via })

    expect(modeOf(destination)).toBe(BACKUP_FILE_MODE)
    expect(BACKUP_FILE_MODE).toBe(0o600)
    expect(existsSync(`${destination}.partial`)).toBe(false)
  })

  // The dump that hung every deploy was 1.36 GB (database-backup-min-bun.test.ts
  // runs this under the Bun it hung on). 64 MB is thousands of pipe buffers,
  // which is enough for a writer that stalls or loses a chunk to show it.
  it('takes a dump far larger than any buffer and puts every byte back', async () => {
    const megabytes = 64
    const row = 'INSERT INTO events VALUES (424242, \'c0ffee\');'.padEnd(127, ' ')
    const produce = `yes "${row}" | head -n ${megabytes * 8192}`
    const destination = join(dir, '2026-08-13T09-00-00-000.postgres.sql.gz')
    const sum = join(dir, 'restored.cksum')

    await writeDump(tool(produce), destination, undefined, { via })
    await readDump(tool(`cksum > '${sum}'`), destination, undefined, { via })

    const expected = new TextDecoder().decode(Bun.spawnSync(['sh', '-c', `${produce} | cksum`]).stdout)
    expect(expected).toContain(String(megabytes * 1024 * 1024))
    expect(await Bun.file(sum).text()).toBe(expected)
  }, 60_000)

  it('writes a dump of nothing as a gzip file, not as an empty one', async () => {
    const destination = join(dir, '2026-08-13T09-00-00-000.postgres.sql.gz')
    await writeDump(tool('true'), destination, undefined, { via })

    expect(Bun.gunzipSync(await Bun.file(destination).bytes()).length).toBe(0)
  })

  it('leaves nothing behind when the tool fails halfway, so a broken dump is never the newest', async () => {
    const destination = join(dir, '2026-08-13T09-00-00-000.postgres.sql.gz')

    await expect(writeDump(tool(`printf 'half a dump'; echo 'pg_dump: error: connection lost' >&2; exit 1`), destination, undefined, { via }))
      .rejects.toThrow('connection lost')
    expect(existsSync(destination)).toBe(false)
    expect(existsSync(`${destination}.partial`)).toBe(false)
  })

  it('keeps the password out of a failed dump\'s message', async () => {
    const destination = join(dir, '2026-08-13T09-00-00-000.postgres.sql.gz')
    const failing = tool(`echo 'pg_dump: error: password "hunter2" rejected' >&2; exit 1`)

    const error = await writeDump(failing, destination, 'hunter2', { via }).catch(e => e as Error)
    expect(error.message).toContain('password "***" rejected')
    expect(error.message).not.toContain('hunter2')
  })

  it('reports a dump that cannot be written, and leaves the tool nowhere to keep running', async () => {
    const destination = join(dir, 'no-such-directory', '2026-08-13T09-00-00-000.postgres.sql.gz')

    await expect(writeDump(tool(`yes 'INSERT' | head -n 200000`), destination, undefined, { via }))
      .rejects.toThrow(/no such file or directory/i)
  })

  it('stops a dump that outlives its deadline, says so, and leaves no process and no file', async () => {
    const destination = join(dir, '2026-08-13T09-00-00-000.postgres.sql.gz')
    const pidFile = join(dir, 'tool.pid')
    // exec, so the pid written is the process that would otherwise live on.
    const stuck = tool(`echo $$ > '${pidFile}'; printf 'some of a dump'; exec sleep 300`)

    const started = Date.now()
    await expect(writeDump(stuck, destination, undefined, { via, timeoutMs: 500 }))
      .rejects.toThrow(/sh had not finished after 0\.5s.*DB_BACKUP_TIMEOUT/)
    expect(Date.now() - started).toBeLessThan(10_000)

    expect(existsSync(destination)).toBe(false)
    expect(existsSync(`${destination}.partial`)).toBe(false)

    const pid = Number((await Bun.file(pidFile).text()).trim())
    expect(pid).toBeGreaterThan(0)
    let alive = true
    for (let attempt = 0; attempt < 50 && alive; attempt++) {
      try {
        process.kill(pid, 0)
        await Bun.sleep(100)
      }
      catch {
        alive = false
      }
    }
    expect(alive).toBe(false)
  }, 30_000)

  it('says why a restore failed', async () => {
    const destination = join(dir, '2026-08-13T09-00-00-000.postgres.sql.gz')
    writeFileSync(destination, Bun.gzipSync(new TextEncoder().encode(sql)))

    await expect(readDump(tool(`cat > /dev/null; echo 'psql: error: relation exists' >&2; exit 3`), destination, undefined, { via }))
      .rejects.toThrow('relation exists')
  })

  it('reports the tool, not gzip, when the tool stops reading early', async () => {
    const destination = join(dir, '2026-08-13T09-00-00-000.postgres.sql.gz')
    writeFileSync(destination, Bun.gzipSync(new TextEncoder().encode(sql.repeat(200))))

    await expect(readDump(tool(`head -c 10 > /dev/null; echo 'psql: error: syntax error at line 1' >&2; exit 3`), destination, undefined, { via }))
      .rejects.toThrow('psql: error: syntax error at line 1')
  })

  it('fails a restore from a truncated dump even though the tool exits 0', async () => {
    const destination = join(dir, '2026-08-13T09-00-00-000.postgres.sql.gz')
    const whole = Bun.gzipSync(new TextEncoder().encode(sql.repeat(50)))
    writeFileSync(destination, whole.subarray(0, Math.floor(whole.length / 2)))

    await expect(readDump(tool('cat > /dev/null'), destination, undefined, { via }))
      .rejects.toThrow(/^gzip: /)
  })

  it('restores a dump written as several gzip members, which the in-process path writes', async () => {
    const destination = join(dir, '2026-08-13T09-00-00-000.postgres.sql.gz')
    const half = new TextEncoder().encode(sql)
    writeFileSync(destination, Buffer.concat([Bun.gzipSync(half), Bun.gzipSync(half)]))
    const restored = join(dir, 'restored.sql')

    await readDump(tool(`cat > '${restored}'`), destination, undefined, { via })
    expect(await Bun.file(restored).text()).toBe(sql + sql)
  })
})

describe('a server dump, whichever way the box moves the bytes', () => {
  const sql = 'INSERT INTO t VALUES (1, \'row\');\n'.repeat(2000)

  it('takes and restores a dump with nothing said about plumbing, as the command does', async () => {
    const destination = join(dir, '2026-08-13T09-00-00-000.postgres.sql.gz')
    const source = join(dir, 'source.sql')
    writeFileSync(source, sql)
    const restored = join(dir, 'restored.sql')

    await writeDump(tool(`cat '${source}'`), destination)
    await readDump(tool(`cat > '${restored}'`), destination)
    expect(await Bun.file(restored).text()).toBe(sql)
  })

  it('reports gzip when gzip is what failed', async () => {
    if (process.platform === 'win32')
      return
    const bin = join(dir, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'gzip'), '#!/bin/sh\ncat > /dev/null\necho \'gzip: stdout: No space left on device\' >&2\nexit 1\n', { mode: 0o755 })
    const destination = join(dir, '2026-08-13T09-00-00-000.postgres.sql.gz')
    const command = { ...tool(`printf 'a dump'`), env: { PATH: `${bin}:${process.env.PATH}` } }

    await expect(writeDump(command, destination, undefined, { via: 'pipe' }))
      .rejects.toThrow('gzip: stdout: No space left on device')
    expect(existsSync(destination)).toBe(false)
    expect(existsSync(`${destination}.partial`)).toBe(false)
  })

  it('still restores an uncompressed dump taken before dumps were compressed', async () => {
    const old = join(dir, '2026-08-13T09-00-00-000.postgres.sql')
    writeFileSync(old, sql)
    const restored = join(dir, 'restored.sql')

    await readDump(tool(`cat > '${restored}'`), old)
    expect(await Bun.file(restored).text()).toBe(sql)
  })

  it('says why a restore of an uncompressed dump failed', async () => {
    const old = join(dir, '2026-08-13T09-00-00-000.postgres.sql')
    writeFileSync(old, sql)

    await expect(readDump(tool(`cat > /dev/null; echo 'psql: error: relation exists' >&2; exit 3`), old))
      .rejects.toThrow('relation exists')
  })
})

describe('resolveBackupTimeout', () => {
  it('is an hour when nothing says otherwise', () => {
    expect(resolveBackupTimeout({}, {})).toBe(DEFAULT_DUMP_TIMEOUT_SECONDS * 1000)
    expect(DEFAULT_DUMP_TIMEOUT_SECONDS).toBe(3600)
  })

  it('takes the flag over the environment over the config, each in seconds', () => {
    const config = { backups: { timeout: 60 } }
    expect(resolveBackupTimeout(config, {})).toBe(60_000)
    expect(resolveBackupTimeout(config, { DB_BACKUP_TIMEOUT: '120' })).toBe(120_000)
    expect(resolveBackupTimeout(config, { DB_BACKUP_TIMEOUT: '120' }, '7200')).toBe(7_200_000)
    expect(resolveBackupTimeout(config, { DB_BACKUP_TIMEOUT: '' })).toBe(60_000)
  })

  it('refuses a deadline it cannot read, and refuses to have none', () => {
    expect(() => resolveBackupTimeout({}, { DB_BACKUP_TIMEOUT: 'soon' })).toThrow('DB_BACKUP_TIMEOUT must be a number of seconds')
    expect(() => resolveBackupTimeout({}, {}, '0')).toThrow('--timeout must be a number of seconds')
    expect(() => resolveBackupTimeout({ backups: { timeout: -5 } }, {})).toThrow('backups.timeout must be a number of seconds')
  })
})

describe('a SQLite backup, taken and put back', () => {
  it('restores the rows that were there when it was taken', async () => {
    const live = join(dir, 'app.sqlite')
    const dump = join(dir, 'dump.sqlite')

    const database = new Database(live)
    database.exec('CREATE TABLE customers (id INTEGER PRIMARY KEY, email TEXT)')
    database.exec(`INSERT INTO customers (email) VALUES ('a@example.com'), ('b@example.com')`)
    database.close()

    await dumpSqlite(live, dump)
    expect(existsSync(dump)).toBe(true)

    // The migration from hell: the table is gone.
    const wrecked = new Database(live)
    wrecked.exec('DROP TABLE customers')
    wrecked.close()

    const displaced = await restoreSqlite(dump, live, 1)
    expect(displaced).toBe(`${live}.replaced-1`)

    const restored = new Database(live, { readonly: true })
    const rows = restored.query('SELECT email FROM customers ORDER BY email').all() as { email: string }[]
    restored.close()

    expect(rows.map(r => r.email)).toEqual(['a@example.com', 'b@example.com'])
  })

  it('keeps the database it replaced, because restoring the wrong dump happens', async () => {
    const live = join(dir, 'app.sqlite')
    const dump = join(dir, 'dump.sqlite')

    const database = new Database(live)
    database.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)')
    database.close()
    await dumpSqlite(live, dump)

    const displaced = await restoreSqlite(dump, live, 99)

    expect(displaced).toBe(`${live}.replaced-99`)
    expect(existsSync(displaced!)).toBe(true)
  })

  it('restores onto a box that has no database yet', async () => {
    const live = join(dir, 'fresh.sqlite')
    const source = join(dir, 'seed.sqlite')

    const database = new Database(source)
    database.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)')
    database.close()

    expect(await restoreSqlite(source, live, 1)).toBeNull()
    expect(existsSync(live)).toBe(true)
  })

  it('will not quietly overwrite an existing dump', async () => {
    const live = join(dir, 'app.sqlite')
    const dump = join(dir, 'dump.sqlite')

    const database = new Database(live)
    database.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)')
    database.close()

    await dumpSqlite(live, dump)

    // Two dumps in the same second must not silently become one.
    await expect(dumpSqlite(live, dump)).rejects.toThrow('already exists')
  })

  it('leaves nothing behind when the dump fails', async () => {
    const dump = join(dir, 'dump.sqlite')
    writeFileSync(join(dir, 'not-a-database.sqlite'), 'this is not a SQLite file, and it is long enough to be read as a header')

    await expect(dumpSqlite(join(dir, 'not-a-database.sqlite'), dump)).rejects.toThrow()
    expect(readdirSync(dir)).toEqual(['not-a-database.sqlite'])
  })
})

/*
 * A dump is a full copy of the database on a disk the app shares. SQLite
 * creates its files for everyone the umask allows, which is how the dumps on a
 * shared production box came to be `-rw-r--r--`.
 */
describe.skipIf(!posix)('who can read a dump', () => {
  function liveDatabase(): string {
    const live = join(dir, 'app.sqlite')
    const database = new Database(live)
    database.exec('CREATE TABLE customers (id INTEGER PRIMARY KEY, email TEXT)')
    database.exec(`INSERT INTO customers (email) VALUES ('a@example.com')`)
    database.close()
    // What SQLite gives a database on an ordinary box.
    chmodSync(live, 0o644)
    return live
  }

  it('writes a SQLite dump only its owner can read, and it is still a database', async () => {
    const dump = join(dir, 'dump.sqlite')
    expect(await dumpSqlite(liveDatabase(), dump)).toEqual({ customers: 1 })

    expect(modeOf(dump)).toBe(0o600)
    const read = new Database(dump, { readonly: true })
    expect(read.query('SELECT email FROM customers').all()).toEqual([{ email: 'a@example.com' }])
    read.close()
    // Nothing of the snapshot is left beside it.
    expect(readdirSync(dir).sort()).toEqual(['app.sqlite', 'dump.sqlite'])
  })

  it('writes an encrypted SQLite dump the same way, and leaves no snapshot beside it', async () => {
    const key = parseBackupKey(generateBackupKey())
    const dumps = join(dir, 'dumps')
    mkdirSync(dumps)
    const dump = join(dumps, 'dump.sqlite.enc')

    expect(await dumpSqlite(liveDatabase(), dump, key)).toEqual({ customers: 1 })

    expect(modeOf(dump)).toBe(0o600)
    expect(readdirSync(dumps)).toEqual(['dump.sqlite.enc'])
  })

  it('restores a scratch copy with the mode it is asked for, and the app\'s database as before', async () => {
    const dump = join(dir, 'dump.sqlite')
    await dumpSqlite(liveDatabase(), dump)

    const scratch = join(dir, 'app.sqlite_restore_test')
    expect(await restoreSqlite(dump, scratch, 1, undefined, BACKUP_FILE_MODE)).toBeNull()
    expect(modeOf(scratch)).toBe(0o600)
    const read = new Database(scratch, { readonly: true })
    expect(read.query('SELECT email FROM customers').all()).toEqual([{ email: 'a@example.com' }])
    read.close()

    // With no mode the restore is the app's own database, which the app's
    // user has to be able to open: its mode is not this module's to narrow.
    const live = join(dir, 'restored.sqlite')
    await restoreSqlite(dump, live, 1)
    expect(existsSync(live)).toBe(true)
  })

  it('creates the backup directory private, and its parents the ordinary way', () => {
    const parent = join(dir, 'shared')
    const backups = join(parent, 'backups')

    ensureBackupDir(backups)

    expect(modeOf(backups)).toBe(BACKUP_DIR_MODE)
    expect(BACKUP_DIR_MODE).toBe(0o700)
    // The site's shared directory is one the app's own user has to enter.
    expect(modeOf(parent) & 0o055).not.toBe(0)
  })

  it('leaves a directory that already exists as it is', () => {
    const backups = join(dir, 'existing')
    mkdirSync(backups)
    chmodSync(backups, 0o755)

    ensureBackupDir(backups)

    expect(modeOf(backups)).toBe(0o755)
  })

  it('closes the dumps already there, and touches nothing it did not write', () => {
    const old = backupFileName({ engine: 'sqlite', database: 'app.sqlite' }, new Date('2026-08-12T09:00:00.000Z'))
    const closed = backupFileName({ engine: 'sqlite', database: 'app.sqlite' }, new Date('2026-08-13T09:00:00.000Z'))
    for (const [name, mode] of [[old, 0o644], [closed, 0o600], ['notes.txt', 0o644]] as const) {
      writeFileSync(join(dir, name), 'x')
      chmodSync(join(dir, name), mode)
    }

    expect(tightenBackups(dir)).toEqual([old])

    expect(modeOf(join(dir, old))).toBe(0o600)
    expect(modeOf(join(dir, closed))).toBe(0o600)
    expect(modeOf(join(dir, 'notes.txt'))).toBe(0o644)
    expect(tightenBackups(join(dir, 'missing'))).toEqual([])
  })
})

describe('naming and retention', () => {
  const target = { engine: 'sqlite' as const, database: 'app.sqlite' }

  it('names dumps so that sorting them by name sorts them by time', () => {
    const older = backupFileName(target, new Date('2026-08-13T09:00:00.000Z'))
    const newer = backupFileName(target, new Date('2026-08-13T10:00:00.000Z'))

    expect([newer, older].sort()).toEqual([older, newer])
  })

  it('recognises its own file names and nothing else', () => {
    expect(isBackupFileName(backupFileName(target, new Date('2026-08-13T09:00:00.000Z')))).toBe(true)
    expect(isBackupFileName('notes.txt')).toBe(false)
    expect(isBackupFileName('app.sqlite')).toBe(false)
    // The file a restore moved aside is not itself a backup to be pruned.
    expect(isBackupFileName('app.sqlite.replaced-1')).toBe(false)
  })

  it('prunes the oldest and keeps exactly the retained count', () => {
    const names = ['1', '2', '3', '4', '5'].map((_, i) =>
      backupFileName(target, new Date(Date.UTC(2026, 7, 13, 9 + i))))

    expect(prunableBackups(names, 2)).toEqual([names[0], names[1], names[2]])
    expect(prunableBackups(names, 5)).toEqual([])
    expect(prunableBackups(names, 99)).toEqual([])
  })

  it('never prunes when retention is nonsense, rather than deleting everything', () => {
    // `--retain notanumber` parses to NaN. Treating that as "keep 0" would make
    // a typo delete every backup the app has.
    const names = [backupFileName(target, new Date('2026-08-13T09:00:00.000Z'))]

    expect(prunableBackups(names, Number.NaN)).toEqual([])
    expect(prunableBackups(names, 0)).toEqual([])
    expect(prunableBackups(names, -1)).toEqual([])
  })

  it('names a server dump as compressed SQL and a SQLite dump as a database', () => {
    const at = new Date('2026-08-13T09:00:00.000Z')
    expect(backupFileName({ engine: 'postgres', database: 'app' }, at)).toBe('2026-08-13T09-00-00-000.postgres.sql.gz')
    expect(backupFileName({ engine: 'mysql', database: 'app' }, at)).toBe('2026-08-13T09-00-00-000.mysql.sql.gz')
    expect(backupFileName(target, at)).toBe('2026-08-13T09-00-00-000.sqlite.sqlite')
    expect(isCompressedBackup('2026-08-13T09-00-00-000.postgres.sql.gz')).toBe(true)
    expect(isCompressedBackup('2026-08-13T09-00-00-000.postgres.sql')).toBe(false)
  })

  it('counts dumps taken before compression toward retention, oldest first', () => {
    const old = '2026-08-13T09-00-00-000.postgres.sql'
    const newer = '2026-08-13T10-00-00-000.postgres.sql.gz'

    expect(isBackupFileName(old)).toBe(true)
    expect(isBackupFileName(newer)).toBe(true)
    // A half-written dump is not a backup, so it neither counts nor gets restored.
    expect(isBackupFileName(`${newer}.partial`)).toBe(false)
    expect(prunableBackups([newer, old], 1)).toEqual([old])
  })

  it('ignores files it did not write when deciding what to delete', () => {
    const mine = backupFileName(target, new Date('2026-08-13T09:00:00.000Z'))

    expect(prunableBackups(['README', 'app.sqlite', mine], 1)).toEqual([])
  })
})

describe('what the operator is told when a dump fails', () => {
  it('leads with the error line, not the last line', () => {
    // Measured against a live Postgres: taking the last line alone reported
    // only the version numbers and dropped "server version mismatch".
    const stderr = [
      'pg_dump: error: aborting because of server version mismatch',
      'pg_dump: detail: server version: 17.10; pg_dump version: 16.14 (Homebrew)',
    ].join('\n')

    const detail = toolFailureDetail(stderr, 'pg_dump')

    expect(detail).toContain('aborting because of server version mismatch')
    expect(detail).toContain('17.10')
    // The caller adds its own `pg_dump: ` prefix.
    expect(detail.startsWith('pg_dump:')).toBe(false)
  })

  it('falls back to the last line when nothing says "error"', () => {
    expect(toolFailureDetail('connection refused', 'psql')).toBe('connection refused')
  })

  it('says nothing rather than something misleading when stderr is empty', () => {
    expect(toolFailureDetail('   \n\n', 'pg_dump')).toBe('')
  })

  it('never lets the password reach a log line', () => {
    expect(withoutPassword('psql: FATAL: password "hunter2" failed', 'hunter2'))
      .toBe('psql: FATAL: password "***" failed')
    expect(withoutPassword('no password here', '')).toBe('no password here')
    expect(withoutPassword('no password here', undefined)).toBe('no password here')
  })
})

describe('the directory a dump lands in', () => {
  it('lists only dumps, so a stray file cannot be restored by accident', () => {
    const target = { engine: 'sqlite' as const, database: 'app.sqlite' }
    const name = backupFileName(target, new Date('2026-08-13T09:00:00.000Z'))

    mkdirSync(join(dir, 'backups'))
    writeFileSync(join(dir, 'backups', name), '')
    writeFileSync(join(dir, 'backups', 'notes.txt'), '')

    const listed = ['notes.txt', name].filter(isBackupFileName)
    expect(listed).toEqual([name])
  })
})

/**
 * Backup destinations (stacksjs/stacks#2313).
 *
 * A dump on the same disk as the database survives a bad migration and not the
 * loss of the box. These pin the parsing of where it goes instead — including
 * the refusal that matters most: a local path, which would let an app believe
 * it had configured a backup while staying one disk failure from nothing.
 */
describe('parseBackupDestination', () => {
  it('parses an s3 destination with a prefix', () => {
    expect(parseBackupDestination('s3://my-bucket/db/daily')).toEqual({
      kind: 's3',
      target: 'my-bucket',
      prefix: 'db/daily',
    })
  })

  it('parses a disk destination, which is what the scaffolded bucket is', () => {
    expect(parseBackupDestination('disk://backups')).toEqual({ kind: 'disk', target: 'backups', prefix: '' })
  })

  it('trims surrounding and trailing slashes from the prefix', () => {
    expect(parseBackupDestination('s3://b/daily/').prefix).toBe('daily')
    expect(parseBackupDestination('  disk://backups/nightly  ').prefix).toBe('nightly')
  })

  it('refuses a local path, which is the belief this exists to correct', () => {
    expect(() => parseBackupDestination('/mnt/backups')).toThrow(/not accepted/)
    expect(() => parseBackupDestination('file:///mnt/backups')).toThrow()
    expect(() => parseBackupDestination('./backups')).toThrow()
  })

  it('refuses a scheme it cannot upload to, rather than guessing', () => {
    expect(() => parseBackupDestination('gs://bucket/prefix')).toThrow()
    expect(() => parseBackupDestination('')).toThrow()
  })
})

/**
 * An S3-compatible server on loopback that remembers which bucket each
 * request named. Path-style, as a custom endpoint is addressed:
 * `/<bucket>/<key>`.
 */
function startBucketServer(): { endpoint: string, objects: Map<string, Uint8Array>, buckets: () => string[], stop: () => void } {
  const objects = new Map<string, Uint8Array>()
  const asked = new Set<string>()
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const [bucket = '', ...rest] = url.pathname.replace(/^\/+/, '').split('/')
      const key = decodeURIComponent(rest.join('/'))
      asked.add(bucket)
      const id = `${bucket}/${key}`

      if (request.method === 'GET' && (url.searchParams.get('list-type') === '2' || !key)) {
        const prefix = `${bucket}/${url.searchParams.get('prefix') ?? ''}`
        const found = [...objects.entries()].filter(([name]) => name.startsWith(prefix)).sort(([a], [b]) => a.localeCompare(b))
        const contents = found.map(([name, body]) => `<Contents><Key>${name.slice(bucket.length + 1)}</Key><LastModified>${new Date(0).toISOString()}</LastModified><ETag>"e"</ETag><Size>${body.byteLength}</Size></Contents>`).join('')
        return new Response(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${bucket}</Name><KeyCount>${found.length}</KeyCount><IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`, { headers: { 'Content-Type': 'application/xml' } })
      }
      if (request.method === 'PUT') {
        objects.set(id, new Uint8Array(await request.arrayBuffer()))
        return new Response(null, { headers: { ETag: '"e"' } })
      }
      const body = objects.get(id)
      if (request.method === 'DELETE') {
        objects.delete(id)
        return new Response(null, { status: 204 })
      }
      if (!body)
        return new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404, headers: { 'Content-Type': 'application/xml' } })
      const headers = { 'Content-Length': String(body.byteLength), 'Content-Type': 'application/octet-stream', 'Last-Modified': new Date(0).toUTCString(), 'ETag': '"e"' }
      return new Response(request.method === 'HEAD' ? null : body, { headers })
    },
  })
  return { endpoint: `http://127.0.0.1:${server.port}`, objects, buckets: () => [...asked].sort(), stop: () => server.stop(true) }
}

// Made up, and shaped like nothing a provider issues.
const FAKE_S3_CREDENTIALS = { accessKeyId: 'fixture-access-key', secretAccessKey: 'fixture-secret-key' }

/*
 * `s3://bucket/prefix` is documented as "an explicit bucket", and every
 * offsite path asked for the app's `s3` disk instead, whose bucket is
 * `filesystems.s3.bucket`. With none configured the upload failed with "Disk
 * [s3] is not configured"; with another one the dump went there while the log
 * named the bucket in the URI.
 */
describe('an s3:// destination names the bucket the dump goes to', () => {
  const destination = parseBackupDestination('s3://named-bucket/daily')

  it('takes the bucket from the destination, and how to reach it from the app\'s s3 disk', () => {
    expect(backupBucketConfig(destination, {
      region: 'eu-central-1',
      endpoint: 'https://objects.example.test',
      credentials: FAKE_S3_CREDENTIALS,
    })).toEqual({
      bucket: 'named-bucket',
      region: 'eu-central-1',
      endpoint: 'https://objects.example.test',
      usePathStyleEndpoint: true,
      credentials: FAKE_S3_CREDENTIALS,
    })
  })

  it('never takes the app\'s own bucket or key prefix, even when the app has both', () => {
    const settings = { bucket: 'configured-bucket', prefix: 'app-files', region: 'us-west-2' }
    const config = backupBucketConfig(destination, settings)
    expect(config.bucket).toBe('named-bucket')
    expect(config).not.toHaveProperty('prefix')
  })

  it('passes no credentials when none are configured, so an instance profile still works', () => {
    for (const s3 of [undefined, {}, { credentials: undefined }, { credentials: { accessKeyId: 'only-half' } }]) {
      const config = backupBucketConfig(destination, s3)
      expect(config).toEqual({ bucket: 'named-bucket', region: 'us-east-1', usePathStyleEndpoint: false })
      expect(config).not.toHaveProperty('credentials')
    }
  })

  it('keeps the addressing style the app chose for its endpoint', () => {
    expect(backupBucketConfig(destination, { endpoint: 'https://s3.example.test', usePathStyleEndpoint: false }).usePathStyleEndpoint).toBe(false)
    expect(backupBucketConfig(destination, { usePathStyleEndpoint: true }).usePathStyleEndpoint).toBe(true)
  })

  it('is not a way to reach a disk', () => {
    expect(() => backupBucketConfig(parseBackupDestination('disk://backups/daily'), {})).toThrow('names a disk, not a bucket')
  })

  it('uploads to, lists, downloads from and prunes that bucket, and no other', async () => {
    const wire = startBucketServer()
    // The app's s3 disk is another bucket, under a prefix of its own.
    const s3 = { bucket: 'configured-bucket', prefix: 'app-files', region: 'us-east-1', endpoint: wire.endpoint, credentials: FAKE_S3_CREDENTIALS }
    try {
      const older = backupFileName({ engine: 'sqlite', database: 'app.sqlite' }, new Date('2026-08-12T09:00:00.000Z'))
      const newer = backupFileName({ engine: 'sqlite', database: 'app.sqlite' }, new Date('2026-08-13T09:00:00.000Z'))
      for (const name of [older, newer])
        writeFileSync(join(dir, name), `the dump called ${name}`)

      // Where it says it went is where it went.
      expect(await uploadOffsite(destination, join(dir, older), older, { s3 })).toBe(`s3://named-bucket/daily/${older}`)
      expect(await uploadOffsite(destination, join(dir, newer), newer, { s3 })).toBe(`s3://named-bucket/daily/${newer}`)
      expect([...wire.objects.keys()].sort()).toEqual([`named-bucket/daily/${older}`, `named-bucket/daily/${newer}`])

      expect((await listOffsiteBackups(destination, { s3 })).map(entry => entry.uri)).toEqual([
        `s3://named-bucket/daily/${older}`,
        `s3://named-bucket/daily/${newer}`,
      ])

      const staged = await downloadOffsiteBackup('s3://named-bucket/daily/latest', { s3, tempDir: dir })
      try {
        expect(staged.name).toBe(newer)
        expect(readFileSync(staged.file, 'utf8')).toBe(`the dump called ${newer}`)
      }
      finally {
        staged.cleanup()
      }

      expect(await pruneOffsiteBackups(destination, 1, { s3 })).toEqual([older])
      expect([...wire.objects.keys()]).toEqual([`named-bucket/daily/${newer}`])

      expect(wire.buckets()).toEqual(['named-bucket'])
    }
    finally {
      wire.stop()
    }
  })
})

describe('backupObjectKey', () => {
  it('joins the prefix to the file name', () => {
    const destination = parseBackupDestination('s3://b/db/daily')

    expect(backupObjectKey(destination, '2026-09-01.sql')).toBe('db/daily/2026-09-01.sql')
  })

  it('uses the bare file name when there is no prefix', () => {
    expect(backupObjectKey(parseBackupDestination('disk://backups'), 'x.sql')).toBe('x.sql')
  })
})

describe('resolveBackupRetain', () => {
  it('keeps seven when nothing says otherwise', () => {
    expect(resolveBackupRetain({}, {})).toBe(DEFAULT_RETAIN)
    expect(DEFAULT_RETAIN).toBe(7)
    // What `env.DB_BACKUP_RETAIN || ''` would produce in a config file.
    expect(resolveBackupRetain({ backups: { retain: '' } }, { DB_BACKUP_RETAIN: '' })).toBe(DEFAULT_RETAIN)
  })

  it('reads config/database.ts, which is what the deploy\'s flagless backup has to go on', () => {
    expect(resolveBackupRetain({ backups: { retain: 2 } }, {})).toBe(2)
  })

  it('lets the env beat config and the flag beat both', () => {
    expect(resolveBackupRetain({ backups: { retain: 2 } }, { DB_BACKUP_RETAIN: '3' })).toBe(3)
    expect(resolveBackupRetain({ backups: { retain: 2 } }, { DB_BACKUP_RETAIN: '3' }, '30')).toBe(30)
  })

  it('throws on a count it cannot use, naming where it came from', () => {
    // Falling back to seven would be the disk filling up again after someone
    // set it lower; keeping none would delete every backup.
    expect(() => resolveBackupRetain({}, { DB_BACKUP_RETAIN: 'three' })).toThrow('DB_BACKUP_RETAIN')
    expect(() => resolveBackupRetain({ backups: { retain: 0 } }, {})).toThrow('backups.retain')
    expect(() => resolveBackupRetain({}, {}, '2.5')).toThrow('--retain')
  })
})

describe('resolveBackupDestination', () => {
  it('is null when nothing is configured, which is the ordinary case', () => {
    expect(resolveBackupDestination({}, {})).toBeNull()
    expect(resolveBackupDestination({ backups: {} }, {})).toBeNull()
    // An empty string is what `env.DB_BACKUP_DESTINATION || ''` produces in the
    // scaffolded config, and must read as "not configured" rather than throw.
    expect(resolveBackupDestination({ backups: { destination: '' } }, {})).toBeNull()
    expect(resolveBackupDestination({ backups: { destination: '   ' } }, {})).toBeNull()
  })

  it('reads config/database.ts', () => {
    expect(resolveBackupDestination({ backups: { destination: 'disk://backups/x' } }, {})).toEqual({
      kind: 'disk',
      target: 'backups',
      prefix: 'x',
    })
  })

  it('lets the env win, so a deploy can set it without editing config', () => {
    const resolved = resolveBackupDestination(
      { backups: { destination: 'disk://backups' } },
      { DB_BACKUP_DESTINATION: 's3://prod-dumps/nightly' },
    )

    expect(resolved).toEqual({ kind: 's3', target: 'prod-dumps', prefix: 'nightly' })
  })

  it('throws on a configured value it cannot understand', () => {
    // Silently ignoring it would leave the dump on one disk while the app
    // believes otherwise, which is the failure mode, not a lenient default.
    expect(() => resolveBackupDestination({ backups: { destination: '/mnt/x' } }, {})).toThrow()
  })
})

describe('an encrypted dump (stacksjs/stacks#3617)', () => {
  const key = parseBackupKey(generateBackupKey())
  const sql = 'INSERT INTO patients (name) VALUES (\'Ada Lovelace\');\n'.repeat(3000)
  const name = backupFileName({ engine: 'postgres', database: 'app' }, new Date('2026-08-13T09:00:00.000Z'), { encrypted: true })

  it('is named as encrypted, and still counts as a compressed dump', () => {
    expect(name).toBe('2026-08-13T09-00-00-000.postgres.sql.gz.enc')
    expect(isBackupFileName(name)).toBe(true)
    expect(isCompressedBackup(name)).toBe(true)
    expect(isBackupFileName('2026-08-13T09-00-00-000.sqlite.sqlite.enc')).toBe(true)
    expect(prunableBackups(['2026-08-12T09-00-00-000.postgres.sql.gz', name], 1)).toEqual(['2026-08-12T09-00-00-000.postgres.sql.gz'])
  })

  it('is ciphertext on disk, and restores byte for byte with the key', async () => {
    const destination = join(dir, name)
    const source = join(dir, 'source.sql')
    writeFileSync(source, sql)
    await writeDump(tool(`cat '${source}'`), destination, undefined, { encrypt: key })

    const written = Buffer.from(await Bun.file(destination).bytes())
    expect(written.subarray(0, 8).toString('latin1')).toBe('STKBKUP1')
    expect(written.includes(Buffer.from('Ada Lovelace'))).toBe(false)
    expect(existsSync(`${destination}.partial`)).toBe(false)

    const restored = join(dir, 'restored.sql')
    await readDump(tool(`cat > '${restored}'`), destination, undefined, { key })
    expect(await Bun.file(restored).text()).toBe(sql)
  })

  it('takes a dump far larger than any frame and puts every byte back', async () => {
    const row = 'INSERT INTO events VALUES (424242, \'c0ffee\');'.padEnd(127, ' ')
    const produce = `yes "${row}" | head -n ${16 * 8192}`
    const destination = join(dir, name)
    const sum = join(dir, 'restored.cksum')
    await writeDump(tool(produce), destination, undefined, { encrypt: key })
    await readDump(tool(`cksum > '${sum}'`), destination, undefined, { key })
    expect(await Bun.file(sum).text()).toBe(new TextDecoder().decode(Bun.spawnSync(['sh', '-c', `${produce} | cksum`]).stdout))
  }, 60_000)

  it('writes an empty dump as a complete encrypted file', async () => {
    const destination = join(dir, name)
    await writeDump(tool('true'), destination, undefined, { encrypt: key })
    const restored = join(dir, 'restored.sql')
    await readDump(tool(`cat > '${restored}'`), destination, undefined, { key })
    expect(await Bun.file(restored).text()).toBe('')
  })

  it('is never written through the kernel pipe, which cannot encrypt', async () => {
    await expect(writeDump(tool('true'), join(dir, name), undefined, { encrypt: key, via: 'pipe' })).rejects.toThrow('written in-process')
  })

  it('refuses to restore without its key, with another key, or once changed, before the tool starts', async () => {
    const destination = join(dir, name)
    // Made by the shell: one 200 KB argument is past Linux's 128 KB limit on a
    // single argv string, and the spawn failed with E2BIG there.
    await writeDump(tool(`head -c 200000 /dev/zero | tr '\\0' x`), destination, undefined, { encrypt: key })
    const started = join(dir, 'tool-started')
    const restore = tool(`touch '${started}'; cat > /dev/null`)

    await expect(readDump(restore, destination)).rejects.toThrow('is encrypted. Set DB_BACKUP_KEY')
    await expect(readDump(restore, destination, undefined, { key: parseBackupKey(generateBackupKey()) })).rejects.toThrow('another backup key')
    const bytes = Buffer.from(await Bun.file(destination).bytes())
    bytes[bytes.length - 40] = bytes[bytes.length - 40]! ^ 1
    writeFileSync(destination, bytes)
    await expect(readDump(restore, destination, undefined, { key })).rejects.toThrow('does not authenticate')
    expect(existsSync(started)).toBe(false)
  })

  it('keeps no plaintext SQLite snapshot, and restores the rows with the key', async () => {
    const live = join(dir, 'app.sqlite')
    const db = new Database(live)
    db.exec('CREATE TABLE patients (id INTEGER PRIMARY KEY, name TEXT)')
    db.exec(`INSERT INTO patients (name) VALUES ('Ada Lovelace'), ('Grace Hopper')`)
    db.close()

    const dumps = join(dir, 'dumps')
    mkdirSync(dumps)
    const destination = join(dumps, backupFileName({ engine: 'sqlite', database: live }, new Date('2026-08-13T09:00:00.000Z'), { encrypted: true }))
    expect(await dumpSqlite(live, destination, key)).toEqual({ patients: 2 })
    expect(Bun.spawnSync(['ls', dumps]).stdout.toString().trim()).toBe('2026-08-13T09-00-00-000.sqlite.sqlite.enc')
    const stored = Buffer.from(await Bun.file(destination).bytes())
    expect(stored.includes(Buffer.from('Grace Hopper'))).toBe(false)
    await expect(dumpSqlite(live, destination, key)).rejects.toThrow('already exists')

    // Without the key, or with another, the live database stays as it is.
    await expect(restoreSqlite(destination, live, 1)).rejects.toThrow('is encrypted')
    await expect(restoreSqlite(destination, live, 2, parseBackupKey(generateBackupKey()))).rejects.toThrow('another backup key')
    expect(Bun.spawnSync(['ls', dir]).stdout.toString().split('\n').filter(entry => entry.startsWith('app.sqlite'))).toEqual(['app.sqlite'])

    const target = join(dir, 'restored.sqlite')
    expect(await restoreSqlite(destination, target, 3, key)).toBeNull()
    const restored = new Database(target, { readonly: true })
    expect(restored.query('SELECT name FROM patients ORDER BY id').all()).toEqual([{ name: 'Ada Lovelace' }, { name: 'Grace Hopper' }])
    restored.close()
  })
})

describe('what a backup requires (stacksjs/stacks#3617)', () => {
  it('reads the directory from --out, then DB_BACKUP_DIR, then backups.dir', () => {
    const cfg = { backups: { dir: 'from-config' } }
    expect(resolveBackupDir(cfg, { DB_BACKUP_DIR: 'from-env' }, 'from-flag')).toBe('from-flag')
    expect(resolveBackupDir(cfg, { DB_BACKUP_DIR: 'from-env' })).toBe('from-env')
    expect(resolveBackupDir(cfg, { DB_BACKUP_DIR: ' ' }, '')).toBe('from-config')
    expect(resolveBackupDir({}, {})).toBe(DEFAULT_BACKUP_DIR)
  })

  it('turns every requirement on under a profile, and keeps what the app set', async () => {
    const all = { encrypt: true, requireDestination: true, schedule: true, restoreTest: true }
    const none = { encrypt: false, requireDestination: false, schedule: false, restoreTest: false }
    expect(await resolveBackupPolicy({}, 'soc2')).toEqual(all)
    expect(await resolveBackupPolicy({}, 'hipaa')).toEqual(all)
    expect(await resolveBackupPolicy({}, false)).toEqual(none)
    expect(await resolveBackupPolicy({ backups: { schedule: false, encrypt: 'yes' } }, 'hipaa')).toEqual({ ...all, schedule: false })
    expect(await resolveBackupPolicy({ backups: { encrypt: true } }, false)).toEqual({ ...none, encrypt: true })
  })

  it('stops a backup without a key, or without an offsite copy in production', () => {
    const policy = { encrypt: true, requireDestination: true }
    expect(backupPolicyProblems(policy, { hasKey: true, hasDestination: true, production: true })).toEqual([])
    expect(backupPolicyProblems(policy, { hasKey: true, hasDestination: false, production: false })).toEqual([])
    const problems = backupPolicyProblems(policy, { hasKey: false, hasDestination: false, production: true })
    expect(problems).toHaveLength(2)
    expect(problems[0]).toContain('buddy db:backup-key')
    expect(problems[1]).toContain('DB_BACKUP_DESTINATION')
    expect(backupPolicyProblems({ encrypt: false, requireDestination: false }, { hasKey: false, hasDestination: false, production: true })).toEqual([])
  })
})

describe('buddy db:backup and db:restore with a backup key (stacksjs/stacks#3617)', () => {
  const root = resolve(import.meta.dir, '../../../../..')
  const CLI = join(root, 'storage/framework/core/buddy/src/cli.ts')
  const project = mkdtempSync(join(tmpdir(), 'buddy-db-backup-'))
  const database = join(project, 'database/stacks.sqlite')
  const dumps = join(project, 'shared-backups')
  const key = generateBackupKey()
  const base = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', TMPDIR: process.env.TMPDIR ?? tmpdir(),
    APP_KEY: `base64:${'k'.repeat(44)}`, APP_ENV: 'test', DB_CONNECTION: 'sqlite', DB_DATABASE_PATH: database }

  function run(args: string[], env: Record<string, string> = {}): { code: number, out: string, stdout: string } {
    const child = Bun.spawnSync([process.execPath, '--no-env-file', CLI, ...args], { cwd: project, env: { ...base, ...env }, stdout: 'pipe', stderr: 'pipe' })
    const stdout = child.stdout.toString()
    return { code: child.exitCode ?? -1, out: `${stdout}${child.stderr.toString()}`, stdout }
  }
  function names(): string[] {
    return existsSync(dumps) ? readdirSync(dumps).filter(isBackupFileName).sort() : []
  }
  function manifests(): string[] {
    return existsSync(dumps) ? readdirSync(dumps).filter(entry => entry.endsWith('.json')).sort() : []
  }
  function patients(): unknown[] {
    const db = new Database(database, { readonly: true })
    try {
      return db.query('SELECT name FROM patients ORDER BY id').all()
    }
    finally {
      db.close()
    }
  }

  mkdirSync(join(project, 'storage/framework/core'), { recursive: true })
  mkdirSync(join(project, 'config'), { recursive: true })
  mkdirSync(join(project, 'database'), { recursive: true })
  symlinkSync(join(root, 'node_modules'), join(project, 'node_modules'), 'dir')
  symlinkSync(join(root, 'storage/framework/core/buddy'), join(project, 'storage/framework/core/buddy'), 'dir')
  writeFileSync(join(project, 'package.json'), '{"name":"db-backup-fixture","private":true}')
  // No preload key at all: Bun 1.3 rejects an empty `preload = []`, and this
  // file also runs under the oldest supported Bun (database-backup-min-bun).
  writeFileSync(join(project, 'bunfig.toml'), '# No application preloads in this isolated process.\n')
  writeFileSync(join(project, 'config/database.ts'), `export default { default: 'sqlite', connections: { sqlite: { database: ${JSON.stringify(database)} } } }\n`)
  const seed = new Database(database)
  seed.exec('CREATE TABLE patients (id INTEGER PRIMARY KEY, name TEXT)')
  seed.exec(`INSERT INTO patients (name) VALUES ('Ada Lovelace'), ('Grace Hopper')`)
  seed.close()

  afterAll(() => rmSync(project, { recursive: true, force: true }))

  it('registers db:verify-backup for completion, lazy loading and project selection', () => {
    const args = ['db:verify-backup', '--project', 'shop']
    const commands = getCommandNames()
    expect(commands).toContain('db:verify-backup')
    expect(getCommandsToLoad(args)).toEqual(['db:verify-backup'])
    expect(findProjectSelector(args, new Set(commands))?.value).toBe('shop')
  })

  it('verifies in the same directory as db:backup across defaults, config, env and flags', () => {
    const configPath = join(project, 'config/database.ts')
    const original = readFileSync(configPath, 'utf8')
    function verify(directory: string, env: Record<string, string> = {}, flag?: string) {
      const taken = run(['db:backup', ...(flag ? ['--out', directory] : [])], env)
      expect(taken.code, taken.out).toBe(0)
      const verified = run(['db:verify-backup', '--json', ...(flag ? [flag, directory] : [])], env)
      expect(verified.code, verified.out).toBe(0)
      const path = realpathSync(join(project, directory))
      const dump = readdirSync(path).find(isBackupFileName)!
      expect(JSON.parse(verified.stdout)).toMatchObject({ ok: true, backupFile: join(path, dump) })
    }
    try {
      verify('storage/backups/database')
      writeFileSync(configPath, original.replace('export default {', "export default { backups: { dir: 'configured' },"))
      verify('configured')
      const env = { DB_BACKUP_DIR: 'environment' }
      verify('environment', env)
      verify('explicit-out', env, '--out')
      verify('explicit-dir', env, '--dir')
    }
    finally {
      writeFileSync(configPath, original)
    }
  }, 60_000)

  it('returns a JSON failure for a file passed as --dir or an unreadable manifest', () => {
    const taken = run(['db:backup', '--out', dir])
    expect(taken.code, taken.out).toBe(0)
    const dump = join(dir, readdirSync(dir).find(isBackupFileName)!)
    rmSync(`${dump}.json`)
    mkdirSync(`${dump}.json`)
    for (const path of [dump, dir]) {
      const result = run(['db:verify-backup', '--dir', path, '--json'])
      expect(result.code).toBe(1)
      expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, error: expect.any(String) })
    }
  }, 60_000)

  it('prints a key alone on standard output, ready for env:set --stdin', () => {
    const printed = run(['db:backup-key'])
    expect(printed.code, printed.out).toBe(0)
    expect(printed.stdout).toMatch(/^base64:[A-Za-z0-9+/]{43}=\n$/)
    expect(parseBackupKey(printed.stdout).id).toMatch(/^[0-9a-f]{16}$/)
    expect(printed.out).toContain('cannot be restored without the key')
  }, 60_000)

  it('writes ciphertext to DB_BACKUP_DIR, and restores it only with the key', () => {
    const taken = run(['db:backup'], { DB_BACKUP_KEY: key, DB_BACKUP_DIR: dumps })
    expect(taken.code, taken.out).toBe(0)
    expect(taken.out).toContain(`encrypted with backup key ${parseBackupKey(key).id}`)
    expect(names()).toHaveLength(1)
    expect(names()[0]).toMatch(/\.sqlite\.sqlite\.enc$/)
    expect(readFileSync(join(dumps, names()[0]!)).includes(Buffer.from('Grace Hopper'))).toBe(false)
    // Beside it, what it holds, readable without the key.
    expect(manifests()).toEqual([`${names()[0]}.json`])
    expect(JSON.parse(readFileSync(join(dumps, manifests()[0]!), 'utf8'))).toMatchObject({
      file: names()[0], engine: 'sqlite', database: 'stacks.sqlite', encrypted: true, keyId: parseBackupKey(key).id, tables: { patients: 2 },
    })

    const db = new Database(database)
    db.exec('DELETE FROM patients')
    db.close()

    const keyless = run(['db:restore', '--force'], { DB_BACKUP_DIR: dumps })
    expect(keyless.code).toBe(1)
    expect(keyless.out).toContain('is encrypted. Set DB_BACKUP_KEY')
    expect(patients()).toEqual([])

    const restored = run(['db:restore', '--force'], { DB_BACKUP_KEY: key, DB_BACKUP_DIR: dumps })
    expect(restored.code, restored.out).toBe(0)
    expect(patients()).toEqual([{ name: 'Ada Lovelace' }, { name: 'Grace Hopper' }])
  }, 120_000)

  it('copies a dump to the bucket --destination names, whatever bucket the app\'s s3 disk has', async () => {
    const wire = startBucketServer()
    // The app's own s3 disk: another bucket, with a prefix, reached the same way.
    writeFileSync(join(project, 'config/filesystems.ts'), `export default { driver: 'local', s3: { bucket: 'configured-bucket', prefix: 'app-files', region: 'us-east-1', endpoint: ${JSON.stringify(wire.endpoint)}, credentials: ${JSON.stringify(FAKE_S3_CREDENTIALS)} } }\n`)
    // Not spawnSync: the bucket server answers from this process.
    const runAsync = async (args: string[]): Promise<{ code: number, out: string }> => {
      const child = Bun.spawn([process.execPath, '--no-env-file', CLI, ...args], { cwd: project, env: { ...base, DB_BACKUP_DIR: join(project, 'offsite-source') }, stdout: 'pipe', stderr: 'pipe' })
      try {
        const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
        return { code, out: `${stdout}${stderr}` }
      }
      finally {
        child.kill('SIGKILL')
      }
    }
    try {
      const taken = await runAsync(['db:backup', '--destination', 's3://named-bucket/nightly'])
      expect(taken.code, taken.out).toBe(0)
      const stored = [...wire.objects.keys()].sort()
      expect(stored).toHaveLength(2)
      expect(stored[0]).toMatch(/^named-bucket\/nightly\/[\dT-]+\.sqlite\.sqlite$/)
      expect(stored[1]).toBe(`${stored[0]}.json`)
      // What the log names is where the dump is.
      expect(taken.out).toContain(`Copied to s3://${stored[0]}, with its manifest`)

      const listed = await runAsync(['db:backups', '--destination', 's3://named-bucket/nightly'])
      expect(listed.code, listed.out).toBe(0)
      expect(listed.out).toContain('1 dump(s) at s3://named-bucket/nightly')
      expect(listed.out).toContain(stored[0]!.split('/').pop()!)

      expect(wire.buckets()).toEqual(['named-bucket'])
    }
    finally {
      wire.stop()
      rmSync(join(project, 'config/filesystems.ts'), { force: true })
    }
  }, 120_000)

  it.skipIf(!posix)('writes a dump, its manifest and the directory it creates for their owner only', () => {
    const fresh = join(project, 'shared/private-backups')
    const listed = (): string[] => readdirSync(fresh).filter(isBackupFileName).sort()

    const first = run(['db:backup'], { DB_BACKUP_DIR: fresh })
    expect(first.code, first.out).toBe(0)
    expect(listed()).toHaveLength(1)
    const dump = join(fresh, listed()[0]!)
    // No key, so this is the plain copy of the database every tenant could read.
    expect(readFileSync(dump).includes(Buffer.from('Grace Hopper'))).toBe(true)
    expect(modeOf(dump)).toBe(0o600)
    expect(modeOf(`${dump}.json`)).toBe(0o600)
    expect(modeOf(fresh)).toBe(0o700)
    expect(first.out).not.toContain('older dump(s) readable')

    // A dump from before this: the next backup closes it instead of leaving
    // it open until retention gets to it.
    chmodSync(dump, 0o644)
    const second = run(['db:backup'], { DB_BACKUP_DIR: fresh })
    expect(second.code, second.out).toBe(0)
    expect(second.out).toContain('Made 1 older dump(s) readable by their owner only.')
    expect(listed()).toHaveLength(2)
    for (const name of listed())
      expect(modeOf(join(fresh, name))).toBe(0o600)
  }, 120_000)

  it('restore-tests the newest dump, writes a receipt, and fails when the counts differ', () => {
    const tested = run(['db:restore-test'], { DB_BACKUP_KEY: key, DB_BACKUP_DIR: dumps })
    expect(tested.code, tested.out).toBe(0)
    expect(tested.stdout).toContain(`Restore test passed: ${names().at(-1)}`)
    const receipts = readdirSync(join(dumps, 'receipts'))
    expect(receipts).toHaveLength(1)
    expect(JSON.parse(readFileSync(join(dumps, 'receipts', receipts[0]!), 'utf8'))).toMatchObject({ passed: true, tables: { patients: { backup: 2, restored: 2 } } })
    expect(existsSync(join(dumps, 'stacks.sqlite_restore_test'))).toBe(false)

    // A manifest that recorded another count is a failed test, with a receipt that says so.
    const manifest = join(dumps, `${names().at(-1)}.json`)
    const original = readFileSync(manifest, 'utf8')
    writeFileSync(manifest, original.replace('"patients": 2', '"patients": 5'))
    try {
      const failed = run(['db:restore-test', '--json'], { DB_BACKUP_KEY: key, DB_BACKUP_DIR: dumps })
      expect(failed.code).toBe(1)
      expect(JSON.parse(failed.stdout)).toMatchObject({ passed: false, problems: ['patients: 5 rows in the backup, 2 after the restore.'] })
      expect(readdirSync(join(dumps, 'receipts'))).toHaveLength(2)
    }
    finally {
      writeFileSync(manifest, original)
    }

    const keyless = run(['db:restore-test'], { DB_BACKUP_DIR: dumps })
    expect(keyless.code).toBe(1)
    expect(keyless.out).toContain('is encrypted. Set DB_BACKUP_KEY')
  }, 120_000)

  it('under a profile, refuses to write a dump without a key, or without an offsite copy in production', () => {
    writeFileSync(join(project, 'config/compliance.ts'), `export default { profile: 'soc2' }\n`)
    try {
      const before = names()
      const keyless = run(['db:backup'], { DB_BACKUP_DIR: dumps })
      expect(keyless.code).toBe(1)
      expect(keyless.out).toContain('Backups must be encrypted')
      const offsite = run(['db:backup'], { DB_BACKUP_DIR: dumps, DB_BACKUP_KEY: key, APP_ENV: 'production' })
      expect(offsite.code).toBe(1)
      expect(offsite.out).toContain('Production backups must be copied offsite')
      expect(names()).toEqual(before)

      const allowed = run(['db:backup'], { DB_BACKUP_DIR: dumps, DB_BACKUP_KEY: key })
      expect(allowed.code, allowed.out).toBe(0)
      expect(names()).toHaveLength(before.length + 1)

      // Pruning takes a dump's manifest with it.
      const pruned = run(['db:backup', '--retain', '1'], { DB_BACKUP_DIR: dumps, DB_BACKUP_KEY: key })
      expect(pruned.code, pruned.out).toBe(0)
      expect(names()).toHaveLength(1)
      expect(manifests()).toEqual([`${names()[0]}.json`])
    }
    finally {
      rmSync(join(project, 'config/compliance.ts'), { force: true })
    }
  }, 120_000)
})

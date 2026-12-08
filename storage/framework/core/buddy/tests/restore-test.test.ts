/**
 * The restore test (stacksjs/stacks#3617): a dump is restored into a scratch
 * database, counted, and compared with what its manifest recorded, and the
 * receipt says what happened. SQLite runs everywhere; Postgres and MySQL run
 * against a real server when STACKS_TEST_POSTGRES_URL / STACKS_TEST_MYSQL_URL
 * name a disposable one.
 */
import type { BackupTarget } from '../src/database-backup'
import { Database } from 'bun:sqlite'
import { afterAll, describe, expect, it } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { generateBackupKey, parseBackupKey } from '../src/backup-encryption'
import { buildBackupManifest, isPostgresTableName, writeBackupManifest } from '../src/backup-manifest'
import { backupFileName, dumpCommand, dumpSqlite, writeDump } from '../src/database-backup'
import { countRowsSql, formatReceipt, newestTestableDump, receiptFileName, runRestoreTest, scratchDatabaseName, sqlCommand, writeReceipt } from '../src/restore-test'

const directory = mkdtempSync(join(tmpdir(), 'stacks-restore-test-'))
afterAll(() => rmSync(directory, { recursive: true, force: true }))

const key = parseBackupKey(generateBackupKey())
const clock = (iso: string) => () => new Date(iso)

describe('the pieces of a restore test', () => {
  it('only ever counts names pg_dump could have written', () => {
    expect(isPostgresTableName('public.users')).toBe(true)
    expect(isPostgresTableName('public."Order Items"')).toBe(true)
    expect(isPostgresTableName('"we""ird"."x;y"')).toBe(true)
    for (const bad of ['public.users; DROP TABLE x', 'users--', '"unterminated', 'a.', ''])
      expect(isPostgresTableName(bad)).toBe(false)
    expect(countRowsSql('postgres', ['public.a', 'public."B"'])).toBe('SELECT 0, COUNT(*) FROM public.a UNION ALL SELECT 1, COUNT(*) FROM public."B"')
    expect(() => countRowsSql('postgres', ['public.a; DROP TABLE b'])).toThrow('could not have written')
    expect(countRowsSql('mysql', ['a`b'])).toBe('SELECT 0, COUNT(*) FROM `a``b`')
  })

  it('never makes the live database the scratch one', () => {
    const server: BackupTarget = { engine: 'postgres', database: 'app' }
    expect(scratchDatabaseName(server)).toBe('app_restore_test')
    expect(scratchDatabaseName(server, ' drills ')).toBe('drills')
    expect(() => scratchDatabaseName(server, 'app')).toThrow('cannot be the live one')
    const sqlite: BackupTarget = { engine: 'sqlite', database: '/srv/app/database/stacks.sqlite' }
    expect(scratchDatabaseName(sqlite)).toBe('stacks.sqlite_restore_test')
    expect(() => scratchDatabaseName(sqlite, 'stacks.sqlite')).toThrow('cannot be the live one')
    expect(() => scratchDatabaseName(sqlite, '../elsewhere.sqlite')).toThrow('or a path')
  })

  it('keeps the password out of argv', () => {
    const command = sqlCommand({ engine: 'mysql', database: 'app', host: 'db', port: 3306, username: 'u', password: 'secret' }, 'SELECT 1', null)
    expect(command.args.join(' ')).not.toContain('secret')
    expect(command.env).toEqual({ MYSQL_PWD: 'secret' })
    expect(command.args.some(arg => arg.startsWith('--database'))).toBe(false)
  })

  it('asks the server for TLS when the app connection does (stacksjs/stacks#3616)', () => {
    const mysql = sqlCommand({ engine: 'mysql', database: 'app', host: 'db', port: 3306, username: 'u', password: 'secret', ssl: true }, 'SELECT 1', null)
    expect(mysql.args).toContain('--ssl-mode=REQUIRED')
    const postgres = sqlCommand({ engine: 'postgres', database: 'app', host: 'db', port: 5432, username: 'u', password: 'secret', ssl: true }, 'SELECT 1')
    expect(postgres.env).toEqual({ PGPASSWORD: 'secret', PGSSLMODE: 'require' })
    // Without it, as before.
    expect(sqlCommand({ engine: 'postgres', database: 'app', host: 'db', port: 5432, username: 'u', password: 'secret' }, 'SELECT 1').env).toEqual({ PGPASSWORD: 'secret' })
  })

  it('names a receipt for when the test ran', () => {
    expect(receiptFileName({ testedAt: '2030-02-01T03:30:00.000Z' })).toBe('2030-02-01T03-30-00-000.json')
  })
})

describe('restoring a SQLite dump', () => {
  const dumps = join(directory, 'sqlite-dumps')
  mkdirSync(dumps)
  const live = join(directory, 'live.sqlite')
  const target: BackupTarget = { engine: 'sqlite', database: live }
  const seed = new Database(live)
  seed.exec('CREATE TABLE patients (id INTEGER PRIMARY KEY, name TEXT); CREATE TABLE visits (id INTEGER PRIMARY KEY)')
  seed.exec(`INSERT INTO patients (name) VALUES ('Ada'), ('Grace'), ('Katherine')`)
  seed.close()

  async function backup(at: string): Promise<string> {
    const dump = join(dumps, backupFileName(target, new Date(at), { encrypted: true }))
    const tables = await dumpSqlite(live, dump, key)
    await writeBackupManifest(dump, await buildBackupManifest({ dump, target, createdAt: new Date(at), key, tables }))
    return dump
  }

  it('passes, picks the newest dump with a manifest, and leaves no scratch file', async () => {
    await backup('2030-01-01T02:30:00.000Z')
    const newest = await backup('2030-01-02T02:30:00.000Z')
    // A newer dump with no manifest, as one taken before manifests existed.
    writeFileSync(join(dumps, backupFileName(target, new Date('2030-01-03T02:30:00.000Z'))), 'no manifest')
    const found = (await newestTestableDump(dumps, readdirSync(dumps)))!
    expect(found.file).toBe(newest)

    const receipt = await runRestoreTest({ target, file: found.file, manifest: found.manifest, key, scratch: scratchDatabaseName(target), now: clock('2030-02-01T03:30:00.000Z') })
    expect(receipt).toMatchObject({
      version: 1, passed: true, checksum: true, encrypted: true, keyId: key.id, problems: [],
      file: '2030-01-02T02-30-00-000.sqlite.sqlite.enc', createdAt: '2030-01-02T02:30:00.000Z', database: 'live.sqlite',
      tables: { patients: { backup: 3, restored: 3 }, visits: { backup: 0, restored: 0 } },
    })
    expect(formatReceipt(receipt)).toStartWith('Restore test passed: 2030-01-02T02-30-00-000.sqlite.sqlite.enc restored into live.sqlite_restore_test, 2 tables and 3 rows')
    expect(readdirSync(dumps).filter(entry => entry.includes('restore_test'))).toEqual([])

    const written = await writeReceipt(dumps, receipt)
    expect(written).toBe(join(dumps, 'receipts', '2030-02-01T03-30-00-000.json'))
    expect(JSON.parse(readFileSync(written, 'utf8'))).toEqual(receipt)
  })

  it('fails on counts that differ from the manifest, and on a dump that changed', async () => {
    const dump = await backup('2030-01-04T02:30:00.000Z')
    const manifest = (await newestTestableDump(dumps, [dump.split('/').pop()!]))!.manifest

    const counted = await runRestoreTest({ target, file: dump, manifest: { ...manifest, tables: { ...manifest.tables, patients: 4, gone: 1 } }, key, scratch: 'scratch.sqlite' })
    expect(counted.passed).toBe(false)
    expect(counted.problems).toEqual([
      'gone: 1 rows in the backup, and no such table after the restore.',
      'patients: 4 rows in the backup, 3 after the restore.',
    ])
    expect(counted.tables.gone).toEqual({ backup: 1, restored: null })
    expect(formatReceipt(counted)).toContain('Restore test FAILED')

    const bytes = readFileSync(dump)
    bytes[bytes.length - 30] = bytes[bytes.length - 30]! ^ 1
    writeFileSync(dump, bytes)
    const changed = await runRestoreTest({ target, file: dump, manifest, key, scratch: 'scratch.sqlite' })
    expect(changed).toMatchObject({ passed: false, checksum: false })
    expect(changed.problems[0]).toContain('does not match the checksum in its manifest')

    // With the manifest's checksum matching the change, the frame itself fails.
    const forged = await runRestoreTest({ target, file: dump, manifest: { ...manifest, sha256: new Bun.CryptoHasher('sha256').update(bytes).digest('hex') }, key, scratch: 'scratch.sqlite' })
    expect(forged.passed).toBe(false)
    expect(forged.problems[0]).toContain('does not authenticate')
    expect(existsSync(join(dumps, 'scratch.sqlite'))).toBe(false)
  })

  it('cannot run without the key an encrypted dump needs', async () => {
    const dump = await backup('2030-01-05T02:30:00.000Z')
    const manifest = (await newestTestableDump(dumps, [dump.split('/').pop()!]))!.manifest
    await expect(runRestoreTest({ target, file: dump, manifest, key: null, scratch: 'scratch.sqlite' })).rejects.toThrow('is encrypted. Set DB_BACKUP_KEY')
  })
})

describe('restoring a server dump into a scratch database', () => {
  for (const dialect of ['postgres', 'mysql'] as const) {
    const url = dialect === 'postgres' ? process.env.STACKS_TEST_POSTGRES_URL : process.env.STACKS_TEST_MYSQL_URL
    it.skipIf(!url)(`${dialect}: passes, fails on a difference, and drops the scratch database`, async () => {
      const { SQL } = await import('bun')
      const parsed = new URL(url!)
      const name = `stacks_restore_${randomBytes(4).toString('hex')}`
      const admin = new SQL(url!)
      await admin.unsafe(`CREATE DATABASE ${name}`)
      const scoped = new URL(url!)
      scoped.pathname = `/${name}`
      // Named on its own too: Bun lets PGDATABASE / MYSQL_DATABASE (which CI's
      // services export) override the database in the URL.
      const db = new SQL({ url: scoped.toString(), database: name })
      const target: BackupTarget = {
        engine: dialect,
        database: name,
        host: parsed.hostname,
        port: Number(parsed.port),
        username: decodeURIComponent(parsed.username),
        password: decodeURIComponent(parsed.password),
      }
      const scratch = scratchDatabaseName(target)
      const exists = async (database: string) => (dialect === 'postgres'
        ? await admin.unsafe(`SELECT 1 FROM pg_database WHERE datname = '${database}'`)
        : await admin.unsafe(`SELECT 1 FROM information_schema.schemata WHERE schema_name = '${database}'`)).length > 0
      try {
        await db.unsafe('CREATE TABLE patients (id INT PRIMARY KEY, name TEXT)')
        await db.unsafe('CREATE TABLE empty_one (id INT PRIMARY KEY)')
        await db.unsafe(`INSERT INTO patients VALUES (1, 'O''Brien'), (2, 'line
break'), (3, 'a),(b')`)
        await db.close()

        const dump = join(directory, backupFileName(target, new Date('2030-01-01T02:30:00.000Z'), { encrypted: true }))
        await writeDump(dumpCommand(target)!, dump, target.password, { encrypt: key })
        const manifest = await buildBackupManifest({ dump, target, createdAt: new Date('2030-01-01T02:30:00.000Z'), key })

        const passed = await runRestoreTest({ target, file: dump, manifest, key, scratch })
        expect(passed.problems).toEqual([])
        expect(passed.passed).toBe(true)
        const prefix = dialect === 'postgres' ? 'public.' : ''
        expect(passed.tables).toEqual({ [`${prefix}empty_one`]: { backup: 0, restored: 0 }, [`${prefix}patients`]: { backup: 3, restored: 3 } })
        expect(await exists(scratch)).toBe(false)

        const failed = await runRestoreTest({ target, file: dump, manifest: { ...manifest, tables: { ...manifest.tables, [`${prefix}patients`]: 2 } }, key, scratch })
        expect(failed.problems).toEqual([`${prefix}patients: 2 rows in the backup, 3 after the restore.`])
        expect(await exists(scratch)).toBe(false)
        // The live database was never the one restored into.
        expect(await exists(name)).toBe(true)
      }
      finally {
        await admin.unsafe(`DROP DATABASE IF EXISTS ${name}`)
        await admin.unsafe(`DROP DATABASE IF EXISTS ${scratch}`)
        await admin.close()
      }
    }, 180_000)
  }
})

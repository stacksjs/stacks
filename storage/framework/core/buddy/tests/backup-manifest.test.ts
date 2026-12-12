/**
 * The manifest written beside every dump (stacksjs/stacks#3617): the rows of
 * each table as the dump holds them, counted from a real pg_dump and a real
 * mysqldump when STACKS_TEST_POSTGRES_URL / STACKS_TEST_MYSQL_URL name a
 * disposable server, and from SQL written the way those tools write it, split
 * at every size a stream can hand it over in.
 */
import type { BackupTarget } from '../src/database-backup'
import { Database } from 'bun:sqlite'
import { afterAll, describe, expect, it } from 'bun:test'
import { Buffer } from 'node:buffer'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { generateBackupKey, parseBackupKey } from '../src/backup-encryption'
import {
  buildBackupManifest,
  compareRowCounts,
  countDumpRows,
  countSqliteRows,
  DumpRowCounter,
  isEmptyDump,
  manifestPath,
  readBackupManifest,
  writeBackupManifest,
} from '../src/backup-manifest'
import { backupFileName, dumpCommand, writeDump } from '../src/database-backup'

const directory = mkdtempSync(join(tmpdir(), 'stacks-backup-manifest-'))
afterAll(() => rmSync(directory, { recursive: true, force: true }))

const key = parseBackupKey(generateBackupKey())

function countInPieces(engine: 'postgres' | 'mysql', text: string, size: number): Record<string, number> {
  const bytes = Buffer.from(text)
  const counter = new DumpRowCounter(engine)
  for (let offset = 0; offset < bytes.length; offset += size)
    counter.push(bytes.subarray(offset, offset + size))
  return counter.end()
}

describe('counting the rows a dump holds', () => {
  it('counts the lines of each Postgres COPY block, however the stream splits them', () => {
    const dump = [
      '--',
      '-- PostgreSQL database dump',
      '--',
      'SET statement_timeout = 0;',
      'COPY public.users (id, name, bio) FROM stdin;',
      '1\tAda\tline one\\nline two',
      '2\tGrace\ta value of \\\\. and a tab\\t',
      '\\.',
      '',
      'COPY public."Order Items" (id) FROM stdin;',
      '\\.',
      '',
      'COPY audit.events (id, "from") FROM stdin;',
      '1\t\\N',
      '2\tCOPY x FROM stdin;',
      '3\t\\\\.',
      '\\.',
      '-- COPY public.ignored (id) FROM stdin; is a comment',
      '',
    ].join('\n')
    const expected = { 'public.users': 2, 'public."Order Items"': 0, 'audit.events': 3 }
    for (const size of [1, 2, 3, 5, 8, 13, 64, dump.length])
      expect(countInPieces('postgres', dump, size)).toEqual(expected)
  })

  it('counts the tuples of each MySQL INSERT, outside quoted strings', () => {
    const dump = [
      'DROP TABLE IF EXISTS `users`;',
      'CREATE TABLE `users` (',
      '  `id` int NOT NULL,',
      '  `name` text',
      ') ENGINE=InnoDB;',
      'CREATE TABLE `empty` (`id` int);',
      'CREATE TABLE `we``ird` (`id` int);',
      '/*!50001 CREATE VIEW `active` AS SELECT 1 AS `id`*/;',
      'LOCK TABLES `users` WRITE;',
      'INSERT INTO `users` VALUES (1,\'O\\\'Brien (the first)\'),(2,\'a),(b\'),(3,\'back\\\\\\\\slash\\\\\'),(4,NULL);',
      'INSERT INTO `users` VALUES (5,\'two\\nlines\');',
      'UNLOCK TABLES;',
      'INSERT INTO `we``ird` (`id`, `note`) VALUES (1,\'(\');',
      '',
    ].join('\n')
    const expected = { 'users': 5, 'empty': 0, 'we`ird': 1 }
    for (const size of [1, 2, 3, 5, 8, 13, 64, dump.length])
      expect(countInPieces('mysql', dump, size)).toEqual(expected)
  })

  it('refuses a Postgres dump that stops inside a table\'s rows', () => {
    expect(() => countInPieces('postgres', 'COPY public.users (id) FROM stdin;\n1\n2\n', 4)).toThrow('inside the rows of public.users, so it was cut short')
  })

  it('counts every table of a SQLite file', async () => {
    const file = join(directory, 'counted.sqlite')
    const db = new Database(file)
    db.exec('CREATE TABLE patients (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT); CREATE TABLE "odd ""name""" (id INTEGER)')
    db.exec('INSERT INTO patients (name) VALUES (\'a\'), (\'b\'), (\'c\')')
    db.close()
    expect(await countSqliteRows(file)).toEqual({ 'odd "name"': 0, 'patients': 3 })
  })
})

describe('the manifest', () => {
  it('records a dump\'s size, checksum, key and counts, and reads back', async () => {
    const dump = join(directory, backupFileName({ engine: 'postgres', database: 'app' }, new Date('2030-01-02T03:04:05.000Z'), { encrypted: true }))
    const source = join(directory, 'source.sql')
    writeFileSync(source, 'COPY public.users (id) FROM stdin;\n1\n2\n\\.\n')
    await writeDump({ bin: 'cat', args: [source], env: {} }, dump, undefined, { encrypt: key })

    const manifest = await buildBackupManifest({ dump, target: { engine: 'postgres', database: 'app' }, createdAt: new Date('2030-01-02T03:04:05.000Z'), key })
    expect(manifest).toEqual({
      version: 1,
      file: '2030-01-02T03-04-05-000.postgres.sql.gz.enc',
      engine: 'postgres',
      database: 'app',
      createdAt: '2030-01-02T03:04:05.000Z',
      bytes: readFileSync(dump).length,
      sha256: createHash('sha256').update(readFileSync(dump)).digest('hex'),
      encrypted: true,
      keyId: key.id,
      tables: { 'public.users': 2 },
    })
    expect(await writeBackupManifest(dump, manifest)).toBe(`${dump}.json`)
    expect(await readBackupManifest(dump)).toEqual(manifest)

    // Without the key nothing can be counted, and the error says why.
    await expect(countDumpRows(dump, 'postgres')).rejects.toThrow('is encrypted. Set DB_BACKUP_KEY')
  })

  it('is null when missing, and an error when it is not a manifest', async () => {
    const dump = join(directory, 'missing.sql.gz')
    expect(await readBackupManifest(dump)).toBeNull()
    writeFileSync(manifestPath(dump), '{"version":1,"sha256":"no","bytes":1,"tables":{}}')
    await expect(readBackupManifest(dump)).rejects.toThrow('is not a backup manifest')
    writeFileSync(manifestPath(dump), '{')
    await expect(readBackupManifest(dump)).rejects.toThrow('is not valid JSON')
  })

  it('names every table whose rows differ, or that is on one side only', () => {
    expect(compareRowCounts({ a: 1, b: 2 }, { b: 2, a: 1 })).toEqual([])
    expect(compareRowCounts({ a: 1, b: 2, c: 0 }, { a: 1, b: 3, d: 4 })).toEqual([
      'b: 2 rows in the backup, 3 after the restore.',
      'c: 0 rows in the backup, and no such table after the restore.',
      'd: not in the backup, and 4 rows after the restore.',
    ])
  })
})

/** A disposable database on the server a test URL names, dropped afterwards. */
async function serverDatabase(dialect: 'postgres' | 'mysql'): Promise<{ target: BackupTarget, run: (sql: string) => Promise<void>, drop: () => Promise<void> } | null> {
  const url = dialect === 'postgres' ? process.env.STACKS_TEST_POSTGRES_URL : process.env.STACKS_TEST_MYSQL_URL
  if (!url)
    return null
  const { SQL } = await import('bun')
  const parsed = new URL(url)
  const name = `stacks_manifest_${randomBytes(4).toString('hex')}`
  const admin = new SQL(url)
  await admin.unsafe(`CREATE DATABASE ${name}`)
  const scoped = new URL(url)
  scoped.pathname = `/${name}`
  // Named on its own too: Bun lets PGDATABASE / MYSQL_DATABASE (which CI's
  // services export) override the database in the URL.
  const db = new SQL({ url: scoped.toString(), database: name })
  return {
    target: {
      engine: dialect,
      database: name,
      host: parsed.hostname,
      port: Number(parsed.port) || (dialect === 'postgres' ? 5432 : 3306),
      username: decodeURIComponent(parsed.username),
      password: decodeURIComponent(parsed.password),
    },
    run: async (sql: string) => { await db.unsafe(sql) },
    drop: async () => {
      await db.close()
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name}`)
      await admin.close()
    },
  }
}

describe('a dump of a database nothing was migrated into', () => {
  // `db:backup --before-migrations` skips such a dump: on a server's first
  // deploy it would otherwise become the newest dump, the one a restore of
  // `latest` picks.
  it('is empty when it holds no tables', () => {
    expect(isEmptyDump({ tables: {} })).toBe(true)
  })

  it('is not empty when it holds a table, even a table with no rows', () => {
    expect(isEmptyDump({ tables: { migrations: 0 } })).toBe(false)
    expect(isEmptyDump({ tables: { users: 3 } })).toBe(false)
  })

  it('counts no tables in a real dump of an empty database', async () => {
    const dump = join(directory, 'empty.sql.gz')
    const source = join(directory, 'empty.sql')
    writeFileSync(source, 'SET statement_timeout = 0;\nSET client_encoding = \'UTF8\';\n')
    await writeDump({ bin: 'cat', args: [source], env: {} }, dump)
    const manifest = await buildBackupManifest({ dump, target: { engine: 'postgres', database: 'app' }, createdAt: new Date('2030-01-02T03:04:05.000Z') })
    expect(isEmptyDump(manifest)).toBe(true)
  })
})

describe('the counts of a real dump', () => {
  for (const dialect of ['postgres', 'mysql'] as const) {
    it.skipIf(!(dialect === 'postgres' ? process.env.STACKS_TEST_POSTGRES_URL : process.env.STACKS_TEST_MYSQL_URL))(`match what ${dialect === 'postgres' ? 'pg_dump' : 'mysqldump'} was given`, async () => {
      const server = (await serverDatabase(dialect))!
      try {
        await server.run('CREATE TABLE patients (id INT PRIMARY KEY, name TEXT, notes TEXT)')
        await server.run('CREATE TABLE empty_one (id INT PRIMARY KEY)')
        await server.run('CREATE TABLE events (id INT PRIMARY KEY, payload TEXT)')
        await server.run(`INSERT INTO patients VALUES (1, 'O''Brien (the first)', 'two
lines'), (2, 'a),(b', '\\.'), (3, 'tab	and \\\\ backslash', NULL)`)
        const values = Array.from({ length: 2500 }, (_, index) => `(${index + 1}, '${'x'.repeat(index % 300)}),(''')`).join(', ')
        await server.run(`INSERT INTO events VALUES ${values}`)
        if (dialect === 'mysql')
          await server.run('CREATE VIEW recent AS SELECT id FROM events WHERE id > 2000')

        for (const encrypted of [true, false]) {
          const dump = join(directory, backupFileName(server.target, new Date(), { encrypted }))
          await writeDump(dumpCommand(server.target)!, dump, server.target.password, encrypted ? { encrypt: key } : {})
          const prefix = dialect === 'postgres' ? 'public.' : ''
          expect(await countDumpRows(dump, dialect, key)).toEqual({ [`${prefix}empty_one`]: 0, [`${prefix}events`]: 2500, [`${prefix}patients`]: 3 })
          rmSync(dump)
        }
      }
      finally {
        await server.drop()
      }
    }, 120_000)
  }
})

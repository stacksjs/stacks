/**
 * What a dump held when it was taken, written beside it as `<dump>.json`
 * (stacksjs/stacks#3617).
 *
 * A restore test needs something to check a restore against, and the live
 * database has moved on by then. The manifest records the rows of every table
 * as the dump itself holds them: from the snapshot a SQLite dump is copied
 * from, and from the dump read back for Postgres and MySQL, whose dump tools
 * take a consistent snapshot of their own. Reading the dump back also proves
 * it decrypts and inflates before anyone needs it to.
 *
 * The checksum is of the file as stored, so a copy fetched back from offsite
 * can be checked before it is trusted. The manifest holds no row data, only
 * table names and counts, and is left unencrypted so it can be read without
 * the key.
 */
import type { Readable } from 'node:stream'
import type { BackupKey } from './backup-encryption'
import type { BackupEngine, BackupTarget } from './database-backup'
import { Buffer } from 'node:buffer'
import { decryptedChunks, isEncryptedBackup } from './backup-encryption'

/** Rows in each table, by the name the dump gives it. */
export type TableCounts = Record<string, number>

export interface BackupManifest {
  version: 1
  /** The dump's file name. */
  file: string
  engine: BackupEngine
  /** The database name, or a SQLite file's base name. */
  database: string
  createdAt: string
  /** The dump's size on disk. */
  bytes: number
  /** Of the file as stored: ciphertext for an encrypted dump. */
  sha256: string
  encrypted: boolean
  /** The id of the key it was encrypted with, which names the key without revealing it. */
  keyId: string | null
  tables: TableCounts
}

/** Where a dump's manifest is written: beside it, with `.json` added. */
export function manifestPath(dump: string): string {
  return `${dump}.json`
}

/** The SHA-256 of a file, read a piece at a time. */
export async function fileSha256(path: string): Promise<string> {
  const { createHash } = await import('node:crypto')
  const { createReadStream } = await import('node:fs')
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path))
    hash.update(chunk as Buffer)
  return hash.digest('hex')
}

/** Rows in every table of a SQLite file, `sqlite_*` internals left out. */
export async function countSqliteRows(file: string): Promise<TableCounts> {
  const { Database } = await import('bun:sqlite')
  const database = new Database(file, { readonly: true })
  try {
    const tables = database.query<{ name: string }, []>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name`).all()
    const counts: TableCounts = {}
    for (const { name } of tables)
      counts[name] = database.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM "${name.replace(/"/g, '""')}"`).get()!.n
    return counts
  }
  finally {
    database.close()
  }
}

const NEWLINE = 0x0A
const BACKSLASH = 0x5C
const QUOTE = 0x27

/**
 * A qualified Postgres name as pg_dump writes it: plain identifiers, and
 * anything else double-quoted. Nothing else is a name, which matters because
 * `db:restore-test` puts these names in the SQL that counts a restore.
 */
const POSTGRES_NAME = /^(?:"(?:[^"]|"")+"|[A-Za-z_][\w$]*)(?:\.(?:"(?:[^"]|"")+"|[A-Za-z_][\w$]*))*/

/** Is this a qualified Postgres name pg_dump could have written, and nothing more? */
export function isPostgresTableName(name: string): boolean {
  return POSTGRES_NAME.exec(name)?.[0] === name
}

/** A qualified Postgres name as pg_dump writes it, from the start of `text`. */
function postgresName(text: string): string | null {
  const match = POSTGRES_NAME.exec(text)
  return match ? match[0] : null
}

/** A backquoted MySQL name, from the start of `text`: unquoted, and how many bytes it took. */
function mysqlName(text: string): { name: string, bytes: number } | null {
  const match = /^`((?:[^`]|``)*)`/.exec(text)
  return match ? { name: match[1]!.replace(/``/g, '`'), bytes: Buffer.byteLength(match[0]) } : null
}

/**
 * Counts the rows in a plain SQL dump as it streams past, without holding it:
 * `push()` each piece, then `end()` for the counts.
 *
 * Postgres: a row is a line of a `COPY ... FROM stdin;` block, which ends at a
 * line holding `\.`. pg_dump escapes a newline inside a value, so a line is a
 * row. MySQL: a row is a parenthesised tuple of an `INSERT INTO`, counted
 * outside quoted strings, and a table with none still appears from its
 * `CREATE TABLE`. mysqldump escapes newlines too, so a statement is a line.
 */
export class DumpRowCounter {
  private carry: Buffer[] = []
  private copying: string | null = null
  private readonly tables: TableCounts = Object.create(null)

  constructor(private readonly engine: Exclude<BackupEngine, 'sqlite'>) {}

  push(chunk: Uint8Array): void {
    const piece = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    let at = piece.indexOf(NEWLINE)
    if (at === -1) {
      // A copy: the caller may reuse its buffer.
      this.carry.push(Buffer.from(piece))
      return
    }
    let start = 0
    if (this.carry.length) {
      const first = Buffer.concat([...this.carry, piece.subarray(0, at)])
      this.carry = []
      this.line(first, 0, first.length)
      start = at + 1
      at = piece.indexOf(NEWLINE, start)
    }
    while (at !== -1) {
      this.line(piece, start, at)
      start = at + 1
      at = piece.indexOf(NEWLINE, start)
    }
    if (start < piece.length)
      this.carry.push(Buffer.from(piece.subarray(start)))
  }

  end(): TableCounts {
    if (this.carry.length) {
      const last = Buffer.concat(this.carry)
      this.carry = []
      this.line(last, 0, last.length)
    }
    if (this.copying !== null)
      throw new Error(`The dump ends inside the rows of ${this.copying}, so it was cut short.`)
    return { ...this.tables }
  }

  private line(data: Buffer, start: number, end: number): void {
    if (end > start && data[end - 1] === 0x0D)
      end--
    if (this.engine === 'postgres')
      this.postgresLine(data, start, end)
    else
      this.mysqlLine(data, start, end)
  }

  private postgresLine(data: Buffer, start: number, end: number): void {
    if (this.copying !== null) {
      if (end - start === 2 && data[start] === BACKSLASH && data[start + 1] === 0x2E)
        this.copying = null
      else
        this.tables[this.copying]!++
      return
    }
    if (end - start < 5 || data.toString('latin1', start, start + 5) !== 'COPY ')
      return
    const text = data.toString('utf8', start, end)
    if (!text.endsWith(' FROM stdin;'))
      return
    const name = postgresName(text.slice(5))
    if (!name)
      return
    this.tables[name] ??= 0
    this.copying = name
  }

  private mysqlLine(data: Buffer, start: number, end: number): void {
    const head = data.toString('latin1', start, Math.min(end, start + 14))
    if (head.startsWith('CREATE TABLE `')) {
      const name = mysqlName(data.toString('utf8', start + 13, Math.min(end, start + 13 + 4096)))
      if (name)
        this.tables[name.name] ??= 0
      return
    }
    if (!head.startsWith('INSERT INTO `'))
      return
    const name = mysqlName(data.toString('utf8', start + 12, Math.min(end, start + 12 + 4096)))
    if (!name)
      return
    const values = data.indexOf(' VALUES ', start + 12 + name.bytes, 'latin1')
    if (values === -1 || values >= end)
      return

    let rows = 0
    let depth = 0
    let quoted = false
    for (let index = values + 8; index < end; index++) {
      const byte = data[index]
      if (quoted) {
        if (byte === BACKSLASH)
          index++
        else if (byte === QUOTE)
          quoted = false
      }
      else if (byte === QUOTE) {
        quoted = true
      }
      else if (byte === 0x28) {
        if (depth++ === 0)
          rows++
      }
      else if (byte === 0x29) {
        depth--
      }
    }
    this.tables[name.name] = (this.tables[name.name] ?? 0) + rows
  }
}

/**
 * Hand each piece of a dump's SQL to `each`: decrypted when the dump is
 * encrypted, inflated when it is gzipped. Throws when the file does not
 * authenticate or does not inflate to its end.
 */
export async function readDumpPlaintext(path: string, key: BackupKey | null | undefined, each: (chunk: Uint8Array) => void): Promise<void> {
  const { createReadStream } = await import('node:fs')
  const stream = await import('node:stream')
  const { pipeline } = await import('node:stream/promises')
  const { createGunzip } = await import('node:zlib')

  let source: Readable
  if (isEncryptedBackup(path)) {
    if (!key)
      throw new Error(`${path} is encrypted. Set DB_BACKUP_KEY to the backup key it was made with.`)
    source = stream.Readable.from(decryptedChunks(path, key))
  }
  else {
    source = createReadStream(path)
  }
  const compressed = path.replace(/\.enc$/, '').endsWith('.gz')
  await pipeline(source, ...(compressed ? [createGunzip()] : []), async (plain: AsyncIterable<Uint8Array>) => {
    for await (const chunk of plain)
      each(chunk)
  })
}

/** Rows in every table of a server dump, read back from the file. */
export async function countDumpRows(path: string, engine: Exclude<BackupEngine, 'sqlite'>, key?: BackupKey | null): Promise<TableCounts> {
  const counter = new DumpRowCounter(engine)
  await readDumpPlaintext(path, key, chunk => counter.push(chunk))
  return counter.end()
}

/**
 * The manifest for a dump that has just been written. `tables` is given for
 * SQLite, counted from its snapshot; a server dump is read back and counted.
 */
export async function buildBackupManifest(input: {
  dump: string
  target: BackupTarget
  createdAt: Date
  key?: BackupKey | null
  tables?: TableCounts
}): Promise<BackupManifest> {
  const { basename } = await import('node:path')
  const { statSync } = await import('node:fs')
  const tables = input.tables ?? (input.target.engine === 'sqlite'
    ? await countSqliteRows(input.dump)
    : await countDumpRows(input.dump, input.target.engine, input.key))
  return {
    version: 1,
    file: basename(input.dump),
    engine: input.target.engine,
    database: input.target.engine === 'sqlite' ? basename(input.target.database) : input.target.database,
    createdAt: input.createdAt.toISOString(),
    bytes: statSync(input.dump).size,
    sha256: await fileSha256(input.dump),
    encrypted: isEncryptedBackup(input.dump),
    keyId: isEncryptedBackup(input.dump) ? (input.key?.id ?? null) : null,
    tables,
  }
}

/** Write a dump's manifest beside it. */
/**
 * Whether a dump holds no tables at all: the database exists but nothing was
 * ever migrated into it, as on a server before its first deploy.
 */
export function isEmptyDump(manifest: Pick<BackupManifest, 'tables'>): boolean {
  return Object.keys(manifest.tables).length === 0
}

export async function writeBackupManifest(dump: string, manifest: BackupManifest): Promise<string> {
  const { writeFileSync } = await import('node:fs')
  const path = manifestPath(dump)
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 })
  return path
}

/** A dump's manifest, or null when it has none. Throws on one that is not a manifest. */
export async function readBackupManifest(dump: string): Promise<BackupManifest | null> {
  const { existsSync, readFileSync } = await import('node:fs')
  const path = manifestPath(dump)
  if (!existsSync(path))
    return null
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  }
  catch {
    throw new Error(`${path} is not valid JSON.`)
  }
  const manifest = parsed as Partial<BackupManifest> | null
  const counts = manifest?.tables
  if (manifest?.version !== 1
    || typeof manifest.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(manifest.sha256)
    || typeof manifest.bytes !== 'number' || !Number.isSafeInteger(manifest.bytes) || manifest.bytes < 0
    || !counts || typeof counts !== 'object' || Array.isArray(counts)
    || !Object.values(counts).every(count => Number.isInteger(count) && (count as number) >= 0))
    throw new Error(`${path} is not a backup manifest this version of Stacks can read.`)
  return manifest as BackupManifest
}

/**
 * How a restore's row counts differ from a manifest's, one line per table, or
 * nothing when they agree. A table on only one side is a difference too.
 */
export function compareRowCounts(expected: TableCounts, restored: TableCounts): string[] {
  const differences: string[] = []
  for (const name of Object.keys(expected).sort()) {
    if (!Object.hasOwn(restored, name))
      differences.push(`${name}: ${expected[name]} rows in the backup, and no such table after the restore.`)
    else if (restored[name] !== expected[name])
      differences.push(`${name}: ${expected[name]} rows in the backup, ${restored[name]} after the restore.`)
  }
  for (const name of Object.keys(restored).sort()) {
    if (!Object.hasOwn(expected, name))
      differences.push(`${name}: not in the backup, and ${restored[name]} rows after the restore.`)
  }
  return differences
}

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'
import process from 'node:process'
import { auditMigrationCorpus } from './migration-dialect'

const DEFAULT_MIGRATION_DIR = 'database/migrations'
const DEFAULT_SNAPSHOT_DIR = 'storage/framework/database'

/**
 * Select one immutable SQL corpus per dialect when a project targets more
 * than one database engine. Existing single-dialect projects retain the flat
 * `database/migrations` path; a second dialect is isolated automatically as
 * `database/migrations/<dialect>` instead of mixing incompatible SQL files.
 */
export function resolveMigrationDirectory(dialect: string, options: {
  cwd?: string
  configured?: string
  snapshotDir?: string
} = {}): string {
  // Turso / libSQL runs SQLite's SQL, so it shares SQLite's corpus rather
  // than starting an empty one of its own.
  if (dialect === 'turso' || dialect === 'libsql')
    dialect = 'sqlite'
  const cwd = options.cwd ?? process.cwd()
  const configured = process.env.DB_MIGRATIONS_PATH || options.configured || DEFAULT_MIGRATION_DIR
  const absoluteConfigured = isAbsolute(configured) ? configured : join(cwd, configured)
  if (configured !== DEFAULT_MIGRATION_DIR || isAbsolute(configured))
    return absoluteConfigured

  const dialectDir = join(absoluteConfigured, dialect)
  if (existsSync(dialectDir))
    return dialectDir
  if (dialect === 'sqlite')
    return absoluteConfigured

  const snapshotDir = isAbsolute(options.snapshotDir || '')
    ? options.snapshotDir!
    : join(cwd, options.snapshotDir || DEFAULT_SNAPSHOT_DIR)
  let snapshots: string[] = []
  try {
    snapshots = readdirSync(snapshotDir)
  }
  catch { /* a fresh project has no snapshot directory */ }
  const wanted = `model-snapshot.${dialect}.json`
  const hasOtherDialect = snapshots.some(file => /^model-snapshot\.\w+\.json$/.test(file) && file !== wanted)

  /*
   * The flat corpus keeps its owner.
   *
   * Isolating the *second* dialect is the whole point of this function, but the
   * rule above isolated whichever one asked after a second snapshot appeared -
   * including the incumbent, whose entire applied history is in the flat
   * directory. A project on Postgres that generated a MySQL corpus once found
   * its next Postgres generation writing into `database/migrations/postgres`,
   * an empty corpus, orphaning two hundred applied files: the runner would then
   * try to create tables that already existed, and the snapshot would be
   * written as though it had emitted them.
   *
   * So a non-empty flat corpus is claimed, and it is claimed by the dialect
   * that wrote it - read off the identifiers, since a corpus quotes them one
   * way or the other and nothing else in these files is as reliable. Only a
   * dialect that did not write it gets a subdirectory of its own.
   */
  if (hasOtherDialect && ownsFlatCorpus(absoluteConfigured, dialect))
    return absoluteConfigured

  return hasOtherDialect ? dialectDir : absoluteConfigured
}

/**
 * Whether `dialect` wrote the flat corpus.
 *
 * Its SQL says so first: SQLite's `AUTOINCREMENT` or Postgres's `BIGSERIAL`
 * belong to one dialect only. Quoting is the fallback for a corpus with no
 * such marker, and only a fallback, because SQLite and Postgres both quote
 * with `"`: read alone, it handed a SQLite corpus to Postgres, which then
 * refused every pending file as SQLite-flavoured instead of generating its
 * own corpus beside it.
 */
function ownsFlatCorpus(directory: string, dialect: string): boolean {
  const { inferred } = auditMigrationCorpus({ dir: directory, target: dialect === 'sqlite' ? 'sqlite' : wireOf(dialect) })
  if (inferred)
    return inferred === (dialect === 'sqlite' ? 'sqlite' : wireOf(dialect))

  return ownerOfFlatCorpus(directory) === wireOf(dialect)
}

/**
 * Which family of dialect a corpus was written for, or null when the directory
 * holds no SQL to judge by.
 *
 * `"identifier"` is Postgres and SQLite; `` `identifier` `` is MySQL and its
 * relatives. Every generated `CREATE TABLE` quotes its table name, so the first
 * file that has one answers this.
 */
function ownerOfFlatCorpus(directory: string): 'postgres' | 'mysql' | null {
  let files: string[] = []

  try {
    files = readdirSync(directory).filter(file => file.endsWith('.sql')).sort()
  }
  catch {
    return null
  }

  for (const file of files) {
    let sql: string

    try {
      sql = readFileSync(join(directory, file), 'utf8')
    }
    catch {
      continue
    }

    const create = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(["`])/i.exec(sql)
    if (create)
      return create[1] === '`' ? 'mysql' : 'postgres'
  }

  return null
}

/** The quoting family a dialect belongs to. */
function wireOf(dialect: string): 'postgres' | 'mysql' {
  return dialect === 'mysql' || dialect === 'mariadb' || dialect === 'singlestore' || dialect === 'vitess' || dialect === 'planetscale'
    ? 'mysql'
    : 'postgres'
}

export function relativeMigrationDirectory(directory: string, cwd: string = process.cwd()): string {
  const prefix = `${cwd}/`
  return directory.startsWith(prefix) ? directory.slice(prefix.length) : directory
}

/**
 * Where the model snapshot lives, as an absolute path.
 *
 * `buddy migrate` diffs models against `<snapshotDir>/model-snapshot.<dialect>.json`.
 * The default sits inside the project, which is correct for a checkout and wrong
 * for a Capistrano-style deploy: every release is a fresh `releases/<sha>`
 * directory, so the snapshot is absent on every deploy, the differ re-derives the
 * baseline from scratch, and the same change is proposed forever. Applying it by
 * hand fixes exactly one release (stacksjs/stacks#2351).
 *
 * `DB_SNAPSHOT_PATH` points it at a shared directory that survives the release
 * flip, mirroring `DB_MIGRATIONS_PATH` above. Absolute paths are honoured.
 */
export function resolveSnapshotDirectory(cwd: string = process.cwd()): string {
  const configured = process.env.DB_SNAPSHOT_PATH || DEFAULT_SNAPSHOT_DIR
  return isAbsolute(configured) ? configured : join(cwd, configured)
}

/**
 * The same directory, expressed the way bun-query-builder wants it.
 *
 * It resolves `snapshotDir` as `join(workspaceRoot, snapshotDir)`, and `join`
 * does not honour an absolute second segment — `join('/app/current', '/srv/shared')`
 * is `/app/current/srv/shared`. So an absolute `DB_SNAPSHOT_PATH` handed down
 * verbatim would silently write back inside the release directory, which is the
 * exact failure this is meant to remove. Relativising it first makes the library's
 * own join land where the operator asked, including via `..`.
 */
export function snapshotDirForQueryBuilder(cwd: string = process.cwd()): string {
  return relative(cwd, resolveSnapshotDirectory(cwd)) || '.'
}

/** True when the snapshot directory is not the in-project default. */
export function snapshotDirectoryIsShared(): boolean {
  return Boolean(process.env.DB_SNAPSHOT_PATH)
}

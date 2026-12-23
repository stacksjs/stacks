/**
 * Cache keys longer than a `VARCHAR(255)` primary key holds.
 *
 * Postgres and MySQL cannot index an unbounded key, so a longer one is stored
 * under its first characters and a hash of all of it. The start is kept because
 * prefixes are matched on it (`flush`, `prune` and the stats), and the key
 * itself goes in `long_key`, so `keys()` still lists and matches real keys.
 */

const COLUMN_LENGTH = 255
const HEAD_LENGTH = 180

/** The longest prefix whose keys can still be told apart by their stored start. */
export const MAX_CACHE_PREFIX_LENGTH: number = HEAD_LENGTH - 1

export interface StoredKey {
  /** What goes in `cache_key`. */
  stored: string
  /** The whole key, when it does not fit there. */
  long?: string
}

export function storedKey(key: string): StoredKey {
  // The column counts characters, and `length` counts UTF-16 units: never fewer.
  if (key.length <= COLUMN_LENGTH)
    return { stored: key }
  const characters = [...key]
  if (characters.length <= COLUMN_LENGTH)
    return { stored: key }
  const hash = new Bun.CryptoHasher('sha256').update(key).digest('hex')
  return { stored: `${characters.slice(0, HEAD_LENGTH).join('')}#sha256:${hash}`, long: key }
}

export function assertCachePrefix(prefix: string): void {
  if ([...prefix].length > MAX_CACHE_PREFIX_LENGTH)
    throw new RangeError(`[cache] A cache prefix can have at most ${MAX_CACHE_PREFIX_LENGTH} characters on this database`)
}

export function missingLongKeyColumn(table: string): Error {
  return new Error(`[cache] This key is longer than ${COLUMN_LENGTH} characters, and the table "${table}" has no long_key column to keep it in. Add a nullable TEXT column named long_key.`)
}

/**
 * Give a table made by an earlier release its `long_key` column. Returns
 * whether it has one: with `alter` off, the table is the app's to change.
 */
export async function ensureLongKeyColumn(options: {
  run: (sql: string, params?: unknown[]) => Promise<unknown>
  rows: (result: unknown) => unknown[]
  dialect: 'postgres' | 'mysql'
  table: string
  qualified: string
  alter: boolean
}): Promise<boolean> {
  const { dialect, run } = options
  const [schema, parameter] = dialect === 'postgres' ? ['current_schema()', '$1'] : ['DATABASE()', '?']
  const exists = async (): Promise<boolean> => options.rows(await run(
    `SELECT column_name AS name FROM information_schema.columns WHERE table_schema = ${schema} AND table_name = ${parameter} AND column_name = 'long_key'`,
    [options.table],
  )).length > 0

  if (await exists())
    return true
  if (!options.alter)
    return false
  try {
    await run(`ALTER TABLE ${options.qualified} ADD COLUMN ${dialect === 'postgres' ? 'IF NOT EXISTS ' : ''}long_key TEXT NULL`)
  }
  catch (error) {
    // Another process may have added it between the check and this statement.
    if (!await exists())
      throw error
  }
  return true
}

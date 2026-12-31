import type { TableNames } from '@stacksjs/types'
import { randomInt } from 'node:crypto'
import { db } from '@stacksjs/database/runtime'
import { slugify } from 'ts-slug'

interface SlugQuery {
  select: (columns: string[]) => SlugQuery
  where: (column: string, op: string, value: unknown) => SlugQuery
  limit?: (n: number) => SlugQuery
  execute?: () => Promise<unknown>
  get?: () => Promise<unknown>
  executeTakeFirst?: () => Promise<unknown>
  first?: () => Promise<unknown>
}

export interface SlugConnection {
  selectFrom(table: string): unknown
}

/** Structural slice of `Set<string>` needed to track slugs claimed within a batch. */
export interface SlugClaimSet {
  readonly size: number
  has: (value: string) => boolean
  add: (value: string) => unknown
}

// eslint-disable-next-line ts/no-empty-object-type
export type SlugColumnName = 'slug' | 'handle' | 'code' | (string & {})

// eslint-disable-next-line ts/no-empty-object-type
export type SlugIdColumnName = 'id' | 'uuid' | (string & {})

export interface SlugifyOptions {
  table: TableNames
  column: SlugColumnName
  /**
   * Primary key column selected during collision checks and filtered against
   * when `excludeId` is provided. Defaults to `'id'`.
   */
  idColumn?: SlugIdColumnName
  /**
   * Exclude a specific record ID from collision checks so updating an existing
   * record does not collide with its own slug.
   */
  excludeId?: string | number
  /**
   * What to check against. Defaults to the shared connection; pass an open
   * transaction so its own uncommitted rows count as taken.
   */
  connection?: SlugConnection
  /**
   * Slugs already handed out in this batch but not yet written. They count as
   * taken, and the slug returned is added, so a bulk insert or an import never
   * gives two rows the same one (stacksjs/stacks#3005).
   */
  claimed?: SlugClaimSet
}

/**
 * Generate a URL-safe slug that is unique within `options.table.column`.
 *
 * IMPORTANT: this function performs a check-then-write, which means two
 * concurrent callers can both observe "slug is free" and then both insert
 * the same value. Add a UNIQUE constraint on `options.column` in your
 * migration as the source of truth — this helper is for ergonomics, not
 * race protection. A bounded retry budget keeps a runaway loop from
 * hammering the DB if 1000+ records share the same base slug (e.g.
 * "untitled" for unsaved drafts).
 */
const SAFE_SQL_IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

function assertSafeSlugIdentifier(name: string, label: string): void {
  if (!name || typeof name !== 'string' || !SAFE_SQL_IDENTIFIER_RE.test(name)) {
    throw new Error(`[slug] Refusing to use unsafe SQL identifier ${JSON.stringify(name)} as ${label}`)
  }
}

export async function uniqueSlug(value: string, options?: SlugifyOptions): Promise<string> {
  // A title with no letters or digits at all ("!!!", an emoji) slugs to "",
  // and "", "-2", "-3" are not addresses anyone can use: it gets a random slug.
  const baseSlug = slugify(value) || randomSlugPart()

  if (!options?.table || !options?.column)
    return baseSlug

  const idColumn = options.idColumn || 'id'
  assertSafeSlugIdentifier(String(options.table), 'table')
  assertSafeSlugIdentifier(options.column, 'column')
  assertSafeSlugIdentifier(idColumn, 'idColumn')

  const connection = options.connection ?? db
  const hasExcludeId = options.excludeId !== undefined && options.excludeId !== null
  const claim = (slug: string): string => {
    options.claimed?.add(slug)
    return slug
  }

  const claimRandom = (existing?: Set<string>): string => {
    for (let attempt = 0; attempt < 8; attempt++) {
      const candidate = `${baseSlug}-${randomSlugPart()}`
      if (!options.claimed?.has(candidate) && !existing?.has(candidate))
        return claim(candidate)
    }

    throw new Error('[slug] All random slug candidates were taken')
  }

  const MAX_ATTEMPTS = 1000

  // Short-circuit before touching the DB if every candidate in 1..MAX_ATTEMPTS
  // is already claimed in this batch.
  if (options.claimed && options.claimed.size >= MAX_ATTEMPTS) {
    let anyUnclaimed = false

    for (let c = 1; c <= MAX_ATTEMPTS; c++) {
      const candidate = c === 1 ? baseSlug : `${baseSlug}-${c}`

      if (!options.claimed.has(candidate)) {
        anyUnclaimed = true
        break
      }
    }

    if (!anyUnclaimed)
      return claimRandom()
  }

  // Batched path: when the connection's query builder supports multi-row
  // `.execute()` / `.get()`, fetch all existing candidates matching `baseSlug%`
  // in a single query instead of issuing up to 1,000 sequential SELECTs.
  const rootQuery = connection.selectFrom(options.table) as SlugQuery | undefined
  const canBatch = typeof rootQuery?.execute === 'function' || typeof rootQuery?.get === 'function'

  if (canBatch) {
    let batchQuery = rootQuery
      .select([options.column])
      .where(options.column, 'like', `${baseSlug}%`)

    if (hasExcludeId && typeof batchQuery.where === 'function')
      batchQuery = batchQuery.where(idColumn, '!=', options.excludeId)

    const rawRows: unknown = typeof batchQuery.execute === 'function'
      ? await batchQuery.execute()
      : await batchQuery.get?.()
    const rows = Array.isArray(rawRows) ? rawRows : []
    const existingSlugs = new Set<string>()

    for (const row of rows) {
      if (row && typeof row === 'object') {
        const val = (row as Record<string, unknown>)[options.column]
        if (typeof val === 'string')
          existingSlugs.add(val)
      }
    }

    let slug = baseSlug
    let counter = 1

    while (counter <= MAX_ATTEMPTS) {
      if (!options.claimed?.has(slug) && !existingSlugs.has(slug))
        return claim(slug)

      counter++
      slug = `${baseSlug}-${counter}`
    }

    return claimRandom(existingSlugs)
  }

  // Fallback for minimal mock connections that only implement `executeTakeFirst`.
  let slug = baseSlug
  let counter = 1

  while (counter <= MAX_ATTEMPTS) {
    let exists: unknown = options.claimed?.has(slug)

    if (!exists) {
      let query = (connection.selectFrom(options.table) as SlugQuery)
        .select([idColumn])
        .where(options.column, '=', slug)

      if (hasExcludeId)
        query = query.where(idColumn, '!=', options.excludeId)

      exists = await query.executeTakeFirst?.()
    }

    // Another caller may have claimed this slug while the lookup was pending.
    if (!exists && !options.claimed?.has(slug))
      return claim(slug)

    counter++
    slug = `${baseSlug}-${counter}`
  }

  return claimRandom()
}

/** Eight uniformly sampled cryptographic base36 digits, including leading zeros. */
function randomSlugPart(): string {
  return randomInt(36 ** 8).toString(36).padStart(8, '0')
}

// Re-export the original slugify for convenience
export { slugify }

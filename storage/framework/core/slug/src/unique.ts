import type { TableNames } from '@stacksjs/types'
import { randomInt } from 'node:crypto'
import { db } from '@stacksjs/database/runtime'
import { slugify } from 'ts-slug'

export interface SlugifyOptions {
  table: TableNames
  column: string
  /**
   * Primary key column selected during collision checks and filtered against
   * when `excludeId` is provided. Defaults to `'id'`.
   */
  idColumn?: string
  /**
   * Exclude a specific record ID from collision checks so updating an existing
   * record does not collide with its own slug.
   */
  excludeId?: string | number
  /**
   * What to check against. Defaults to the shared connection; pass an open
   * transaction so its own uncommitted rows count as taken.
   */
  connection?: { selectFrom: (table: any) => any }
  /**
   * Slugs already handed out in this batch but not yet written. They count as
   * taken, and the slug returned is added, so a bulk insert or an import never
   * gives two rows the same one (stacksjs/stacks#3005).
   */
  claimed?: Set<string>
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
export async function uniqueSlug(value: string, options?: SlugifyOptions): Promise<string> {
  // A title with no letters or digits at all ("!!!", an emoji) slugs to "",
  // and "", "-2", "-3" are not addresses anyone can use: it gets a random slug.
  const baseSlug = slugify(value) || randomSlugPart()

  if (!options?.table || !options?.column)
    return baseSlug

  const connection = options.connection ?? db
  const idColumn = options.idColumn || 'id'
  const hasExcludeId = options.excludeId !== undefined && options.excludeId !== null
  const claim = (slug: string): string => {
    options.claimed?.add(slug)
    return slug
  }

  let slug = baseSlug
  let counter = 1
  const MAX_ATTEMPTS = 1000

  while (counter <= MAX_ATTEMPTS) {
    let exists: unknown = options.claimed?.has(slug)

    if (!exists) {
      let query = connection
        .selectFrom(options.table)
        .select([idColumn])
        .where(options.column, '=', slug)

      if (hasExcludeId)
        query = query.where(idColumn, '!=', options.excludeId)

      exists = await query.executeTakeFirst()
    }

    if (!exists)
      return claim(slug)

    counter++
    slug = `${baseSlug}-${counter}`
  }

  // Fall back to a randomized suffix so the caller still gets *a* unique
  // slug instead of looping forever — collisions past 1000 attempts are
  // almost always pathological (test data fixtures, mass imports).
  //
  // Uses crypto.randomInt rather than Math.random because slugs end up
  // in URLs and an attacker who can enumerate "next likely" slugs could
  // probe for unsaved drafts or scraping-blocked pages by guessing the
  // suffix. A uniform sample from the eight-digit base36 space is padded
  // to exactly eight characters; its range is below randomInt's 2^48 bound.
  return claim(`${baseSlug}-${randomSlugPart()}`)
}

/** Eight uniformly sampled cryptographic base36 digits, including leading zeros. */
function randomSlugPart(): string {
  return randomInt(36 ** 8).toString(36).padStart(8, '0')
}

// Re-export the original slugify for convenience
export { slugify }

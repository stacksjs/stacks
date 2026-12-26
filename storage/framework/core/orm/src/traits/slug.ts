import { createHash } from 'node:crypto'
import { slugify } from 'ts-slug'

/**
 * The slugs to try for a tag or category, best first.
 *
 * Letters outside ASCII are kept or transliterated, as the CMS does for the
 * same tables. The second carries a hash of `scope`, for a name with nothing to
 * make a slug from (an emoji) or one whose slug another name already has
 * ("C++" and "C#" are both `c`).
 */
export function slugCandidates(name: string, scope: string): string[] {
  const hash = createHash('sha256').update(scope).digest('hex').slice(0, 8)
  const slug = slugify(name)
  return slug ? [slug, `${slug}-${hash}`] : [hash]
}

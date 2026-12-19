import { randomUUIDv7 } from 'bun'
import { db, enqueueAfterCommit, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { slugify } from 'ts-slug'
import { clearSiteCache } from './resolver'

/**
 * Creating a site and giving it something to serve.
 *
 * Every multi-tenant app built on `@stacksjs/sites` ends up writing the same
 * function: take a tenant, make sure it has a Site row, carry the tenant's
 * branding onto it, and seed the pages a new site starts with. CampusHQ wrote
 * it for schools; a storefront builder would write it for merchants.
 *
 * The parts that are the same every time live here. What a tenant IS, and
 * which pages it starts with, stay with the app - this takes them as
 * arguments rather than guessing.
 *
 * Idempotency is the whole point. Provisioning is a button people press twice,
 * a seeder that re-runs, a retried request: a second pass re-themes the site,
 * adds only the pages that are missing, and never touches one somebody has
 * since edited.
 */

export interface SiteProvisionPage {
  title: string
  /** '/' for the root page; anything else is slugified under its parent. */
  slug: string
  status?: 'draft' | 'published' | 'scheduled'
  blocks?: Array<{ type: string, props?: Record<string, unknown> }>
  parentId?: number
}

export interface SiteProvisionInput {
  /** Human-readable site name, e.g. "Lakeside Country Day website". */
  name: string
  /** The host label: `{subdomain}.{baseDomain}` resolves to this site. */
  subdomain: string
  /** Owning team id stored in `sites.team_id` so `siteOwnership()` grants access. */
  teamId?: number | null
  timezone?: string
  /** Render-time knobs stored as JSON - theme tokens, locale, analytics id. */
  settings?: Record<string, unknown>
  /** Pages to seed. Existing paths are left alone. */
  pages?: SiteProvisionPage[]
  /**
   * A site id the caller already knows about (the tenant's `site_id`). When
   * given, that site is refreshed rather than a second one being created for
   * the same subdomain.
   */
  siteId?: number | null
}

export interface SiteProvisionResult {
  siteId: number
  subdomain: string
  /** False when an existing site was refreshed. */
  created: boolean
  /** Paths written by this call. */
  pagesCreated: string[]
  /** Paths that already existed and were left as they were. */
  pagesKept: string[]
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseSettings(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'string' && raw) {
    try {
      const parsed = JSON.parse(raw)
      return isPlainObject(parsed) ? parsed : {}
    }
    catch {
      return {}
    }
  }
  return isPlainObject(raw) ? raw : {}
}

function mergeSettings(
  existing: Record<string, unknown>,
  incoming?: Record<string, unknown>,
): Record<string, unknown> {
  if (!incoming)
    return { ...existing }
  const merged: Record<string, unknown> = { ...existing }
  for (const [key, value] of Object.entries(incoming)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype')
      continue
    if (isPlainObject(value) && isPlainObject(merged[key]))
      merged[key] = mergeSettings(merged[key] as Record<string, unknown>, value)
    else
      merged[key] = value
  }
  return merged
}

async function normalizeRoutePath(
  siteId: number,
  { slug, parentId }: SiteProvisionPage,
  { PageDocumentError }: typeof import('@stacksjs/cms'),
): Promise<{ path: string, normalizedSlug: string }> {
  const collapsed = slug.trim().replace(/\/{2,}/g, '/').replace(/^\/+|\/+$/g, '')
  if (!collapsed)
    return { path: '/', normalizedSlug: '/' }
  let base = ''
  if (parentId != null) {
    const parent = await db.selectFrom('pages')
      .select('path')
      .where('site_id', '=', siteId)
      .where('id', '=', parentId)
      .executeTakeFirst() as { path?: string } | undefined
    if (!parent?.path)
      throw new PageDocumentError(`Parent page ${parentId} not found on this site`)
    base = parent.path === '/' ? '' : parent.path
  }

  const cleaned = slugify(collapsed)
  if (!cleaned)
    throw new PageDocumentError('Slug resolves to an empty string')
  return { path: `${base}/${cleaned}`, normalizedSlug: collapsed }
}

async function saveSite(input: SiteProvisionInput, normalizedSubdomain: string): Promise<{ siteId: number, created: boolean }> {
  const existing = input.siteId != null
    ? await db.selectFrom('sites').selectAll().where('id', '=', input.siteId).executeTakeFirst()
    : await db.selectFrom('sites').selectAll().where('subdomain', '=', normalizedSubdomain).executeTakeFirst()

  if (existing) {
    const id = Number((existing as { id: number }).id)
    const mergedSettings = mergeSettings(parseSettings((existing as { settings?: unknown }).settings), input.settings)
    const updates: Record<string, unknown> = {
      settings: JSON.stringify(mergedSettings),
    }
    if (input.timezone)
      updates.timezone = input.timezone
    if (input.teamId !== undefined)
      updates.team_id = input.teamId

    await db
      .updateTable('sites')
      .set(updates)
      .where('id', '=', id)
      .execute()
    return { siteId: id, created: false }
  }

  if (input.siteId != null)
    throw new Error(`Site ${input.siteId} not found`)

  const uuid = randomUUIDv7()
  const inserted = await db
    .insertInto('sites')
    .values({
      uuid,
      name: input.name,
      subdomain: normalizedSubdomain,
      status: 'active',
      settings: JSON.stringify(input.settings ?? {}),
      ...(input.teamId !== undefined ? { team_id: input.teamId } : {}),
      ...(input.timezone ? { timezone: input.timezone } : {}),
    })
    .executeTakeFirst()

  let id = Number((inserted as { insertId?: number | bigint, id?: number } | undefined)?.insertId
    ?? (inserted as { id?: number } | undefined)?.id)
  if (!Number.isFinite(id) || id <= 0) {
    const row = await db
      .selectFrom('sites')
      .select('id')
      .where('subdomain', '=', normalizedSubdomain)
      .executeTakeFirst() as { id?: number } | undefined
    id = Number(row?.id)
  }

  return { siteId: id, created: true }
}

/**
 * Create or refresh a site, then seed any missing pages.
 *
 * Page seeding needs `@stacksjs/cms`, which is imported lazily so an app using
 * sites WITHOUT the CMS feature does not pull it in - and a caller passing no
 * pages never touches it at all.
 */
export async function provisionSite(input: SiteProvisionInput): Promise<SiteProvisionResult> {
  const normalizedSubdomain = input.subdomain.trim().toLowerCase()
  if (!normalizedSubdomain)
    throw new Error('Site subdomain must not be empty')

  const cms = input.pages?.length ? await import('@stacksjs/cms') : undefined
  cms?.registerDefaultBlocks()

  // The database facade also binds CMS document writes to this transaction.
  const result = await db.transaction(async () => {
    const { siteId, created } = await saveSite(input, normalizedSubdomain)
    const pagesCreated: string[] = []
    const pagesKept: string[] = []

    if (cms && input.pages) {
      for (const page of input.pages) {
        const { path, normalizedSlug } = await normalizeRoutePath(siteId, page, cms)
        const already = await db
          .selectFrom('pages')
          .select('id')
          .where('site_id', '=', siteId)
          .where('path', '=', path)
          .executeTakeFirst()

        if (already) {
          pagesKept.push(path)
          continue
        }

        const saved = await cms.createPageDocument(siteId, {
          title: page.title,
          slug: normalizedSlug,
          status: page.status ?? 'published',
          blocks: page.blocks ?? [],
          parentId: page.parentId,
        })
        pagesCreated.push(saved.path)
      }
    }

    return { siteId, subdomain: normalizedSubdomain, created, pagesCreated, pagesKept }
  }, sqliteWriteOptions())

  if (!enqueueAfterCommit(clearSiteCache))
    clearSiteCache()
  return result
}

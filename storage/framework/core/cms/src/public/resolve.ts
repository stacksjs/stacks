import type { PageBlock } from '../blocks/types'
import { parseStoredBlocks } from '../blocks/registry'
import { getDb } from '../database'
import { parseSqlDateTime } from '../dates'
import { cmsTableRef } from '../tables'
import { verifyPreviewToken } from './preview'

export interface PublishedPage {
  id: number
  siteId: number
  title: string
  path: string
  template: string
  metaDescription: string | null
  blocks: PageBlock[]
  publishedAt: string | null
  /** True when resolved via a signed preview token rather than public status. */
  isPreview?: boolean
}

export interface ResolvePublishedPageOptions {
  /** Optional HMAC-signed `?preview=<token>` allowing draft/scheduled access. */
  previewToken?: string | null
  /** Optional explicit secret override for preview verification. */
  previewSecret?: string
}

interface RawPageRow {
  id: number
  site_id: number
  title: string
  path: string
  slug?: string | null
  template: string
  meta_description: string | null
  blocks: string | null
  published_at: string | null
  status?: string
}

function toPublishedPage(row: RawPageRow, isPreview = false): PublishedPage {
  return {
    id: Number(row.id),
    siteId: Number(row.site_id),
    title: row.title,
    path: row.path,
    template: row.template,
    metaDescription: row.meta_description,
    blocks: parseStoredBlocks(row.blocks),
    publishedAt: row.published_at,
    ...(isPreview && { isPreview: true }),
  }
}

/** Collapse repeated slashes and trim trailing slashes (except root) so `/about/`, `//about`, and `/about` are one page. */
export function normalizePath(path: string): string {
  const collapsed = path.replace(/\/+/g, '/')
  const rooted = collapsed.startsWith('/') ? collapsed : `/${collapsed}`
  return rooted.length > 1 && rooted.endsWith('/') ? rooted.slice(0, -1) : rooted
}

/**
 * Resolve a draft or scheduled page using a valid HMAC-signed preview token.
 * Enforces site scoping and verifies the requested path matches the signed
 * page so a token minted for one page cannot disclose another.
 */
export async function resolvePreviewPage(
  siteId: number,
  rawPath: string,
  token: string,
  secret?: string,
): Promise<PublishedPage | null> {
  const verified = verifyPreviewToken(token, secret)
  if (!verified.valid)
    return null

  const { payload } = verified
  if (payload.entityType !== 'page')
    return null

  if (payload.siteId !== undefined && payload.siteId !== siteId)
    return null

  const db = await getDb()
  const path = normalizePath(rawPath)

  const row = await db
    .selectFrom(cmsTableRef('pages'))
    .where('id', '=', payload.id)
    .where('site_id', '=', siteId)
    .select(['id', 'site_id', 'title', 'path', 'slug', 'template', 'meta_description', 'blocks', 'published_at'])
    .executeTakeFirst() as RawPageRow | undefined

  if (!row)
    return null

  const rowPath = normalizePath(row.path || '/')
  if (rowPath !== path)
    return null

  if (payload.slug !== undefined && row.slug && payload.slug !== row.slug && normalizePath(payload.slug) !== rowPath)
    return null

  return toPublishedPage(row, true)
}

/**
 * Resolve a draft or scheduled post using a valid HMAC-signed preview token.
 */
export async function resolvePreviewPost(
  token: string,
  secret?: string,
): Promise<Record<string, unknown> | null> {
  const verified = verifyPreviewToken(token, secret)
  if (!verified.valid)
    return null

  const { payload } = verified
  if (payload.entityType !== 'post')
    return null

  const db = await getDb()
  const row = await db
    .selectFrom(cmsTableRef('posts'))
    .where('id', '=', payload.id)
    .selectAll()
    .executeTakeFirst() as Record<string, unknown> | undefined

  if (!row)
    return null

  if (payload.siteId !== undefined && row.site_id !== undefined && Number(row.site_id) !== payload.siteId)
    return null

  if (payload.slug !== undefined && typeof row.slug === 'string' && row.slug !== payload.slug)
    return null

  return { ...row, isPreview: true }
}

/**
 * The published page at `path` on a site, or null. Only `status='published'`
 * rows with a past `published_at` serve - a draft or scheduled page is
 * invisible here unless a valid HMAC-signed `previewToken` is provided.
 */
export async function resolvePublishedPage(
  siteId: number,
  rawPath: string,
  options?: ResolvePublishedPageOptions,
): Promise<PublishedPage | null> {
  if (options?.previewToken) {
    const preview = await resolvePreviewPage(siteId, rawPath, options.previewToken, options.previewSecret)
    if (preview)
      return preview
  }

  const db = await getDb()
  const path = normalizePath(rawPath)

  const row = await db
    .selectFrom(cmsTableRef('pages'))
    .where('site_id', '=', siteId)
    .where('path', '=', path)
    .where('status', '=', 'published')
    .select(['id', 'site_id', 'title', 'path', 'template', 'meta_description', 'blocks', 'published_at'])
    .executeTakeFirst() as RawPageRow | undefined

  if (!row)
    return null

  // Enforce published_at <= now so future-dated / scheduled rows never serve publicly.
  if (row.published_at) {
    const parsed = parseSqlDateTime(row.published_at) ?? new Date(row.published_at)
    const publishedMs = parsed.getTime()
    if (Number.isNaN(publishedMs) || publishedMs > Date.now())
      return null
  }

  return toPublishedPage(row, false)
}

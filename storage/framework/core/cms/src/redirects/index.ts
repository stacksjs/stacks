import { formatDate } from '@stacksjs/orm'
import { getDb } from '../database'

export type RedirectStatusCode = 301 | 302 | 307 | 308 | 410

export const VALID_REDIRECT_STATUS_CODES: ReadonlySet<RedirectStatusCode> = new Set([301, 302, 307, 308, 410])

export interface ResolvedRedirect {
  toPath: string
  statusCode: RedirectStatusCode
}

export interface DetailedResolvedRedirect extends ResolvedRedirect {
  id: number
  fromPath: string
  matchedWildcard: boolean
  hits: number
}

export interface ResolveRedirectOptions {
  /** Increment the redirect's hit counter when matched. Defaults to false. */
  trackHit?: boolean
}

export interface CreateRedirectInput {
  fromPath: string
  toPath?: string
  statusCode?: RedirectStatusCode
  source?: string
}

interface RawRedirectRow {
  id: number
  site_id?: number
  from_path: string
  to_path: string | null
  status_code: number
  hits?: number | null
}

function normalizeStatusCode(code: number | undefined | null): RedirectStatusCode {
  if (code === 301 || code === 302 || code === 307 || code === 308 || code === 410)
    return code
  return 301
}

function splitPathAndQuery(rawPath: string): { pathname: string, search: string } {
  const queryIndex = rawPath.indexOf('?')
  if (queryIndex === -1)
    return { pathname: rawPath, search: '' }
  return {
    pathname: rawPath.slice(0, queryIndex) || '/',
    search: rawPath.slice(queryIndex),
  }
}

function appendSearchQuery(toPath: string, search: string): string {
  if (!toPath || !search || search === '?')
    return toPath
  const queryPart = search.startsWith('?') ? search.slice(1) : search
  if (!queryPart)
    return toPath
  return toPath.includes('?') ? `${toPath}&${queryPart}` : `${toPath}?${queryPart}`
}

function normalizeRedirectPath(path: string): string {
  const collapsed = path.replace(/\/+/g, '/')
  const rooted = collapsed.startsWith('/') ? collapsed : `/${collapsed}`
  return rooted.length > 1 && rooted.endsWith('/') ? rooted.slice(0, -1) : rooted
}

/**
 * Match a wildcard redirect rule such as `/blog/*` -> `/articles/*` (or
 * `/articles/$1`). Returns the rewritten destination path when matched,
 * or null if the pattern does not match.
 */
function matchWildcardRedirect(fromPattern: string, toTemplate: string, requestPath: string): { toPath: string, specificity: number } | null {
  if (!fromPattern.endsWith('/*') && fromPattern !== '*')
    return null

  if (fromPattern === '*') {
    const captured = requestPath.replace(/^\/+/, '')
    return { toPath: applyWildcardTarget(toTemplate, captured), specificity: 0 }
  }

  const prefix = fromPattern.slice(0, -1) // e.g. `/blog/`
  const base = fromPattern.slice(0, -2) // e.g. `/blog`

  if (requestPath === base) {
    return { toPath: applyWildcardTarget(toTemplate, ''), specificity: prefix.length }
  }

  if (!requestPath.startsWith(prefix))
    return null

  const captured = requestPath.slice(prefix.length)
  return { toPath: applyWildcardTarget(toTemplate, captured), specificity: prefix.length }
}

function applyWildcardTarget(toTemplate: string, captured: string): string {
  if (!toTemplate)
    return ''

  let replaced = toTemplate
  if (replaced.includes('*')) {
    replaced = replaced.replace('*', () => captured)
  }
  else if (replaced.includes('$1')) {
    replaced = replaced.replace('$1', () => captured)
  }

  // Collapse double slashes produced when captured is empty (e.g. `/articles/` -> `/articles`),
  // while preserving external URLs like `https://example.com/...`.
  if (/^https?:\/\//i.test(replaced)) {
    const sepIndex = replaced.indexOf('://')
    const scheme = replaced.slice(0, sepIndex)
    const rest = replaced.slice(sepIndex + 3)
    const cleanedRest = rest.replace(/\/+/g, '/')
    return `${scheme}://${cleanedRest.endsWith('/') && cleanedRest.length > 1 ? cleanedRest.slice(0, -1) : cleanedRest}`
  }

  return normalizeRedirectPath(replaced)
}

function isMissingColumnError(err: unknown): boolean {
  const msg = String((err as { message?: string } | null)?.message ?? '').toLowerCase()
  return msg.includes('no such column')
    || msg.includes('unknown column')
    || (msg.includes('column') && msg.includes('does not exist'))
}

/**
 * Increment the hit counter on a matched redirect row. Gracefully no-ops
 * when the `hits` column has not been migrated onto the `redirects` table.
 */
export async function recordRedirectHit(target: number | { siteId: number, fromPath: string }): Promise<boolean> {
  const db = await getDb()
  const now = formatDate(new Date())

  try {
    let row: { id: number, hits?: number | null } | undefined
    if (typeof target === 'number') {
      row = await db
        .selectFrom('redirects')
        .where('id', '=', target)
        .select(['id', 'hits'])
        .executeTakeFirst() as { id: number, hits?: number | null } | undefined
    }
    else {
      row = await db
        .selectFrom('redirects')
        .where('site_id', '=', target.siteId)
        .where('from_path', '=', target.fromPath)
        .select(['id', 'hits'])
        .executeTakeFirst() as { id: number, hits?: number | null } | undefined
    }

    if (!row)
      return false

    const nextHits = Number(row.hits ?? 0) + 1
    try {
      await db
        .updateTable('redirects')
        .set({ hits: nextHits, last_hit_at: now, updated_at: now } as Record<string, unknown>)
        .where('id', '=', row.id)
        .execute()
    }
    catch (err) {
      if (!isMissingColumnError(err))
        throw err
      // Fallback if `hits` exists without `last_hit_at`.
      await db
        .updateTable('redirects')
        .set({ hits: nextHits, updated_at: now } as Record<string, unknown>)
        .where('id', '=', row.id)
        .execute()
    }

    return true
  }
  catch (err) {
    if (isMissingColumnError(err))
      return false
    throw err
  }
}

/**
 * Resolve a redirect for a missed path on a site, returning full metadata
 * (including `id`, `fromPath`, `matchedWildcard`, `hits`), or null.
 *
 * Exact matches always win over wildcard rules; among wildcard rules
 * (`/blog/*` -> `/articles/*`), the longest (most specific) prefix wins.
 */
export async function resolveRedirectDetailed(
  siteId: number,
  rawPath: string,
  options: ResolveRedirectOptions = {},
): Promise<DetailedResolvedRedirect | null> {
  const db = await getDb()
  const { pathname, search } = splitPathAndQuery(rawPath)
  const path = normalizeRedirectPath(pathname)

  // 1. Try exact match first.
  const exact = await db
    .selectFrom('redirects')
    .where('site_id', '=', siteId)
    .where('from_path', '=', path)
    .selectAll()
    .executeTakeFirst() as RawRedirectRow | undefined

  if (exact) {
    const statusCode = normalizeStatusCode(exact.status_code)
    const toPath = statusCode === 410 ? '' : appendSearchQuery(String(exact.to_path ?? ''), search)
    let hits = Number(exact.hits ?? 0)
    if (options.trackHit) {
      const recorded = await recordRedirectHit(Number(exact.id))
      if (recorded)
        hits += 1
    }
    return {
      id: Number(exact.id),
      fromPath: exact.from_path,
      toPath,
      statusCode,
      matchedWildcard: false,
      hits,
    }
  }

  // 2. Fallback to wildcard/prefix matches (`from_path` ending in `*`).
  const wildcards = await db
    .selectFrom('redirects')
    .where('site_id', '=', siteId)
    .where('from_path', 'like', '%*')
    .selectAll()
    .execute() as RawRedirectRow[]

  let best: { row: RawRedirectRow, toPath: string, specificity: number } | null = null
  for (const row of wildcards) {
    const matched = matchWildcardRedirect(row.from_path, String(row.to_path ?? ''), path)
    if (!matched)
      continue
    if (!best || matched.specificity > best.specificity)
      best = { row, toPath: matched.toPath, specificity: matched.specificity }
  }

  if (!best)
    return null

  const statusCode = normalizeStatusCode(best.row.status_code)
  const toPath = statusCode === 410 ? '' : appendSearchQuery(best.toPath, search)
  let hits = Number(best.row.hits ?? 0)
  if (options.trackHit) {
    const recorded = await recordRedirectHit(Number(best.row.id))
    if (recorded)
      hits += 1
  }

  return {
    id: Number(best.row.id),
    fromPath: best.row.from_path,
    toPath,
    statusCode,
    matchedWildcard: true,
    hits,
  }
}

/** Look up a redirect for a missed path on a site, or null. */
export async function resolveRedirect(
  siteId: number,
  path: string,
  options: ResolveRedirectOptions = {},
): Promise<ResolvedRedirect | null> {
  const detailed = await resolveRedirectDetailed(siteId, path, options)
  if (!detailed)
    return null

  return {
    toPath: detailed.toPath,
    statusCode: detailed.statusCode,
  }
}

/**
 * Create or replace a manual/rule redirect (supports 301, 302, 307, 308, 410
 * and prefix wildcards like `/blog/*` -> `/articles/*`).
 */
export async function createRedirect(siteId: number, input: CreateRedirectInput): Promise<void> {
  const statusCode = input.statusCode ?? 301
  if (!VALID_REDIRECT_STATUS_CODES.has(statusCode))
    throw new Error(`Invalid redirect status code: ${String(statusCode)}. Supported: 301, 302, 307, 308, 410`)

  const fromPath = input.fromPath === '*' ? '*' : normalizeRedirectPath(input.fromPath)
  const toPath = statusCode === 410
    ? ''
    : (input.toPath ?? '')

  if (statusCode !== 410 && !toPath)
    throw new Error('Redirect toPath is required for non-410 redirects')

  const db = await getDb()
  const now = formatDate(new Date())

  await db.transaction(async (trx: any) => {
    await trx
      .deleteFrom('redirects')
      .where('site_id', '=', siteId)
      .where('from_path', '=', fromPath)
      .execute()

    await trx
      .insertInto('redirects')
      .values({
        site_id: siteId,
        from_path: fromPath,
        to_path: toPath,
        status_code: statusCode,
        source: input.source ?? 'manual',
        created_at: now,
        updated_at: now,
      })
      .execute()
  })
}

export interface PathMove {
  fromPath: string
  toPath: string
  statusCode?: RedirectStatusCode
}

/**
 * Record redirects for a set of path moves (a slug change plus every
 * descendant it dragged along) inside an atomic transaction. Upserts: a later
 * move overwrites an older redirect from the same path, and a redirect that
 * would point at itself is skipped. Also drops any old redirect TO a path that
 * just became a source, so chains collapse instead of loop.
 */
export async function recordSlugChangeRedirects(siteId: number, moves: PathMove[]): Promise<void> {
  const validMoves = moves.filter(move => move.fromPath && move.fromPath !== move.toPath)
  if (validMoves.length === 0)
    return

  const db = await getDb()
  const now = formatDate(new Date())

  await db.transaction(async (trx: any) => {
    for (const move of validMoves) {
      const statusCode = normalizeStatusCode(move.statusCode ?? 301)

      // A page moving back onto a path that previously redirected away from it
      // makes that redirect wrong - remove it.
      await trx
        .deleteFrom('redirects')
        .where('site_id', '=', siteId)
        .where('from_path', '=', move.toPath)
        .execute()

      await trx
        .deleteFrom('redirects')
        .where('site_id', '=', siteId)
        .where('from_path', '=', move.fromPath)
        .execute()

      // Any existing redirect pointing AT the old path follows the move, so a
      // twice-renamed page keeps one-hop redirects.
      await trx
        .updateTable('redirects')
        .set({ to_path: move.toPath, updated_at: now })
        .where('site_id', '=', siteId)
        .where('to_path', '=', move.fromPath)
        .execute()

      await trx
        .insertInto('redirects')
        .values({
          site_id: siteId,
          from_path: move.fromPath,
          to_path: move.toPath,
          status_code: statusCode,
          source: 'slug-change',
          created_at: now,
          updated_at: now,
        })
        .execute()
    }
  })
}

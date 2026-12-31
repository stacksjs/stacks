import type { CmsDatabaseHandle } from '../database'
import { getDatabaseRuntime, getDb } from '../database'
import { formatDate } from '../dates'
import { cmsTable, cmsTableRef } from '../tables'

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

export type RedirectSource = 'manual' | 'slug-change'

export interface CreateRedirectInput {
  fromPath: string
  toPath?: string
  statusCode?: RedirectStatusCode
  source?: RedirectSource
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
  // Strip CR/LF/NUL from query strings so header injection via Location is impossible
  const sanitized = search.replace(/[\r\n\0]/g, '')
  const queryPart = sanitized.startsWith('?') ? sanitized.slice(1) : sanitized
  if (!queryPart)
    return toPath

  return toPath.includes('?') ? `${toPath}&${queryPart}` : `${toPath}?${queryPart}`
}

function normalizeRedirectPath(path: string): string {
  const collapsed = path.replace(/\/+/g, '/')
  const rooted = collapsed.startsWith('/') ? collapsed : `/${collapsed}`
  return rooted.length > 1 && rooted.endsWith('/') ? rooted.slice(0, -1) : rooted
}

function assertNoControlChars(value: string, field: string): void {
  if (/[\r\n\0]/.test(value))
    throw new Error(`Redirect ${field} contains forbidden CR/LF/NUL characters`)
}

function validateAndNormalizeFromPath(rawFromPath: string): string {
  if (typeof rawFromPath !== 'string' || !rawFromPath.trim())
    throw new Error('Redirect fromPath is required')

  assertNoControlChars(rawFromPath, 'fromPath')
  const trimmed = rawFromPath.trim()
  return trimmed === '*' ? '*' : normalizeRedirectPath(trimmed)
}

function validateAndNormalizeToPath(rawToPath: string): string {
  if (typeof rawToPath !== 'string' || !rawToPath.trim())
    throw new Error('Redirect toPath is required for non-410 redirects')

  assertNoControlChars(rawToPath, 'toPath')
  const trimmed = rawToPath.trim()

  // Reject protocol-relative cross-origin URLs (`//evil.com`) and backslash tricks (`\\evil.com`)
  if (trimmed.startsWith('//') || trimmed.startsWith('\\'))
    throw new Error(`Redirect toPath cannot be a protocol-relative URL: ${JSON.stringify(rawToPath)}`)

  // Reject dangerous URI schemes (`javascript:`, `data:`, `vbscript:`, `file:`, etc.)
  const schemeCandidate = trimmed.replace(/[\s\u0000-\u001F]+/g, '').toLowerCase()
  if (/^(?:javascript|data|vbscript|file):/.test(schemeCandidate))
    throw new Error(`Redirect toPath uses a forbidden URI scheme: ${JSON.stringify(rawToPath)}`)

  if (/^https?:\/\//i.test(trimmed)) {
    let parsed: URL

    try {
      parsed = new URL(trimmed)
    }
    catch {
      throw new Error(`Redirect toPath is not a valid URL: ${JSON.stringify(rawToPath)}`)
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
      throw new Error(`Redirect toPath uses an unsupported protocol: ${parsed.protocol}`)

    return trimmed
  }

  // Reject unknown schemes before the first `/` (e.g. `ftp:foo`, `blob:https://...`)
  const firstSlash = trimmed.indexOf('/')
  const firstColon = trimmed.indexOf(':')
  if (firstColon !== -1 && (firstSlash === -1 || firstColon < firstSlash))
    throw new Error(`Redirect toPath uses an unsupported URI scheme: ${JSON.stringify(rawToPath)}`)

  const { pathname, search } = splitPathAndQuery(trimmed)
  return `${normalizeRedirectPath(pathname)}${search}`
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

  const safeCaptured = captured.replace(/[\r\n\0]/g, '')
  let replaced = toTemplate.replace(/[\r\n\0]/g, '')

  if (replaced.includes('*')) {
    replaced = replaced.replace('*', () => safeCaptured)
  }
  else if (replaced.includes('$1')) {
    replaced = replaced.replace('$1', () => safeCaptured)
  }

  // Collapse double slashes produced when captured is empty (e.g. `/articles/` -> `/articles`),
  // while preserving external URL origin strictly against `@host` / `//host` hijacking.
  if (/^https?:\/\//i.test(toTemplate.trim())) {
    let expectedOrigin: string

    try {
      expectedOrigin = new URL(toTemplate.trim().replace(/\*|\$1/g, '')).origin
    }
    catch {
      return ''
    }

    const sepIndex = replaced.indexOf('://')
    const scheme = replaced.slice(0, sepIndex)
    const rest = replaced.slice(sepIndex + 3)
    const cleanedRest = rest.replace(/\/+/g, '/')
    const candidate = `${scheme}://${cleanedRest.endsWith('/') && cleanedRest.length > 1 ? cleanedRest.slice(0, -1) : cleanedRest}`

    try {
      if (new URL(candidate).origin !== expectedOrigin)
        return ''
    }
    catch {
      return ''
    }

    return candidate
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
 * Atomically increment the hit counter on a matched redirect row in SQL
 * (`hits = COALESCE(hits, 0) + 1`). Gracefully no-ops when the `hits` column
 * has not been migrated onto the `redirects` table.
 */
export async function recordRedirectHit(target: number | { siteId: number, fromPath: string }): Promise<boolean> {
  const { db, isPostgresWire, mutationCount, resolvedDatabaseDriver } = await getDatabaseRuntime()
  const now = formatDate(new Date())
  const isPg = isPostgresWire(resolvedDatabaseDriver())
  const ph = (index: number): string => (isPg ? `$${index}` : '?')
  const redirectsTable = cmsTable('redirects')

  const runAtomicIncrement = async (withLastHitAt: boolean): Promise<boolean> => {
    const setClause = withLastHitAt
      ? `hits = COALESCE(hits, 0) + 1, last_hit_at = ${ph(1)}, updated_at = ${ph(2)}`
      : `hits = COALESCE(hits, 0) + 1, updated_at = ${ph(1)}`
    const setParams: unknown[] = withLastHitAt ? [now, now] : [now]

    if (typeof target === 'number') {
      const idIdx = setParams.length + 1
      const result = await db.unsafe(
        `UPDATE ${redirectsTable} SET ${setClause} WHERE id = ${ph(idIdx)}`,
        [...setParams, target],
      )
      return mutationCount(result) > 0
    }

    const siteIdx = setParams.length + 1
    const fromIdx = setParams.length + 2
    const result = await db.unsafe(
      `UPDATE ${redirectsTable} SET ${setClause} WHERE site_id = ${ph(siteIdx)} AND from_path = ${ph(fromIdx)}`,
      [...setParams, target.siteId, target.fromPath],
    )
    return mutationCount(result) > 0
  }

  try {
    try {
      return await runAtomicIncrement(true)
    }
    catch (err) {
      if (!isMissingColumnError(err))
        throw err
      // Fallback if `hits` exists without `last_hit_at`.
      return await runAtomicIncrement(false)
    }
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
    .selectFrom(cmsTableRef('redirects'))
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
    .selectFrom(cmsTableRef('redirects'))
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

  const fromPath = validateAndNormalizeFromPath(input.fromPath)
  const toPath = statusCode === 410
    ? ''
    : validateAndNormalizeToPath(input.toPath ?? '')

  // Detect direct self-loop before touching the database.
  const targetComparable = statusCode === 410 || /^https?:\/\//i.test(toPath)
    ? null
    : normalizeRedirectPath(splitPathAndQuery(toPath).pathname)

  if (targetComparable !== null && targetComparable === fromPath)
    throw new Error(`Redirect loop detected: "${fromPath}" cannot redirect to itself`)

  const db = await getDb()
  const now = formatDate(new Date())

  await db.transaction(async (trx) => {
    // Detect cyclic redirect chains (e.g. /a -> /b, /b -> /c, creating /c -> /a).
    if (targetComparable !== null) {
      const existing = await trx
        .selectFrom(cmsTableRef('redirects'))
        .where('site_id', '=', siteId)
        .select(['from_path', 'to_path', 'status_code'])
        .execute() as Array<{ from_path: string, to_path: string | null, status_code: number }>

      const edges = new Map<string, string>()

      for (const row of existing) {
        if (row.status_code === 410 || !row.to_path || /^https?:\/\//i.test(row.to_path))
          continue

        edges.set(
          row.from_path === '*' ? '*' : normalizeRedirectPath(row.from_path),
          normalizeRedirectPath(splitPathAndQuery(row.to_path).pathname),
        )
      }

      edges.set(fromPath, targetComparable)

      let cursor: string | undefined = targetComparable
      const visited = new Set<string>([fromPath])
      let steps = 0

      while (cursor !== undefined && steps < 64) {
        if (visited.has(cursor))
          throw new Error(`Redirect cycle detected: "${fromPath}" -> "${toPath}" creates a loop`)

        visited.add(cursor)
        cursor = edges.get(cursor)
        steps++
      }
    }

    await trx
      .deleteFrom(cmsTableRef('redirects'))
      .where('site_id', '=', siteId)
      .where('from_path', '=', fromPath)
      .execute()

    await trx
      .insertInto(cmsTableRef('redirects'))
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
export async function recordSlugChangeRedirects(siteId: number, moves: PathMove[], existingTrx?: CmsDatabaseHandle): Promise<void> {
  const validMoves = moves
    .filter(move => move.fromPath && move.toPath)
    .map(move => ({
      fromPath: validateAndNormalizeFromPath(move.fromPath),
      toPath: validateAndNormalizeToPath(move.toPath),
      statusCode: move.statusCode,
    }))
    .filter(move => move.fromPath !== move.toPath)
  if (validMoves.length === 0)
    return

  const now = formatDate(new Date())

  const applyMoves = async (trx: CmsDatabaseHandle): Promise<void> => {
    for (const move of validMoves) {
      const statusCode = normalizeStatusCode(move.statusCode ?? 301)

      // A page moving back onto a path that previously redirected away from it
      // makes that redirect wrong - remove it.
      await trx
        .deleteFrom(cmsTableRef('redirects'))
        .where('site_id', '=', siteId)
        .where('from_path', '=', move.toPath)
        .execute()

      await trx
        .deleteFrom(cmsTableRef('redirects'))
        .where('site_id', '=', siteId)
        .where('from_path', '=', move.fromPath)
        .execute()

      // Any existing redirect pointing AT the old path follows the move, so a
      // twice-renamed page keeps one-hop redirects.
      await trx
        .updateTable(cmsTableRef('redirects'))
        .set({ to_path: move.toPath, updated_at: now })
        .where('site_id', '=', siteId)
        .where('to_path', '=', move.fromPath)
        .execute()

      await trx
        .insertInto(cmsTableRef('redirects'))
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
  }

  if (existingTrx) {
    await applyMoves(existingTrx)
    return
  }

  const db = await getDb()
  await db.transaction(applyMoves)
}

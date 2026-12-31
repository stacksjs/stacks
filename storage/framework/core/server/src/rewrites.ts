/**
 * Paths the API process answers under a DIFFERENT path.
 *
 * `proxy.paths` already forwards a root path to the API, but it forwards the
 * path unchanged, which only helps when the API registered that same URL.
 * `routes/api.ts` carries an `/api` prefix, so a handler whose public home is
 * the site root — `/sitemap.xml`, `/rss.xml`, `/.well-known/*` — is registered
 * as `/api/sitemap.xml` and the root path 404s. There is no way to spell that
 * with the existing options: `proxy` cannot change the path, and a redirect
 * sends the client somewhere else instead of answering where it asked.
 *
 * A rewrite is server-side and invisible to the client: the URL in the address
 * bar (and in a crawler's index) stays the one that was requested.
 *
 * Kept separate from `redirects.ts` deliberately. They look alike and are not:
 * a redirect is an answer telling the client to go elsewhere, a rewrite is the
 * server fetching from elsewhere and answering as itself.
 */

/** Anything under this belongs to the API already and is never rewritten. */
const PROTECTED_PREFIX = '/api/'

export interface RewriteRule {
  /** The incoming path, normalised: leading slash, no trailing slash. */
  from: string
  /** The path to ask the API for instead. */
  to: string
  /**
   * True when written as `/prefix*`, claiming every path starting with it and
   * appending the remainder to `to`.
   *
   * Needed for the chunked case — `/sitemap-trails-1.xml` through
   * `-24.xml` are one rule, not twenty-four, and the count changes with the
   * size of the table behind them.
   */
  prefix: boolean
}

export type RewriteRules = Map<string, RewriteRule>

export type RewriteConfig = Record<string, string>

function normalizePath(value: string): string {
  const path = String(value).trim()
  if (!path.startsWith('/'))
    return ''

  return path.length > 1 && path.endsWith('/') ? path.replace(/\/+$/, '') : path
}

/**
 * Normalise app configuration into the map the resolver reads.
 *
 * Resolved once at boot, for the same reason the redirect table is: config
 * overrides arrive asynchronously, so a per-request read answers differently
 * depending on how far boot has got.
 *
 * Invalid entries are dropped rather than thrown on — a malformed rewrite must
 * not stop a site booting — and so is a rule that rewrites a path to itself,
 * which would otherwise proxy the views server to the API and back.
 */
const slashBoundaryRules = new WeakSet<RewriteRule>()

export function resolveRewriteRules(input: RewriteConfig = {}): RewriteRules {
  const rules: RewriteRules = new Map()

  for (const [rawFrom, rawTo] of Object.entries(input ?? {})) {
    const prefix = rawFrom.endsWith('*')
    const slashBoundary = rawFrom.endsWith('/*')
    const from = normalizePath(prefix ? rawFrom.slice(0, -1) : rawFrom)
    if (!from || typeof rawTo !== 'string')
      continue

    // A rewrite FROM an /api path is meaningless: it is already there.
    if (from === PROTECTED_PREFIX.slice(0, -1) || from.startsWith(PROTECTED_PREFIX))
      continue

    const to = normalizePath(prefix && rawTo.endsWith('*') ? rawTo.slice(0, -1) : rawTo)
    if (!to || to === from)
      continue

    const rule: RewriteRule = { from, to, prefix }
    if (slashBoundary)
      slashBoundaryRules.add(rule)

    // Keep exact and prefix rules that share a base path (e.g. `/blog` and
    // `/blog/*`) from clobbering each other in the map, while preserving plain
    // `rules.get(from)` lookups when only one is declared.
    const existing = rules.get(from)

    if (!existing) {
      rules.set(from, rule)
    }
    else if (!prefix && existing.prefix) {
      rules.set(`${from}*`, existing)
      rules.set(from, rule)
    }
    else if (prefix && !existing.prefix) {
      rules.set(`${from}*`, rule)
    }
    else {
      rules.set(from, rule)
    }
  }

  return rules
}

/**
 * The path to ask the API for, or undefined when nothing matches.
 *
 * An exact rule always wins over a prefix one, and the longest prefix wins
 * among those — so a specific path can be carved out of a subtree that is
 * otherwise rewritten wholesale.
 */
interface RewritePrefixIndex {
  size: number
  byFirstSegment: Map<string, RewriteRule[]>
  nonBoundary: RewriteRule[]
  rootRules: RewriteRule[]
}

const rewriteIndexCache = new WeakMap<RewriteRules, RewritePrefixIndex>()

function rewriteFirstSegment(path: string): string {
  if (path.length <= 1)
    return ''

  const nextSlash = path.indexOf('/', 1)
  return nextSlash === -1 ? path.slice(1) : path.slice(1, nextSlash)
}

function getRewriteIndex(rules: RewriteRules): RewritePrefixIndex {
  const cached = rewriteIndexCache.get(rules)
  if (cached && cached.size === rules.size)
    return cached

  const byFirstSegment = new Map<string, RewriteRule[]>()
  const nonBoundary: RewriteRule[] = []
  const rootRules: RewriteRule[] = []

  for (const rule of rules.values()) {
    if (!rule.prefix)
      continue

    if (!slashBoundaryRules.has(rule)) {
      nonBoundary.push(rule)
      continue
    }

    if (rule.from === '/') {
      rootRules.push(rule)
      continue
    }

    const seg = rewriteFirstSegment(rule.from)
    let bucket = byFirstSegment.get(seg)

    if (!bucket) {
      bucket = []
      byFirstSegment.set(seg, bucket)
    }

    bucket.push(rule)
  }

  const byLengthDesc = (a: RewriteRule, b: RewriteRule) => b.from.length - a.from.length
  for (const bucket of byFirstSegment.values())
    bucket.sort(byLengthDesc)
  nonBoundary.sort(byLengthDesc)
  rootRules.sort(byLengthDesc)

  const index: RewritePrefixIndex = { size: rules.size, byFirstSegment, nonBoundary, rootRules }
  rewriteIndexCache.set(rules, index)
  return index
}

export function resolveRewrite(pathname: string, rules?: RewriteRules): string | undefined {
  if (!rules || rules.size === 0)
    return undefined

  const path = normalizePath(pathname)
  if (!path || path === PROTECTED_PREFIX.slice(0, -1) || path.startsWith(PROTECTED_PREFIX))
    return undefined

  const exact = rules.get(path)
  if (exact && !exact.prefix)
    return exact.to

  const index = getRewriteIndex(rules)
  let best: RewriteRule | undefined

  const bucket = index.byFirstSegment.get(rewriteFirstSegment(path))

  if (bucket) {
    for (let i = 0; i < bucket.length; i++) {
      const rule = bucket[i]!

      if (path === rule.from || path.startsWith(`${rule.from}/`)) {
        best = rule
        break
      }
    }
  }

  for (let i = 0; i < index.nonBoundary.length; i++) {
    const rule = index.nonBoundary[i]!
    if (best && rule.from.length <= best.from.length)
      break

    if (path.startsWith(rule.from)) {
      best = rule
      break
    }
  }

  if (!best && index.rootRules.length > 0 && path.startsWith('/'))
    best = index.rootRules[0]

  if (!best)
    return undefined

  const remainder = best.from === '/' ? (path === '/' ? '' : path) : path.slice(best.from.length)
  if (!remainder)
    return best.to
  if (best.to === '/' && remainder.startsWith('/'))
    return remainder

  return `${best.to.endsWith('/') && remainder.startsWith('/') ? best.to.slice(0, -1) : best.to}${remainder}`
}

/** A one-line summary for the dev server's boot output. */
export function describeRewriteRules(rules: RewriteRules): string {
  if (!rules || rules.size === 0)
    return ''

  return [...rules.values()]
    .map(rule => `${rule.from}${rule.prefix ? '*' : ''} → ${rule.to}${rule.prefix ? '*' : ''}`)
    .join(', ')
}

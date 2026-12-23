import process from 'node:process'

/** The names that mean "not deployed": a developer's machine and a test run. */
const UNDEPLOYED = new Set(['', 'local', 'test', 'testing'])

/** The names a developer's machine runs under. */
const DEVELOPER = new Set([...UNDEPLOYED, 'development', 'dev'])

/** The names search engines may index. An unset one is included: it says nothing. */
const INDEXABLE = new Set([...UNDEPLOYED, 'production', 'prod', 'live'])

const normalized = (name: string | undefined): string => (name ?? '').trim().toLowerCase()

/**
 * Whether `APP_ENV` names an environment that is deployed.
 *
 * Asked by exclusion, because a project names its own environments: a list of
 * production, staging and development left `qa`, `preview` and `stage` without
 * a zero-downtime cutover and guessing at the API's port.
 */
export function isDeployedEnvironment(name: string | undefined = process.env.APP_ENV): boolean {
  return !UNDEPLOYED.has(normalized(name))
}

/** Whether `APP_ENV` (or `NODE_ENV`) could be a developer's own machine. */
export function isDeveloperEnvironment(name: string | undefined = process.env.APP_ENV || process.env.NODE_ENV): boolean {
  return DEVELOPER.has(normalized(name))
}

/**
 * The response header rules with one that keeps this environment out of
 * search results, unless it is production or `app.seo.index` says otherwise.
 *
 * A staging site is the same pages at another address. Indexed, it competes
 * with production for its own searches. A header rather than a `Disallow` in
 * robots.txt: a crawler that may not fetch a page never learns it should not
 * list it.
 */
export function withIndexingRule(
  rules: Record<string, Record<string, string>> | undefined,
  index: boolean | undefined,
  name: string | undefined = process.env.APP_ENV,
): Record<string, Record<string, string>> | undefined {
  if (index ?? INDEXABLE.has(normalized(name)))
    return rules
  // First, so a rule of the app's own for the same header still wins.
  const { '/*': everywhere, ...others } = rules ?? {}
  return { '/*': { 'X-Robots-Tag': 'noindex, nofollow', ...everywhere }, ...others }
}

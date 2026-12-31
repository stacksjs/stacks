import type { DeploymentSiteKind } from '@stacksjs/types'
import process from 'node:process'
import { ACCESS_HEADER, createAccessToken, requiresPasswordProtection } from '@stacksjs/router/password-protection'

interface SiteAuth {
  enabled?: boolean
  username?: string
  password?: string
  realm?: string
}

export interface ProtectableSite {
  domain?: string | string[]
  path?: string
  start?: string
  auth?: SiteAuth
  healthCheck?: { path?: string, [key: string]: unknown }
  env?: Record<string, unknown>
  [key: string]: unknown
}

type Sites = Record<string, ProtectableSite | null | undefined>

/** `required`, as the config proxy types it. */
type Required = boolean | readonly (string | undefined)[]

export interface SiteProtectionOptions<TSite extends ProtectableSite = ProtectableSite> {
  /** The environment being deployed, as `buddy deploy` names it. */
  environment: string
  /** `config.security.passwordProtection`. */
  settings?: { password?: string, username?: string, required?: Required }
  resolveSiteKind: (site: TSite) => DeploymentSiteKind
}

export interface SiteProtection<TSite extends ProtectableSite = ProtectableSite> {
  sites: Record<string, TSite | null | undefined>
  /** Why this deploy may not go out. Empty when it may. */
  problems: string[]
  /** The sites a visitor needs the password for. */
  protected: string[]
  /** Public sites that stay open because their config says so. */
  open: string[]
}

/** Whether config/security.ts asks for a password in this environment. */
export function protectionRequired(required: Required | undefined, environment: string): boolean {
  return requiresPasswordProtection(Array.isArray(required) ? required.filter((name): name is string => Boolean(name)) : required as boolean | undefined, environment)
}

/** The framework's own health route. It answers without the password. */
const HEALTH_PATH = '/up'

const text = (value: unknown): string => typeof value === 'string' ? value.trim() : ''

/** Whether a site's start command runs a server that asks for the password itself. */
function runsStacksServer(site: ProtectableSite): boolean {
  return /runtime\/production\/|\bbuddy\b[^&|;]*\bserve\b/.test(text(site.start))
}

function healthReachable<TSite extends ProtectableSite>(site: TSite): TSite {
  const path = text(site.healthCheck?.path)
  if (!path || path === HEALTH_PATH)
    return site
  // The deploy asks for this path with no credentials and takes a 401 for a
  // failed release. `/` is swapped for the framework's own health route,
  // because letting it through would open the home page.
  if (path === '/')
    return runsStacksServer(site) ? { ...site, healthCheck: { ...site.healthCheck, path: HEALTH_PATH } } : site

  const allowed = text(site.env?.APP_ACCESS_ALLOW)
  return { ...site, env: { ...site.env, APP_ACCESS_ALLOW: [allowed, path.split('?')[0]].filter(Boolean).join(',') } }
}

/**
 * Carry an environment's password to everything the deploy publishes.
 *
 * The Stacks servers read `APP_ACCESS_PASSWORD` and ask for it themselves.
 * Nothing else a project deploys does: a built docs site, a PHP app and a
 * proxied service are answered by the gateway, so the password goes on the
 * gateway's route for them. A bucket has no way to ask at all, and publishing
 * one from a protected environment would put its pages in the open, so that
 * deploy is refused.
 *
 * A site opts out with `auth: { enabled: false }`, or with an empty
 * `APP_ACCESS_PASSWORD` in its own `env`.
 */
export function protectSites<TSite extends ProtectableSite>(
  sites: Record<string, TSite | null | undefined>,
  options: SiteProtectionOptions<TSite>,
): SiteProtection<TSite> {
  const { environment, settings } = options
  const result: SiteProtection<TSite> = { sites: {}, problems: [], protected: [], open: [] }
  const required = protectionRequired(settings?.required, environment)
  let missing = false

  for (const [name, site] of Object.entries(sites) as Array<[string, TSite | null | undefined]>) {
    result.sites[name] = site
    if (!site)
      continue

    const kind = options.resolveSiteKind(site)
    if (kind === 'redirect')
      continue

    const own = site.env?.APP_ACCESS_PASSWORD
    const optedOut = site.auth?.enabled === false || (own !== undefined && !text(own))
    const password = text(own) || text(settings?.password)
    const isPublic = [site.domain].flat().some(domain => text(domain))

    if (optedOut && !required) {
      if (password || own !== undefined) {
        result.sites[name] = { ...site, env: { ...site.env, APP_ACCESS_PASSWORD: '' } }
        if (isPublic && password)
          result.open.push(name)
      }
      continue
    }

    if (!password) {
      missing ||= required
      continue
    }

    if (kind === 'bucket') {
      result.problems.push(`Site '${name}' is published to a bucket, which cannot ask for a password. Add \`deploy: 'server'\` to it so it is served from your server, or \`auth: { enabled: false }\` to leave it public.`)
      continue
    }

    if (isPublic)
      result.protected.push(name)

    if (kind === 'server-app') {
      result.sites[name] = healthReachable(site)
      continue
    }

    if (!site.auth?.password) {
      const username = text(site.auth?.username) || text(site.env?.APP_ACCESS_USERNAME) || text(settings?.username)
      result.sites[name] = { ...site, auth: { ...site.auth, ...(username ? { username } : {}), password } }
    }
  }

  if (missing)
    result.problems.unshift(missingPasswordProblem(environment))
  return result
}

export function missingPasswordProblem(environment: string): string {
  return `config/security.ts requires a password for ${environment}, and it has none. Set one with: buddy protect ${environment}`
}

/**
 * Why an environment with a password cannot deploy serverless on AWS, or
 * undefined when it can: its pages go to S3 behind CloudFront, where no
 * Stacks server is in front of them to ask.
 */
export function serverlessProtectionProblem(environment: string, password: string | undefined, required: Required | undefined): string | undefined {
  if (!text(password))
    return protectionRequired(required, environment) ? missingPasswordProblem(environment) : undefined

  return `${environment} is password protected, and a serverless AWS deploy publishes its pages to S3 and CloudFront, which cannot ask for the password. Deploy it in server mode (\`mode: 'server'\` in config/cloud.ts), or remove the password with: buddy protect ${environment} --off`
}

/**
 * Headers that let the deploy's own health check past the password, from the
 * target environment loaded into this process. Without them a healthy release
 * answers 401, and the deploy rolls it back. Empty when there is no password.
 */
export function healthCheckHeaders(settings?: { password?: string }): Record<string, string> {
  const password = text(process.env.APP_ACCESS_PASSWORD) || text(settings?.password)
  return password ? { [ACCESS_HEADER]: createAccessToken({ expiresIn: 300, password }) } : {}
}

/**
 * The edge cache settings of an environment with a password: nothing is held.
 *
 * The edge keeps one copy per address and hands it to everyone. An image
 * cached for a visitor with the password would be served to those without it,
 * and the redirect sent to one without it would be served to those who have
 * it. The configured settings apply again on the first deploy after
 * `buddy protect <environment> --off`.
 */
export function uncachedEdge<TCache extends object>(cache: TCache | undefined): TCache & { assetExtensions: string[], documentEdgeTtl: number } {
  return { ...cache as TCache, assetExtensions: [], documentEdgeTtl: 0 }
}

/** The public addresses of the sites that should ask for the password. */
export function protectedAddresses(protection: Pick<SiteProtection, 'sites' | 'protected'>, onlySite?: string): string[] {
  const addresses = new Set<string>()

  for (const name of protection.protected) {
    if (onlySite && name !== onlySite)
      continue

    const site = protection.sites[name] as ProtectableSite

    for (const domain of [site.domain].flat()) {
      if (text(domain) && !text(domain).includes('*'))
        addresses.add(`https://${text(domain)}${text(site.path) || '/'}`)
    }
  }

  return [...addresses]
}

/**
 * Ask each address for its page with no credentials, and return the ones that
 * gave it. The configuration can say a site is protected while something in
 * front of it, or a site that runs a server of its own, still answers.
 */
export async function findOpenAddresses(addresses: readonly string[], options: { fetcher?: typeof fetch, timeoutMs?: number } = {}): Promise<string[]> {
  const fetcher = options.fetcher ?? fetch
  const answers = await Promise.all(addresses.map(async (address) => {
    try {
      const response = await fetcher(address, { redirect: 'manual', signal: AbortSignal.timeout(options.timeoutMs ?? 5000) })
      await response.body?.cancel()
      return response.ok
    }
    catch {
      // Not reachable yet is the reachability probe's business.
      return false
    }
  }))
  return addresses.filter((_, index) => answers[index])
}

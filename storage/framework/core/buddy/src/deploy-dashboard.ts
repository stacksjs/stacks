import type { DashboardDeployOptions, DashboardOptions } from '@stacksjs/types'

/** What the panel's two sites are called in a deploy. `dashboard` is ts-cloud's own. */
export const DASHBOARD_SITE = 'admin'
export const DASHBOARD_API_SITE = 'admin-api'

interface PanelSite {
  root?: string
  domain?: string | string[]
  start?: string
  port?: number
  preStart?: Array<string | { command?: string, cmd?: string, [key: string]: unknown }>
  env?: Record<string, unknown>
  [key: string]: unknown
}

interface PanelCloudConfig {
  sites?: Record<string, PanelSite | null | undefined>
  infrastructure?: { compute?: { proxy?: { cdn?: object } } }
}

/** The part of `infrastructure.compute.proxy.cdn` this file reads. */
interface PanelCdn {
  frontedHosts?: readonly string[]
  cloudflare?: { cache?: { documentEdgeTtl?: number } }
}

const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*$/i
const API_START = /\bserve[/:]api\b/
/** Installing the release's packages is the panel's to do; migrating is the main site's. */
const INSTALLS = /^\s*(?:\S*\/)?(?:bun|pantry)\s+(?:install|i)\b/

function settings(deploy: DashboardDeployOptions, sites: Record<string, PanelSite | null | undefined>): DashboardDeployOptions {
  const refuse = (problem: string): never => {
    throw new Error(`config/dashboard.ts deploy: ${problem}`)
  }
  if (typeof deploy.domain !== 'string' || !HOSTNAME.test(deploy.domain))
    refuse('domain must be a hostname, such as admin.example.com.')

  for (const key of ['port', 'apiPort'] as const) {
    if (!Number.isInteger(deploy[key]) || deploy[key] < 1 || deploy[key] > 65535)
      refuse(`${key} must be a port that is free on the server.`)
  }

  if (deploy.port === deploy.apiPort)
    refuse('port and apiPort must differ.')

  for (const [name, site] of Object.entries(sites)) {
    if (name === DASHBOARD_SITE || name === DASHBOARD_API_SITE)
      refuse(`config/cloud.ts already declares a site named '${name}'. Rename it, or remove \`deploy\` to publish the panel yourself.`)
    if (site?.port === deploy.port || site?.port === deploy.apiPort)
      refuse(`port ${site?.port} is already the port of site '${name}'.`)
    if ([site?.domain].flat().includes(deploy.domain))
      refuse(`${deploy.domain} is already the domain of site '${name}'.`)
  }

  return deploy
}

/** Put the panel behind the CDN with the site it belongs to, when its zone is the same and pages are not kept there. */
function frontPanel<Config extends PanelCloudConfig>(config: Config, domain: string, siteDomain: string): Config {
  const compute = config.infrastructure?.compute
  const cdn = compute?.proxy?.cdn as PanelCdn | undefined
  const hosts = cdn?.frontedHosts
  if (!hosts?.includes(siteDomain) || hosts.includes(domain))
    return config

  const zone = siteDomain.split('.').slice(-2).join('.')
  // The edge hands one copy of a page to everyone, and these are staff pages.
  if (!domain.endsWith(`.${zone}`) || cdn?.cloudflare?.cache?.documentEdgeTtl !== 0)
    return config

  return {
    ...config,
    infrastructure: {
      ...config.infrastructure,
      compute: { ...compute, proxy: { ...compute!.proxy, cdn: { ...cdn, frontedHosts: [...hosts, domain] } } },
    },
  }
}

/**
 * Add the admin panel to a deploy, from `dashboard.deploy`.
 *
 * Two processes beside the public site: the panel, and an API of its own on
 * loopback. The public API is not reused, because it would then have to mount
 * the staff routes on the public address. Both take the main site's release
 * root and environment, so they open the same database, and differ only where
 * they must.
 *
 * The panel has its own sign-in, so it does not ask for the environment's
 * password as well.
 */
export function withDashboardSites<Config extends PanelCloudConfig>(config: Config, dashboard: DashboardOptions | undefined): Config {
  const declared = dashboard?.deploy
  if (!declared || dashboard?.enabled === false)
    return config

  const sites = config.sites ?? {}
  const deploy = settings(declared, sites)
  const main = Object.values(sites).find(site => typeof site?.start === 'string' && site.domain && !API_START.test(site.start))
  if (!main)
    throw new Error('config/dashboard.ts deploy: config/cloud.ts has no site that runs the app, so there is nothing to publish the panel beside.')

  const siteDomain = String([main.domain].flat()[0])
  const origin = `https://${deploy.domain}`
  const { scheduler: _scheduler, start: _start, port: _port, path: _path, aliases: _aliases, healthCheck: _health, queues: _queues, ...shared } = main
  const base = {
    ...shared,
    preStart: (main.preStart ?? []).filter(step => INSTALLS.test(typeof step === 'string' ? step : step.command ?? step.cmd ?? '')),
    auth: { enabled: false },
  }
  const env = {
    ...main.env,
    ...deploy.env,
    APP_URL: origin,
    // Where a link to the public site goes: "View blog", a published post.
    FRONTEND_APP_URL: main.env?.FRONTEND_APP_URL || `https://${siteDomain}`,
    DASHBOARD_URL: origin,
    PORT_API: String(deploy.apiPort),
    API_URL: `http://127.0.0.1:${deploy.apiPort}`,
    APP_ACCESS_PASSWORD: '',
    STACKS_DEFAULT_ROUTES: 'auth,dashboard',
  }
  const { domain: _domain, ...internal } = base

  return frontPanel({
    ...config,
    sites: {
      ...sites,
      [DASHBOARD_SITE]: {
        ...base,
        domain: deploy.domain,
        path: '/',
        start: 'bun --smol node_modules/@stacksjs/actions/dist/serve/dashboard.js',
        port: deploy.port,
        memoryHigh: deploy.memoryHigh ?? '384M',
        memoryMax: deploy.memoryMax ?? '640M',
        env,
      },
      [DASHBOARD_API_SITE]: {
        ...internal,
        start: 'bun --smol node_modules/@stacksjs/actions/dist/serve/api.js',
        port: deploy.apiPort,
        memoryHigh: deploy.api?.memoryHigh ?? '192M',
        memoryMax: deploy.api?.memoryMax ?? '384M',
        env: { ...env },
      },
    },
  }, deploy.domain, siteDomain)
}

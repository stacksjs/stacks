/**
 * Laravel Forge Cloud Driver (stacksjs/stacks#303)
 *
 * Provides a typed HTTP client for the Laravel Forge v1 REST API
 * (`https://forge.laravel.com/api/v1`) for managing Forge-provisioned servers,
 * sites, deploy scripts, environment variables, Let's Encrypt certificates,
 * and background daemons, plus a bridge (`toSshDeployTarget`) that adapts a
 * Forge server into Stacks's declarative SSH deploy target.
 */

export interface ForgeClientOptions {
  readonly apiToken?: string
  readonly baseUrl?: string
  readonly fetch?: (url: string, init?: RequestInit) => Promise<Response>
  readonly signal?: AbortSignal
}

export interface ForgeServer {
  readonly id: number
  readonly name: string
  readonly ipAddress: string
  readonly privateIpAddress?: string | null
  readonly provider?: string
  readonly region?: string
  readonly size?: string
  readonly sshPort?: number
  readonly isReady?: boolean
  readonly revoked?: boolean
}

export interface ForgeCreateServerInput {
  readonly provider: 'ocean2' | 'linode' | 'vultr2' | 'aws' | 'hetzner' | 'custom'
  readonly credentialId?: number
  readonly name: string
  readonly type?: 'app' | 'web' | 'worker' | 'database' | 'cache' | 'loadbalancer'
  readonly size: string
  readonly region: string
  readonly ubuntuVersion?: string
}

export interface ForgeSite {
  readonly id: number
  readonly serverId: number
  readonly name: string
  readonly directory: string
  readonly status?: string
  readonly quickDeploy?: boolean
  readonly deploymentStatus?: string | null
  readonly repository?: string | null
  readonly repositoryBranch?: string | null
}

export interface ForgeCreateSiteInput {
  readonly domain: string
  readonly projectType?: 'php' | 'html' | 'static' | 'symfony' | 'symfony_dev' | 'symfony_four'
  readonly directory?: string
  readonly isolated?: boolean
  readonly username?: string
  readonly aliases?: readonly string[]
}

export interface ForgeDaemon {
  readonly id: number
  readonly serverId?: number
  readonly command: string
  readonly user: string
  readonly directory?: string | null
  readonly processes: number
  readonly status?: string
}

export interface ForgeCreateDaemonInput {
  readonly command: string
  readonly user?: string
  readonly directory?: string
  readonly processes?: number
  readonly startsecs?: number
  readonly stopwaitsecs?: number
  readonly stopsignal?: string
}

export interface ForgeCertificate {
  readonly id: number
  readonly domain: string
  readonly type?: string
  readonly status?: string
  readonly active?: boolean
}

export interface ForgeSshDeployTarget {
  readonly provider: 'ssh'
  readonly host: string
  readonly user: string
  readonly port: number
  readonly appDir: string
  readonly domain?: string
  readonly forgeServerId: number
  readonly forgeSiteId?: number
}

export class ForgeApiError extends Error {
  readonly statusCode: number
  readonly details?: unknown

  constructor(message: string, statusCode: number, details?: unknown) {
    super(message)
    this.name = 'ForgeApiError'
    this.statusCode = statusCode
    this.details = details
  }
}

function mapServer(raw: Record<string, unknown>): ForgeServer {
  return {
    id: Number(raw.id),
    name: String(raw.name ?? ''),
    ipAddress: String(raw.ip_address ?? raw.ipAddress ?? ''),
    privateIpAddress: typeof raw.private_ip_address === 'string' ? raw.private_ip_address : null,
    provider: typeof raw.provider === 'string' ? raw.provider : undefined,
    region: typeof raw.region === 'string' ? raw.region : undefined,
    size: typeof raw.size === 'string' ? raw.size : undefined,
    sshPort: typeof raw.ssh_port === 'number' ? raw.ssh_port : 22,
    isReady: typeof raw.is_ready === 'boolean' ? raw.is_ready : undefined,
    revoked: typeof raw.revoked === 'boolean' ? raw.revoked : undefined,
  }
}

function mapSite(raw: Record<string, unknown>, fallbackServerId: number): ForgeSite {
  return {
    id: Number(raw.id),
    serverId: Number(raw.server_id ?? fallbackServerId),
    name: String(raw.name ?? ''),
    directory: String(raw.directory ?? '/public'),
    status: typeof raw.status === 'string' ? raw.status : undefined,
    quickDeploy: typeof raw.quick_deploy === 'boolean' ? raw.quick_deploy : undefined,
    deploymentStatus: typeof raw.deployment_status === 'string' ? raw.deployment_status : null,
    repository: typeof raw.repository === 'string' ? raw.repository : null,
    repositoryBranch: typeof raw.repository_branch === 'string' ? raw.repository_branch : null,
  }
}

function mapDaemon(raw: Record<string, unknown>, fallbackServerId?: number): ForgeDaemon {
  return {
    id: Number(raw.id),
    serverId: raw.server_id !== undefined ? Number(raw.server_id) : fallbackServerId,
    command: String(raw.command ?? ''),
    user: String(raw.user ?? 'forge'),
    directory: typeof raw.directory === 'string' ? raw.directory : null,
    processes: Number(raw.processes ?? 1),
    status: typeof raw.status === 'string' ? raw.status : undefined,
  }
}

/**
 * Bridge a Forge-provisioned server (and optional site) into Stacks's
 * declarative `ssh` deploy target shape so `buddy deploy` can deploy directly
 * over SSH without fighting Forge's PHP control-panel model.
 */
export function toSshDeployTarget(
  server: ForgeServer,
  site?: ForgeSite,
  options: { user?: string, appDir?: string } = {},
): ForgeSshDeployTarget {
  const host = server.ipAddress.trim()
  if (!host)
    throw new Error(`Forge server ${server.id} (${server.name}) does not have an IP address yet`)

  const user = (options.user ?? 'forge').trim()
  const domain = site?.name?.trim() || undefined
  const appDir = (options.appDir ?? (domain ? `/home/${user}/${domain}` : `/home/${user}/app`)).trim()

  return {
    provider: 'ssh',
    host,
    user,
    port: server.sshPort ?? 22,
    appDir,
    ...(domain ? { domain } : {}),
    forgeServerId: server.id,
    ...(site ? { forgeSiteId: site.id } : {}),
  }
}

export class ForgeClient {
  private readonly apiToken: string
  private readonly baseUrl: string
  private readonly fetcher: (url: string, init?: RequestInit) => Promise<Response>
  private readonly signal?: AbortSignal

  constructor(options: ForgeClientOptions = {}) {
    const token = (options.apiToken ?? process.env.FORGE_API_TOKEN ?? '').trim()
    if (!token)
      throw new Error('Laravel Forge driver requires FORGE_API_TOKEN or an explicit apiToken')

    this.apiToken = token
    this.baseUrl = (options.baseUrl ?? 'https://forge.laravel.com/api/v1').replace(/\/+$/, '')
    this.fetcher = options.fetch ?? ((url, init) => fetch(url, init))
    this.signal = options.signal
  }

  private async request<T>(
    method: string,
    path: string,
    options: { body?: unknown, expectText?: boolean } = {},
  ): Promise<T> {
    this.signal?.throwIfAborted()
    const url = `${this.baseUrl}${path.startsWith('/') ? path : `/${path}`}`
    const headers: Record<string, string> = {
      'Authorization': `Bearer ${this.apiToken}`,
      'Accept': options.expectText ? 'text/plain, application/json' : 'application/json',
      ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    }

    const response = await this.fetcher(url, {
      method,
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: this.signal,
    })

    const text = await response.text()

    if (!response.ok) {
      let details: unknown = text
      let message = `Forge API ${method} ${path} failed (HTTP ${response.status})`

      if (text) {
        try {
          const parsed = JSON.parse(text) as Record<string, unknown>
          details = parsed
          if (typeof parsed.message === 'string' && parsed.message.trim())
            message = `Forge API ${method} ${path} failed (HTTP ${response.status}): ${parsed.message}`
        }
        catch {
          // Keep raw response text in details.
        }
      }

      throw new ForgeApiError(message, response.status, details)
    }

    if (options.expectText)
      return text as T
    if (!text)
      return {} as T

    return JSON.parse(text) as T
  }

  async listServers(): Promise<ForgeServer[]> {
    const res = await this.request<{ servers?: Array<Record<string, unknown>> }>('GET', '/servers')
    return (res.servers ?? []).map(mapServer)
  }

  async getServer(serverId: number): Promise<ForgeServer> {
    const res = await this.request<{ server?: Record<string, unknown> }>('GET', `/servers/${serverId}`)
    if (!res.server)
      throw new ForgeApiError(`Forge server ${serverId} not returned`, 404, res)

    return mapServer(res.server)
  }

  async createServer(input: ForgeCreateServerInput): Promise<ForgeServer> {
    if (!input.name.trim()) throw new Error('Forge server name is required')

    const res = await this.request<{ server?: Record<string, unknown> }>('POST', '/servers', {
      body: {
        provider: input.provider,
        ...(input.credentialId !== undefined ? { credential_id: input.credentialId } : {}),
        name: input.name.trim(),
        type: input.type ?? 'app',
        size: input.size,
        region: input.region,
        ...(input.ubuntuVersion ? { ubuntu_version: input.ubuntuVersion } : {}),
      },
    })
    if (!res.server)
      throw new ForgeApiError('Forge createServer did not return a server object', 502, res)

    return mapServer(res.server)
  }

  async rebootServer(serverId: number): Promise<void> {
    await this.request('POST', `/servers/${serverId}/reboot`)
  }

  async listSites(serverId: number): Promise<ForgeSite[]> {
    const res = await this.request<{ sites?: Array<Record<string, unknown>> }>('GET', `/servers/${serverId}/sites`)
    return (res.sites ?? []).map(s => mapSite(s, serverId))
  }

  async getSite(serverId: number, siteId: number): Promise<ForgeSite> {
    const res = await this.request<{ site?: Record<string, unknown> }>('GET', `/servers/${serverId}/sites/${siteId}`)
    if (!res.site)
      throw new ForgeApiError(`Forge site ${siteId} not returned`, 404, res)

    return mapSite(res.site, serverId)
  }

  async createSite(serverId: number, input: ForgeCreateSiteInput): Promise<ForgeSite> {
    if (!input.domain.trim()) throw new Error('Forge site domain is required')

    const res = await this.request<{ site?: Record<string, unknown> }>('POST', `/servers/${serverId}/sites`, {
      body: {
        domain: input.domain.trim(),
        project_type: input.projectType ?? 'html',
        directory: input.directory ?? '/public',
        ...(input.isolated !== undefined ? { isolated: input.isolated } : {}),
        ...(input.username ? { username: input.username } : {}),
        ...(input.aliases?.length ? { aliases: [...input.aliases] } : {}),
      },
    })
    if (!res.site)
      throw new ForgeApiError('Forge createSite did not return a site object', 502, res)

    return mapSite(res.site, serverId)
  }

  async getDeployScript(serverId: number, siteId: number): Promise<string> {
    return this.request<string>('GET', `/servers/${serverId}/sites/${siteId}/deployment/script`, { expectText: true })
  }

  async updateDeployScript(serverId: number, siteId: number, content: string, autoSource = true): Promise<void> {
    await this.request('PUT', `/servers/${serverId}/sites/${siteId}/deployment/script`, {
      body: { content, auto_source: autoSource },
    })
  }

  async triggerDeploy(serverId: number, siteId: number): Promise<void> {
    await this.request('POST', `/servers/${serverId}/sites/${siteId}/deployment/deploy`)
  }

  async getDeployLog(serverId: number, siteId: number): Promise<string> {
    return this.request<string>('GET', `/servers/${serverId}/sites/${siteId}/deployment/log`, { expectText: true })
  }

  async enableQuickDeploy(serverId: number, siteId: number): Promise<void> {
    await this.request('POST', `/servers/${serverId}/sites/${siteId}/deployment`)
  }

  async disableQuickDeploy(serverId: number, siteId: number): Promise<void> {
    await this.request('DELETE', `/servers/${serverId}/sites/${siteId}/deployment`)
  }

  async getEnv(serverId: number, siteId: number): Promise<string> {
    return this.request<string>('GET', `/servers/${serverId}/sites/${siteId}/env`, { expectText: true })
  }

  async updateEnv(serverId: number, siteId: number, content: string): Promise<void> {
    await this.request('PUT', `/servers/${serverId}/sites/${siteId}/env`, {
      body: { content },
    })
  }

  async obtainLetsEncryptCertificate(serverId: number, siteId: number, domains: readonly string[]): Promise<ForgeCertificate> {
    const clean = domains.map(d => d.trim()).filter(Boolean)
    if (clean.length === 0)
      throw new Error('At least one domain is required to obtain a Let\'s Encrypt certificate')

    const res = await this.request<{ certificate?: Record<string, unknown> }>(
      'POST',
      `/servers/${serverId}/sites/${siteId}/certificates/letsencrypt`,
      { body: { domains: clean } },
    )
    const cert = res.certificate ?? {}
    return {
      id: Number(cert.id ?? 0),
      domain: String(cert.domain ?? clean[0]),
      type: typeof cert.type === 'string' ? cert.type : 'letsencrypt',
      status: typeof cert.status === 'string' ? cert.status : undefined,
      active: typeof cert.active === 'boolean' ? cert.active : undefined,
    }
  }

  async listDaemons(serverId: number): Promise<ForgeDaemon[]> {
    const res = await this.request<{ daemons?: Array<Record<string, unknown>> }>('GET', `/servers/${serverId}/daemons`)
    return (res.daemons ?? []).map(d => mapDaemon(d, serverId))
  }

  async createDaemon(serverId: number, input: ForgeCreateDaemonInput): Promise<ForgeDaemon> {
    if (!input.command.trim()) throw new Error('Forge daemon command is required')

    const res = await this.request<{ daemon?: Record<string, unknown> }>('POST', `/servers/${serverId}/daemons`, {
      body: {
        command: input.command.trim(),
        user: input.user ?? 'forge',
        ...(input.directory ? { directory: input.directory } : {}),
        processes: input.processes ?? 1,
        ...(input.startsecs !== undefined ? { startsecs: input.startsecs } : {}),
        ...(input.stopwaitsecs !== undefined ? { stopwaitsecs: input.stopwaitsecs } : {}),
        ...(input.stopsignal ? { stopsignal: input.stopsignal } : {}),
      },
    })
    if (!res.daemon)
      throw new ForgeApiError('Forge createDaemon did not return a daemon object', 502, res)

    return mapDaemon(res.daemon, serverId)
  }

  async restartDaemon(serverId: number, daemonId: number): Promise<void> {
    await this.request('POST', `/servers/${serverId}/daemons/${daemonId}/restart`)
  }
}

export function createForgeClient(options: ForgeClientOptions = {}): ForgeClient {
  return new ForgeClient(options)
}

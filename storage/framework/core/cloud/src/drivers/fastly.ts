/**
 * Fastly CDN Driver (stacksjs/stacks#265)
 *
 * Provider-agnostic CDN driver for Fastly (`https://api.fastly.com`):
 * fronts origins hosted on any cloud or SSH provider, declaratively
 * reconciles Fastly VCL services (domains, origins/backends, healthchecks,
 * validation, and activation), and integrates with `@stacksjs/cloud`'s
 * `purgeCdn()` via `fastlyPurger()` for URL, Surrogate-Key tag, and full
 * service cache purges.
 */

import type { CdnPurgeBatchResult, CdnPurgeKind, CdnPurger } from '../cdn-purge'

export interface FastlyClientOptions {
  readonly apiKey?: string
  readonly baseUrl?: string
  readonly fetch?: (url: string, init?: RequestInit) => Promise<Response>
  readonly signal?: AbortSignal
}

export interface FastlyServiceSummary {
  readonly id: string
  readonly name: string
  readonly type: string
  readonly activeVersion?: number
  readonly latestVersion?: number
}

export interface FastlyBackendSpec {
  readonly name: string
  readonly address: string
  readonly port?: number
  readonly useSsl?: boolean
  readonly sslCertHostname?: string
  readonly sslSniHostname?: string
  readonly shield?: string
  readonly healthcheck?: string
  readonly firstByteTimeoutMs?: number
}

export interface FastlyHealthcheckSpec {
  readonly name: string
  readonly host: string
  readonly path: string
  readonly method?: 'HEAD' | 'GET'
  readonly expectedResponse?: number
  readonly checkIntervalMs?: number
  readonly timeoutMs?: number
}

export interface FastlyServiceSpec {
  readonly serviceId?: string
  readonly name: string
  readonly comment?: string
  readonly domains: readonly string[]
  readonly backends: readonly FastlyBackendSpec[]
  readonly healthchecks?: readonly FastlyHealthcheckSpec[]
  readonly activate?: boolean
}

export interface FastlyReconcileResult {
  readonly serviceId: string
  readonly createdService: boolean
  readonly version: number
  readonly domains: readonly string[]
  readonly backends: readonly string[]
  readonly healthchecks: readonly string[]
  readonly activated: boolean
}

export interface FastlyPurgeOptions {
  readonly soft?: boolean
}

export class FastlyApiError extends Error {
  readonly statusCode: number
  readonly details?: unknown

  constructor(message: string, statusCode: number, details?: unknown) {
    super(message)
    this.name = 'FastlyApiError'
    this.statusCode = statusCode
    this.details = details
  }
}

export interface FastlyPurgeClient {
  purgeUrl: (url: string, options?: FastlyPurgeOptions) => Promise<{ id?: string, status: string }>
  purgeKeys: (serviceId: string, keys: readonly string[], options?: FastlyPurgeOptions) => Promise<Record<string, string>>
  purgeAll: (serviceId: string) => Promise<{ status: string }>
}

export interface FastlyPurgerOptions {
  readonly client: FastlyPurgeClient
  readonly serviceId: string
  /** Surrogate keys per batch call (Fastly accepts up to 256). @default 256 */
  readonly batchSize?: number
  /** Use soft purge (`Fastly-Soft-Purge: 1`) instead of hard purge. @default false */
  readonly soft?: boolean
  readonly maxCallsPerMinute?: number
  readonly sleep?: (ms: number) => Promise<void>
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const step = Number.isFinite(size) && size >= 1 ? Math.floor(size) : 1
  const out: T[][] = []
  for (let i = 0; i < items.length; i += step)
    out.push(items.slice(i, i + step))
  return out
}

function createPacer(minIntervalMs: number, sleep: (ms: number) => Promise<void>): () => Promise<void> {
  let nextAllowedAt = 0
  return async () => {
    const now = Date.now()
    const scheduledAt = Math.max(now, nextAllowedAt)
    nextAllowedAt = scheduledAt + minIntervalMs
    const wait = scheduledAt - now
    if (wait > 0)
      await sleep(wait)
  }
}

function mapService(raw: Record<string, unknown>): FastlyServiceSummary {
  const versions = Array.isArray(raw.versions) ? raw.versions as Array<Record<string, unknown>> : []
  const active = versions.find(v => v.active === true)
  const latest = versions.reduce<number | undefined>((max, v) => {
    const num = typeof v.number === 'number' ? v.number : undefined
    return num !== undefined && (max === undefined || num > max) ? num : max
  }, undefined)
  return {
    id: String(raw.id ?? ''),
    name: String(raw.name ?? ''),
    type: String(raw.type ?? 'vcl'),
    activeVersion: typeof active?.number === 'number' ? active.number : undefined,
    latestVersion: latest,
  }
}

export class FastlyCdnClient implements FastlyPurgeClient {
  private readonly apiKey: string
  private readonly baseUrl: string
  private readonly fetcher: (url: string, init?: RequestInit) => Promise<Response>
  private readonly signal?: AbortSignal

  constructor(options: FastlyClientOptions = {}) {
    const key = (options.apiKey ?? process.env.FASTLY_API_KEY ?? '').trim()
    if (!key)
      throw new Error('Fastly CDN driver requires FASTLY_API_KEY or an explicit apiKey')

    this.apiKey = key
    this.baseUrl = (options.baseUrl ?? 'https://api.fastly.com').replace(/\/+$/, '')
    this.fetcher = options.fetch ?? ((url, init) => fetch(url, init))
    this.signal = options.signal
  }

  private async request<T>(
    method: string,
    pathOrUrl: string,
    options: { body?: Record<string, unknown>, headers?: Record<string, string>, absolute?: boolean } = {},
  ): Promise<T> {
    this.signal?.throwIfAborted()
    const url = options.absolute
      ? pathOrUrl
      : `${this.baseUrl}${pathOrUrl.startsWith('/') ? pathOrUrl : `/${pathOrUrl}`}`

    const headers: Record<string, string> = {
      'Fastly-Key': this.apiKey,
      'Accept': 'application/json',
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers ?? {}),
    }

    const response = await this.fetcher(url, {
      method,
      headers,
      body: options.body ? JSON.stringify(options.body) : undefined,
      signal: this.signal,
    })

    const text = await response.text()
    let parsed: unknown = {}

    if (text) {
      try { parsed = JSON.parse(text) }
      catch { parsed = { detail: text } }
    }

    if (!response.ok) {
      const obj = (parsed && typeof parsed === 'object') ? parsed as Record<string, unknown> : {}
      const detail = String(obj.detail ?? obj.msg ?? obj.message ?? `HTTP ${response.status}`)
      throw new FastlyApiError(`Fastly API ${method} ${pathOrUrl} failed (HTTP ${response.status}): ${detail}`, response.status, parsed)
    }

    return parsed as T
  }

  async listServices(): Promise<FastlyServiceSummary[]> {
    const res = await this.request<Array<Record<string, unknown>>>('GET', '/service')
    return (Array.isArray(res) ? res : []).map(mapService)
  }

  async getService(serviceId: string): Promise<FastlyServiceSummary> {
    const res = await this.request<Record<string, unknown>>('GET', `/service/${encodeURIComponent(serviceId)}/details`)
    return mapService(res)
  }

  async createService(name: string, comment?: string): Promise<FastlyServiceSummary> {
    if (!name.trim()) throw new Error('Fastly service name is required')

    const res = await this.request<Record<string, unknown>>('POST', '/service', {
      body: {
        name: name.trim(),
        type: 'vcl',
        ...(comment ? { comment } : {}),
      },
    })
    return mapService(res)
  }

  async cloneVersion(serviceId: string, version: number): Promise<number> {
    const res = await this.request<{ number: number }>('PUT', `/service/${encodeURIComponent(serviceId)}/version/${version}/clone`)
    return Number(res.number)
  }

  async upsertDomain(serviceId: string, version: number, domain: string): Promise<void> {
    const clean = domain.trim()
    if (!clean) throw new Error('Fastly domain name cannot be blank')

    try {
      await this.request('PUT', `/service/${encodeURIComponent(serviceId)}/version/${version}/domain/${encodeURIComponent(clean)}`, {
        body: { name: clean },
      })
    }
    catch (error) {
      if (error instanceof FastlyApiError && error.statusCode === 404) {
        await this.request('POST', `/service/${encodeURIComponent(serviceId)}/version/${version}/domain`, {
          body: { name: clean },
        })
        return
      }

      throw error
    }
  }

  async upsertBackend(serviceId: string, version: number, backend: FastlyBackendSpec): Promise<void> {
    if (!backend.name.trim() || !backend.address.trim())
      throw new Error('Fastly backend requires both name and address')

    const payload = {
      name: backend.name.trim(),
      address: backend.address.trim(),
      port: backend.port ?? (backend.useSsl === false ? 80 : 443),
      use_ssl: backend.useSsl ?? true,
      ...(backend.sslCertHostname ? { ssl_cert_hostname: backend.sslCertHostname } : {}),
      ...(backend.sslSniHostname ? { ssl_sni_hostname: backend.sslSniHostname } : {}),
      ...(backend.shield ? { shield: backend.shield } : {}),
      ...(backend.healthcheck ? { healthcheck: backend.healthcheck } : {}),
      ...(backend.firstByteTimeoutMs !== undefined ? { first_byte_timeout: backend.firstByteTimeoutMs } : {}),
    }

    try {
      await this.request('PUT', `/service/${encodeURIComponent(serviceId)}/version/${version}/backend/${encodeURIComponent(payload.name)}`, {
        body: payload,
      })
    }
    catch (error) {
      if (error instanceof FastlyApiError && error.statusCode === 404) {
        await this.request('POST', `/service/${encodeURIComponent(serviceId)}/version/${version}/backend`, {
          body: payload,
        })
        return
      }

      throw error
    }
  }

  async upsertHealthcheck(serviceId: string, version: number, check: FastlyHealthcheckSpec): Promise<void> {
    if (!check.name.trim() || !check.host.trim())
      throw new Error('Fastly healthcheck requires name and host')

    const payload = {
      name: check.name.trim(),
      host: check.host.trim(),
      path: check.path.startsWith('/') ? check.path : `/${check.path}`,
      method: check.method ?? 'HEAD',
      expected_response: check.expectedResponse ?? 200,
      check_interval: check.checkIntervalMs ?? 15_000,
      timeout: check.timeoutMs ?? 5_000,
    }

    try {
      await this.request('PUT', `/service/${encodeURIComponent(serviceId)}/version/${version}/healthcheck/${encodeURIComponent(payload.name)}`, {
        body: payload,
      })
    }
    catch (error) {
      if (error instanceof FastlyApiError && error.statusCode === 404) {
        await this.request('POST', `/service/${encodeURIComponent(serviceId)}/version/${version}/healthcheck`, {
          body: payload,
        })
        return
      }

      throw error
    }
  }

  async validateVersion(serviceId: string, version: number): Promise<{ status: string, errors: string[], warnings: string[] }> {
    const res = await this.request<{ status?: string, errors?: string[], warnings?: string[], msg?: string }>(
      'GET',
      `/service/${encodeURIComponent(serviceId)}/version/${version}/validate`,
    )
    return {
      status: String(res.status ?? 'ok'),
      errors: Array.isArray(res.errors) ? res.errors.map(String) : [],
      warnings: Array.isArray(res.warnings) ? res.warnings.map(String) : [],
    }
  }

  async activateVersion(serviceId: string, version: number): Promise<void> {
    await this.request('PUT', `/service/${encodeURIComponent(serviceId)}/version/${version}/activate`)
  }

  /**
   * Declaratively create or reconcile a Fastly VCL service fronting origins on
   * any cloud or SSH provider, validate the draft version, and activate it.
   */
  async reconcileService(spec: FastlyServiceSpec): Promise<FastlyReconcileResult> {
    if (spec.domains.length === 0)
      throw new Error('Fastly service reconciliation requires at least one domain')
    if (spec.backends.length === 0)
      throw new Error('Fastly service reconciliation requires at least one backend origin')

    let service: FastlyServiceSummary | undefined
    let createdService = false

    if (spec.serviceId) {
      service = await this.getService(spec.serviceId)
    }
    else {
      const existing = await this.listServices()
      service = existing.find(s => s.name === spec.name)

      if (!service) {
        service = await this.createService(spec.name, spec.comment)
        createdService = true
      }
    }

    const baseVersion = service.activeVersion ?? service.latestVersion ?? 1
    const version = createdService
      ? baseVersion
      : await this.cloneVersion(service.id, baseVersion)

    for (const check of spec.healthchecks ?? [])
      await this.upsertHealthcheck(service.id, version, check)

    for (const domain of spec.domains)
      await this.upsertDomain(service.id, version, domain)

    for (const backend of spec.backends)
      await this.upsertBackend(service.id, version, backend)

    const validation = await this.validateVersion(service.id, version)
    if (validation.status !== 'ok' || validation.errors.length > 0) {
      throw new FastlyApiError(
        `Fastly service ${service.id} version ${version} failed validation: ${validation.errors.join('; ') || validation.status}`,
        422,
        validation,
      )
    }

    const shouldActivate = spec.activate ?? true
    if (shouldActivate)
      await this.activateVersion(service.id, version)

    return {
      serviceId: service.id,
      createdService,
      version,
      domains: [...spec.domains],
      backends: spec.backends.map(b => b.name),
      healthchecks: (spec.healthchecks ?? []).map(h => h.name),
      activated: shouldActivate,
    }
  }

  async purgeUrl(url: string, options: FastlyPurgeOptions = {}): Promise<{ id?: string, status: string }> {
    const res = await this.request<{ id?: string, status?: string }>('PURGE', url, {
      absolute: true,
      headers: options.soft ? { 'Fastly-Soft-Purge': '1' } : undefined,
    })
    return { id: res.id, status: String(res.status ?? 'ok') }
  }

  async purgeKey(serviceId: string, key: string, options: FastlyPurgeOptions = {}): Promise<{ id?: string, status: string }> {
    const res = await this.request<{ id?: string, status?: string }>(
      'POST',
      `/service/${encodeURIComponent(serviceId)}/purge/${encodeURIComponent(key)}`,
      { headers: options.soft ? { 'Fastly-Soft-Purge': '1' } : undefined },
    )
    return { id: res.id, status: String(res.status ?? 'ok') }
  }

  async purgeKeys(serviceId: string, keys: readonly string[], options: FastlyPurgeOptions = {}): Promise<Record<string, string>> {
    const clean = keys.map(k => k.trim()).filter(Boolean)
    if (clean.length === 0)
      return {}

    return this.request<Record<string, string>>(
      'POST',
      `/service/${encodeURIComponent(serviceId)}/purge`,
      {
        headers: {
          'Surrogate-Key': clean.join(' '),
          ...(options.soft ? { 'Fastly-Soft-Purge': '1' } : {}),
        },
      },
    )
  }

  async purgeAll(serviceId: string): Promise<{ status: string }> {
    const res = await this.request<{ status?: string }>('POST', `/service/${encodeURIComponent(serviceId)}/purge_all`)
    return { status: String(res.status ?? 'ok') }
  }
}

export function createFastlyCdnClient(options: FastlyClientOptions = {}): FastlyCdnClient {
  return new FastlyCdnClient(options)
}

/** Purge through Fastly: by URL, by Surrogate-Key cache tag, or everything. */
export function fastlyPurger(options: FastlyPurgerOptions): CdnPurger {
  const size = Number.isFinite(options.batchSize) && options.batchSize! >= 1 ? Math.min(256, Math.floor(options.batchSize!)) : 256
  const maxPerMinute = Number.isFinite(options.maxCallsPerMinute) && options.maxCallsPerMinute! > 0 ? options.maxCallsPerMinute! : 120
  const pace = createPacer(60_000 / maxPerMinute, options.sleep ?? (ms => Bun.sleep(ms)))
  const purgeOpts = options.soft ? { soft: true } : undefined

  const run = async (kind: CdnPurgeKind, items: string[], fn: () => Promise<{ id?: string }>): Promise<CdnPurgeBatchResult> => {
    try {
      await pace()
      const res = await fn()
      return { kind, items, ok: true, ...(res.id ? { id: res.id } : {}) }
    }
    catch (error) {
      return { kind, items, ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  return {
    name: 'fastly',
    async purge(request) {
      const results: CdnPurgeBatchResult[] = []

      if (request.everything) {
        results.push(await run('everything', [], async () => {
          await options.client.purgeAll(options.serviceId)
          return {}
        }))
        return results
      }

      for (const url of request.urls ?? []) {
        const clean = url.trim()

        if (!clean) {
          results.push({ kind: 'url', items: [url], ok: false, error: 'Fastly URL purge requires a non-blank URL.' })
          continue
        }

        results.push(await run('url', [clean], () => options.client.purgeUrl(clean, purgeOpts)))
      }

      for (const batch of chunk(request.tags ?? [], size)) {
        results.push(await run('tag', batch, async () => {
          const ids = await options.client.purgeKeys(options.serviceId, batch, purgeOpts)
          const firstId = Object.values(ids)[0]
          return { id: firstId }
        }))
      }

      if (request.prefixes?.length) {
        results.push({
          kind: 'prefix',
          items: request.prefixes,
          ok: false,
          error: 'Prefix purge is not supported by Fastly; purge by Surrogate-Key tag or URL.',
        })
      }

      return results
    },
  }
}

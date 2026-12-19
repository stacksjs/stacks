/**
 * Zero-dependency OpenAPI 3.1 -> Typed TypeScript Fetch Client SDK Generator.
 *
 * Generates a self-contained TypeScript client supporting path-parameter
 * interpolation, query serialization, `Bearer` and `X-API-Key` auth modes,
 * CSRF headers, `Idempotency-Key`, 204/empty bodies, binary downloads, and
 * typed RFC 9457 `ApiClientError` handling.
 */

export interface SdkOpenApiSpec {
  info?: { title?: string, version?: string }
  paths?: Record<string, Record<string, unknown>>
}

export interface TypeScriptSdkOptions {
  clientName?: string
  pathTypeName?: string
  defaultBaseUrl?: string
  apiKeyHeader?: string
}

// Strict-mode bindings, TypeScript type names and identifiers used by the emitted module.
const reservedNames = new Set(`arguments await break case catch class const continue debugger default delete do else
  enum eval export extends false finally for function if implements import in instanceof interface let new null
  package private protected public return static super switch this throw true try typeof var void while with yield
  any bigint boolean never number object string symbol undefined unknown
  ApiClientError ApiRequestOptions AbortSignal Array Error Headers JSON Object Promise Record Response String
  TypeError URLSearchParams Uint8Array encodeURIComponent fetch globalThis`.split(/\s+/))

function sdkIdentifier(value: string | undefined, fallback: string, used: string[] = []): string {
  let name = value?.replace(/[^A-Za-z0-9_$]/g, '') || fallback
  while (/^\d/.test(name) || reservedNames.has(name) || used.includes(name))
    name = `_${name}`
  return name
}

export function generateTypeScriptSdk(
  spec: SdkOpenApiSpec,
  options: TypeScriptSdkOptions = {},
): string {
  const clientName = sdkIdentifier(options.clientName, 'StacksApiClient')
  const pathTypeName = sdkIdentifier(options.pathTypeName, 'ApiPath', [clientName, `${clientName}Options`])
  const defaultBaseUrl = String(options.defaultBaseUrl ?? 'https://localhost').replace(/\/+$/, '')
  const apiKeyHeader = (options.apiKeyHeader ?? 'X-API-Key').replace(/[\r\n]/g, '')
  const paths = Object.keys(spec.paths ?? {}).sort()
  const pathUnion = paths.length > 0 ? paths.map(p => `  | ${JSON.stringify(p)}`).join('\n') : '  | string'
  const version = String(spec.info?.version ?? '1.0.0').replaceAll('*/', '*\\/')

  return `/**
 * Auto-generated TypeScript SDK (${version}) from OpenAPI 3.1 (${paths.length} paths).
 * Zero runtime dependencies - works in Bun, Node 20+, Cloudflare Workers, and browsers.
 */

export type ${pathTypeName} =
${pathUnion}

export interface ${clientName}Options {
  baseUrl?: string
  token?: string
  authMode?: 'bearer' | 'api-key'
  csrfToken?: string
  fetch?: typeof fetch
}

export interface ApiRequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'
  params?: Record<string, string | number>
  query?: Record<string, string | number | boolean | null | undefined>
  body?: unknown
  idempotencyKey?: string
  /** Overrides request defaults case-insensitively. Configured credentials are applied last. */
  headers?: Record<string, string>
  signal?: AbortSignal
}

export class ApiClientError extends Error {
  readonly status: number
  readonly problem?: Record<string, unknown>
  readonly bodyText: string

  constructor(status: number, message: string, bodyText: string, problem?: Record<string, unknown>) {
    super(message)
    this.name = 'ApiClientError'
    this.status = status
    this.bodyText = bodyText
    this.problem = problem
  }
}

export class ${clientName} {
  private readonly baseUrl: string
  private readonly token?: string
  private readonly authMode: 'bearer' | 'api-key'
  private readonly csrfToken?: string
  private readonly fetcher: typeof fetch

  constructor(options: ${clientName}Options = {}) {
    this.baseUrl = (options.baseUrl ?? ${JSON.stringify(defaultBaseUrl)}).replace(/\\/+$/, '')
    this.token = options.token
    this.authMode = options.authMode ?? 'bearer'
    this.csrfToken = options.csrfToken
    this.fetcher = options.fetch ?? globalThis.fetch.bind(globalThis)
  }

  private resolveUrl(path: ${pathTypeName} | (string & {}), options: ApiRequestOptions): string {
    const params = options.params
    let resolved = String(path).replace(/\\{[^{}]+\\}/g, (placeholder) => {
      const key = placeholder.slice(1, -1)
      const value = params && Object.hasOwn(params, key) ? params[key] : undefined
      if (value === undefined || value === null)
        throw new TypeError(\`Missing path parameter: \${key}\`)
      return encodeURIComponent(String(value))
    })
    if (options.query) {
      const sp = new URLSearchParams()
      for (const [k, v] of Object.entries(options.query)) {
        if (v !== undefined && v !== null)
          sp.set(k, String(v))
      }
      const qs = sp.toString()
      if (qs)
        resolved += (resolved.includes('?') ? '&' : '?') + qs
    }
    return \`\${this.baseUrl}\${resolved}\`
  }

  private buildHeaders(options: ApiRequestOptions, accept = 'application/json'): Headers {
    const headers = new Headers({ Accept: accept })
    if (options.body !== undefined)
      headers.set('Content-Type', 'application/json')
    if (options.idempotencyKey)
      headers.set('Idempotency-Key', options.idempotencyKey)
    if (this.csrfToken)
      headers.set('X-CSRF-Token', this.csrfToken)
    for (const [name, value] of Object.entries(options.headers ?? {}))
      headers.set(name, value)
    if (this.token) {
      if (this.authMode === 'api-key')
        headers.set(${JSON.stringify(apiKeyHeader)}, this.token)
      else
        headers.set('Authorization', \`Bearer \${this.token}\`)
    }
    return headers
  }

  private async throwForError(res: Response, method: string, path: string): Promise<never> {
    const text = await res.text().catch(() => '')
    let problem: Record<string, unknown> | undefined
    try {
      const parsed = JSON.parse(text) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
        problem = parsed as Record<string, unknown>
    }
    catch {}
    const detail = typeof problem?.detail === 'string'
      ? problem.detail
      : typeof problem?.message === 'string'
        ? problem.message
        : text.slice(0, 200)
    throw new ApiClientError(res.status, \`${clientName} \${method} \${path} failed (\${res.status}): \${detail}\`, text, problem)
  }

  private async send(path: string, options: ApiRequestOptions, accept?: string): Promise<Response> {
    const method = options.method ?? (options.body !== undefined ? 'POST' : 'GET')
    const url = this.resolveUrl(path, options)
    const res = await this.fetcher(url, {
      method,
      headers: this.buildHeaders(options, accept),
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: options.signal,
    })
    if (!res.ok)
      await this.throwForError(res, method, String(path))
    return res
  }

  async request<T = unknown>(path: ${pathTypeName} | (string & {}), options: ApiRequestOptions = {}): Promise<T> {
    const res = await this.send(path, options)
    if (res.status === 204 || res.status === 205)
      return undefined as T
    const contentType = res.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
    if (contentType === 'application/json' || contentType?.endsWith('+json')) {
      const raw = await res.text()
      return (raw.trim() ? JSON.parse(raw) : undefined) as T
    }
    return await res.text() as T
  }

  async requestBytes(path: ${pathTypeName} | (string & {}), options: ApiRequestOptions = {}): Promise<Uint8Array> {
    const res = await this.send(path, options, 'application/octet-stream, */*')
    return new Uint8Array(await res.arrayBuffer())
  }
}
`
}

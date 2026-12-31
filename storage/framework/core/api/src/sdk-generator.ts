import type { OpenApiDocument, OpenApiParameter, OpenApiRequestBody, SchemaObject } from './generate-types.js'
import { operationParameters, renderSchemaComponents, resolveOpenApiReference, schemaType } from './generate-types.js'

/**
 * Zero-dependency OpenAPI 3.1 -> Typed TypeScript Fetch Client SDK Generator.
 *
 * Generates a self-contained TypeScript client supporting path-parameter
 * interpolation, query serialization, `Bearer` and `X-API-Key` auth modes,
 * CSRF headers, `Idempotency-Key`, 204/empty bodies, binary downloads, and
 * typed RFC 9457 `ApiClientError` handling.
 */

export interface SdkOpenApiSpec extends OpenApiDocument {
  info?: { title?: string, version?: string }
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
  ApiClientError ApiRequestOptions ApiRequestArgs components AbortSignal Array Blob Error Headers JSON NonNullable Object Promise Record Response String
  TypeError URLSearchParams Uint8Array encodeURIComponent fetch globalThis`.split(/\s+/))

function sdkIdentifier(value: string | undefined, fallback: string, used: string[] = []): string {
  let name = value?.replace(/[^A-Za-z0-9_$]/g, '') || fallback
  while (/^\d/.test(name) || reservedNames.has(name) || used.includes(name))
    name = `_${name}`
  return name
}

const methods = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch'] as const

// A union of argument tuples keeps the path and its options correlated even
// when callers explicitly supply request<T>'s response type.
function requestArguments(document: OpenApiDocument, path: string): string[] {
  const item = document.paths![path]!
  return methods.flatMap((method) => {
    const operation = item[method]
    if (!operation)
      return []

    const parameters = operationParameters(item, operation, document)

    for (const parameter of parameters) {
      if (!['path', 'query', 'header'].includes(parameter.in))
        throw new TypeError(`Unsupported parameter serialization: ${parameter.in} ${parameter.name}`)
    }
    // Some documents include template placeholders without parameter schemas.
    for (const match of path.matchAll(/\{([^{}]+)\}/g)) {
      if (!parameters.some(p => p.in === 'path' && p.name === match[1]))
        parameters.push({ in: 'path', name: match[1]! })
    }

    const fields: string[] = []
    const required = (p: OpenApiParameter) => p.in === 'path' || p.required
    const requestSchema = (schema?: SchemaObject) => schemaType(schema, { document, direction: 'request' })

    for (const [location, group] of [['path', 'params'], ['query', 'query'], ['header', 'headers']]) {
      const entries = parameters.filter(p => p.in === location)
      if (!entries.length)
        continue

      const types = entries.map((p) => {
        const type = requestSchema(p.schema)
        // resolveUrl omits nullish query values even if the key is present.
        const value = required(p) && location === 'query' ? `NonNullable<${type}>` : type
        return `${JSON.stringify(p.name)}${required(p) ? '' : '?'}: ${value}`
      })

      fields.push(`${group}${entries.some(required) ? '' : '?'}: { ${types.join('; ')} }`)
    }

    const body = operation.requestBody && resolveOpenApiReference<OpenApiRequestBody>(operation.requestBody, document)
    const bodyType = Object.values(body?.content ?? {}).map(media => requestSchema(media.schema)).join(' | ') || 'unknown'
    const optional = method === 'get' && !parameters.some(required)
    const args = (...extra: string[]) => `  | [path: ${JSON.stringify(path)}, options${optional ? '?' : ''}: ApiRequestOptions & { ${[...fields, ...extra].join('; ')} }]`

    if (method === 'get' || method === 'head')
      return [args(`method${method === 'get' ? '?' : ''}: '${method.toUpperCase()}'`, 'body?: never')]

    // send() infers POST only for a defined body, otherwise it sends GET.
    const definedBody = `body: (${bodyType}) & ({} | null)`

    if (method === 'post') {
      const withBody = args("method?: 'POST'", definedBody)
      return body?.required ? [withBody] : [withBody, args("method: 'POST'", 'body?: never')]
    }

    return [args(`method: '${method.toUpperCase()}'`, body?.required ? definedBody : `body?: ${bodyType}`)]
  })
}

export function generateTypeScriptSdk(
  spec: SdkOpenApiSpec,
  options: TypeScriptSdkOptions = {},
): string {
  const clientName = sdkIdentifier(options.clientName, 'StacksApiClient', ['ApiRequest'])
  const pathTypeName = sdkIdentifier(options.pathTypeName, 'ApiPath', [clientName, `${clientName}Options`])
  const defaultBaseUrl = String(options.defaultBaseUrl ?? 'https://localhost').replace(/\/+$/, '')
  const apiKeyHeader = (options.apiKeyHeader ?? 'X-API-Key').replace(/[\r\n]/g, '')
  const paths = Object.keys(spec.paths ?? {}).sort()
  const operations = paths.flatMap(path => requestArguments(spec, path))
  const version = String(spec.info?.version ?? '1.0.0').replaceAll('*/', '*\\/')

  return `/**
 * Auto-generated TypeScript SDK (${version}) from OpenAPI 3.1 (${paths.length} paths).
 * Zero runtime dependencies - works in Bun, Node 20+, Cloudflare Workers, and browsers.
 */

${renderSchemaComponents(spec)}

export type ApiRequestArgs =
${operations.join('\n') || '  | [path: never, options?: never]'}

export type ${pathTypeName} = ApiRequestArgs[0]

export interface ${clientName}Options {
  baseUrl?: string
  token?: string
  authMode?: 'bearer' | 'api-key'
  csrfToken?: string
  fetch?: typeof fetch
}

export interface ApiRequestOptions {
  method?: ${methods.map(method => JSON.stringify(method.toUpperCase())).join(' | ')}
  params?: Record<string, string | number | boolean>
  query?: Record<string, string | number | boolean | readonly (string | number | boolean)[] | null | undefined>
  body?: unknown
  idempotencyKey?: string
  /** Overrides request defaults case-insensitively. Configured credentials are applied last. */
  headers?: Record<string, string | number | boolean>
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

  private resolveUrl(path: string, options: ApiRequestOptions): string {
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
        for (const value of Array.isArray(v) ? v : [v]) {
          if (value !== undefined && value !== null)
            sp.append(k, String(value))
        }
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
      headers.set('Content-Type', options.body instanceof Blob ? options.body.type || 'application/octet-stream' : 'application/json')
    if (options.idempotencyKey)
      headers.set('Idempotency-Key', options.idempotencyKey)
    if (this.csrfToken)
      headers.set('X-CSRF-Token', this.csrfToken)
    for (const [name, value] of Object.entries(options.headers ?? {}))
      headers.set(name, String(value))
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
      body: options.body instanceof Blob ? options.body : JSON.stringify(options.body),
      signal: options.signal,
    })
    if (!res.ok)
      await this.throwForError(res, method, String(path))
    return res
  }

  request<T = unknown>(...args: ApiRequestArgs): Promise<T> {
    return this.requestUnchecked<T>(args[0], args[1])
  }

  /** For dynamic paths and operations outside the OpenAPI document. */
  async requestUnchecked<T = unknown>(path: string, options: ApiRequestOptions = {}): Promise<T> {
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

  requestBytes(...args: ApiRequestArgs): Promise<Uint8Array> {
    return this.requestBytesUnchecked(args[0], args[1])
  }

  /** For dynamic downloads outside the OpenAPI document. */
  async requestBytesUnchecked(path: string, options: ApiRequestOptions = {}): Promise<Uint8Array> {
    const res = await this.send(path, options, 'application/octet-stream, */*')
    return new Uint8Array(await res.arrayBuffer())
  }
}
`
}

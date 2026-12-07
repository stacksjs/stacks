/**
 * A local stand-in for the Secureframe API, built from its OpenAPI spec
 * (https://api.secureframe.com/docs, dated version 2023-10-18) for the
 * operations the sync uses. It refuses what the real API documents refusing,
 * so a request that passes here has the documented shape:
 *
 * - every API request carries `Authorization: <key> <secret>`, else 401;
 * - `POST /custom_connections/{id}/data` takes `schema_slug` and an array of
 *   `resource_data` objects, each with its primary `id` (a personnel account
 *   also needs `email` unless the update is `partial`), and answers 202;
 * - `POST /file_uploads` takes `filename`, `byte_size` (at most 32 MB) and the
 *   base64 MD5 `checksum` as query parameters and answers with a storage `url`,
 *   the `headers` to PUT with, and an upload `id`;
 * - storage takes the PUT only with exactly those headers and bytes matching
 *   the declared size and checksum, and never sees the API key;
 * - `POST /tests/{test_id}/evidences` redeems an `upload_id` once;
 * - listings page by `page` and `per_page` (at most 100, and `page * per_page`
 *   at most 10,000), filter with a Lucene `q`, and report `meta.total`;
 * - past the rate limit it answers 429 (see `throttle`).
 */
import { createHash, randomUUID } from 'node:crypto'

export interface FakeRequest {
  method: string
  path: string
  query: Record<string, string>
  authorization: string | null
  json?: unknown
}

export interface FakeTest { id: string, key: string, title: string }
export interface FakeUserAccount { id: string, third_party_id: string, email: string, active: boolean, vendor_name: string }

interface Upload {
  filename: string
  byteSize: number
  checksum: string
  contentType: string
  token: string
  bytes: Uint8Array | null
  redeemed: boolean
}

export interface FakeEvidence {
  id: string
  testId: string
  filename: string
  contentType: string
  bytes: Uint8Array
  activityCompletion: string | null
}

export interface FakeSecureframe {
  url: string
  /** Every request to the API, in order (storage PUTs are in `storageRequests`). */
  requests: FakeRequest[]
  storageRequests: Array<{ headers: Record<string, string>, bytes: number }>
  /** What each publish carried, per request. */
  published: Array<{ connectionId: string, schemaSlug: string, resources: Array<Record<string, unknown>>, partial: boolean }>
  evidences: FakeEvidence[]
  userAccounts: FakeUserAccount[]
  /** Answer the next `count` API requests with 429, with this `Retry-After` when given. */
  throttle: (count: number, retryAfter?: string) => void
  stop: () => void
}

export const MAX_UPLOAD_BYTES = 32 * 1024 * 1024
const MAX_PER_PAGE = 100
const MAX_REACH = 10_000

function problem(status: number, detail: string): Response {
  return Response.json({ errors: [{ status: String(status), detail }] }, { status })
}

/** The Lucene subset the sync sends: `field:"phrase"` or `field:value` terms joined by AND. */
export function luceneTerms(q: string): Array<[string, string]> {
  const terms: Array<[string, string]> = []
  const term = /(\w+):(?:"((?:[^"\\]|\\.)*)"|(\S+))/g
  for (const part of q.split(/\s+AND\s+/)) {
    term.lastIndex = 0
    const match = term.exec(part.trim())
    if (!match || match.index !== 0 || term.lastIndex !== part.trim().length) throw new Error(`unsupported query term "${part}"`)
    terms.push([match[1]!, match[2] !== undefined ? match[2].replace(/\\(.)/g, '$1') : match[3]!])
  }
  return terms
}

function listing<T extends Record<string, unknown>>(rows: T[], query: Record<string, string>, type: string): Response {
  const page = Number(query.page ?? '1')
  const perPage = Math.min(Number(query.per_page ?? String(MAX_PER_PAGE)), MAX_PER_PAGE)
  if (!Number.isInteger(page) || page < 1 || !Number.isInteger(perPage) || perPage < 1)
    return problem(400, 'page and per_page must be 1 or greater')
  if (page * perPage > MAX_REACH)
    return problem(400, 'page multiplied by per_page cannot be more than 10,000')
  let matched = rows
  if (query.q) {
    let terms: Array<[string, string]>
    try {
      terms = luceneTerms(query.q)
    }
    catch (error) {
      return problem(400, (error as Error).message)
    }
    matched = rows.filter(row => terms.every(([field, value]) => String(row[field]) === value))
  }
  const slice = matched.slice((page - 1) * perPage, page * perPage)
  return Response.json({
    data: slice.map(row => ({ id: String(row.id), type, attributes: row })),
    meta: { total: matched.length },
  })
}

export function fakeSecureframe(options: { apiKey: string, apiSecret: string, connections?: string[], tests?: FakeTest[], userAccounts?: FakeUserAccount[] }): FakeSecureframe {
  const connections = new Set(options.connections ?? [])
  const tests = options.tests ?? []
  const uploads = new Map<string, Upload>()
  const byToken = new Map<string, Upload>()
  let throttled = 0
  let retryAfter: string | undefined

  const fake: Omit<FakeSecureframe, 'url' | 'stop'> = {
    requests: [],
    storageRequests: [],
    published: [],
    evidences: [],
    userAccounts: options.userAccounts ?? [],
    throttle: (count, after) => {
      throttled = count
      retryAfter = after
    },
  }

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      const query = Object.fromEntries(url.searchParams)

      // Storage: a signed URL, outside the API and its key.
      const stored = url.pathname.match(/^\/_storage\/([\w-]+)$/)
      if (stored) {
        const headers = Object.fromEntries(req.headers)
        const bytes = new Uint8Array(await req.arrayBuffer())
        fake.storageRequests.push({ headers, bytes: bytes.byteLength })
        const upload = byToken.get(stored[1]!)
        if (req.method !== 'PUT' || !upload) return new Response('NoSuchUpload', { status: 404 })
        if (headers.authorization) return new Response('Storage takes a signed URL, not the API key', { status: 400 })
        if (headers['content-type'] !== upload.contentType || headers['content-md5'] !== upload.checksum)
          return new Response('The headers must be the ones file_uploads returned', { status: 403 })
        if (bytes.byteLength !== upload.byteSize || createHash('md5').update(bytes).digest('base64') !== upload.checksum)
          return new Response('BadDigest: the bytes do not match byte_size and checksum', { status: 400 })
        upload.bytes = bytes
        return new Response(null, { status: 200 })
      }

      const body = req.headers.get('content-type')?.includes('application/json') ? await req.json().catch(() => undefined) : undefined
      fake.requests.push({ method: req.method, path: url.pathname, query, authorization: req.headers.get('authorization'), ...(body === undefined ? {} : { json: body }) })

      if (throttled > 0) {
        throttled--
        return new Response('Too Many Requests', { status: 429, headers: retryAfter === undefined ? {} : { 'Retry-After': retryAfter } })
      }
      if (req.headers.get('authorization') !== `${options.apiKey} ${options.apiSecret}`)
        return problem(401, 'API key and/or secret are invalid')

      const route = `${req.method} ${url.pathname}`
      let match: RegExpMatchArray | null

      if ((match = route.match(/^POST \/custom_connections\/([^/]+)\/data$/))) {
        const connectionId = decodeURIComponent(match[1]!)
        if (!connections.has(connectionId)) return problem(404, 'A custom connection could not be found for the provided ID.')
        const payload = body as { schema_slug?: unknown, resource_data?: unknown, partial?: unknown } | undefined
        if (!payload || typeof payload.schema_slug !== 'string' || !payload.schema_slug || !Array.isArray(payload.resource_data))
          return problem(400, 'schema_slug and resource_data are required')
        if (payload.partial !== undefined && typeof payload.partial !== 'boolean')
          return problem(400, 'partial must be a boolean')
        const partial = payload.partial === true
        for (const resource of payload.resource_data) {
          if (!resource || typeof resource !== 'object' || Array.isArray(resource)) return problem(400, 'each resource must be an object')
          const record = resource as Record<string, unknown>
          if (typeof record.id !== 'string' || !record.id) return problem(400, 'each resource needs its primary id, as a string')
          if (!partial && typeof record.email !== 'string') return problem(400, 'a personnel account needs its email')
        }
        fake.published.push({ connectionId, schemaSlug: payload.schema_slug, resources: payload.resource_data as Array<Record<string, unknown>>, partial })
        return new Response(null, { status: 202 })
      }

      if (route === 'POST /file_uploads') {
        const byteSize = Number(query.byte_size)
        if (!query.filename || !query.checksum || query.byte_size === undefined)
          return problem(400, 'filename, byte_size and checksum are required')
        if (!Number.isInteger(byteSize) || byteSize < 0) return problem(400, 'byte_size must be the exact size of the file in bytes')
        if (byteSize > MAX_UPLOAD_BYTES) return problem(400, 'byte_size must be 32 MB or smaller')
        if (Buffer.from(query.checksum, 'base64').byteLength !== 16 || Buffer.from(query.checksum, 'base64').toString('base64') !== query.checksum)
          return problem(400, 'checksum must be the base64-encoded MD5 digest of the file')
        const upload: Upload = { filename: query.filename, byteSize, checksum: query.checksum, contentType: query.content_type || 'application/octet-stream', token: randomUUID(), bytes: null, redeemed: false }
        const id = randomUUID()
        uploads.set(id, upload)
        byToken.set(upload.token, upload)
        const now = new Date()
        return Response.json({
          data: {
            id,
            type: 'file_upload',
            attributes: {
              id,
              url: `${url.origin}/_storage/${upload.token}`,
              headers: { 'Content-Type': upload.contentType, 'Content-MD5': upload.checksum },
              url_expires_at: new Date(now.getTime() + 5 * 60_000).toISOString(),
              id_expires_at: new Date(now.getTime() + 60 * 60_000).toISOString(),
              created_at: now.toISOString(),
              updated_at: now.toISOString(),
            },
          },
        })
      }

      if ((match = route.match(/^POST \/tests\/([^/]+)\/evidences$/))) {
        const testId = decodeURIComponent(match[1]!)
        if (!tests.some(test => test.id === testId)) return problem(404, 'Test not found')
        const upload = query.upload_id ? uploads.get(query.upload_id) : undefined
        if (!upload) return problem(400, 'upload_id is required unless file is given')
        if (!upload.bytes) return problem(400, 'The upload has no bytes yet')
        if (upload.redeemed) return problem(400, 'Each upload id is redeemable once')
        if (query.activity_completion !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(query.activity_completion))
          return problem(400, 'activity_completion must be YYYY-MM-DD')
        upload.redeemed = true
        const evidence: FakeEvidence = { id: randomUUID(), testId, filename: upload.filename, contentType: upload.contentType, bytes: upload.bytes, activityCompletion: query.activity_completion ?? null }
        fake.evidences.push(evidence)
        return Response.json({ data: { id: evidence.id, type: 'evidence', attributes: { id: evidence.id, file_name: evidence.filename } } }, { status: 201 })
      }

      if (route === 'GET /tests') return listing(tests as unknown as Array<Record<string, unknown>>, query, 'test')
      if ((match = route.match(/^GET \/tests\/([^/]+)$/))) {
        const test = tests.find(candidate => candidate.id === decodeURIComponent(match![1]!))
        return test ? Response.json({ data: { id: test.id, type: 'test', attributes: test } }) : problem(404, 'Test not found')
      }
      if (route === 'GET /user_accounts') return listing(fake.userAccounts as unknown as Array<Record<string, unknown>>, query, 'user_account')

      return problem(404, `No route ${route}`)
    },
  })

  return { ...fake, url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) }
}

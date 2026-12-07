/**
 * A client for the Secureframe REST API (https://api.secureframe.com/docs,
 * dated version 2023-10-18), for `buddy compliance:sync secureframe`
 * (stacksjs/stacks#3627).
 *
 * It covers the two things an app can hand Secureframe itself: the accounts
 * that can sign in, which feed its User Access Reviews and terminated-personnel
 * check, and the files of an evidence bundle, attached to the tests Secureframe
 * otherwise keeps manual.
 *
 * Every request is checked against what the API documents: the
 * `Authorization: <key> <secret>` header, the JSON:API envelope, pages of at
 * most 100 that stop at 10,000 records, and the limit of 500 requests a minute,
 * answered with a 429 that this client waits out and retries.
 */
import type { EvidenceId } from './evidence'
import { createHash } from 'node:crypto'
import { EVIDENCE_ITEMS } from './evidence'

export type SecureframeRegion = 'us' | 'uk'

/** The API's two regions. */
export const SECUREFRAME_API_URLS: Readonly<Record<SecureframeRegion, string>> = {
  us: 'https://api.secureframe.com',
  uk: 'https://api-uk.secureframe.com',
}

/** The most records a page holds; a larger `per_page` is capped to it. */
export const SECUREFRAME_PAGE_SIZE = 100

/** `page` times `per_page` may not pass this, so a listing cannot reach further. */
export const SECUREFRAME_LISTING_LIMIT = 10_000

/** The largest file `POST /file_uploads` stages. */
export const SECUREFRAME_UPLOAD_LIMIT_BYTES: number = 32 * 1024 * 1024

/** Accounts per publish request. The API documents no limit; this keeps a request a few hundred kilobytes. */
export const SECUREFRAME_PUBLISH_BATCH = 500

export interface SecureframeClientOptions {
  apiKey: string
  apiSecret: string
  /** The API to call: a region's URL, or a proxy in front of it. */
  baseUrl: string
  /** Tries a request gets in all when Secureframe answers 429. Default 6. */
  attempts?: number
  /** For tests: how a wait between tries is spent. */
  sleep?: (milliseconds: number) => Promise<void>
  /** For tests: the fetch to send requests with. */
  fetch?: typeof fetch
}

/** A failed request, with the status Secureframe answered, or null when it never answered. */
export class SecureframeError extends Error {
  readonly status: number | null

  constructor(message: string, status: number | null) {
    super(message)
    this.name = 'SecureframeError'
    this.status = status
  }
}

/** One record of a JSON:API response. */
export interface SecureframeRecord<A = Record<string, unknown>> {
  id: string
  type: string
  attributes: A
}

/** Everything a listing returned, and whether the 10,000-record limit cut it short. */
export interface SecureframeListing<A = Record<string, unknown>> {
  records: Array<SecureframeRecord<A>>
  /** What Secureframe says matched, across every page. */
  total: number
  /** True when more matched than a listing can reach. */
  truncated: boolean
}

/** An account as the custom connection's personnel accounts take it. */
export interface SecureframePersonnelAccount {
  id: string
  email: string
  active: boolean
  admin: boolean
  /** Role names, comma-separated, as the API takes several. */
  roles: string
  two_factor_enabled: boolean
}

/** A Secureframe test, as much of it as the sync reports. */
export interface SecureframeTest {
  id: string
  key: string | null
  title: string | null
}

/** A file to attach as evidence. */
export interface SecureframeEvidenceFile {
  filename: string
  bytes: Uint8Array
  contentType: string
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Never longer than this from one 429 to the next try: the limit is per minute. */
const MAX_WAIT_MS = 60_000

const realSleep = (milliseconds: number): Promise<void> => new Promise(resolve => setTimeout(resolve, milliseconds))

/** A Lucene phrase, so a key or vendor name with spaces or quotes is matched whole. */
export function lucenePhrase(value: string): string {
  return `"${value.replace(/[\\"]/g, character => `\\${character}`)}"`
}

/** How long a 429 asks to wait: its `Retry-After`, else a doubling backoff from one second. */
export function retryDelay(response: Response, attempt: number): number {
  const header = response.headers.get('retry-after')
  if (header !== null) {
    const seconds = Number(header)
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, MAX_WAIT_MS)
    const date = Date.parse(header)
    if (Number.isFinite(date)) return Math.min(Math.max(date - Date.now(), 0), MAX_WAIT_MS)
  }
  return Math.min(1000 * 2 ** attempt, MAX_WAIT_MS)
}

/** What a failed status means for the request that got it. */
function failure(status: number, what: string, detail: string): string {
  const said = detail ? `: ${detail}` : ''
  switch (status) {
    case 401: return `Secureframe did not accept the API key and secret while trying to ${what} (401). Check SECUREFRAME_API_KEY and SECUREFRAME_API_SECRET${said}`
    case 403: return `The API key's role in Secureframe is not allowed to ${what} (403). Give it a role with that permission under Personnel settings, Roles${said}`
    case 404: return `Secureframe found nothing to ${what} (404)${said}`
    case 429: return `Secureframe kept answering 429 Too Many Requests while trying to ${what}, the limit of 500 requests a minute${said}`
    default: return `Secureframe answered ${status} while trying to ${what}${said}`
  }
}

/** The start of an error body, for the message. Never the request: that holds the credentials. */
async function detailOf(response: Response): Promise<string> {
  try {
    const text = (await response.text()).trim()
    return text.length > 300 ? `${text.slice(0, 300)}...` : text
  }
  catch {
    return ''
  }
}

export interface SecureframeClient {
  /** Push the current state of resources to a custom connection. */
  publish: (connectionId: string, schemaSlug: string, resources: object[], options?: { partial?: boolean }) => Promise<number>
  /** Every record of a listing, page by page. `what` names the listing in an error. */
  list: <A = Record<string, unknown>>(path: string, query?: Record<string, string>, what?: string) => Promise<SecureframeListing<A>>
  /** A test by its id, or by its key. */
  findTest: (reference: string) => Promise<SecureframeTest>
  /** Stage a file, send its bytes, and attach it to a test; the evidence's id. */
  attachEvidence: (testId: string, file: SecureframeEvidenceFile, completedOn: string) => Promise<string>
}

export function secureframeClient(options: SecureframeClientOptions): SecureframeClient {
  const send = options.fetch ?? fetch
  const sleep = options.sleep ?? realSleep
  const attempts = Math.max(1, options.attempts ?? 6)
  const base = options.baseUrl.replace(/\/+$/, '')
  const authorization = `${options.apiKey} ${options.apiSecret}`

  async function request(method: string, path: string, what: string, init: { query?: Record<string, string>, json?: unknown, accept?: number[] } = {}): Promise<Response> {
    const url = new URL(`${base}${path}`)
    for (const [name, value] of Object.entries(init.query ?? {})) url.searchParams.set(name, value)
    const headers: Record<string, string> = { Authorization: authorization, Accept: 'application/json' }
    if (init.json !== undefined) headers['Content-Type'] = 'application/json'

    for (let attempt = 0; ; attempt++) {
      let response: Response
      try {
        response = await send(url, { method, headers, body: init.json === undefined ? undefined : JSON.stringify(init.json) })
      }
      catch (error) {
        throw new SecureframeError(`Could not reach Secureframe at ${base} to ${what}: ${error instanceof Error ? error.message : String(error)}`, null)
      }
      if (response.status === 429 && attempt + 1 < attempts) {
        await response.body?.cancel()
        await sleep(retryDelay(response, attempt))
        continue
      }
      if (response.ok || init.accept?.includes(response.status)) return response
      throw new SecureframeError(failure(response.status, what, await detailOf(response)), response.status)
    }
  }

  async function json<T>(response: Response, what: string): Promise<T> {
    try {
      return await response.json() as T
    }
    catch {
      throw new SecureframeError(`Secureframe answered ${response.status} with something other than JSON while trying to ${what}`, response.status)
    }
  }

  const client: SecureframeClient = {
    async publish(connectionId, schemaSlug, resources, publishOptions = {}) {
      const what = `publish ${schemaSlug} data to custom connection ${connectionId}`
      let requests = 0
      for (let start = 0; start < resources.length; start += SECUREFRAME_PUBLISH_BATCH) {
        await request('POST', `/custom_connections/${encodeURIComponent(connectionId)}/data`, what, {
          json: {
            schema_slug: schemaSlug,
            resource_data: resources.slice(start, start + SECUREFRAME_PUBLISH_BATCH),
            ...(publishOptions.partial ? { partial: true } : {}),
          },
        })
        requests++
      }
      return requests
    },

    async list<A>(path: string, query: Record<string, string> = {}, what = `list ${path}`) {
      const records: Array<SecureframeRecord<A>> = []
      let total = 0
      for (let page = 1; page * SECUREFRAME_PAGE_SIZE <= SECUREFRAME_LISTING_LIMIT; page++) {
        const body = await json<{ data?: Array<SecureframeRecord<A>>, meta?: { total?: number } }>(
          await request('GET', path, what, { query: { ...query, page: String(page), per_page: String(SECUREFRAME_PAGE_SIZE) } }),
          what,
        )
        const data = Array.isArray(body.data) ? body.data : []
        records.push(...data)
        total = typeof body.meta?.total === 'number' ? body.meta.total : records.length
        if (data.length < SECUREFRAME_PAGE_SIZE || records.length >= total) break
      }
      return { records, total, truncated: records.length < total }
    },

    async findTest(reference) {
      const what = `find the test ${reference}`
      const shape = (record: SecureframeRecord): SecureframeTest => ({
        id: String(record.id),
        key: typeof record.attributes?.key === 'string' ? record.attributes.key : null,
        title: typeof record.attributes?.title === 'string' ? record.attributes.title : null,
      })
      if (UUID.test(reference)) {
        const body = await json<{ data?: SecureframeRecord }>(await request('GET', `/tests/${reference}`, what), what)
        if (!body.data) throw new SecureframeError(`Secureframe has no test ${reference}`, 404)
        return shape(body.data)
      }
      // A search can match more than the exact key; only an exact one counts.
      const listing = await client.list('/tests', { q: `key:${lucenePhrase(reference)}` }, what)
      const exact = listing.records.filter(record => record.attributes?.key === reference)
      if (exact.length === 1) return shape(exact[0]!)
      if (exact.length === 0) throw new SecureframeError(`Secureframe has no test with the key "${reference}". Use the key shown on the test's page, or its id.`, 404)
      throw new SecureframeError(`${exact.length} Secureframe tests have the key "${reference}". Use the test's id instead.`, null)
    },

    async attachEvidence(testId, file, completedOn) {
      const size = file.bytes.byteLength
      if (size > SECUREFRAME_UPLOAD_LIMIT_BYTES)
        throw new SecureframeError(`${file.filename} is ${size} bytes, over the 32 MB Secureframe takes for one file`, null)

      // 1. Stage it: Secureframe answers with where to send the bytes.
      const stageWhat = `stage the upload of ${file.filename}`
      const staged = await json<{ data?: { attributes?: { id?: string, url?: string, headers?: Record<string, string> } } }>(
        await request('POST', '/file_uploads', stageWhat, {
          query: {
            filename: file.filename,
            byte_size: String(size),
            // security-ignore: code/weak-hash Secureframe's file_uploads asks for the base64 MD5 of the bytes, to check the transfer, not to secure it.
            checksum: createHash('md5').update(file.bytes).digest('base64'),
            content_type: file.contentType,
          },
        }),
        stageWhat,
      )
      const upload = staged.data?.attributes
      if (!upload?.id || !upload.url)
        throw new SecureframeError(`Secureframe staged ${file.filename} without an upload id and URL`, null)

      // 2. The bytes go straight to storage, with exactly the headers it gave
      // and nothing else: that URL is signed, and never sees the API key.
      let stored: Response
      try {
        stored = await send(upload.url, { method: 'PUT', headers: upload.headers ?? {}, body: new Uint8Array(file.bytes) })
      }
      catch (error) {
        throw new SecureframeError(`Could not send ${file.filename} to Secureframe's storage: ${error instanceof Error ? error.message : String(error)}`, null)
      }
      if (!stored.ok) {
        const detail = await detailOf(stored)
        throw new SecureframeError(`Secureframe's storage refused ${file.filename} with ${stored.status}${detail ? `: ${detail}` : ''}`, stored.status)
      }
      await stored.body?.cancel()

      // 3. Attach the staged file to the test.
      const attachWhat = `attach ${file.filename} to test ${testId}`
      const attached = await json<{ data?: { id?: string } }>(
        await request('POST', `/tests/${encodeURIComponent(testId)}/evidences`, attachWhat, { query: { upload_id: upload.id, activity_completion: completedOn } }),
        attachWhat,
      )
      return String(attached.data?.id ?? '')
    },
  }
  return client
}

/** The parts of an access review the personnel accounts are made from. */
export interface SecureframeReviewInput {
  users: Array<{
    id: number | string
    email: string
    roles: Array<{ name: string, guard: string }>
    mfa: { totp: boolean, passkeys: number }
    disabled: boolean
  }>
}

/**
 * The personnel accounts for an access review: every account that can sign
 * in, in the shape Secureframe's custom connections take. `adminRole` is the
 * app's administrator role (`auth.adminRole`); `null` when it has none. A
 * passkey counts as a second factor, as the access review counts it.
 */
export function secureframeAccounts(review: SecureframeReviewInput, adminRole: { name: string, guard: string } | null): SecureframePersonnelAccount[] {
  return review.users.map(user => ({
    id: String(user.id),
    email: user.email,
    active: !user.disabled,
    admin: adminRole !== null && user.roles.some(role => role.name === adminRole.name && role.guard === adminRole.guard),
    roles: [...new Set(user.roles.map(role => role.name))].join(', '),
    two_factor_enabled: user.mfa.totp || user.mfa.passkeys > 0,
  }))
}

/**
 * The accounts Secureframe still holds as active for this app that the app no
 * longer has, each as the partial update that deactivates it. `held` are the
 * connection's user accounts, whose `third_party_id` is the id the sync sent.
 */
export function secureframeRemovedAccounts(
  held: Array<{ third_party_id?: unknown, active?: unknown }>,
  current: SecureframePersonnelAccount[],
): Array<{ id: string, active: false }> {
  const present = new Set(current.map(account => account.id))
  const removed = new Set<string>()
  for (const account of held) {
    const id = account.third_party_id === null || account.third_party_id === undefined ? '' : String(account.third_party_id)
    if (id && account.active !== false && !present.has(id)) removed.add(id)
  }
  return [...removed].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).map(id => ({ id, active: false as const }))
}

/** `compliance.secureframe`, checked and with its defaults filled in. */
export interface SecureframeSettings {
  apiKey: string | null
  apiSecret: string | null
  /** The API every request goes to: the region's, or `apiUrl`. */
  baseUrl: string
  connectionId: string | null
  schemaSlug: string
  vendorName: string | null
  /** Each evidence file mapped to a test, in the bundle's order. */
  tests: Array<{ evidence: EvidenceId, test: string }>
  schedule: boolean
  /** The key and secret are both set. */
  credentials: boolean
  /** There is something to send: a connection, or a file mapped to a test. */
  mapped: boolean
}

export const SECUREFRAME_DEFAULT_SCHEMA = 'stacks_users'

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

/** A string setting, where blank is unset: an env variable that is not there reads as undefined or ''. */
function text(value: unknown, name: string): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw new Error(`compliance.secureframe.${name} must be a string, got ${JSON.stringify(value)}.`)
  return value.trim() || null
}

/**
 * Check `compliance.secureframe` and fill in its defaults. A setting that
 * cannot be what was meant throws, naming it: an app that set up a sync
 * must not quietly send nothing, or send its key somewhere unencrypted.
 */
export function secureframeSettings(raw: unknown): SecureframeSettings {
  const given = raw ?? {}
  if (typeof given !== 'object' || Array.isArray(given)) throw new Error('compliance.secureframe must be an object.')
  const config = given as Record<string, unknown>

  const apiKey = text(config.apiKey, 'apiKey')
  const apiSecret = text(config.apiSecret, 'apiSecret')
  if ((apiKey === null) !== (apiSecret === null)) {
    const [set, missing] = apiKey === null ? ['apiSecret', 'apiKey'] : ['apiKey', 'apiSecret']
    throw new Error(`compliance.secureframe sets ${set} but not ${missing}: Secureframe needs both, from SECUREFRAME_API_KEY and SECUREFRAME_API_SECRET.`)
  }

  const region = config.region ?? 'us'
  if (region !== 'us' && region !== 'uk') throw new Error(`compliance.secureframe.region must be 'us' or 'uk', got ${JSON.stringify(region)}.`)

  let baseUrl: string = SECUREFRAME_API_URLS[region]
  const apiUrl = text(config.apiUrl, 'apiUrl')
  if (apiUrl !== null) {
    let url: URL
    try {
      url = new URL(apiUrl)
    }
    catch {
      throw new Error(`compliance.secureframe.apiUrl "${apiUrl}" is not a URL.`)
    }
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname)))
      throw new Error(`compliance.secureframe.apiUrl must use HTTPS, since the API key and secret go with every request: got ${url.protocol}//${url.host}.`)
    baseUrl = url.href.replace(/\/+$/, '')
  }

  const mapping = config.tests ?? {}
  if (typeof mapping !== 'object' || Array.isArray(mapping)) throw new Error('compliance.secureframe.tests must map evidence files to Secureframe tests.')
  const ids = EVIDENCE_ITEMS.map(item => item.id)
  for (const key of Object.keys(mapping)) {
    if (!ids.includes(key as EvidenceId))
      throw new Error(`compliance.secureframe.tests has "${key}", which is not a file of the evidence bundle. Use one of: ${ids.join(', ')}.`)
  }
  const tests: SecureframeSettings['tests'] = []
  for (const id of ids) {
    const test = text((mapping as Record<string, unknown>)[id], `tests.${id}`)
    if (test !== null) tests.push({ evidence: id, test })
  }

  const schedule = config.schedule ?? true
  if (typeof schedule !== 'boolean') throw new Error(`compliance.secureframe.schedule must be true or false, got ${JSON.stringify(schedule)}.`)

  const connectionId = text(config.connectionId, 'connectionId')
  return {
    apiKey,
    apiSecret,
    baseUrl,
    connectionId,
    schemaSlug: text(config.schemaSlug, 'schemaSlug') ?? SECUREFRAME_DEFAULT_SCHEMA,
    vendorName: text(config.vendorName, 'vendorName'),
    tests,
    schedule,
    credentials: apiKey !== null,
    mapped: connectionId !== null || tests.length > 0,
  }
}

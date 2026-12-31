import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import process from 'node:process'
import type { AssertableJsonCallback, AssertableJsonPredicate, JsonStructure } from './assertable-json'
import {
  AssertableJson,
  assertJsonMatchesStructure,
  containsJsonFragment,
  deepEqual,
  isJsonSubset,
  resolveJsonPath,
} from './assertable-json'
import type { OpenApiSpecLike } from './openapi-assertions'
import { assertMatchesOpenApi } from './openapi-assertions'

export function setupTestEnvironment(): void {
  const cleanup = initializeTestEnvironment()
  if (cleanup) process.once('exit', cleanup)
}

function initializeTestEnvironment(): (() => void) | undefined {
  process.env.NODE_ENV = 'test'
  process.env.APP_ENV = 'test'
  // Keep non-DOM test runs safe if a client runtime schedules animation frames
  // after DOM teardown or outside a browser environment.
  const host = globalThis as {
    requestAnimationFrame?: (callback: (time: number) => void) => number
    cancelAnimationFrame?: (id: number) => void
  }

  if (typeof host.requestAnimationFrame !== 'function') {
    host.requestAnimationFrame = (callback) => {
      const timer = setTimeout(() => callback(Date.now()), 0)
      timer.unref?.()
      return Number(timer)
    }
    host.cancelAnimationFrame = id => clearTimeout(id)
  }

  return isolateStacksHome()
}

/**
 * Give the test run a `~/.stacks` of its own.
 *
 * `buddy` keeps machine state there: the list of projects on the machine, the
 * background daemon's socket. A test that runs the CLI in a temporary project
 * would otherwise add that project to the developer's real list, and every
 * run of the suite left a few more behind. Set in the environment, so every
 * process a test starts inherits it. A run that names its own `STACKS_HOME`
 * keeps it.
 */
function isolateStacksHome(): (() => void) | undefined {
  if (process.env.STACKS_HOME)
    return

  const home = mkdtempSync(join(tmpdir(), 'stacks-home-'))
  process.env.STACKS_HOME = home
  return () => {
    rmSync(home, { recursive: true, force: true })
    if (process.env.STACKS_HOME === home) delete process.env.STACKS_HOME
  }
}

/**
 * Prepare a test process the way the server prepares itself: test env, then
 * the server auto-imports (models, jobs, `Action`, `route`, `response`, ...),
 * app listeners and gates.
 *
 * `bun test` never runs the framework preloader - its preload is the app's
 * `tests/setup.ts` - so without this every auto-imported name is undefined in
 * a test, and loading an action written the idiomatic way (no imports) throws
 * "Action is not defined". Await it from `tests/setup.ts`.
 *
 * A framework package's own suite is left without app globals: those packages
 * import everything explicitly, and several of their tests assert exactly what
 * a bare process holds (the preloader's host-globals snapshot, a model whose
 * feature is off). CI runs them from the repository root, where the app's
 * `tests/setup.ts` is the preload, so the boot has to tell them apart itself.
 */
export async function bootTestEnvironment(): Promise<void> {
  const cleanup = initializeTestEnvironment()

  if (cleanup) {
    // Bun's test runner ends its preload or worker without emitting process exit.
    const { afterAll } = await import('bun:test')
    afterAll(cleanup)
  }

  if (isFrameworkSuite())
    return

  // Before anything loads the app's config: the connection is read from the
  // environment when config/database.ts evaluates.
  const releaseDatabase = await isolateTestDatabase()

  if (releaseDatabase) {
    const { afterAll } = await import('bun:test')
    afterAll(releaseDatabase)
  }

  const { injectGlobalAutoImports } = await import('@stacksjs/server')
  await injectGlobalAutoImports()
}

/**
 * Give an app's test run a SQLite database of its own, in a temporary
 * directory removed when the run ends.
 *
 * The suite used to run against whatever `.env` named: on a developer's
 * machine their real database, which tests then wrote rows into and
 * `refreshDatabase()` emptied (stacksjs/stacks#3362). The file is empty;
 * `refreshDatabase()` migrates it the first time a test asks for one.
 *
 * Only SQLite is redirected. A Postgres or MySQL run keeps its configured
 * database, which the reset refuses unless its name says it is for tests.
 * `STACKS_TEST_DATABASE=configured` keeps the configured SQLite file too, for
 * a run that deliberately uses one. Returns the cleanup, or nothing when the
 * run was left alone.
 */
export async function isolateTestDatabase(): Promise<(() => Promise<void>) | undefined> {
  if (process.env.STACKS_TEST_DATABASE === 'configured')
    return
  if ((process.env.DB_CONNECTION || 'sqlite').toLowerCase() !== 'sqlite')
    return

  // Validate before allocating a file. If setup fails, stop the test run
  // before any queries can reach the previously configured database.
  const { config, overridesReady } = await import('@stacksjs/config')
  await overridesReady
  const sqlite = config.database.connections?.sqlite
  if (!sqlite)
    throw new Error('Cannot isolate the test database without a SQLite connection configuration.')

  const { initializeDbConfig } = await import('@stacksjs/database')
  const { createDisposableDatabase } = await import('./disposable-database')
  const database = await createDisposableDatabase('sqlite', { prefix: 'stacks_test' })
  const previousPath = sqlite.database

  try {
    sqlite.database = database.path!
    // The query builder may already have copied the original path.
    initializeDbConfig(config)
  }
  catch (error) {
    sqlite.database = previousPath
    await database.drop()
    throw error
  }

  Object.assign(process.env, database.env)
  process.env.STACKS_TEST_DATABASE_PATH = database.path!

  return async () => {
    if (process.env.STACKS_TEST_DATABASE_PATH === database.path)
      delete process.env.STACKS_TEST_DATABASE_PATH
    await database.drop()
  }
}

/**
 * Whether this `bun test` run is a framework package suite. Inside a preload,
 * `process.argv[1]` is the first test file the run executes, so a run whose
 * first file lives under `storage/framework/` is the framework's, and an app's
 * `tests/` run is not. A run mixing both is decided by its first file.
 */
export function isFrameworkSuite(firstFile: string = process.argv[1] ?? '', cwd: string = process.cwd()): boolean {
  return relative(cwd, firstFile).replaceAll('\\', '/').startsWith('storage/framework/')
}

/**
 * Lightweight feature-test helper. Returns a fluent client that wraps
 * the request flow (`actingAs`, `json`, `assertStatus`, etc.) so test
 * files don't have to re-implement boilerplate around `serverResponse`.
 *
 * Tests that need raw `fetch`-style access can still call the underlying
 * server entrypoint directly — the helper is purely additive.
 *
 * @example
 * ```ts
 * import { featureTest } from '@stacksjs/testing'
 * import { refreshDatabase } from '@stacksjs/testing/database'
 *
 * test('create post', async () => {
 *   await refreshDatabase()
 *   const user = await User.create({ email: 'a@b.com' })
 *
 *   const res = await featureTest()
 *     .actingAs(user)
 *     .post('/api/posts', { title: 'hello' })
 *
 *   res.assertStatus(201)
 *   const body = await res.json<{ id: number, title: string }>()
 *   expect(body.title).toBe('hello')
 * })
 * ```
 */
export type ValidationErrorExpectation =
  | string
  | readonly string[]
  | Record<string, string | RegExp | readonly (string | RegExp)[]>

/** HTTP methods accepted by feature test clients with literal autocomplete. */
export type TestHttpMethod =
  | 'GET'
  | 'POST'
  | 'PUT'
  | 'PATCH'
  | 'DELETE'
  | 'HEAD'
  | 'OPTIONS'
  // eslint-disable-next-line ts/no-empty-object-type
  | (string & {})

/** Common HTTP response header names for `assertHeader()` autocomplete. */
export type KnownTestHeaderName =
  | 'Accept'
  | 'Authorization'
  | 'Cache-Control'
  | 'Content-Disposition'
  | 'Content-Encoding'
  | 'Content-Length'
  | 'Content-Type'
  | 'Cookie'
  | 'ETag'
  | 'Expires'
  | 'Last-Modified'
  | 'Location'
  | 'Set-Cookie'
  | 'Vary'
  | 'X-CSRF-Token'
  | 'X-Content-Type-Options'
  | 'X-Frame-Options'
  | 'X-Powered-By'
  | 'X-RateLimit-Limit'
  | 'X-RateLimit-Remaining'
  | 'X-Request-Id'
  | 'X-Requested-With'
  // eslint-disable-next-line ts/no-empty-object-type
  | (string & {})

/** Common HTTP status codes for `assertStatus()` autocomplete while staying open to any numeric code. */
export type KnownTestStatusCode =
  | 200
  | 201
  | 202
  | 204
  | 301
  | 302
  | 303
  | 304
  | 307
  | 308
  | 400
  | 401
  | 403
  | 404
  | 405
  | 409
  | 410
  | 413
  | 415
  | 419
  | 422
  | 429
  | 500
  | 502
  | 503
  | 504
  // eslint-disable-next-line ts/no-empty-object-type
  | (number & {})

export type TestHeadersInit = Partial<Record<KnownTestHeaderName, string>>

export interface FeatureTestResponse {
  status: number
  /** `true` for a 2xx status, matching `Response.ok`. */
  ok: boolean
  headers: Headers
  text: () => Promise<string>
  json: <T = unknown>() => Promise<T>
  assertStatus: (expected: KnownTestStatusCode) => FeatureTestResponse
  assertOk: () => FeatureTestResponse
  assertCreated: () => FeatureTestResponse
  assertAccepted: () => FeatureTestResponse
  assertNoContent: () => FeatureTestResponse
  assertUnauthorized: () => FeatureTestResponse
  assertForbidden: () => FeatureTestResponse
  assertNotFound: () => FeatureTestResponse
  assertUnprocessable: () => FeatureTestResponse
  assertRedirect: (uri?: string) => FeatureTestResponse
  assertHeader: (name: KnownTestHeaderName, expected?: string | RegExp) => FeatureTestResponse
  assertCookie: (name: string, value?: string) => FeatureTestResponse
  assertCookieMissing: (name: string) => FeatureTestResponse
  assertSee: (text: string, escape?: boolean) => Promise<FeatureTestResponse>
  assertDontSee: (text: string, escape?: boolean) => Promise<FeatureTestResponse>
  assertSeeInOrder: (values: readonly string[], escape?: boolean) => Promise<FeatureTestResponse>
  assertJson: <T extends Record<string, unknown>>(partialOrCallback: T | AssertableJsonCallback) => Promise<FeatureTestResponse>
  assertExactJson: (expected: unknown) => Promise<FeatureTestResponse>
  assertJsonPath: (path: string, expected: unknown | AssertableJsonPredicate) => Promise<FeatureTestResponse>
  assertJsonMissingPath: (path: string) => Promise<FeatureTestResponse>
  assertJsonStructure: (structure: JsonStructure) => Promise<FeatureTestResponse>
  assertJsonCount: (count: number, key?: string) => Promise<FeatureTestResponse>
  assertJsonFragment: (fragment: Record<string, unknown>) => Promise<FeatureTestResponse>
  assertJsonMissing: (fragment: Record<string, unknown>) => Promise<FeatureTestResponse>
  assertJsonValidationErrors: (keys: ValidationErrorExpectation, responseKey?: string | null) => Promise<FeatureTestResponse>
  assertJsonMissingValidationErrors: (keys?: string | readonly string[], responseKey?: string | null) => Promise<FeatureTestResponse>
  assertMatchesOpenApi: (spec: OpenApiSpecLike, method: TestHttpMethod, path: string) => Promise<FeatureTestResponse>
}

export interface FeatureTestClient {
  actingAs: (user: ActingUser) => FeatureTestClient
  withHeaders: (headers: TestHeadersInit) => FeatureTestClient
  /**
   * The full request, for anything the verb shorthands cannot express -
   * a query string, a multipart body, or a method they do not cover.
   */
  request: (method: TestHttpMethod, path: string, spec?: Omit<RequestOptions, 'actingAs'>) => Promise<FeatureTestResponse>
  get: (path: string) => Promise<FeatureTestResponse>
  post: (path: string, body?: unknown) => Promise<FeatureTestResponse>
  put: (path: string, body?: unknown) => Promise<FeatureTestResponse>
  patch: (path: string, body?: unknown) => Promise<FeatureTestResponse>
  delete: (path: string, body?: unknown) => Promise<FeatureTestResponse>
}

/** A value a query string can carry, before it is stringified. */
export type QueryValue = string | number | boolean | null | undefined | Array<string | number | boolean>

/**
 * One request, described rather than built up by chaining.
 *
 * This is the shape `http.*` takes. It exists next to the fluent client
 * because the two answer different questions: `featureTest()` is for a
 * sequence of requests that share an identity, `http` is for a single
 * self-contained one.
 */
export interface RequestOptions {
  /** Extra headers. An explicit `Authorization` wins over `actingAs`. */
  headers?: TestHeadersInit
  /** Appended to the path as a query string; arrays repeat the key. */
  query?: Record<string, QueryValue>
  /** JSON body. Objects are serialized; a string is sent as-is. */
  body?: unknown
  /** Multipart body. Mutually exclusive with `body`. */
  formData?: Record<string, string | Blob>
  /** Authenticate as this user for this request only. */
  actingAs?: ActingUser
}

/**
 * Whoever a request acts as: anything with an id. It required an index
 * signature, which a model record (an interface-shaped type) does not have,
 * so `actingAs(await User.first())` failed the type check in every app.
 */
export interface ActingUser { readonly id: number | string }

const REQUEST_OPTION_KEYS: ReadonlySet<string> = new Set(['headers', 'query', 'body', 'formData', 'actingAs'])

/**
 * A stateless HTTP client for feature tests.
 *
 * Every method takes `(path, options?)` and builds a fresh request, so
 * nothing leaks between tests and there is no client to construct.
 */
export interface HttpClient {
  get: (path: string, options?: RequestOptions) => Promise<FeatureTestResponse>
  post: (path: string, options?: RequestOptions) => Promise<FeatureTestResponse>
  put: (path: string, options?: RequestOptions) => Promise<FeatureTestResponse>
  patch: (path: string, options?: RequestOptions) => Promise<FeatureTestResponse>
  delete: (path: string, options?: RequestOptions) => Promise<FeatureTestResponse>
  head: (path: string, options?: RequestOptions) => Promise<FeatureTestResponse>
  options: (path: string, options?: RequestOptions) => Promise<FeatureTestResponse>
}

/**
 * `?a=1&b=2` for `options.query`, or `''` when there is nothing to append.
 *
 * `undefined` and `null` are dropped rather than sent as the strings
 * `"undefined"` / `"null"`, so an optional filter can be passed through
 * without the caller building the object conditionally. An array repeats the
 * key (`tag=a&tag=b`), which is what every server-side parser in this
 * repository expects.
 */
export function queryString(query: Record<string, QueryValue> | undefined): string {
  if (!query)
    return ''

  const params = new URLSearchParams()

  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null)
      continue

    if (Array.isArray(value)) {
      for (const item of value)
        params.append(key, String(item))
      continue
    }

    params.append(key, String(value))
  }

  const rendered = params.toString()
  return rendered ? `?${rendered}` : ''
}

/**
 * Reject an options object that is really a body.
 *
 * `http.post('/api/users', { name: 'Jane' })` is the mistake this package
 * would otherwise make silently: the object looks like a body, is treated as
 * options, matches no known key, and the request goes out empty. Failing
 * loudly costs one comparison and saves a debugging session.
 */
export function assertRequestOptions(options: RequestOptions, method: string, path: string): void {
  const unknown = Object.keys(options).filter(key => !REQUEST_OPTION_KEYS.has(key))
  if (unknown.length === 0)
    return

  throw new TypeError(
    `http.${method.toLowerCase()}('${path}', …) got unknown option(s) ${unknown.map(k => `'${k}'`).join(', ')}. `
    + `Did you mean to send a body? Wrap it: { body: { ${unknown[0]}: … } }. `
    + `Valid options are ${[...REQUEST_OPTION_KEYS].join(', ')}.`,
  )
}

/**
 * Resolve the in-process request handler. We deliberately import lazily
 * so tests that don't make HTTP calls don't pay the router boot cost.
 */
async function resolveServer(): Promise<(req: Request) => Promise<Response>> {
  const router = await import('@stacksjs/router')
  // serverResponse handles the full pipeline incl. lazy route loading.
  // eslint-disable-next-line pickier/no-unused-vars
  return router.serverResponse as unknown as (req: Request) => Promise<Response>
}

interface ParsedCookie {
  name: string
  value: string
  expired: boolean
}

function parseSetCookies(headers: Headers): ParsedCookie[] {
  const rawList: string[] = typeof headers.getSetCookie === 'function'
    ? headers.getSetCookie()
    : (headers.get('set-cookie') ? [headers.get('set-cookie')!] : [])

  const parsed: ParsedCookie[] = []

  for (const raw of rawList) {
    const parts = raw.split(';').map(p => p.trim())
    const first = parts[0]
    if (!first)
      continue

    const eqIdx = first.indexOf('=')
    if (eqIdx <= 0)
      continue

    const name = first.slice(0, eqIdx).trim()
    const rawValue = first.slice(eqIdx + 1).trim()
    let value = rawValue

    try {
      value = decodeURIComponent(rawValue)
    }
    catch {
      value = rawValue
    }

    let expired = false

    for (let i = 1; i < parts.length; i++) {
      const attr = parts[i]!
      const attrEq = attr.indexOf('=')
      const attrName = (attrEq >= 0 ? attr.slice(0, attrEq) : attr).trim().toLowerCase()
      const attrVal = attrEq >= 0 ? attr.slice(attrEq + 1).trim() : ''

      if (attrName === 'max-age') {
        const seconds = Number(attrVal)
        if (Number.isFinite(seconds) && seconds <= 0)
          expired = true
      }
      else if (attrName === 'expires') {
        const ts = Date.parse(attrVal)
        if (!Number.isNaN(ts) && ts <= Date.now())
          expired = true
      }
    }

    parsed.push({ name, value, expired })
  }

  return parsed
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll('\'', '&#039;')
}

function matchesRedirectTarget(location: string, expected: string): boolean {
  if (location === expected) return true

  try {
    const parsed = new URL(location)
    if (expected.startsWith('/'))
      return `${parsed.pathname}${parsed.search}${parsed.hash}` === expected

    return parsed.href === new URL(expected).href
  }
  catch {
    return false
  }
}

const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308])

/**
 * Wrap a standard Web `Response` in a {@link FeatureTestResponse} with full
 * status, header, cookie, body text, and fluent JSON assertions.
 */
export function createFeatureTestResponse(res: Response): FeatureTestResponse {
  return buildResponse(res)
}

function buildResponse(res: Response): FeatureTestResponse {
  const readText = async (): Promise<string> => res.clone().text()
  const readJson = async <T = unknown>(): Promise<T> => (await res.clone().json()) as T

  const wrapper: FeatureTestResponse = {
    status: res.status,
    ok: res.ok,
    headers: res.headers,
    text: readText,
    json: readJson,
    assertStatus(expected) {
      if (this.status !== expected) {
        throw new Error(`Expected status ${expected}, got ${this.status}`)
      }

      return wrapper
    },
    assertOk() {
      return wrapper.assertStatus(200)
    },
    assertCreated() {
      return wrapper.assertStatus(201)
    },
    assertAccepted() {
      return wrapper.assertStatus(202)
    },
    assertNoContent() {
      return wrapper.assertStatus(204)
    },
    assertUnauthorized() {
      return wrapper.assertStatus(401)
    },
    assertForbidden() {
      return wrapper.assertStatus(403)
    },
    assertNotFound() {
      return wrapper.assertStatus(404)
    },
    assertUnprocessable() {
      return wrapper.assertStatus(422)
    },
    assertRedirect(uri) {
      if (!REDIRECT_STATUSES.has(this.status)) {
        throw new Error(`Expected a redirect status (301/302/303/307/308), got ${this.status}`)
      }

      const location = res.headers.get('location')
      if (location === null) {
        throw new Error(`Expected redirect response to include a 'Location' header, but it was missing.`)
      }

      if (uri !== undefined && !matchesRedirectTarget(location, uri)) {
        throw new Error(`Expected redirect to '${uri}', got '${location}'.`)
      }

      return wrapper
    },
    assertHeader(name, expected) {
      const value = res.headers.get(name)
      if (value === null) throw new Error(`assertHeader: missing header '${name}'`)

      if (expected !== undefined) {
        const ok = typeof expected === 'string' ? value === expected : expected.test(value)
        if (!ok) throw new Error(`assertHeader: expected ${name}=${String(expected)}, got '${value}'`)
      }

      return wrapper
    },
    assertCookie(name, value) {
      const cookies = parseSetCookies(res.headers).filter(c => c.name === name)
      const latest = cookies.at(-1)
      if (!latest || latest.expired) {
        throw new Error(`assertCookie: expected cookie '${name}' to be set, but it was missing or expired.`)
      }

      if (value !== undefined && latest.value !== value) {
        throw new Error(`assertCookie: expected cookie '${name}' to have value '${value}', got '${latest.value}'.`)
      }

      return wrapper
    },
    assertCookieMissing(name) {
      const cookies = parseSetCookies(res.headers).filter(c => c.name === name)
      const latest = cookies.at(-1)
      if (latest && !latest.expired) {
        throw new Error(`assertCookieMissing: expected cookie '${name}' to be missing, but found value '${latest.value}'.`)
      }

      return wrapper
    },
    async assertSee(text, escape = true) {
      const body = await readText()
      const needle = escape ? escapeHtml(text) : text
      if (!body.includes(needle)) {
        throw new Error(`assertSee: failed asserting that response contains ${JSON.stringify(needle)}.`)
      }

      return wrapper
    },
    async assertDontSee(text, escape = true) {
      const body = await readText()
      const needle = escape ? escapeHtml(text) : text
      if (body.includes(needle)) {
        throw new Error(`assertDontSee: failed asserting that response does not contain ${JSON.stringify(needle)}.`)
      }

      return wrapper
    },
    async assertSeeInOrder(values, escape = true) {
      const body = await readText()
      let cursor = 0

      for (const raw of values) {
        const needle = escape ? escapeHtml(raw) : raw
        const idx = body.indexOf(needle, cursor)
        if (idx === -1) {
          throw new Error(
            `assertSeeInOrder: failed asserting that ${JSON.stringify(needle)} appears in order after offset ${cursor}.`,
          )
        }

        cursor = idx + needle.length
      }

      return wrapper
    },
    async assertJson(partialOrCallback) {
      const body = await readJson<unknown>()

      if (typeof partialOrCallback === 'function') {
        const assertable = new AssertableJson(body)
        await partialOrCallback(assertable)
        assertable.interacted()
        return wrapper
      }

      if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        throw new Error(`assertJson: expected JSON object body, got ${JSON.stringify(body)}`)
      }

      const record = body as Record<string, unknown>

      for (const [k, v] of Object.entries(partialOrCallback)) {
        if (!Object.hasOwn(record, k)) {
          throw new Error(`assertJson: missing key '${k}'`)
        }

        if (!isJsonSubset(record[k], v)) {
          throw new Error(`assertJson: expected ${k}=${JSON.stringify(v)}, got ${JSON.stringify(record[k])}`)
        }
      }

      return wrapper
    },
    async assertExactJson(expected) {
      const body = await readJson<unknown>()
      if (!deepEqual(body, expected)) {
        throw new Error(
          `assertExactJson: response JSON did not match expected.\nExpected: ${JSON.stringify(expected)}\nActual:   ${JSON.stringify(body)}`,
        )
      }

      return wrapper
    },
    async assertJsonPath(path, expected) {
      const body = await readJson<unknown>()
      const resolved = resolveJsonPath(body, path)
      if (!resolved.exists) {
        throw new Error(`assertJsonPath: path '${path}' does not exist in JSON response.`)
      }

      if (typeof expected === 'function') {
        if (!(await (expected as AssertableJsonPredicate)(resolved.value))) {
          throw new Error(
            `assertJsonPath: value at '${path}' (${JSON.stringify(resolved.value)}) did not satisfy predicate.`,
          )
        }

        return wrapper
      }

      if (!deepEqual(resolved.value, expected)) {
        throw new Error(
          `assertJsonPath: expected '${path}' to equal ${JSON.stringify(expected)}, got ${JSON.stringify(resolved.value)}.`,
        )
      }

      return wrapper
    },
    async assertJsonMissingPath(path) {
      const body = await readJson<unknown>()
      const resolved = resolveJsonPath(body, path)
      if (resolved.exists) {
        throw new Error(
          `assertJsonMissingPath: expected path '${path}' to be missing, but found ${JSON.stringify(resolved.value)}.`,
        )
      }

      return wrapper
    },
    async assertJsonStructure(structure) {
      const body = await readJson<unknown>()
      assertJsonMatchesStructure(body, structure)
      return wrapper
    },
    async assertJsonCount(count, key) {
      const body = await readJson<unknown>()
      const target = key !== undefined ? resolveJsonPath(body, key) : { exists: true, value: body }
      if (!target.exists) {
        throw new Error(`assertJsonCount: path '${key}' does not exist in JSON response.`)
      }

      const val = target.value
      const actual = Array.isArray(val)
        ? val.length
        : (val !== null && typeof val === 'object' ? Object.keys(val as Record<string, unknown>).length : null)

      if (actual === null) {
        throw new Error(`assertJsonCount: value at '${key ?? '<root>'}' is not countable.`)
      }

      if (actual !== count) {
        throw new Error(`assertJsonCount: expected count ${count} at '${key ?? '<root>'}', got ${actual}.`)
      }

      return wrapper
    },
    async assertJsonFragment(fragment) {
      const body = await readJson<unknown>()
      if (!containsJsonFragment(body, fragment)) {
        throw new Error(
          `assertJsonFragment: could not find fragment ${JSON.stringify(fragment)} in ${JSON.stringify(body)}.`,
        )
      }

      return wrapper
    },
    async assertJsonMissing(fragment) {
      const body = await readJson<unknown>()
      if (containsJsonFragment(body, fragment)) {
        throw new Error(
          `assertJsonMissing: unexpectedly found fragment ${JSON.stringify(fragment)} in ${JSON.stringify(body)}.`,
        )
      }

      return wrapper
    },
    async assertJsonValidationErrors(keys, responseKey = 'errors') {
      const body = await readJson<unknown>()
      const errorsContainer = responseKey === null
        ? body
        : resolveJsonPath(body, responseKey).value

      if (errorsContainer === null || typeof errorsContainer !== 'object' || Array.isArray(errorsContainer)) {
        throw new Error(
          `assertJsonValidationErrors: expected validation errors object at '${responseKey ?? '<root>'}', got ${JSON.stringify(errorsContainer)}.`,
        )
      }

      const errors = errorsContainer as Record<string, unknown>

      if (typeof keys === 'string' || Array.isArray(keys)) {
        const list = Array.isArray(keys) ? keys : [keys]

        for (const field of list) {
          if (!Object.prototype.hasOwnProperty.call(errors, field)) {
            throw new Error(
              `assertJsonValidationErrors: failed asserting that validation error exists for '${field}'. Present keys: [${Object.keys(errors).join(', ')}].`,
            )
          }
        }

        return wrapper
      }

      for (const [field, expectedMsg] of Object.entries(keys)) {
        if (!Object.prototype.hasOwnProperty.call(errors, field)) {
          throw new Error(
            `assertJsonValidationErrors: failed asserting that validation error exists for '${field}'. Present keys: [${Object.keys(errors).join(', ')}].`,
          )
        }

        const rawMessages = errors[field]
        const messages = Array.isArray(rawMessages) ? rawMessages.map(String) : [String(rawMessages)]
        const expectedList = Array.isArray(expectedMsg) ? expectedMsg : [expectedMsg]

        for (const needle of expectedList) {
          const matched = messages.some(msg => (typeof needle === 'string' ? msg.includes(needle) : needle.test(msg)))
          if (!matched) {
            throw new Error(
              `assertJsonValidationErrors: validation error for '${field}' (${JSON.stringify(messages)}) did not match ${String(needle)}.`,
            )
          }
        }
      }

      return wrapper
    },
    async assertJsonMissingValidationErrors(keys, responseKey = 'errors') {
      const body = await readJson<unknown>()
      const resolved = responseKey === null
        ? { exists: true, value: body }
        : resolveJsonPath(body, responseKey)

      if (!resolved.exists || resolved.value === null || resolved.value === undefined)
        return wrapper

      const errors = resolved.value as Record<string, unknown>

      if (keys === undefined) {
        if (typeof errors === 'object' && !Array.isArray(errors) && Object.keys(errors).length > 0) {
          throw new Error(
            `assertJsonMissingValidationErrors: expected no validation errors, but found keys [${Object.keys(errors).join(', ')}].`,
          )
        }

        return wrapper
      }

      const list = Array.isArray(keys) ? keys : [keys]

      for (const field of list) {
        if (typeof errors === 'object' && !Array.isArray(errors) && Object.prototype.hasOwnProperty.call(errors, field)) {
          throw new Error(
            `assertJsonMissingValidationErrors: unexpected validation error found for '${field}': ${JSON.stringify(errors[field])}.`,
          )
        }
      }

      return wrapper
    },
    async assertMatchesOpenApi(spec, method, path) {
      const contentType = res.headers.get('content-type') ?? undefined
      let body: unknown

      if (res.status !== 204 && res.status !== 304) {
        const rawText = await readText()

        if (rawText.length > 0) {
          const looksJson = !contentType || contentType.toLowerCase().includes('json')

          if (looksJson) {
            try {
              body = JSON.parse(rawText)
            }
            catch {
              body = rawText
            }
          }
          else {
            body = rawText
          }
        }
      }

      assertMatchesOpenApi(spec, {
        method,
        path,
        status: res.status,
        body,
        contentType,
      })
      return wrapper
    },
  }
  return wrapper
}

export function featureTest(baseUrl: string = 'http://localhost'): FeatureTestClient {
  let actingUser: ActingUser | null = null
  let extraHeaders: TestHeadersInit = {}

  /**
   * Bearer token minted for `actingUser`, cached for the life of the client so
   * a multi-request test does not create a personal access token per call.
   */
  let actingToken: string | null = null

  /**
   * Authenticate as `actingUser` by minting a REAL token.
   *
   * This used to attach an `X-Test-Acting-User` sentinel header and claim "the
   * auth middleware checks it when APP_ENV === 'test'". No middleware has ever
   * read that header — the string existed only here, in the package that wrote
   * it — so `actingAs()` was a no-op and every feature test against an
   * `auth`-guarded route got a 401 (stacksjs/stacks#2228).
   *
   * The fix is not to teach the middleware the sentinel. A header that
   * authenticates as an arbitrary user whenever an env var is set is a
   * production auth bypass one misconfiguration away, and it would also mean
   * feature tests exercise a code path that only exists for tests. Minting a
   * token through `Auth.loginUsingId()` sends the request through the same
   * bearer-token path a real client uses, so the test actually covers the
   * middleware it is meant to cover.
   *
   * Imported lazily: a test that never calls `actingAs()` should not pay for
   * booting auth and the ORM.
   */
  async function resolveActingToken(): Promise<string | null> {
    if (!actingUser) return null
    if (actingToken) return actingToken

    const { Auth } = await import('@stacksjs/auth')
    const id = Number(actingUser.id)
    if (!Number.isFinite(id))
      throw new TypeError(`actingAs() needs a user with a numeric id; got ${JSON.stringify(actingUser.id)}`)

    const session = await Auth.loginUsingId(id)
    if (!session) {
      throw new Error(
        `actingAs() could not authenticate user ${id}: no such user. `
        + `Create the row first (e.g. via a factory) so a token can be issued against it.`,
      )
    }

    actingToken = String(session.token)
    return actingToken
  }

  async function buildHeaders(spec: Omit<RequestOptions, 'actingAs'>): Promise<Record<string, string>> {
    // Header names are case-insensitive, and an object's keys are not: spread
    // together, a test's `accept: 'text/html'` sat beside this `Accept`, and
    // `Request` joined the two into one header that asked for both.
    const headers: Record<string, string> = {}

    for (const given of [{ Accept: 'application/json' }, extraHeaders, spec.headers ?? {}]) {
      for (const [name, value] of Object.entries(given)) {
        if (value === undefined)
          continue

        const earlier = Object.keys(headers).find(key => key.toLowerCase() === name.toLowerCase())
        if (earlier)
          delete headers[earlier]
        headers[name] = value
      }
    }
    // A multipart body carries a generated boundary in its content type, so
    // `Request` has to set that header itself - writing `multipart/form-data`
    // here without the boundary produces a body no parser can read.
    // A test that names its own content type (a CSV upload, raw text) keeps it:
    // only a body with none is sent as the JSON it is serialised to.
    const named = Object.keys(headers).some(name => name.toLowerCase() === 'content-type')
    if (spec.body !== undefined && spec.formData === undefined && !named)
      headers['Content-Type'] = 'application/json'

    const token = await resolveActingToken()
    // An explicit `withHeaders({ Authorization })` wins: a test that sets its
    // own token is deliberately exercising that token, not the acting user's.
    if (token && !headers.Authorization && !headers.authorization)
      headers.Authorization = `Bearer ${token}`

    return headers
  }

  function buildBody(spec: Omit<RequestOptions, 'actingAs'>): BodyInit | undefined {
    if (spec.formData !== undefined) {
      if (spec.body !== undefined)
        throw new TypeError('A request carries either `body` or `formData`, not both.')

      const form = new FormData()
      for (const [key, value] of Object.entries(spec.formData))
        form.append(key, value as string | Blob)
      return form
    }

    if (spec.body === undefined)
      return undefined

    return typeof spec.body === 'string' ? spec.body : JSON.stringify(spec.body)
  }

  async function send(method: string, path: string, spec: Omit<RequestOptions, 'actingAs'> = {}): Promise<FeatureTestResponse> {
    const handler = await resolveServer()
    const base = path.startsWith('http') ? path : `${baseUrl}${path}`
    // Appended rather than assigned, so a path that already carries a query
    // string keeps it: `http.get('/a?b=1', { query: { c: 2 } })`.
    const qs = queryString(spec.query)
    const url = qs && base.includes('?') ? `${base}&${qs.slice(1)}` : `${base}${qs}`
    const init: RequestInit = {
      method,
      headers: await buildHeaders(spec),
      body: buildBody(spec),
    }
    const res = await handler(new Request(url, init))
    return buildResponse(res)
  }

  const client: FeatureTestClient = {
    actingAs(user) {
      actingUser = user
      // Drop any token minted for a previous user, or a second
      // `actingAs()` in the same test would keep sending the first one's.
      actingToken = null
      return client
    },
    withHeaders(headers) {
      extraHeaders = { ...extraHeaders, ...headers }
      return client
    },
    request: (method, path, spec) => send(method, path, spec),
    get: path => send('GET', path),
    post: (path, body) => send('POST', path, { body }),
    put: (path, body) => send('PUT', path, { body }),
    patch: (path, body) => send('PATCH', path, { body }),
    delete: (path, body) => send('DELETE', path, { body }),
  }
  return client
}

/**
 * Authenticate as `user`, then make requests.
 *
 * Shorthand for `featureTest().actingAs(user)`, which is how nearly every
 * feature test starts. The returned client is fresh per call, so two tests
 * acting as two users never share a token.
 */
export function actingAs(
  user: ActingUser,
  baseUrl?: string,
): FeatureTestClient {
  return featureTest(baseUrl).actingAs(user)
}

/**
 * A request-at-a-time HTTP client for feature tests.
 *
 * Each call constructs its own `featureTest()` client, so `http` holds no
 * state at all: nothing an earlier test set can reach a later one, which is
 * the failure mode a shared module-level client would have.
 *
 * ```ts
 * await http.get('/api/users', { query: { page: 1 } })
 * await http.post('/api/users', { body: { name: 'Jane' } })
 * await http.post('/api/upload', { formData: { file: new File(['x'], 'a.txt') } })
 * ```
 *
 * Note the body is WRAPPED. The fluent client takes a bare body
 * (`featureTest().post('/api/users', { name: 'Jane' })`) because it has no
 * options to disambiguate it from; `http` has, so it cannot. Passing a bare
 * body here throws rather than sending an empty request - see
 * `assertRequestOptions`.
 */
export const http: HttpClient = Object.freeze(
  (['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const).reduce((client, method) => {
    const send = async (path: string, options: RequestOptions = {}): Promise<FeatureTestResponse> => {
      assertRequestOptions(options, method, path)
      const { actingAs: user, ...spec } = options
      const client = featureTest()
      if (user)
        client.actingAs(user)
      return client.request(method, path, spec)
    }
    return { ...client, [method.toLowerCase()]: send }
  }, {} as HttpClient),
)

import type { FakeSecureframe } from './fixtures/secureframe-fake'
import { afterEach, describe, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  lucenePhrase,
  retryDelay,
  SECUREFRAME_PUBLISH_BATCH,
  secureframeAccounts,
  secureframeClient,
  SecureframeError,
  secureframeRemovedAccounts,
  secureframeSettings,
} from '../src/secureframe'
import { fakeSecureframe } from './fixtures/secureframe-fake'

const KEY = 'sf-key-123'
const SECRET = 'sf-secret-456'
const CONNECTION = '0b5f6a3e-6f0e-4a8e-9a43-0d6c2b7e1f10'
const TESTS = [
  { id: '5d0b6f5e-1c1a-4f0e-8f3e-2a9c1b7d4e01', key: 'session_timeout', title: 'Session timeout' },
  { id: '5d0b6f5e-1c1a-4f0e-8f3e-2a9c1b7d4e02', key: 'encryption_in_transit_web_app', title: 'Encryption in transit for web application(s)' },
]

let fake: FakeSecureframe | undefined
const waits: number[] = []

function start(userAccounts: Parameters<typeof fakeSecureframe>[0]['userAccounts'] = []): FakeSecureframe {
  fake = fakeSecureframe({ apiKey: KEY, apiSecret: SECRET, connections: [CONNECTION], tests: TESTS, userAccounts })
  return fake
}

function client(options: { secret?: string, attempts?: number } = {}): ReturnType<typeof secureframeClient> {
  return secureframeClient({
    apiKey: KEY,
    apiSecret: options.secret ?? SECRET,
    baseUrl: fake!.url,
    attempts: options.attempts,
    sleep: async (milliseconds) => {
      waits.push(milliseconds)
    },
  })
}

async function failureOf(promise: Promise<unknown>): Promise<SecureframeError> {
  try {
    await promise
  }
  catch (error) {
    expect(error).toBeInstanceOf(SecureframeError)
    return error as SecureframeError
  }
  throw new Error('expected the request to fail')
}

afterEach(() => {
  fake?.stop()
  fake = undefined
  waits.length = 0
})

describe('the Secureframe client', () => {
  it('sends the key and secret as one Authorization header, and says what a 401 means without repeating the secret', async () => {
    start()
    expect(await client().findTest(TESTS[0]!.id)).toEqual({ id: TESTS[0]!.id, key: 'session_timeout', title: 'Session timeout' })
    expect(fake!.requests.map(request => request.authorization)).toEqual([`${KEY} ${SECRET}`])

    const refused = await failureOf(client({ secret: 'wrong' }).findTest(TESTS[0]!.id))
    expect(refused.status).toBe(401)
    expect(refused.message).toContain('Check SECUREFRAME_API_KEY and SECUREFRAME_API_SECRET')
    expect(refused.message).not.toContain('wrong')
    expect(refused.message).not.toContain(SECRET)
  })

  it('publishes accounts to the custom connection in batches, the shape it takes', async () => {
    start()
    const accounts = Array.from({ length: 1201 }, (_, index) => ({ id: String(index + 1), email: `user${index + 1}@example.com`, active: true, admin: false, roles: '', two_factor_enabled: false }))
    expect(await client().publish(CONNECTION, 'stacks_users', accounts)).toBe(3)
    expect(fake!.published.map(batch => [batch.connectionId, batch.schemaSlug, batch.resources.length, batch.partial])).toEqual([
      [CONNECTION, 'stacks_users', SECUREFRAME_PUBLISH_BATCH, false],
      [CONNECTION, 'stacks_users', SECUREFRAME_PUBLISH_BATCH, false],
      [CONNECTION, 'stacks_users', 201, false],
    ])
    expect(fake!.published.flatMap(batch => batch.resources)).toEqual(accounts)
    // A full update leaves `partial` out, as the API's default.
    expect(fake!.requests.every(request => !('partial' in (request.json as object)))).toBe(true)

    expect(await client().publish(CONNECTION, 'stacks_users', [{ id: '7', active: false }], { partial: true })).toBe(1)
    expect(fake!.published.at(-1)).toEqual({ connectionId: CONNECTION, schemaSlug: 'stacks_users', resources: [{ id: '7', active: false }], partial: true })

    expect(await client().publish(CONNECTION, 'stacks_users', [])).toBe(0)
    const missing = await failureOf(client().publish('not-a-connection', 'stacks_users', accounts.slice(0, 1)))
    expect([missing.status, missing.message]).toEqual([404, expect.stringContaining('custom connection not-a-connection')])
  })

  it('attaches a file in three steps: staged with its size and MD5, sent to storage with only the headers given, then attached once', async () => {
    start()
    const bytes = new TextEncoder().encode('{"evidence":{"id":"authentication"}}\n')
    const evidenceId = await client().attachEvidence(TESTS[0]!.id, { filename: 'authentication.json', bytes, contentType: 'application/json' }, '2030-01-02')

    const [stage, attach] = fake!.requests
    expect(stage).toMatchObject({ method: 'POST', path: '/file_uploads' })
    expect(stage!.query).toEqual({
      filename: 'authentication.json',
      byte_size: String(bytes.byteLength),
      checksum: createHash('md5').update(bytes).digest('base64'),
      content_type: 'application/json',
    })
    expect(fake!.storageRequests).toHaveLength(1)
    expect(fake!.storageRequests[0]!.headers.authorization).toBeUndefined()
    expect(fake!.storageRequests[0]!.bytes).toBe(bytes.byteLength)
    expect(attach).toMatchObject({ method: 'POST', path: `/tests/${TESTS[0]!.id}/evidences` })
    expect(attach!.query.activity_completion).toBe('2030-01-02')
    expect(fake!.evidences).toHaveLength(1)
    expect(fake!.evidences[0]).toMatchObject({ id: evidenceId, testId: TESTS[0]!.id, filename: 'authentication.json', contentType: 'application/json', activityCompletion: '2030-01-02' })
    expect(new TextDecoder().decode(fake!.evidences[0]!.bytes)).toBe('{"evidence":{"id":"authentication"}}\n')
    expect(fake!.requests).toHaveLength(2)

    const tooBig = await failureOf(client().attachEvidence(TESTS[0]!.id, { filename: 'big.json', bytes: new Uint8Array(32 * 1024 * 1024 + 1), contentType: 'application/json' }, '2030-01-02'))
    expect(tooBig.message).toContain('over the 32 MB')
    expect(fake!.requests).toHaveLength(2)
  })

  it('finds a test by its key or its id', async () => {
    start()
    expect((await client().findTest('encryption_in_transit_web_app')).id).toBe(TESTS[1]!.id)
    expect(fake!.requests.at(-1)!.query).toMatchObject({ q: 'key:"encryption_in_transit_web_app"', page: '1', per_page: '100' })
    expect((await client().findTest(TESTS[1]!.id)).key).toBe('encryption_in_transit_web_app')
    expect(fake!.requests.at(-1)!.path).toBe(`/tests/${TESTS[1]!.id}`)

    const refused = await failureOf(client({ secret: 'wrong' }).findTest('session_timeout'))
    expect(refused.message).toStartWith('Secureframe did not accept the API key and secret while trying to find the test session_timeout (401).')

    const unknown = await failureOf(client().findTest('no_such_test'))
    expect(unknown.message).toBe('Secureframe has no test with the key "no_such_test". Use the key shown on the test\'s page, or its id.')
  })

  it('pages through a listing 100 at a time, and says when the 10,000-record limit cut it short', async () => {
    start([
      ...Array.from({ length: 250 }, (_, index) => ({ id: `a${index}`, third_party_id: String(index + 1), email: `a${index}@example.com`, active: true, vendor_name: 'Stacks App' })),
      ...Array.from({ length: 30 }, (_, index) => ({ id: `b${index}`, third_party_id: String(index + 1), email: `b${index}@example.com`, active: true, vendor_name: 'GitHub' })),
    ])
    const listing = await client().list('/user_accounts', { q: `vendor_name:${lucenePhrase('Stacks App')} AND active:true` })
    expect([listing.records.length, listing.total, listing.truncated]).toEqual([250, 250, false])
    expect(fake!.requests.map(request => [request.query.page, request.query.per_page])).toEqual([['1', '100'], ['2', '100'], ['3', '100']])
    expect(new Set(listing.records.map(record => record.attributes.vendor_name))).toEqual(new Set(['Stacks App']))

    fake!.requests.length = 0
    fake!.userAccounts.push(...Array.from({ length: 10_050 - 250 }, (_, index) => ({ id: `c${index}`, third_party_id: String(1000 + index), email: `c${index}@example.com`, active: true, vendor_name: 'Stacks App' })))
    const capped = await client().list('/user_accounts', { q: 'vendor_name:"Stacks App"' })
    expect([capped.records.length, capped.total, capped.truncated]).toEqual([10_000, 10_050, true])
    expect(fake!.requests).toHaveLength(100)
  })

  it('waits out a 429 as Retry-After asks, or backs off, and gives up after its tries', async () => {
    start()
    fake!.throttle(2, '3')
    await client().findTest(TESTS[0]!.id)
    expect(waits).toEqual([3000, 3000])
    expect(fake!.requests).toHaveLength(3)

    waits.length = 0
    fake!.throttle(3)
    await client().findTest(TESTS[0]!.id)
    expect(waits).toEqual([1000, 2000, 4000])

    waits.length = 0
    fake!.requests.length = 0
    fake!.throttle(10)
    const limited = await failureOf(client({ attempts: 3 }).findTest(TESTS[0]!.id))
    expect([limited.status, fake!.requests.length, waits]).toEqual([429, 3, [1000, 2000]])
    expect(limited.message).toContain('the limit of 500 requests a minute')
  })

  it('reads Retry-After as seconds or a date, and never waits past a minute', () => {
    const answer = (value: string): Response => new Response(null, { status: 429, headers: { 'Retry-After': value } })
    expect(retryDelay(answer('0'), 0)).toBe(0)
    expect(retryDelay(answer('600'), 0)).toBe(60_000)
    const soon = retryDelay(answer(new Date(Date.now() + 5000).toUTCString()), 0)
    expect(soon).toBeGreaterThan(3000)
    expect(soon).toBeLessThanOrEqual(5000)
    expect(retryDelay(new Response(null, { status: 429 }), 10)).toBe(60_000)
  })
})

describe('the accounts the sync sends', () => {
  const review = {
    users: [
      { id: 1, email: 'ada@example.com', roles: [{ name: 'admin', guard: 'web' }, { name: 'admin', guard: 'api' }, { name: 'billing', guard: 'web' }], mfa: { totp: true, passkeys: 0 }, disabled: false },
      { id: 2, email: 'grace@example.com', roles: [{ name: 'admin', guard: 'api' }], mfa: { totp: false, passkeys: 2 }, disabled: false },
      { id: 3, email: 'linus@example.com', roles: [], mfa: { totp: false, passkeys: 0 }, disabled: true },
    ],
  }

  it('are every account that can sign in, admin only through the app\'s admin role on its guard', () => {
    expect(secureframeAccounts(review, { name: 'admin', guard: 'web' })).toEqual([
      { id: '1', email: 'ada@example.com', active: true, admin: true, roles: 'admin, billing', two_factor_enabled: true },
      { id: '2', email: 'grace@example.com', active: true, admin: false, roles: 'admin', two_factor_enabled: true },
      { id: '3', email: 'linus@example.com', active: false, admin: false, roles: '', two_factor_enabled: false },
    ])
    expect(secureframeAccounts(review, null).some(account => account.admin)).toBe(false)
  })

  it('deactivate what Secureframe still holds as active that the app no longer has', () => {
    const current = secureframeAccounts(review, null)
    expect(secureframeRemovedAccounts([
      { third_party_id: '1', active: true },
      { third_party_id: '10', active: true },
      { third_party_id: '9', active: true },
      { third_party_id: '9', active: true },
      { third_party_id: '11', active: false },
      { third_party_id: null, active: true },
    ], current)).toEqual([{ id: '9', active: false }, { id: '10', active: false }])
  })

  it('quote a Lucene phrase whole', () => {
    expect(lucenePhrase('Stacks "App"\\1')).toBe('"Stacks \\"App\\"\\\\1"')
  })
})

describe('compliance.secureframe', () => {
  it('is off until the key and secret are set, and a dry run until something is mapped', () => {
    for (const unset of [undefined, {}, { apiKey: '', apiSecret: '  ', connectionId: '', tests: { authentication: '' } }]) {
      expect(secureframeSettings(unset)).toEqual({
        apiKey: null,
        apiSecret: null,
        baseUrl: 'https://api.secureframe.com',
        connectionId: null,
        schemaSlug: 'stacks_users',
        vendorName: null,
        tests: [],
        schedule: true,
        credentials: false,
        mapped: false,
      })
    }
    expect(secureframeSettings({ apiKey: 'k', apiSecret: 's' })).toMatchObject({ credentials: true, mapped: false })
    expect(secureframeSettings({ apiKey: 'k', apiSecret: 's', connectionId: CONNECTION })).toMatchObject({ credentials: true, mapped: true })
    expect(secureframeSettings({ apiKey: 'k', apiSecret: 's', tests: { retention: 'log_retention' } })).toMatchObject({ credentials: true, mapped: true })
  })

  it('maps evidence files to tests in the bundle\'s order, and refuses a name that is not a file', () => {
    expect(secureframeSettings({ tests: { 'retention': 'log_retention', 'authentication': 'session_timeout', 'audit-log': ' ' } }).tests).toEqual([
      { evidence: 'authentication', test: 'session_timeout' },
      { evidence: 'retention', test: 'log_retention' },
    ])
    expect(() => secureframeSettings({ tests: { authentications: 'session_timeout' } }))
      .toThrow('compliance.secureframe.tests has "authentications", which is not a file of the evidence bundle. Use one of: compliance-check, authentication, transport, access-review, backups, audit-log, retention.')
  })

  it('needs the key and the secret together, and sends them only over HTTPS', () => {
    expect(() => secureframeSettings({ apiKey: 'k' })).toThrow('compliance.secureframe sets apiKey but not apiSecret: Secureframe needs both, from SECUREFRAME_API_KEY and SECUREFRAME_API_SECRET.')
    expect(() => secureframeSettings({ apiSecret: 's' })).toThrow('sets apiSecret but not apiKey')
    expect(secureframeSettings({ region: 'uk' }).baseUrl).toBe('https://api-uk.secureframe.com')
    expect(() => secureframeSettings({ region: 'eu' })).toThrow('compliance.secureframe.region must be \'us\' or \'uk\', got "eu".')
    expect(secureframeSettings({ apiUrl: 'https://proxy.example.com/secureframe/' }).baseUrl).toBe('https://proxy.example.com/secureframe')
    expect(secureframeSettings({ apiUrl: 'http://127.0.0.1:8123' }).baseUrl).toBe('http://127.0.0.1:8123')
    expect(secureframeSettings({ apiUrl: 'http://[::1]:8123/' }).baseUrl).toBe('http://[::1]:8123')
    expect(() => secureframeSettings({ apiUrl: 'http://proxy.example.com' })).toThrow('compliance.secureframe.apiUrl must use HTTPS, since the API key and secret go with every request: got http://proxy.example.com.')
    expect(() => secureframeSettings({ apiUrl: 'not a url' })).toThrow('compliance.secureframe.apiUrl "not a url" is not a URL.')
  })

  it('refuses a value of the wrong kind rather than reading it as unset', () => {
    expect(() => secureframeSettings({ connectionId: 42 })).toThrow('compliance.secureframe.connectionId must be a string, got 42.')
    expect(() => secureframeSettings({ schedule: 'daily' })).toThrow('compliance.secureframe.schedule must be true or false, got "daily".')
    expect(() => secureframeSettings({ tests: ['authentication'] })).toThrow('compliance.secureframe.tests must map evidence files to Secureframe tests.')
    expect(() => secureframeSettings('on')).toThrow('compliance.secureframe must be an object.')
    expect(secureframeSettings({ schedule: false, schemaSlug: 'app_users', vendorName: 'Stacks App' })).toMatchObject({ schedule: false, schemaSlug: 'app_users', vendorName: 'Stacks App' })
  })
})


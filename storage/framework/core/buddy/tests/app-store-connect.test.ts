import { describe, expect, it, setSystemTime } from 'bun:test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestFlightBuild } from '../src/app-store-connect'
import { AppStoreConnect, appStoreConnectCredentials, appStoreConnectKeyLocations, appStoreConnectKeyPath, appStoreConnectToken, buildsToExpire, describeTeamTesterInvite, describeTesterSync, managedProfileName, tagForXcodeCloudRun, testerAddresses, waitForBuild } from '../src/app-store-connect'

/** A P-256 key pair, the private half as the .p8 PEM App Store Connect hands out. */
async function keyPair(): Promise<{ pem: string, publicKey: CryptoKey }> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair
  const pkcs8 = Buffer.from(await crypto.subtle.exportKey('pkcs8', pair.privateKey)).toString('base64')
  const pem = `-----BEGIN PRIVATE KEY-----\n${pkcs8.match(/.{1,64}/g)!.join('\n')}\n-----END PRIVATE KEY-----`
  return { pem, publicKey: pair.publicKey }
}

const decode = (part: string): any => JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString())

function build(number: number, state = 'VALID', expired = false): TestFlightBuild {
  return { id: `b${number}`, number, uploadedDate: '', processingState: state, expired }
}

describe('App Store Connect for release:ios', () => {
  it('assigns a processed build to the configured internal group found on a later app page', async () => {
    const writes: Array<{ path: string, body: unknown }> = []
    const api = new AppStoreConnect('token', async (input, init) => {
      const url = new URL(input)
      if (init?.method === 'POST') {
        writes.push({ path: url.pathname, body: JSON.parse(String(init.body)) })
        return new Response(null, { status: 204 })
      }
      if (url.pathname === '/v1/apps/app/betaGroups') {
        return url.searchParams.has('cursor')
          ? Response.json({ data: [{ id: 'team', attributes: { name: 'Team', isInternalGroup: true } }] })
          : Response.json({ data: [{ id: 'public', attributes: { name: 'Public', isInternalGroup: false } }], links: { next: 'https://api.appstoreconnect.apple.com/v1/apps/app/betaGroups?cursor=2' } })
      }
      if (url.pathname === '/v1/betaGroups' && url.searchParams.get('filter[builds]') === 'b158') return Response.json({ data: [] })
      return new Response('Unexpected Apple request', { status: 404 })
    })
    expect(await api.assignBuildToInternalGroups('app', build(158), ['Team'])).toEqual([{ id: 'team', name: 'Team', isInternalGroup: true, hasAccessToAllBuilds: false }])
    expect(writes).toEqual([{ path: '/v1/betaGroups/team/relationships/builds', body: { data: [{ type: 'builds', id: 'b158' }] } }])
  })

  it('pages the supported build-filtered collection for membership and delivery status', async () => {
    const chosen = { ...build(158), id: 'build/with ?' }
    let writes = 0
    const calls: URL[] = []
    const api = new AppStoreConnect('token', async (input, init) => {
      const url = new URL(input)
      calls.push(url)
      if (init?.method === 'POST') { writes++; return new Response(null, { status: 204 }) }
      if (url.pathname === '/v1/apps/app/betaGroups')
        return Response.json({ data: [{ id: 'team', attributes: { name: 'Team', isInternalGroup: true } }] })
      if (url.pathname === `/v1/builds/${encodeURIComponent(chosen.id)}/buildBetaDetail`)
        return Response.json({ data: { attributes: { internalBuildState: 'IN_BETA_TESTING' } } })
      if (url.pathname === '/v1/betaGroups' && url.searchParams.get('filter[builds]') === chosen.id) {
        return url.searchParams.has('cursor')
          ? Response.json({ data: [{ id: 'team' }] })
          : Response.json({ data: [{ id: 'external' }], links: { next: `https://api.appstoreconnect.apple.com/v1/betaGroups?filter[builds]=${encodeURIComponent(chosen.id)}&cursor=2` } })
      }
      return new Response('GET_RELATED is not allowed for a build’s betaGroups relationship', { status: 403 })
    })
    await api.assignBuildToInternalGroups('app', chosen, ['Team'])
    expect(await api.testFlightStatus(chosen.id)).toEqual({ internalBuildState: 'IN_BETA_TESTING', groupIds: ['external', 'team'] })
    expect(writes).toBe(0)
    expect(calls.filter(url => url.pathname === '/v1/betaGroups')).toHaveLength(4)
    expect(calls.filter(url => url.pathname.startsWith('/v1/builds/') && url.pathname.endsWith('/betaGroups'))).toEqual([])
  })

  it('rejects missing, external or ambiguous groups before distributing any build', async () => {
    for (const groups of [[], [{ id: 'public', attributes: { name: 'Team', isInternalGroup: false } }],
      [{ id: 'one', attributes: { name: 'Team', isInternalGroup: true } }, { id: 'two', attributes: { name: 'Team', isInternalGroup: true } }]]) {
      let writes = 0
      const api = new AppStoreConnect('token', async (_url, init) => {
        if (init?.method === 'POST') writes++
        return Response.json({ data: groups })
      })
      await expect(api.assignBuildToInternalGroups('app', build(158), ['Team'])).rejects.toThrow('existing internal group')
      expect(writes).toBe(0)
    }
  })

  it('waits for actual internal group delivery before retiring an older build', async () => {
    let clock = 0
    let assigned = false
    const operations: string[] = []
    const api = new AppStoreConnect('token', async (input, init) => {
      const url = new URL(input)
      const path = url.pathname
      if (init?.method === 'POST') { assigned = true; operations.push('assign'); return new Response(null, { status: 204 }) }
      if (init?.method === 'PATCH') { operations.push(`expire:${path}`); return Response.json({ data: {} }) }
      if (path === '/v1/apps/app/betaGroups') return Response.json({ data: [{ id: 'team', attributes: { name: 'Team', isInternalGroup: true } }] })
      if (path === '/v1/betaGroups' && new URL(input).searchParams.get('filter[builds]') === 'b158') return Response.json({ data: assigned && clock >= 60_000 ? [{ id: 'team', attributes: { name: 'Team', isInternalGroup: true } }] : [] })
      if (path === '/v1/builds/b158/buildBetaDetail') return Response.json({ data: { attributes: { internalBuildState: clock >= 60_000 ? 'IN_BETA_TESTING' : 'READY_FOR_BETA_TESTING' } } })
      if (path === '/v1/builds') {
        if (url.searchParams.has('filter[version]')) return Response.json({ data: [{ id: 'b158', attributes: { version: '158', processingState: clock ? 'VALID' : 'PROCESSING', expired: false } }] })
        return Response.json({ data: [155, 156, 157, 158, 159].map(number => ({ id: `b${number}`, attributes: { version: String(number), processingState: 'VALID', expired: false } })) })
      }
      return new Response('Unexpected Apple request', { status: 404 })
    })
    const result = await api.deliverBuild('app', '1.0.0', 158, {
      groups: ['Team'], keepBuilds: 1, timeoutMs: 90_000, intervalMs: 30_000, now: () => clock,
      sleep: async ms => { expect(operations.filter(operation => operation.startsWith('expire:'))).toEqual([]); clock += ms },
    })
    expect(result?.number).toBe(158)
    expect(clock).toBe(60_000)
    expect(operations).toEqual(['assign', 'expire:/v1/builds/b156', 'expire:/v1/builds/b155'])
  })

  it.each([true, false])('waits for automatic internal membership without a rejected manual assignment (delivered: %s)', async (delivered) => {
    let clock = 0
    let writes = 0
    const api = new AppStoreConnect('token', async (input, init) => {
      const url = new URL(input)
      if (init?.method === 'POST' || init?.method === 'PATCH') {
        writes++
        return new Response('Cannot add internal group to a build', { status: 422 })
      }
      if (url.pathname === '/v1/apps/app/betaGroups') {
        expect(url.searchParams.get('fields[betaGroups]')).toContain('hasAccessToAllBuilds')
        return Response.json({ data: [{ id: 'team', attributes: { name: 'Team', isInternalGroup: true, hasAccessToAllBuilds: true } }] })
      }
      if (url.pathname === '/v1/betaGroups')
        return Response.json({ data: delivered && clock >= 30_000 ? [{ id: 'team' }] : [] })
      if (url.pathname === '/v1/builds/b158/buildBetaDetail')
        return Response.json({ data: { attributes: { internalBuildState: 'IN_BETA_TESTING' } } })
      if (url.pathname === '/v1/builds')
        return Response.json({ data: [{ id: 'b158', attributes: { version: '158', processingState: 'VALID', expired: false } }] })
      return new Response('Unexpected Apple request', { status: 404 })
    })
    const result = await api.deliverBuild('app', '1.0.0', 158, {
      groups: ['Team'], timeoutMs: 60_000, intervalMs: 30_000, now: () => clock,
      sleep: async ms => { clock += ms },
    })
    expect(result?.number ?? null).toBe(delivered ? 158 : null)
    expect(clock).toBe(delivered ? 30_000 : 60_000)
    expect(writes).toBe(0)
  })

  it('leaves older builds available when internal testing never becomes ready', async () => {
    let clock = 0
    let assignments = 0
    let expirations = 0
    const api = new AppStoreConnect('token', async (input, init) => {
      const path = new URL(input).pathname
      if (init?.method === 'POST') { assignments++; return new Response(null, { status: 204 }) }
      if (init?.method === 'PATCH') { expirations++; return Response.json({ data: {} }) }
      if (path === '/v1/apps/app/betaGroups') return Response.json({ data: [{ id: 'team', attributes: { name: 'Team', isInternalGroup: true } }] })
      if (path === '/v1/betaGroups' && new URL(input).searchParams.get('filter[builds]') === 'b158') return Response.json({ data: [] })
      if (path === '/v1/builds/b158/buildBetaDetail') return Response.json({ data: { attributes: { internalBuildState: 'READY_FOR_BETA_TESTING' } } })
      if (path === '/v1/builds') return Response.json({ data: [{ id: 'b158', attributes: { version: '158', processingState: 'VALID', expired: false } }] })
      return new Response('Unexpected Apple request', { status: 404 })
    })
    expect(await api.deliverBuild('app', '1.0.0', 158, { groups: ['Team'], timeoutMs: 60_000, now: () => clock, sleep: async ms => { clock += ms } })).toBeNull()
    expect(clock).toBe(60_000)
    expect(assignments).toBe(1)
    expect(expirations).toBe(0)
  })

  it('resumes existing membership without assigning twice and rejects unready or expired builds', async () => {
    let assigned = false
    let writes = 0
    const api = new AppStoreConnect('token', async (input, init) => {
      if (init?.method === 'POST') { assigned = true; writes++; return new Response(null, { status: 204 }) }
      const url = new URL(input)
      if (url.pathname.startsWith('/v1/apps/') || url.pathname === '/v1/betaGroups' && url.searchParams.get('filter[builds]') === 'b158')
        return Response.json({ data: url.pathname.startsWith('/v1/apps/') || assigned ? [{ id: 'team', attributes: { name: 'Team', isInternalGroup: true } }] : [] })
      return new Response('GET_RELATED is not allowed for a build’s betaGroups relationship', { status: 403 })
    })
    await api.assignBuildToInternalGroups('app', build(158), ['Team', 'Team'])
    await api.assignBuildToInternalGroups('app', build(158), ['Team'])
    expect(writes).toBe(1)
    for (const candidate of [build(158, 'PROCESSING'), build(158, 'FAILED'), build(158, 'VALID', true)])
      await expect(api.assignBuildToInternalGroups('app', candidate, ['Team'])).rejects.toThrow('processed, unexpired')
    expect(writes).toBe(1)
  })

  it('does not follow a group pagination link to another service', async () => {
    const calls: string[] = []
    const api = new AppStoreConnect('token', async input => {
      calls.push(input)
      return Response.json({ data: [], links: { next: 'https://other.example/v1/groups' } })
    })
    await expect(api.internalTestFlightGroups('app', ['Team'])).rejects.toThrow('unsafe pagination')
    expect(calls).toHaveLength(1)
    expect(new URL(calls[0]!).origin).toBe('https://api.appstoreconnect.apple.com')
  })

  it('reads the key from the environment, inline or from its file, and nothing without all three parts', async () => {
    const { pem } = await keyPair()
    expect(appStoreConnectCredentials({})).toBeNull()
    expect(appStoreConnectCredentials({ APP_STORE_CONNECT_KEY_ID: 'K', APP_STORE_CONNECT_ISSUER_ID: 'I' })).toBeNull()
    // One line in an env file, with literal \n.
    const inline = appStoreConnectCredentials({ APP_STORE_CONNECT_KEY_ID: 'K', APP_STORE_CONNECT_ISSUER_ID: 'I', APP_STORE_CONNECT_PRIVATE_KEY: pem.replace(/\n/g, '\\n') })
    expect(inline?.privateKey).toBe(pem)
    const file = join(mkdtempSync(join(tmpdir(), 'asc-')), 'AuthKey_K.p8')
    writeFileSync(file, pem)
    expect(appStoreConnectCredentials({ APP_STORE_CONNECT_KEY_ID: 'K', APP_STORE_CONNECT_ISSUER_ID: 'I', APP_STORE_CONNECT_PRIVATE_KEY_PATH: file })?.privateKey).toBe(pem)
  })

  it('finds the key where Apple\'s own tools keep it, so a project needs only its id and issuer', async () => {
    const { pem } = await keyPair()
    const home = mkdtempSync(join(tmpdir(), 'asc-home-'))
    const cwd = mkdtempSync(join(tmpdir(), 'asc-cwd-'))
    const env = { HOME: home, APP_STORE_CONNECT_KEY_ID: 'ABC123', APP_STORE_CONNECT_ISSUER_ID: 'I' }
    expect(appStoreConnectKeyLocations('ABC123', { HOME: home, API_PRIVATE_KEYS_DIR: '/keys' }, cwd)).toEqual([
      '/keys/AuthKey_ABC123.p8',
      join(cwd, 'private_keys', 'AuthKey_ABC123.p8'),
      join(home, 'private_keys', 'AuthKey_ABC123.p8'),
      join(home, '.private_keys', 'AuthKey_ABC123.p8'),
      join(home, '.appstoreconnect', 'private_keys', 'AuthKey_ABC123.p8'),
    ])
    expect(appStoreConnectKeyPath(env, cwd)).toBeNull()
    expect(appStoreConnectCredentials(env, cwd)).toBeNull()
    mkdirSync(join(home, '.appstoreconnect', 'private_keys'), { recursive: true })
    const file = join(home, '.appstoreconnect', 'private_keys', 'AuthKey_ABC123.p8')
    writeFileSync(file, pem)
    expect(appStoreConnectKeyPath(env, cwd)).toBe(file)
    expect(appStoreConnectCredentials(env, cwd)).toEqual({ keyId: 'ABC123', issuerId: 'I', privateKey: pem })
    // A key given as contents is not a file, and a key id is never a path.
    expect(appStoreConnectKeyPath({ ...env, APP_STORE_CONNECT_PRIVATE_KEY: pem }, cwd)).toBeNull()
    expect(appStoreConnectKeyPath({ ...env, APP_STORE_CONNECT_KEY_ID: '../ABC123' }, cwd)).toBeNull()
    // A path that was named and is missing is not papered over by another key.
    expect(appStoreConnectKeyPath({ ...env, APP_STORE_CONNECT_PRIVATE_KEY_PATH: join(home, 'gone.p8') }, cwd)).toBeNull()
  })

  it('signs a 20-minute ES256 token the key\'s public half verifies', async () => {
    const { pem, publicKey } = await keyPair()
    const token = await appStoreConnectToken({ keyId: 'ABC123', issuerId: 'issuer-uuid', privateKey: pem }, 1_700_000_000_000)
    const [header, payload, signature] = token.split('.')
    expect(decode(header!)).toEqual({ alg: 'ES256', kid: 'ABC123', typ: 'JWT' })
    expect(decode(payload!)).toEqual({ iss: 'issuer-uuid', iat: 1_700_000_000, exp: 1_700_000_000 + 1200, aud: 'appstoreconnect-v1' })
    const raw = Buffer.from(signature!.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
    expect(raw.length).toBe(64)
    expect(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, publicKey, raw, Buffer.from(`${header}.${payload}`))).toBe(true)
  })

  it('names the tag after the number Xcode Cloud gives the next run', () => {
    expect(tagForXcodeCloudRun('1.0.0', 9)).toBe('v1.0.0-build.10')
  })

  it('keeps a long release wait authenticated without extending Apple token lifetimes', async () => {
    const { pem, publicKey } = await keyPair()
    const start = Date.parse('2026-11-02T00:00:00Z')
    const presented: string[] = []
    const apple = async (url: string, init?: RequestInit) => {
      expect(new URL(url).pathname).toBe('/v1/apps')
      const token = new Headers(init?.headers).get('authorization')!.slice('Bearer '.length)
      const [header, payload, signature] = token.split('.')
      const claims = decode(payload!)
      const valid = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, publicKey, Buffer.from(signature!, 'base64url'), Buffer.from(`${header}.${payload}`))
      if (!valid || claims.exp <= Date.now() / 1000 || claims.exp - claims.iat > 1200)
        return new Response('Invalid or expired Apple token', { status: 401 })
      presented.push(token)
      return Response.json({ data: [{ id: 'hq-app' }] })
    }
    try {
      setSystemTime(start)
      const api = await AppStoreConnect.connect({ keyId: 'test', issuerId: 'test', privateKey: pem }, apple)
      expect(await api.appId('training.hq.test')).toBe('hq-app')
      setSystemTime(start + 10 * 60_000)
      expect(await api.appId('training.hq.test')).toBe('hq-app')
      expect(presented[1]).toBe(presented[0])
      setSystemTime(start + 21 * 60_000)
      expect(await Promise.all([api.appId('training.hq.test'), api.appId('training.hq.test')])).toEqual(['hq-app', 'hq-app'])
      expect(presented[2]).not.toBe(presented[0])
      expect(presented[3]).toBe(presented[2])
      setSystemTime(start + 42 * 60_000)
      expect(await api.appId('training.hq.test')).toBe('hq-app')
      expect(presented[4]).not.toBe(presented[2])
    }
    finally { setSystemTime() }
  })

  it('retires every finished build but the newest kept, and never one still processing', () => {
    const builds = [build(3), build(9), build(5), build(7), build(4), build(6, 'VALID', true), build(10, 'PROCESSING')]
    expect(buildsToExpire(builds, 1).map(b => b.number)).toEqual([7, 5, 4, 3])
    expect(buildsToExpire(builds, 0).map(b => b.number)).toEqual([9, 7, 5, 4, 3])
    expect(buildsToExpire([build(9)], 1)).toEqual([])
  })

  it('finds the app, its latest Xcode Cloud run and its builds, and expires one', async () => {
    const calls: Array<{ url: string, init?: RequestInit }> = []
    const answers: Record<string, unknown> = {
      '/v1/apps': { data: [{ id: '6820248190' }] },
      '/v1/ciProducts': { data: [{ id: 'product-1' }] },
      '/v1/ciProducts/product-1/buildRuns': { data: [{ attributes: { number: 9 } }] },
      '/v1/builds': { data: [{ id: 'b9', attributes: { version: '9', uploadedDate: '2026-10-09', processingState: 'VALID', expired: false } }] },
    }
    const fakeFetch = async (url: string, init?: RequestInit): Promise<Response> => {
      calls.push({ url, init })
      const path = new URL(url).pathname
      if (init?.method === 'PATCH') return new Response(JSON.stringify({ data: {} }), { status: 200 })
      return new Response(JSON.stringify(answers[path] ?? {}), { status: answers[path] ? 200 : 404 })
    }
    const api = new AppStoreConnect('token', fakeFetch)
    expect(await api.appId('training.hq.app')).toBe('6820248190')
    expect(calls[0]!.url).toContain('filter[bundleId]=training.hq.app')
    expect((calls[0]!.init!.headers as Record<string, string>).Authorization).toBe('Bearer token')
    expect(await api.latestXcodeCloudRun('6820248190')).toBe(9)
    expect(calls.at(-1)!.url).toContain('sort=-number')
    expect((await api.builds('6820248190'))[0]).toEqual({ id: 'b9', number: 9, uploadedDate: '2026-10-09', processingState: 'VALID', expired: false })
    await api.expire('b5')
    expect(calls.at(-1)!.init!.method).toBe('PATCH')
    expect(JSON.parse(String(calls.at(-1)!.init!.body))).toEqual({ data: { type: 'builds', id: 'b5', attributes: { expired: true } } })
    await expect(new AppStoreConnect('t', async () => new Response('nope', { status: 401 })).appId('x')).rejects.toThrow('answered 401')
  })

  it('finds one build by version and number, and sets its What to Test per locale', async () => {
    const calls: Array<{ url: string, method: string, body?: any }> = []
    const fakeFetch = async (url: string, init?: RequestInit): Promise<Response> => {
      const method = init?.method ?? 'GET'
      calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined })
      const path = new URL(url).pathname
      if (path === '/v1/builds')
        return Response.json({ data: [{ id: 'b93', attributes: { version: '93', uploadedDate: '2026-10-21', processingState: 'PROCESSING', expired: false } }] })
      if (path === '/v1/builds/b93/betaBuildLocalizations')
        return Response.json({ data: [{ id: 'loc-en', attributes: { locale: 'en-US', whatsNew: null } }] })
      return Response.json({ data: {} }, { status: method === 'POST' ? 201 : 200 })
    }
    const api = new AppStoreConnect('token', fakeFetch)
    expect(await api.build('app', '1.0.0', 93)).toEqual({ id: 'b93', number: 93, uploadedDate: '2026-10-21', processingState: 'PROCESSING', expired: false })
    expect(decodeURIComponent(calls[0]!.url)).toContain('filter[version]=93&filter[preReleaseVersion.version]=1.0.0')

    await api.setWhatToTest('b93', { 'en-US': 'Features\n- A page', 'de-DE': 'Features\n- A page' })
    expect(calls[2]).toEqual({ url: 'https://api.appstoreconnect.apple.com/v1/betaBuildLocalizations/loc-en', method: 'PATCH', body: { data: { type: 'betaBuildLocalizations', id: 'loc-en', attributes: { whatsNew: 'Features\n- A page' } } } })
    expect(calls[3]!.method).toBe('POST')
    expect(calls[3]!.body).toEqual({ data: { type: 'betaBuildLocalizations', attributes: { locale: 'de-DE', whatsNew: 'Features\n- A page' }, relationships: { build: { data: { type: 'builds', id: 'b93' } } } } })
  })

  it('waits for the upload until it appears or the time is up', async () => {
    let clock = 0
    let looks = 0
    const options = { intervalMs: 30_000, now: () => clock, sleep: async (ms: number) => { clock += ms } }
    const appearsOnThirdLook = { build: async () => ++looks >= 3 ? build(93, 'PROCESSING') : null }
    expect((await waitForBuild(appearsOnThirdLook, 'app', '1.0.0', 93, { ...options, timeoutMs: 60 * 60_000 }))?.number).toBe(93)
    expect(clock).toBe(60_000)

    clock = 0
    looks = 0
    const never = { build: async () => { looks++; return null } }
    expect(await waitForBuild(never, 'app', '1.0.0', 93, { ...options, timeoutMs: 5 * 60_000 })).toBeNull()
    // At 0, 30 s, … and the five minutes themselves.
    expect(looks).toBe(11)
    looks = 0
    expect(await waitForBuild(never, 'app', '1.0.0', 93, { ...options, timeoutMs: 0 })).toBeNull()
    expect(looks).toBe(1)
  })
})

/** A fake App Store Connect for tester sync: Tipami as it stood before its first automated release. */
function testerStore(overrides: { groups?: any[], members?: Record<string, string[]>, refuse?: (path: string, method: string) => Response | undefined } = {}) {
  const writes: Array<{ method: string, path: string, body: any }> = []
  const users: Record<string, any> = {
    'owner@example.com': { id: 'u-owner', attributes: { username: 'owner@example.com', firstName: 'Olga', lastName: 'Owner', allAppsVisible: true } },
    'second@example.com': { id: 'u-second', attributes: { username: 'Second@Example.com', firstName: 'Sam', lastName: 'Second', allAppsVisible: false } },
    'seen@example.com': { id: 'u-seen', attributes: { username: 'seen@example.com', firstName: 'Sia', lastName: 'Seen', allAppsVisible: false } },
  }
  const groups = overrides.groups ?? [{ id: 'g-internal', attributes: { name: 'Internal Testing', isInternalGroup: true, hasAccessToAllBuilds: false } }]
  const members = overrides.members ?? { 'g-internal': ['owner@example.com'] }
  const api = new AppStoreConnect('token', async (input, init) => {
    const url = new URL(input)
    const method = init?.method ?? 'GET'
    const refused = overrides.refuse?.(url.pathname, method)
    if (refused) return refused
    if (method !== 'GET') {
      const body = JSON.parse(String(init?.body))
      writes.push({ method, path: url.pathname, body })
      if (url.pathname === '/v1/betaGroups') return Response.json({ data: { id: 'g-new' } }, { status: 201 })
      if (url.pathname === '/v1/betaTesters') return Response.json({ data: { id: `t-made-${body.data.attributes.email}` } }, { status: 201 })
      return new Response(null, { status: 204 })
    }
    if (url.pathname === '/v1/apps/app/betaGroups') return Response.json({ data: groups })
    const group = /^\/v1\/betaGroups\/([^/]+)\/betaTesters$/.exec(url.pathname)
    if (group) return Response.json({ data: (members[group[1]!] ?? []).map(email => ({ id: `t-${email}`, attributes: { email } })) })
    if (url.pathname === '/v1/users') return Response.json({ data: [users[url.searchParams.get('filter[username]')!.toLowerCase()]].filter(Boolean) })
    if (url.pathname === '/v1/userInvitations') return Response.json({ data: url.searchParams.get('filter[email]') === 'invited@example.com' ? [{ id: 'i1', attributes: { email: 'invited@example.com' } }] : [] })
    if (url.pathname === '/v1/users/u-second/visibleApps') return Response.json({ data: [{ id: 'other-app' }] })
    if (url.pathname === '/v1/users/u-seen/visibleApps') return Response.json({ data: [{ id: 'app' }] })
    if (url.pathname === '/v1/betaTesters') {
      const email = url.searchParams.get('filter[email]')
      // Asked without the app, Apple answers with the address's records in
      // every app, none of which this app's group will take.
      if (url.searchParams.get('filter[apps]') !== 'app') return Response.json({ data: [{ id: 't-another-app', attributes: { email } }] })
      return Response.json({ data: email === 'seen@example.com' ? [{ id: 't-seen', attributes: { email: 'seen@example.com' } }] : [] })
    }
    return new Response(`Unexpected Apple request ${url.pathname}`, { status: 404 })
  })
  return { api, writes }
}

describe('TestFlight testers from config/mobile.ts', () => {
  it('takes addresses once each and refuses anything that is not one', () => {
    expect(testerAddresses([' a@example.com ', 'A@Example.com', 'b@example.com'])).toEqual(['a@example.com', 'b@example.com'])
    expect(() => testerAddresses(['not an address'])).toThrow('email addresses')
    expect(() => testerAddresses([42 as any])).toThrow('email addresses')
    expect(() => testerAddresses('a@example.com' as any)).toThrow('array')
  })

  it('adds a team user who cannot see the app by granting that one app, and leaves a stranger alone', async () => {
    const { api, writes } = testerStore()
    const results = await api.syncTesters('app', ['Internal Testing'], ['owner@example.com', 'second@example.com', 'seen@example.com', 'stranger@example.com', 'invited@example.com'])
    expect(results).toEqual([
      { email: 'owner@example.com', group: 'Internal Testing', outcome: 'member' },
      { email: 'second@example.com', group: 'Internal Testing', outcome: 'added', grantedAppAccess: true },
      { email: 'seen@example.com', group: 'Internal Testing', outcome: 'added' },
      { email: 'stranger@example.com', group: 'Internal Testing', outcome: 'not-on-team' },
      { email: 'invited@example.com', group: 'Internal Testing', outcome: 'invitation-pending' },
    ])
    expect(writes).toEqual([
      // Visibility of this app only, never a role change.
      { method: 'POST', path: '/v1/users/u-second/relationships/visibleApps', body: { data: [{ type: 'apps', id: 'app' }] } },
      // No tester record yet: one is created in the group, named as the team knows them.
      { method: 'POST', path: '/v1/betaTesters', body: { data: { type: 'betaTesters', attributes: { email: 'second@example.com', firstName: 'Sam', lastName: 'Second' }, relationships: { betaGroups: { data: [{ type: 'betaGroups', id: 'g-internal' }] } } } } },
      // An existing tester record joins the group.
      { method: 'POST', path: '/v1/betaGroups/g-internal/relationships/betaTesters', body: { data: [{ type: 'betaTesters', id: 't-seen' }] } },
    ])
    // Nobody was invited to the team or to anything else.
    expect(writes.some(write => write.path.includes('userInvitations'))).toBe(false)
    const lines = describeTesterSync(results)
    expect(lines[1]).toBe('second@example.com is now a tester in "Internal Testing", and their team account can now see this app')
    expect(lines[3]).toContain('is not on the App Store Connect team')
    expect(lines[3]).toContain('Beta App Review')
    expect(lines[3]).toContain('Nothing was sent to them')
    expect(lines[4]).toContain('has not accepted yet')
    expect(lines.join(' ')).not.toMatch(/[\u2013\u2014]/)
  })

  it('writes nothing in a dry run and says what it would do', async () => {
    const { api, writes } = testerStore({ groups: [], members: {} })
    const results = await api.syncTesters('app', ['Team'], ['second@example.com', 'stranger@example.com'], { dryRun: true })
    expect(writes).toEqual([])
    expect(results).toEqual([
      { email: 'second@example.com', group: 'Team', outcome: 'would-add', createdGroup: true, grantedAppAccess: true },
      { email: 'stranger@example.com', group: 'Team', outcome: 'not-on-team', createdGroup: true },
    ])
    expect(describeTesterSync(results)[0]).toBe('second@example.com would be added to "Team" (the group would be created), after granting their team account access to this app')
  })

  it('creates the first group as an internal one when the app has none by that name, and only the first', async () => {
    const { api, writes } = testerStore({ groups: [], members: {} })
    const results = await api.syncTesters('app', ['Team'], ['owner@example.com'])
    expect(writes[0]).toEqual({ method: 'POST', path: '/v1/betaGroups', body: { data: { type: 'betaGroups', attributes: { name: 'Team', isInternalGroup: true, hasAccessToAllBuilds: true }, relationships: { app: { data: { type: 'apps', id: 'app' } } } } } })
    expect(results).toEqual([{ email: 'owner@example.com', group: 'Team', outcome: 'added', createdGroup: true }])
    expect(writes[1]!.body.data.relationships.betaGroups.data).toEqual([{ type: 'betaGroups', id: 'g-new' }])
    await expect(testerStore().api.syncTesters('app', ['Internal Testing', 'Missing'], ['owner@example.com'])).rejects.toThrow('only the first')
  })

  it('needs a group to put testers in, and never an external one', async () => {
    await expect(testerStore().api.syncTesters('app', [], ['owner@example.com'])).rejects.toThrow('ios.testFlightGroups')
    const external = testerStore({ groups: [{ id: 'g-public', attributes: { name: 'Public', isInternalGroup: false } }] })
    await expect(external.api.syncTesters('app', ['Public'], ['owner@example.com'])).rejects.toThrow('internal group')
    expect(external.writes).toEqual([])
    // No addresses: nothing is even asked.
    expect(await testerStore({ refuse: () => new Response('no', { status: 500 }) }).api.syncTesters('app', ['Team'], [])).toEqual([])
  })

  it('reports Apple\'s refusal for one address and still adds the next', async () => {
    const { api } = testerStore({ refuse: (path, method) => method === 'POST' && path === '/v1/betaTesters' ? new Response('{"errors":[{"detail":"Tester is not eligible"}]}', { status: 409 }) : undefined })
    const results = await api.syncTesters('app', ['Internal Testing'], ['second@example.com', 'seen@example.com'])
    expect(results[0]).toMatchObject({ email: 'second@example.com', outcome: 'failed', grantedAppAccess: true })
    expect(results[0]!.detail).toContain('Tester is not eligible')
    expect(results[1]).toEqual({ email: 'seen@example.com', group: 'Internal Testing', outcome: 'added' })
    expect(describeTesterSync(results)[0]).toContain('could not be added')
  })
})

describe('inviting a tester to the team', () => {
  it('sends one invitation, for one role and this one app', async () => {
    const { api, writes } = testerStore()
    const result = await api.inviteTeamTester('app', { email: ' Stranger@Example.com ', firstName: ' Sam ', lastName: 'Stranger' })
    expect(result).toEqual({ email: 'Stranger@Example.com', outcome: 'invited', role: 'CUSTOMER_SUPPORT' })
    expect(writes).toEqual([{
      method: 'POST',
      path: '/v1/userInvitations',
      body: { data: {
        type: 'userInvitations',
        attributes: { email: 'Stranger@Example.com', firstName: 'Sam', lastName: 'Stranger', roles: ['CUSTOMER_SUPPORT'], allAppsVisible: false, provisioningAllowed: false },
        relationships: { visibleApps: { data: [{ type: 'apps', id: 'app' }] } },
      } },
    }])
    expect(describeTeamTesterInvite(result)).toContain('with access to this app only')
    expect(describeTeamTesterInvite(result)).not.toMatch(/[\u2013\u2014]/)
  })

  it('sends nothing to somebody already on the team, already invited, or in a dry run', async () => {
    const { api, writes } = testerStore()
    const person = { firstName: 'A', lastName: 'B' }
    expect(await api.inviteTeamTester('app', { email: 'owner@example.com', ...person })).toMatchObject({ outcome: 'on-team' })
    expect(await api.inviteTeamTester('app', { email: 'invited@example.com', ...person })).toMatchObject({ outcome: 'invitation-pending' })
    expect(await api.inviteTeamTester('app', { email: 'stranger@example.com', ...person, dryRun: true })).toMatchObject({ outcome: 'would-invite' })
    expect(writes).toEqual([])
  })

  it('says what to do when the key may not grant the role', async () => {
    const { api, writes } = testerStore({
      refuse: (path, method) => method === 'POST' && path === '/v1/userInvitations'
        ? new Response('{"errors":[{"status":"403","code":"FORBIDDEN_ERROR.ROLES_NOT_ALLOWED","detail":"The role \'CUSTOMER_SUPPORT\' cannot be edited by this caller"}]}', { status: 403 })
        : undefined,
    })
    const refused = api.inviteTeamTester('app', { email: 'stranger@example.com', firstName: 'Sam', lastName: 'Stranger' })
    await expect(refused).rejects.toThrow('may not invite someone as CUSTOMER_SUPPORT')
    await expect(refused).rejects.toThrow('Users and Access')
    await expect(refused).rejects.toThrow('Nothing was sent')
    expect(writes).toEqual([])
  })

  it('joins a second group with the tester record the first one made, and never one from another app', async () => {
    const { api, writes } = testerStore({
      groups: [
        { id: 'g-internal', attributes: { name: 'Internal Testing', isInternalGroup: true, hasAccessToAllBuilds: true } },
        { id: 'g-staff', attributes: { name: 'Staff', isInternalGroup: true, hasAccessToAllBuilds: true } },
      ],
      members: {},
    })
    const results = await api.syncTesters('app', ['Internal Testing', 'Staff'], ['seen@example.com', 'second@example.com'])
    expect(results.map(result => result.outcome)).toEqual(['added', 'added', 'added', 'added'])
    const testerWrites = writes.filter(write => write.path.includes('betaTesters'))
    expect(testerWrites.map(write => [write.path, write.body.data.id ?? write.body.data[0]?.id ?? write.body.data.attributes?.email])).toEqual([
      ['/v1/betaGroups/g-internal/relationships/betaTesters', 't-seen'],
      ['/v1/betaGroups/g-staff/relationships/betaTesters', 't-seen'],
      ['/v1/betaTesters', 'second@example.com'],
      ['/v1/betaGroups/g-staff/relationships/betaTesters', 't-made-second@example.com'],
    ])
    expect(JSON.stringify(writes)).not.toContain('t-another-app')
  })

  it('needs a named person and a role an invitation can carry', async () => {
    const { api, writes } = testerStore()
    await expect(api.inviteTeamTester('app', { email: 'stranger@example.com', firstName: '', lastName: 'B' })).rejects.toThrow('--first-name and --last-name')
    await expect(api.inviteTeamTester('app', { email: 'not an address', firstName: 'A', lastName: 'B' })).rejects.toThrow('email addresses')
    await expect(api.inviteTeamTester('app', { email: 'stranger@example.com', firstName: 'A', lastName: 'B', role: 'ACCOUNT_HOLDER' })).rejects.toThrow('not a role an invitation can carry')
    expect(writes).toEqual([])
  })
})

describe('App Store signing through the API', () => {
  const der = Buffer.from('the distribution certificate')
  const sha1 = new Bun.CryptoHasher('sha1').update(der).digest('hex').toUpperCase()

  it('matches the keychain\'s distribution identity to the certificate App Store Connect lists', async () => {
    const api = new AppStoreConnect('token', async (input) => {
      const url = new URL(input)
      expect(url.searchParams.get('filter[certificateType]')).toBe('DISTRIBUTION,IOS_DISTRIBUTION')
      return Response.json({ data: [
        { id: 'expired', attributes: { certificateContent: der.toString('base64'), name: 'Old', expirationDate: '2001-01-01T00:00:00Z' } },
        { id: 'other', attributes: { certificateContent: Buffer.from('someone else').toString('base64'), name: 'Other' } },
        { id: 'ours', attributes: { certificateContent: der.toString('base64'), name: 'Apple Distribution: Example', expirationDate: '2999-01-01T00:00:00Z' } },
      ] })
    })
    expect(await api.distributionCertificate([sha1.toLowerCase()])).toEqual({ id: 'ours', sha1, name: 'Apple Distribution: Example' })
    expect(await api.distributionCertificate(['0'.repeat(40)])).toBeNull()
  })

  function profileStore(profiles: any[], certificates: Record<string, string[]> = {}) {
    const writes: Array<{ method: string, path: string, body?: any }> = []
    const api = new AppStoreConnect('token', async (input, init) => {
      const url = new URL(input)
      const method = init?.method ?? 'GET'
      if (method === 'DELETE') { writes.push({ method, path: url.pathname }); return new Response(null, { status: 204 }) }
      if (method === 'POST') {
        const body = JSON.parse(String(init?.body))
        writes.push({ method, path: url.pathname, body })
        return Response.json({ data: { id: 'p-new', attributes: { name: body.data.attributes.name, uuid: '11111111-2222-3333-4444-555555555555', profileContent: 'bmV3' } } }, { status: 201 })
      }
      if (url.pathname === '/v1/bundleIds') {
        // Apple's filter matches prefixes: the widget comes back for the app too.
        return Response.json({ data: [{ id: 'b-widget', attributes: { identifier: 'org.example.app.liveactivity' } }, { id: 'b-app', attributes: { identifier: 'org.example.app' } }] })
      }
      if (url.pathname === '/v1/bundleIds/b-app/profiles') return Response.json({ data: profiles })
      const owner = /^\/v1\/profiles\/([^/]+)\/certificates$/.exec(url.pathname)
      if (owner) return Response.json({ data: (certificates[owner[1]!] ?? []).map(id => ({ id })) })
      return new Response(`Unexpected Apple request ${url.pathname}`, { status: 404 })
    })
    return { api, writes }
  }
  const active = (id: string, name: string, extra: Record<string, unknown> = {}) => ({ id, attributes: { name, profileType: 'IOS_APP_STORE', profileState: 'ACTIVE', uuid: `${id}-uuid`, profileContent: 'b2xk', expirationDate: '2999-01-01T00:00:00Z', ...extra } })

  it('reuses an active App Store profile signed with this certificate, whoever made it', async () => {
    const { api, writes } = profileStore([
      active('p-dev', 'Development', { profileType: 'IOS_APP_DEVELOPMENT' }),
      active('p-elsewhere', 'Another machine'),
      active('p-hand', 'Made by hand'),
    ], { 'p-elsewhere': ['c-other'], 'p-hand': ['c-ours'] })
    expect(await api.appStoreProfile('org.example.app', 'c-ours')).toEqual({ id: 'p-hand', name: 'Made by hand', uuid: 'p-hand-uuid', content: 'b2xk', bundleId: 'org.example.app', created: false })
    expect(writes).toEqual([])
  })

  it('creates its own profile when none is usable, replacing only the one it made before', async () => {
    const managed = managedProfileName('org.example.app')
    expect(managed).toBe('Stacks App Store org.example.app')
    const { api, writes } = profileStore([
      active('p-hand', 'Made by hand', { profileState: 'INVALID' }),
      active('p-ours', managed, { profileState: 'INVALID' }),
    ])
    const profile = await api.appStoreProfile('org.example.app', 'c-ours')
    expect(profile).toMatchObject({ id: 'p-new', name: managed, created: true, bundleId: 'org.example.app' })
    expect(writes).toEqual([
      { method: 'DELETE', path: '/v1/profiles/p-ours' },
      { method: 'POST', path: '/v1/profiles', body: { data: { type: 'profiles', attributes: { name: managed, profileType: 'IOS_APP_STORE' }, relationships: { bundleId: { data: { type: 'bundleIds', id: 'b-app' } }, certificates: { data: [{ type: 'certificates', id: 'c-ours' }] } } } } },
    ])
  })

  it('says how a bundle id gets registered when App Store Connect has none', async () => {
    const { api, writes } = profileStore([])
    await expect(api.appStoreProfile('org.example.unknown', 'c-ours')).rejects.toThrow('has no bundle id org.example.unknown')
    // Not an extension of the app being released, or of an app Apple does not know: nothing is registered.
    await expect(api.appStoreProfile('org.example.other.widget', 'c-ours', { extensionOf: 'org.example.app' })).rejects.toThrow('only registers the extensions')
    await expect(api.appStoreProfile('org.example.gone.widget', 'c-ours', { extensionOf: 'org.example.gone' })).rejects.toThrow('org.example.gone, is not registered either')
    expect(writes).toEqual([])
  })

  it('registers the bundle id of an extension the app gained, then makes its profile', async () => {
    const writes: Array<{ method: string, path: string, body?: any }> = []
    const api = new AppStoreConnect('token', async (input, init) => {
      const url = new URL(input)
      if ((init?.method ?? 'GET') === 'POST') {
        const body = JSON.parse(String(init?.body))
        writes.push({ method: 'POST', path: url.pathname, body })
        return url.pathname === '/v1/bundleIds'
          ? Response.json({ data: { id: 'b-clip' } }, { status: 201 })
          : Response.json({ data: { id: 'p-new', attributes: { name: body.data.attributes.name, uuid: '11111111-2222-3333-4444-555555555555', profileContent: 'bmV3' } } }, { status: 201 })
      }
      if (url.pathname === '/v1/bundleIds') return Response.json({ data: [{ id: 'b-app', attributes: { identifier: 'org.example.app', platform: 'IOS' } }] })
      if (url.pathname === '/v1/bundleIds/b-clip/profiles') return Response.json({ data: [] })
      return new Response(`Unexpected Apple request ${url.pathname}`, { status: 404 })
    })

    const profile = await api.appStoreProfile('org.example.app.liveactivity', 'c-ours', { extensionOf: 'org.example.app' })

    expect(profile).toMatchObject({ id: 'p-new', bundleId: 'org.example.app.liveactivity', created: true, registeredBundleId: true })
    expect(writes[0]).toEqual({ method: 'POST', path: '/v1/bundleIds', body: { data: { type: 'bundleIds', attributes: { identifier: 'org.example.app.liveactivity', name: 'XC org example app liveactivity', platform: 'IOS' } } } })
    expect(writes[1]).toMatchObject({ path: '/v1/profiles', body: { data: { relationships: { bundleId: { data: { type: 'bundleIds', id: 'b-clip' } } } } } })
  })
})

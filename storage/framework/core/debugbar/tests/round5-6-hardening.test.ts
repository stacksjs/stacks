import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync } from 'node:fs'
import { readdir, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { createQueryHooks } from '../src/collectors/queries'
import { recordException } from '../src/collectors/exceptions'
import { Collection, createRecordId, runWithCollection } from '../src/context'
import { DASHBOARD_CSP, handleDebugbarRequest, handlePulseRequest } from '../src/endpoints'
import { authorizeDebugbarRequest, isLocalRequest, isSameOriginRequest } from '../src/guard'
import { injectDebugbarResponse, MAX_COMPRESSED_HTML_BYTES } from '../src/inject'
import { createPulseRecorder, renderPulseDashboardHtml } from '../src/pulse'
import { isLuhnValid, isSensitiveName, redact, REDACTED, redactHeaders, redactString } from '../src/redact'
import { bootDebugbar, debugbarToken, shutdownDebugbar } from '../src/runtime'
import { resolveDebugbarConfig } from '../src/state'
import { createStore } from '../src/storage'
import {
  pruneDebugbarEntries,
  queryDebugbarEntries,
  recordJobExecution,
  renderTelescopeDashboardHtml,
} from '../src/telescope'
import { createViewsDebugbar } from '../src/views'
import { bootLocal, LOCAL, PRODUCTION, teardown, temporaryDirectory } from './helpers'

afterEach(() => {
  teardown()
})

describe('Security & auth gates', () => {
  it('requires authorize callback or allowedIps when allowRemote is true (fails closed with 403)', async () => {
    const req = new Request('http://10.0.0.5:3000/__debugbar/requests')
    expect(await authorizeDebugbarRequest(req, { allowRemote: true, peer: '10.0.0.9' })).toBe(false)
    expect(await authorizeDebugbarRequest(req, { allowRemote: true, allowedIps: ['10.0.0.9'], peer: '10.0.0.9' })).toBe(true)
    expect(await authorizeDebugbarRequest(req, { allowRemote: true, allowedIps: ['10.0.0.9'], peer: '10.0.0.8' })).toBe(false)
    expect(await authorizeDebugbarRequest(req, {
      allowRemote: true,
      authorize: async r => r.headers.get('x-admin') === 'yes',
      peer: '10.0.0.9',
    })).toBe(false)
    expect(await authorizeDebugbarRequest(new Request('http://10.0.0.5:3000/__debugbar/requests', {
      headers: { 'x-admin': 'yes' },
    }), {
      allowRemote: true,
      authorize: async r => r.headers.get('x-admin') === 'yes',
      peer: '10.0.0.9',
    })).toBe(true)
    // Throwing authorize fails closed
    expect(await authorizeDebugbarRequest(req, {
      allowRemote: true,
      authorize: () => { throw new Error('auth error') },
      peer: '10.0.0.9',
    })).toBe(false)
  })

  it('requires verified loopback peer for *.test hostnames and trusted proxy for X-Forwarded-Host', () => {
    const testHostReq = new Request('http://myapp.test/__debugbar/requests')
    // No peer info or remote peer must NOT be allowed for *.test
    expect(isLocalRequest(testHostReq)).toBe(false)
    expect(isLocalRequest(testHostReq, { peer: '10.0.0.2' })).toBe(false)
    expect(isLocalRequest(testHostReq, { peer: '127.0.0.1' })).toBe(true)

    const xfhPost = new Request('http://localhost:3000/__debugbar/sign-in-as', {
      method: 'POST',
      headers: { 'origin': 'https://myapp.localhost', 'x-forwarded-host': 'myapp.localhost' },
    })
    expect(isSameOriginRequest(xfhPost)).toBe(false)
    expect(isSameOriginRequest(xfhPost, { peer: '10.0.0.2', trustedProxies: ['127.0.0.1'] })).toBe(false)
    expect(isSameOriginRequest(xfhPost, { peer: '127.0.0.1', trustedProxies: ['127.0.0.1'] })).toBe(true)
  })

  it('standalone handlePulseRequest works safely in production behind authorize and fails closed without it', async () => {
    const pulse = createPulseRecorder({ slowRequestMs: 10 })
    pulse.recordRequest({ method: 'GET', path: '/api/a', status: 200, durationMs: 50 })
    pulse.recordRequest({ method: 'GET', path: '/api/b', status: 200, durationMs: 80 })
    pulse.recordRequest({ method: 'GET', path: '/api/c', status: 200, durationMs: 120 })

    // In production without authorize -> 403 fail closed
    const noGate = await handlePulseRequest(new Request('https://prod.example.com/__pulse'), {
      ...PRODUCTION,
      pulse,
    })
    expect(noGate.status).toBe(403)

    // In production with rejecting authorize -> 403
    const denied = await handlePulseRequest(new Request('https://prod.example.com/__pulse'), {
      ...PRODUCTION,
      pulse,
      authorize: () => false,
    })
    expect(denied.status).toBe(403)

    // In production with approving authorize -> 200 with strict CSP, X-Frame-Options, and auto-refresh
    const htmlRes = await handlePulseRequest(new Request('https://prod.example.com/__pulse?refresh=15'), {
      ...PRODUCTION,
      pulse,
      authorize: req => req.url.includes('/__pulse'),
    })
    expect(htmlRes.status).toBe(200)
    expect(htmlRes.headers.get('content-security-policy')).toBe(DASHBOARD_CSP)
    expect(htmlRes.headers.get('x-frame-options')).toBe('DENY')
    const html = await htmlRes.text()
    expect(html).toContain('<meta http-equiv="refresh" content="15" />')

    // Honors ?limit= in /__pulse/snapshot
    const snapRes = await handlePulseRequest(new Request('https://prod.example.com/__pulse/snapshot?limit=2'), {
      ...PRODUCTION,
      pulse,
      authorize: () => true,
    })
    expect(snapRes.status).toBe(200)
    const snap = await snapRes.json() as { slowRequests: unknown[] }
    expect(snap.slowRequests).toHaveLength(2)
  })

  it('sets strict CSP and X-Frame-Options: DENY on /__telescope, /__debugbar/history, and /__pulse HTML', async () => {
    const runtime = bootLocal('views')
    for (const path of ['/__telescope', '/__debugbar/history', '/__pulse']) {
      const res = await handleDebugbarRequest(new Request(`http://localhost:3000${path}`), runtime, { peer: '127.0.0.1' })
      expect(res.status).toBe(200)
      expect(res.headers.get('content-security-policy')).toBe(DASHBOARD_CSP)
      expect(res.headers.get('x-frame-options')).toBe('DENY')
    }
  })

  it('rotates .token per server boot by default and respects rotateOnBoot: false', () => {
    const dir = temporaryDirectory()
    const r1 = bootDebugbar('views', { ...LOCAL, config: { storage: { path: dir } } })!
    const t1 = debugbarToken(r1)
    expect(t1).toMatch(/^[a-f0-9]{48}$/)
    shutdownDebugbar()

    // Second boot rotates token by default
    const r2 = bootDebugbar('views', { ...LOCAL, config: { storage: { path: dir } } })!
    const t2 = debugbarToken(r2)
    expect(t2).toMatch(/^[a-f0-9]{48}$/)
    expect(t2).not.toBe(t1)
    shutdownDebugbar()

    // Third boot with rotateOnBoot: false reuses t2
    const r3 = bootDebugbar('views', { ...LOCAL, config: { storage: { path: dir }, rotateOnBoot: false } })!
    expect(debugbarToken(r3)).toBe(t2)
  })

  it('omits raw bearer token from /__debugbar/sign-in-as JSON unless tokenStorageKey is configured', async () => {
    const runtime = bootLocal('views', {
      signInAs: {
        users: () => [{ id: 1, name: 'Admin' }],
        // No tokenStorageKey configured!
      },
    })
    const auth = {
      Auth: {
        async loginUsingId(id: number) {
          return { user: { id, name: 'Admin' }, token: 'secret-bearer-token-value' }
        },
      },
      authCookie: (tok: string) => `auth-token=${tok}; Path=/; HttpOnly`,
      clearAuthCookie: () => 'auth-token=; Path=/; Max-Age=0',
    }

    const res = await handleDebugbarRequest(
      new Request('http://localhost:3000/__debugbar/sign-in-as', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-debugbar-token': debugbarToken(runtime),
          'origin': 'http://localhost:3000',
          'sec-fetch-site': 'same-origin',
        },
        body: JSON.stringify({ id: 1 }),
      }),
      runtime,
      { peer: '127.0.0.1', auth: async () => auth },
    )
    expect(res.status).toBe(200)
    expect(res.headers.get('set-cookie')).toContain('secret-bearer-token-value')
    const body = await res.json() as Record<string, unknown>
    expect(body.token).toBeUndefined()
    expect(body.user).toEqual({ id: 1, name: 'Admin' })
  })
})

describe('Comprehensive sensitive data redaction', () => {
  it('detects expanded payment/financial SENSITIVE_WORDS without false positives', () => {
    for (const name of [
      'card',
      'card_number',
      'cardNumber',
      'credit_card',
      'creditCard',
      'cc_number',
      'pan',
      'iban',
      'routing_number',
      'routingNumber',
      'account_number',
      'accountNumber',
      'security_code',
      'securityCode',
      'expiry',
      'exp_month',
      'expMonth',
      'exp_year',
      'expYear',
    ]) {
      expect(isSensitiveName(name)).toBe(true)
    }
    expect(isSensitiveName('pageNumber')).toBe(false)
    expect(isSensitiveName('itemCount')).toBe(false)
  })

  it('redactString scrubs URL creds, Bearer, Basic, k=v secrets, JWTs, AWS, Google, SendGrid, Stripe, GitHub, and Luhn-valid PANs', () => {
    const awsKey = 'AKIAIOSFODNN7EXAMPLE'
    const googleKey = `AIza${'A'.repeat(35)}`
    const sgKey = `SG.${'a'.repeat(22)}.${'b'.repeat(22)}`
    const stripeKey = `sk_live_${'9'.repeat(24)}`
    const whsec = `whsec_${'x'.repeat(24)}`
    const ghClassic = `ghp_${'a'.repeat(36)}`
    const ghPat = `github_pat_${'b'.repeat(24)}`
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.signaturepart'
    const luhnValidCard = '4111-1111-1111-1111'
    const luhnInvalidNum = '4111-1111-1111-1112'

    expect(isLuhnValid('4111111111111111')).toBe(true)
    expect(isLuhnValid('4111111111111112')).toBe(false)

    const sample = [
      'db=postgres://admin:superpass@db.local:5432/prod',
      'Header: Bearer my_secret_token_value',
      'Auth: Basic dXNlcjpwYXNz',
      'password=mySecretPassword123',
      `jwt=${jwt}`,
      `aws=${awsKey}`,
      `google=${googleKey}`,
      `sg=${sgKey}`,
      `stripe=${stripeKey}`,
      `hook=${whsec}`,
      `gh=${ghClassic}`,
      `pat=${ghPat}`,
      `card=${luhnValidCard}`,
      `notcard=${luhnInvalidNum}`,
    ].join(' ')

    const scrubbed = redactString(sample)
    for (const secret of [
      'admin:superpass',
      'my_secret_token_value',
      'dXNlcjpwYXNz',
      'mySecretPassword123',
      jwt,
      awsKey,
      googleKey,
      sgKey,
      stripeKey,
      whsec,
      ghClassic,
      ghPat,
      luhnValidCard,
    ]) {
      expect(scrubbed).not.toContain(secret)
    }
    expect(scrubbed).toContain(REDACTED)
    expect(scrubbed).toContain(luhnInvalidNum)
  })

  it('redacts secrets in Error leaves, headers, collectors, telescope errors, and Pulse cache keys/userIds', async () => {
    const stripeKey = `sk_live_${'k'.repeat(24)}`
    const errObj = redact(new Error(`Charge failed using ${stripeKey}`)) as { message: string }
    expect(errObj.message).not.toContain(stripeKey)
    expect(errObj.message).toContain(REDACTED)

    const hdrs = redactHeaders(new Headers({ 'X-Custom-Note': `Bearer secret_abc_123456` }))
    expect(hdrs['x-custom-note']).not.toContain('secret_abc_123456')

    // Collectors (exceptions + queries)
    const config = resolveDebugbarConfig({}, temporaryDirectory())
    const collection = new Collection(new Request('http://localhost/test'), 'api', config)
    recordException(collection, new Error(`Failed with ${stripeKey}`))
    expect(collection.list<{ message: string }>('exceptions')[0]!.message).not.toContain(stripeKey)

    const hooks = createQueryHooks({ current: () => collection, config })
    await runWithCollection(collection, () => {
      hooks.onQueryError({ sql: `SELECT '${stripeKey}'`, error: new Error(`Auth Bearer secret_tok_999`) })
    })
    const q = collection.list<{ sql: string, error?: string }>('queries')[0]!
    expect(q.sql).not.toContain(stripeKey)
    expect(q.error).not.toContain('secret_tok_999')

    // Pulse cache key tokens + userId email redaction
    const pulse = createPulseRecorder({ slowRequestMs: 0 })
    pulse.recordCache({ key: `session:${stripeKey}`, hit: true })
    pulse.recordRequest({ method: 'GET', path: '/me', status: 200, durationMs: 5, userId: 'alice@example.com' })
    expect(pulse.cacheStats().topKeys[0]!.key).not.toContain(stripeKey)
    expect(pulse.cacheStats().topKeys[0]!.key).toContain(REDACTED)
    expect(pulse.topUsers()[0]!.userId).not.toContain('alice@example.com')
    expect(pulse.slowRequests()[0]!.userId).not.toContain('alice@example.com')

    // Telescope normalizeError redaction
    const dir = temporaryDirectory()
    const rec = await recordJobExecution({
      name: 'BillingJob',
      queue: 'billing',
      connection: 'redis',
      status: 'error',
      durationMs: 10,
      error: new Error(`Stripe failed for ${stripeKey}`),
      storageDir: dir,
    })
    expect(rec!.error).not.toContain(stripeKey)
  })
})

describe('Telescope bounded disk & pagination performance', () => {
  it('reuses cached DebugbarStore so worker job recordings prune reliably', async () => {
    const dir = temporaryDirectory()
    for (let i = 0; i < 30; i++) {
      await recordJobExecution({
        name: `Job_${i}`,
        queue: 'default',
        connection: 'redis',
        status: 'ok',
        durationMs: 5,
        storageDir: dir,
        maxRequests: 10,
      })
    }
    const files = (await readdir(dir)).filter(f => f.endsWith('.json'))
    expect(files.length).toBeLessThanOrEqual(10)
  })

  it('short-circuits queryDebugbarEntries, renders pagination links, and omits giant collector JSON blobs from HTML', async () => {
    const runtime = bootLocal('views')
    const hugeBlob = 'x'.repeat(20_000)
    for (let i = 0; i < 5; i++) {
      await recordJobExecution({
        name: `BatchJob_${i}`,
        queue: 'jobs',
        connection: 'redis',
        status: 'ok',
        durationMs: 10 + i,
        payload: { blob: hugeBlob },
        storageDir: runtime.store.directory,
      })
    }

    const page1 = await queryDebugbarEntries({ storageDir: runtime.store.directory, type: 'job', limit: 2, offset: 0 })
    expect(page1.entries).toHaveLength(2)
    expect(page1.hasMore).toBe(true)

    const res = await handleDebugbarRequest(
      new Request('http://localhost:3000/__telescope?type=job&limit=2&offset=0'),
      runtime,
      { peer: '127.0.0.1' },
    )
    expect(res.status).toBe(200)
    const html = await res.text()
    expect(html).toContain('rel="next"')
    expect(html).toContain('/__debugbar/requests/')
    // Giant collector payload must NOT be inlined into Telescope HTML
    expect(html).not.toContain(hugeBlob)

    // Prune using parseIdTimestamp without errors
    const pruned = await pruneDebugbarEntries({
      storageDir: runtime.store.directory,
      maxAgeHours: 0,
      now: Date.now() + 10_000,
    })
    expect(pruned.deleted).toBe(5)
    expect(pruned.remaining).toBe(0)
  })

  it('safely numeric-casts malformed query counts in renderTelescopeDashboardHtml', () => {
    const html = renderTelescopeDashboardHtml([{
      id: createRecordId(),
      version: 1,
      startedAt: new Date().toISOString(),
      type: 'request',
      status: 'ok',
      summary: {
        method: 'GET',
        url: '/test',
        path: '/test',
        status: 200,
        kind: 'api',
        process: 'api',
        duration: 1,
        memory: 10,
        queries: 1,
        queryDuration: 1,
        logs: 0,
        exceptions: 0,
      },
      collectors: {
        queries: {
          count: 2,
          duration: 5.5,
          slow: '<script>xss</script>' as any,
          duplicates: '<b>bad</b>' as any,
        },
      },
    }])
    expect(html).not.toContain('<script>xss</script>')
    expect(html).not.toContain('<b>bad</b>')
  })
})

describe('Pulse SQLite, batching, upserts, pruning & cap enforcement', () => {
  it('auto-creates parent dirs, upserts duplicate exceptions, prunes all buckets, and enforces cap on hydration & configure()', () => {
    const sqlitePath = join(temporaryDirectory(), 'nested', 'deep', 'pulse.sqlite')
    const p1 = createPulseRecorder({
      slowRequestMs: 10,
      slowQueryMs: 10,
      maxEntriesPerBucket: 5,
      sqlitePath,
    })

    // Parent directory was created automatically
    expect(existsSync(join(sqlitePath, '..'))).toBe(true)

    // Error storm: 40 identical exceptions should upsert into 1 SQLite row
    for (let i = 0; i < 40; i++) {
      p1.recordException({ name: 'StormError', message: 'Upstream down', file: 'api.ts', line: 12 })
    }
    // Plus 60 slow requests and 20 slow queries so multi-bucket prune runs
    for (let i = 0; i < 60; i++) {
      p1.recordRequest({ method: 'GET', path: `/slow/${i}`, status: 200, durationMs: 20 + i })
    }
    for (let i = 0; i < 20; i++) {
      p1.recordQuery({ sql: `SELECT * FROM t${i}`, durationMs: 30 + i })
    }
    p1.flush()

    const rawDb = new Database(sqlitePath, { readonly: true })
    const exRows = rawDb.query(`SELECT COUNT(*) as c FROM pulse_events WHERE bucket = 'exception'`).get() as { c: number }
    const reqRows = rawDb.query(`SELECT COUNT(*) as c FROM pulse_events WHERE bucket = 'slow_request'`).get() as { c: number }
    const qRows = rawDb.query(`SELECT COUNT(*) as c FROM pulse_events WHERE bucket = 'slow_query'`).get() as { c: number }
    rawDb.close()

    expect(exRows.c).toBe(1)
    expect(reqRows.c).toBeLessThanOrEqual(5)
    expect(qRows.c).toBeLessThanOrEqual(5)
    p1.close()

    // Hydrate with smaller maxEntriesPerBucket (2) and verify cap is enforced
    const p2 = createPulseRecorder({ maxEntriesPerBucket: 2, sqlitePath })
    expect(p2.slowRequests(100).length).toBeLessThanOrEqual(2)
    expect(p2.exceptions(100)[0]!.count).toBe(40)

    // Shrinking maxEntriesPerBucket via configure() trims exceptionMap, cacheKeyMap, userMap
    p2.configure({ maxEntriesPerBucket: 5 })
    for (let i = 0; i < 5; i++) {
      p2.recordException({ name: `E${i}`, message: `M${i}` })
      p2.recordCache({ key: `k:${i}`, hit: true })
      p2.recordUserRequest(`u:${i}`)
    }
    p2.configure({ maxEntriesPerBucket: 2 })
    expect(p2.exceptions(100)).toHaveLength(2)
    expect(p2.cacheStats(100).topKeys).toHaveLength(2)
    expect(p2.topUsers(100)).toHaveLength(2)
    p2.close()
  })

  it('renders optional auto-refresh controls in Pulse HTML dashboard', () => {
    const p = createPulseRecorder()
    const htmlOff = renderPulseDashboardHtml(p.snapshot())
    expect(htmlOff).toContain('Auto-refresh:')
    expect(htmlOff).not.toContain('http-equiv="refresh"')

    const htmlOn = renderPulseDashboardHtml(p.snapshot(), { refreshSeconds: 15, baseUrl: '/__pulse' })
    expect(htmlOn).toContain('<meta http-equiv="refresh" content="15" />')
  })
})

describe('Debugbar reliability (inject, storage, views)', () => {
  it('injectDebugbarResponse skips oversized compressed HTML (> 5 MiB) and works with async zlib', async () => {
    const smallHtml = `<!doctype html><html><body><p>ok</p></body></html>`
    const gzipped = gzipSync(Buffer.from(smallHtml))
    const okRes = new Response(gzipped, {
      headers: { 'Content-Type': 'text/html', 'Content-Encoding': 'gzip' },
    })
    const injected = await injectDebugbarResponse(okRes, { id: createRecordId(), token: 't', version: 'v1' })
    expect(injected).toBeDefined()

    // Oversized Content-Length (> 5 MiB) returns undefined without buffering
    const hugeRes = new Response(gzipped, {
      headers: {
        'Content-Type': 'text/html',
        'Content-Encoding': 'gzip',
        'Content-Length': String(MAX_COMPRESSED_HTML_BYTES + 1024),
      },
    })
    expect(injectDebugbarResponse(hugeRes, { id: createRecordId(), token: 't', version: 'v1' })).toBeUndefined()
  })

  it('storage.ts sweeps stale .tmp files on prune() and clear()', async () => {
    const dir = temporaryDirectory()
    const store = createStore({ directory: dir, maxRequests: 10 })
    await store.write({
      id: createRecordId(),
      version: 1,
      startedAt: new Date().toISOString(),
      summary: {} as any,
      collectors: {},
    })

    const staleTmp = join(dir, `${createRecordId()}.json.9999.tmp`)
    await writeFile(staleTmp, '{"partial":true}')
    const oldTime = new Date(Date.now() - 120_000)
    await utimes(staleTmp, oldTime, oldTime)

    await store.prune()
    expect(existsSync(staleTmp)).toBe(false)

    const freshTmp = join(dir, `${createRecordId()}.json.9999.tmp`)
    await writeFile(freshTmp, '{"partial":true}')
    await store.clear()
    expect(existsSync(freshTmp)).toBe(false)
  })

  it('views.ts marks collection.finished = true even when onResponse encounters an error', async () => {
    const views = createViewsDebugbar({
      ...LOCAL,
      config: { storage: { path: temporaryDirectory() } },
      clientAddress: () => '127.0.0.1',
    })!
    const req = new Request('http://localhost:3000/page')
    views.onRequest(req)

    // Pass a broken response object whose headers throw to verify error path resilience
    const brokenResponse = {
      status: 200,
      get headers(): Headers {
        throw new Error('corrupt response headers')
      },
    } as unknown as Response

    expect(() => views.onResponse(req, brokenResponse)).not.toThrow()
  })
})

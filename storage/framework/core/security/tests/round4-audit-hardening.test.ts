import { Database } from 'bun:sqlite'
import { describe, expect, it } from 'bun:test'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateTypeScriptSdk } from '../../api/src/sdk-generator'
import { verifyLatestSqliteBackup } from '../../database/src/sqlite-backup-verify'
import { applySqliteSafetyPragmas, buildSqliteSafetyPragmas } from '../../database/src/sqlite-pragmas'
import { negotiatedErrorResponse, problemDetailsBody } from '../../router/src/error-body'
import { isSafeRelativeRedirectPath, localePrefixFromRequest, wantsHtml } from '../../router/src/form-response'
import { createTenantScopeMiddleware } from '../../router/src/tenant-scope'
import { coerceFiniteNumber, isValidIsoTimestamp } from '../../validation/src/guards'
import { openAeadToken, sealAeadToken } from '../src/aead-token'
import { evaluateAttestationPolicy } from '../src/attestation-policy'
import { buildChunkedManifest, verifyChunkedManifest } from '../src/chunked-manifest'
import { verifySameOriginRequest } from '../src/csrf-fetch-metadata'
import { createDpopProof, verifyDpopProof } from '../src/dpop-proof'
import { buildFimBaseline, verifyFimBaseline } from '../src/file-integrity-monitor'
import { MemoryIdempotencyStore, withIdempotencyKey } from '../src/idempotency'
import { isProductionEnv, openPrivateKeyPem, requireAppKeyMaterial, sealPrivateKeyPem } from '../src/key-material'
import { buildMerkleTree, verifyMerkleProof } from '../src/merkle-proof'
import { createPasskeyChallengeManager, verifyAuthenticatorSignCount } from '../src/passkey-challenge'
import { buildSunsetHeaders, evaluatePolicySunset } from '../src/policy-sunset'
import { buildProblemDetails } from '../src/problem-details'
import { createPersistentNonceStore } from '../src/replay-nonce-store'
import { issueScopedToken, verifyScopedToken } from '../src/scoped-token'
import { openSealed, sealWithContext } from '../src/sealed'
import { createSecretLeaseManager } from '../src/secret-lease'
import { combineShares, splitSecret } from '../src/shamir-split'
import { verifyInboundWebhookSignature } from '../src/signed-webhook-verify'
import { createSlsaAttestation, verifySlsaAttestation } from '../src/slsa-provenance'
import { buildBackupManifest, planGfsBackupRetention, verifyBackupManifest } from '../src/sql-backup-manifest'
import { createSqliteKvStore } from '../src/sqlite-store'
import { createSseChannelHub, formatSseFrame } from '../src/sse'
import { isBlockedSsrfIp, validateOutboundSsrfUrl } from '../src/ssrf-dns-guard'
import { safeGuardedFetch } from '../src/ssrf-fetch-guard'
import { createTenantQuotaGuard } from '../src/tenant-quota'
import { buildSignedWebhookEnvelope, computeWebhookRetryDelaySeconds } from '../src/webhook-dispatcher'

describe('Core Stacks Round 4 Audit Hardening & Extracted Primitives', () => {
  it('enforces DSSE v1 raw-byte PAE in slsa-provenance and trailing-dot/unparseable IP blocking in ssrf guards', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()

    const att = createSlsaAttestation({
      artifactName: 'bundle.tar.gz',
      artifactContent: 'release-bytes',
      builderId: 'https://ci.stacksjs.org/runner',
      sourceUri: 'https://github.com/stacksjs/stacks',
      gitCommitSha: 'abcdef1234567890',
    }, privPem)
    expect(verifySlsaAttestation(att, pubPem, 'release-bytes').valid).toBe(true)
    expect(verifySlsaAttestation({ ...att, payloadType: 'text/plain' as any }, pubPem).valid).toBe(false)
    expect(verifySlsaAttestation({ ...att, signatureBase64: 'AAAA' }, pubPem).valid).toBe(false)

    expect(validateOutboundSsrfUrl('https://localhost./hook').allowed).toBe(false)
    expect(validateOutboundSsrfUrl('https://metadata.google.internal./').allowed).toBe(false)
    expect(isBlockedSsrfIp('198.18.0.1').blocked).toBe(true)
    expect(isBlockedSsrfIp('not-an-ip-at-all').blocked).toBe(true)

    // Empty DNS result fails closed; cross-origin redirect strips Authorization & Cookie
    await expect(safeGuardedFetch('https://example.org/a', {}, {
      resolveHost: async () => [],
      fetchImpl: async () => new Response('ok'),
    })).rejects.toThrow(/dns_no_records/i)

    let seenHeaders: Headers | null = null
    let seenMethod = ''
    let step = 0
    await safeGuardedFetch('https://a.example.org/start', {
      method: 'POST',
      headers: { Authorization: 'Bearer secret', Cookie: 'sid=1' },
      body: 'payload',
    }, {
      resolveHost: async () => ['93.184.216.34'],
      fetchImpl: async (_url, init) => {
        step += 1
        if (step === 1) {
          return new Response('', { status: 303, headers: { Location: 'https://b.example.org/next' } })
        }
        seenHeaders = new Headers(init?.headers)
        seenMethod = String(init?.method ?? '')
        return new Response('done', { status: 200 })
      },
    })
    expect(seenMethod).toBe('GET')
    expect(seenHeaders!.get('authorization')).toBeNull()
    expect(seenHeaders!.get('cookie')).toBeNull()
  })

  it('hardens signed-webhook-verify rotation/replay, attestation semver, aead-token, dpop-proof, and scoped-token', () => {
    const kv = createSqliteKvStore(':memory:')
    const nonces = createPersistentNonceStore(kv)
    const nowMs = 1_750_000_000_000
    const env = buildSignedWebhookEnvelope(
      { url: 'https://hooks.example.org/ev', secret: 'new-secret-123456', previousSecret: 'old-secret-123456' },
      'order.created',
      { id: 1 },
      new Date(nowMs),
      { resolvedIps: ['93.184.216.34'] },
    )
    expect(env.safe).toBe(true)
    const res1 = verifyInboundWebhookSignature({
      rawBody: env.body,
      signatureHeader: env.headers['X-Stacks-Signature']!,
      timestampHeader: env.headers['X-Stacks-Timestamp']!,
      secrets: ['old-secret-123456'],
      nonceStore: nonces,
      nowMs,
    })
    expect(res1.valid).toBe(true)
    // Replay with the new secret must still be blocked by body-bound nonce
    const res2 = verifyInboundWebhookSignature({
      rawBody: env.body,
      signatureHeader: env.headers['X-Stacks-Signature']!,
      timestampHeader: env.headers['X-Stacks-Timestamp']!,
      secrets: ['new-secret-123456'],
      nonceStore: nonces,
      nowMs,
    })
    expect(res2.valid).toBe(false)
    expect(res2.reason).toBe('replayed_webhook')

    // Attestation rejects SemVer pre-release and NaN timestamps
    expect(evaluateAttestationPolicy({
      deviceId: 'dock-1',
      firmwareVersion: '2.4.0-alpha.1',
      measurementSha256: 'abc',
      secureBootEnabled: true,
      debugPortLocked: true,
      attestedAtMs: nowMs,
    }, { minFirmwareVersion: '2.4.0', allowedMeasurementsSha256: ['abc'] }, nowMs).trusted).toBe(false)

    expect(evaluateAttestationPolicy({
      deviceId: 'dock-1',
      firmwareVersion: '2.4.0',
      measurementSha256: 'abc',
      secureBootEnabled: true,
      debugPortLocked: true,
      attestedAtMs: Number.NaN,
    }, { minFirmwareVersion: '2.4.0', allowedMeasurementsSha256: ['abc'] }, nowMs).trusted).toBe(false)

    // AEAD rejects empty key and NaN TTL
    expect(() => sealAeadToken({ a: 1 }, '')).toThrow()
    expect(() => sealAeadToken({ a: 1 }, 'strong-key', { ttlSeconds: Number.NaN })).toThrow()
    const tok = sealAeadToken({ sub: 'u1' }, 'strong-key', { ttlSeconds: 60, nowSec: 1000 })
    expect(openAeadToken(tok, 'strong-key', { nowSec: 1010 }).valid).toBe(true)

    // DPoP rejects null JSON without throwing, and supports PersistentNonceStore
    const nullJwt = `${Buffer.from('null').toString('base64url')}.${Buffer.from('null').toString('base64url')}.${Buffer.from('a'.repeat(64)).toString('base64url')}`
    expect(verifyDpopProof({ proofJwt: nullJwt, expectedHtm: 'POST', expectedHtu: 'https://api.example.org/x' }).valid).toBe(false)
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const jwk = publicKey.export({ format: 'jwk' }) as { kty: 'OKP', crv: 'Ed25519', x: string }
    const dpop = createDpopProof({ htm: 'POST', htu: 'https://api.example.org/x', publicJwk: jwk, privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), iatSec: 1000 })
    expect(verifyDpopProof({ proofJwt: dpop, expectedHtm: 'POST', expectedHtu: 'https://api.example.org/x', nowSec: 1005, nonceStore: nonces }).valid).toBe(true)
    expect(verifyDpopProof({ proofJwt: dpop, expectedHtm: 'POST', expectedHtu: 'https://api.example.org/x', nowSec: 1005, nonceStore: nonces }).valid).toBe(false)

    // Scoped token fails closed on non-hex hash and malformed expiresAt
    const issued = issueScopedToken({ label: 'k', scopes: ['a:read'] })
    expect(verifyScopedToken(issued.plaintext, { ...issued.record, tokenHash: 'z'.repeat(64) }).valid).toBe(false)
    expect(verifyScopedToken(issued.plaintext, { ...issued.record, expiresAt: 'not-a-date' }).valid).toBe(false)

    // Atomic SqliteKvStore setIfAbsent / take / ping + passkey signCount negative guard
    expect(kv.ping()).toBe(true)
    expect(kv.setIfAbsent('ns', 'k1', { a: 1 }, 60, nowMs)).toBe(true)
    expect(kv.setIfAbsent('ns', 'k1', { a: 2 }, 60, nowMs)).toBe(false)
    expect(kv.take<{ a: number }>('ns', 'k1', nowMs)?.a).toBe(1)
    expect(kv.take('ns', 'k1', nowMs)).toBeNull()
    expect(verifyAuthenticatorSignCount(-5, -1).valid).toBe(false)

    const pk = createPasskeyChallengeManager(kv)
    const ch = pk.issueChallenge({ userId: 7, ceremony: 'authentication', rpId: 'example.org', expectedOrigin: 'https://example.org', nowMs })
    expect(pk.consumeAndVerifyClientData({ challenge: ch.challenge, origin: 'https://example.org', ceremony: 'authentication', expectedUserId: 7, nowMs }).valid).toBe(true)
    expect(pk.consumeAndVerifyClientData({ challenge: ch.challenge, origin: 'https://example.org', ceremony: 'authentication', expectedUserId: 7, nowMs }).valid).toBe(false)
    kv.close()
  })

  it('hardens router form-response, tenant-scope, sse, idempotency, sealed, csrf, pragmas, guards, manifests & new core primitives', async () => {
    // Form response tab open-redirect & strict q=
    expect(isSafeRelativeRedirectPath('/\t/evil.com')).toBe(false)
    expect(isSafeRelativeRedirectPath('/dashboard?farm=2')).toBe(true)
    expect(wantsHtml({ headers: new Headers({ Accept: 'text/html;q=1.9, application/json;q=0.5' }) })).toBe(true)
    expect(localePrefixFromRequest({ url: '/login', headers: new Headers({ Referer: 'https://evil.test/de/x' }) }, { locales: ['en', 'de'] })).toBe('')

    // Tenant scope parses form-urlencoded and detects query-vs-body conflicts
    const mw = createTenantScopeMiddleware({ resolveAllowedTenantIds: async () => [1, 2] })
    const conflictReq = new Request('https://example.org/api/x?farm_id=1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'farm_id=2',
    })
    await expect(mw.handle(conflictReq)).rejects.toThrow(/Conflicting/i)
    await expect(mw.handle(new Request('https://example.org/api/x?farm_id='))).rejects.toThrow()

    // SSE frame CRLF sanitization
    expect(formatSseFrame({ id: '1\nfake: yes', event: 'alert\r\n', data: undefined, timestamp: '' })).toBe('id: 1fake: yes\nevent: alert\ndata: null\n\n')
    const hub = createSseChannelHub({ maxTenants: 2 })
    hub.publish('t1', 'e', { ok: 1 })
    hub.publish('t2', 'e', { ok: 2 })
    hub.publish('t3', 'e', { ok: 3 })
    expect(hub.recentEvents('t1').length).toBe(0)

    // Idempotency tuple key prevents scope:key delimiter collision
    const store = new MemoryIdempotencyStore()
    let execCount = 0
    await withIdempotencyKey({ scope: 'a:b', idempotencyKey: 'c:12345678', payload: { x: 1 }, store, execute: async () => Response.json({ n: ++execCount }) })
    await withIdempotencyKey({ scope: 'a', idempotencyKey: 'b:c:12345678', payload: { x: 2 }, store, execute: async () => Response.json({ n: ++execCount }) })
    expect(execCount).toBe(2)

    // openSealed rejects sealed:v2:
    const v2 = sealWithContext('secret', 'ctx:1', 'a'.repeat(40))
    await expect(openSealed(v2, 'a'.repeat(40))).rejects.toThrow(/openSealedWithContext/i)

    // CSRF cookie + dummy Bearer still rejected without Origin
    expect(verifySameOriginRequest({
      url: 'https://example.org/api/x',
      headers: new Headers({ Cookie: 'sid=1', Authorization: 'Bearer fake' }),
    }).allowed).toBe(false)

    // SQLite pragmas allowlists synchronous & validates guards
    expect(buildSqliteSafetyPragmas({ synchronous: 'INVALID; DROP TABLE x' as any }).join(' ')).toContain('PRAGMA synchronous = NORMAL;')
    const ran: string[] = []
    const handle = { run: (sql: string) => { ran.push(sql) } }
    await applySqliteSafetyPragmas(handle, { secureDelete: false })
    await applySqliteSafetyPragmas(handle, { secureDelete: true })
    expect(ran.some(s => s.includes('secure_delete = ON'))).toBe(true)

    expect(coerceFiniteNumber(undefined, 999, { min: 0, max: 100 })).toBe(100)
    expect(isValidIsoTimestamp('2026-05-01T24:00:00Z')).toBe(false)
    expect(isValidIsoTimestamp('0050-05-01T12:00:00Z')).toBe(true)

    // Manifests, FIM, leases, quotas, webhooks, problem details, sunset, shamir, merkle
    const cm = buildChunkedManifest('a:b\nc.bin', Buffer.alloc(2048, 7), Number.NaN)
    expect(verifyChunkedManifest(cm, [Buffer.alloc(2048, 7)]).valid).toBe(true)
    const fim = buildFimBaseline({ a: 'hello' })
    expect(verifyFimBaseline({ ...fim, files: { a: 'tampered' } }, { a: 'tampered' }).intact).toBe(false)
    const bm = buildBackupManifest('app', { filename: 'b.sqlite', createdAt: '2026-01-01T00:00:00Z', byteLength: 10, sha256: 'a'.repeat(64), integrityOk: true })
    expect(verifyBackupManifest(bm)).toBe(true)
    expect(planGfsBackupRetention([bm.snapshot], { keepDaily: Number.NaN }).keep.length).toBe(1)

    const lm = createSecretLeaseManager()
    expect(() => lm.revokeByPrefix('')).toThrow()
    expect(() => createTenantQuotaGuard({ api: { limit: 10, windowSeconds: 0 } })).toThrow()
    expect(buildSignedWebhookEnvelope({ url: 'https://hooks.example.org/a', secret: 'enc:v1:cipher' }, 'ev', {}, new Date(), { resolvedIps: ['93.184.216.34'] }).safe).toBe(false)
    expect(computeWebhookRetryDelaySeconds(Number.NaN)).toBe(15)
    expect(buildProblemDetails({ status: Number.NaN, code: 'err', title: 't', detail: 'd', requestId: 'id\r\nX-Inject: 1' }).requestId).toBe('idX-Inject: 1')
    expect(evaluatePolicySunset({ policyId: 'p1', title: 't', sunsetAt: 'not-a-date' }).shouldBlock).toBe(true)
    expect(buildSunsetHeaders({ policyId: 'p1', title: 't', sunsetAt: '2027-01-01T00:00:00Z', successorUrl: '//evil.example/v2' }).Link).toBeUndefined()
    expect(buildSunsetHeaders({ policyId: 'p1', title: 't', sunsetAt: '2027-01-01T00:00:00Z', successorUrl: '///evil.example/v2' }).Link).toBeUndefined()
    expect(buildSunsetHeaders({ policyId: 'p1', title: 't', sunsetAt: '2027-01-01T00:00:00Z', successorUrl: '/\\evil.example/v2' }).Link).toBeUndefined()
    expect(buildSunsetHeaders({ policyId: 'p1', title: 't', sunsetAt: '2027-01-01T00:00:00Z', successorUrl: ' //evil.example/v2' }).Link).toBeUndefined()
    expect(buildSunsetHeaders({ policyId: 'p1', title: 't', sunsetAt: '2027-01-01T00:00:00Z', successorUrl: '/v2/docs' }).Link).toBe('</v2/docs>; rel="sunset"')
    expect(buildSunsetHeaders({ policyId: 'p1', title: 't', sunsetAt: '2027-01-01T00:00:00Z', successorUrl: 'https://api.example.com/v2' }).Link).toBe('<https://api.example.com/v2>; rel="sunset"')
    const shares = splitSecret('top-secret', 3, 2)
    expect(combineShares(shares.slice(0, 2)).toString('utf8')).toBe('top-secret')
    const tree = buildMerkleTree(['a', 'b'])
    expect(verifyMerkleProof('a', { leafIndex: 0, leafHash: tree.leaves[0]!, root: tree.root, steps: Array.from({ length: 65 }, () => ({ position: 'left' as const, hash: 'a'.repeat(64) })) })).toBe(false)

    // New upstreamed core primitives (#28-#31)
    expect(isProductionEnv({ APP_ENV: 'prod' })).toBe(true)
    expect(() => requireAppKeyMaterial('test:purpose', { appKey: 'short', env: { APP_ENV: 'prod' } })).toThrow()
    const wrappedPem = sealPrivateKeyPem('-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----', 'tenant:1', { appKey: 'k'.repeat(40), env: { APP_ENV: 'prod' } })
    expect(openPrivateKeyPem(wrappedPem, 'tenant:1', { appKey: 'k'.repeat(40), env: { APP_ENV: 'prod' } })).toContain('BEGIN PRIVATE KEY')

    const prob = problemDetailsBody({ status: 422, code: 'bad_input', title: 'Invalid', detail: 'Field required', requestId: 'req-12345678' })
    expect(prob.status).toBe(422)
    const negRes = negotiatedErrorResponse({ error: 'Invalid', message: 'Bad', status: 422 }, { headers: new Headers({ Accept: 'application/problem+json' }) })
    expect(negRes.headers.get('content-type')).toContain('application/problem+json')

    const sdk = generateTypeScriptSdk({ info: { version: '2.0.0' }, paths: { '/api/v1/items/{id}': { get: {} } } }, { clientName: 'MyClient', defaultBaseUrl: 'https://api.example.org' })
    expect(sdk).toContain('export class MyClient')
    expect(sdk).toContain('requestBytes(')
    expect(sdk).toContain('export class ApiClientError')

    // Zero-copy SQLite backup verifier
    const dir = mkdtempSync(join(tmpdir(), 'stacks-bk-verify-'))
    try {
      const bk = join(dir, 'app-2026-12-18.sqlite')
      const db = new Database(bk)
      db.run('CREATE TABLE items (id INTEGER PRIMARY KEY);')
      db.close()
      const sha = createHash('sha256').update(readFileSync(bk)).digest('hex')
      writeFileSync(`${bk}.sha256`, `${sha}  app-2026-12-18.sqlite\n`, 'utf8')
      expect(verifyLatestSqliteBackup(dir).ok).toBe(true)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

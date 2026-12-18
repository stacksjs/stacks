import { describe, expect, it } from 'bun:test'
import { generateKeyPairSync } from 'node:crypto'
import {
  addMacaroonCaveat,
  buildSignedWebhookEnvelope,
  compilePermissionMatrix,
  computeClockDriftStats,
  createAdaptiveShedder,
  createEventOrderGuard,
  createFormatPreservingToken,
  createPersistentSseRingBuffer,
  createSignedReceipt,
  createSignedTreeHead,
  createSqliteIdempotencyStore,
  createSqliteJobHeartbeatStore,
  createSqliteKvStore,
  createSseChannelHub,
  decryptEnvelopePayload,
  decryptWebhookSecret,
  encryptEnvelopePayload,
  encryptWebhookSecret,
  evaluatePermissionMatrix,
  isBlockedSsrfIp,
  isSafeWebhookUrl,
  mintMacaroon,
  scrubWebhookSecrets,
  signDetachedJws,
  validateCertificateChain,
  validateClockSkew,
  validateOutboundSsrfUrl,
  verifyConfigSchema,
  verifyDetachedJws,
  verifyMacaroon,
  verifySameOriginRequest,
  verifySignedReceipt,
  verifySignedTreeHead,
  verifyTreeHeadExtension,
  withIdempotencyKey,
} from '../src/index'
import {
  clampArray,
  coerceFiniteNumber,
  isValidIsoTimestamp,
  parseEnumValue,
  parseStrictFiniteNumber,
} from '../../validation/src/guards'
import {
  isSafeRelativeRedirectPath,
  localePrefixFromRequest,
  localizedLocation,
  wantsHtml,
} from '../../router/src/form-response'
import {
  createRequestCorrelationMiddleware,
  createTenantScopeMiddleware,
} from '../../router/src/tenant-scope'
import { applySqliteSafetyPragmas } from '../../database/src/sqlite-pragmas'

describe('Core Stacks Round 3 Audit Hardening', () => {
  it('hardens envelope-kms against tag truncation, empty KEK, delimiter collision, and AAD mismatch', () => {
    const kek = 'super-strong-master-kek-material-2026-001'
    const env = encryptEnvelopePayload('top-secret-farm-data', kek, 'kek-1', 'farm:42')
    expect(decryptEnvelopePayload(env, kek, 'farm:42').toString('utf8')).toBe('top-secret-farm-data')

    // Reject truncated 4-byte auth tag (8 hex chars instead of 32)
    expect(() => decryptEnvelopePayload({ ...env, payloadAuthTagHex: env.payloadAuthTagHex.slice(0, 8) }, kek, 'farm:42')).toThrow()
    // Reject truncated IV
    expect(() => decryptEnvelopePayload({ ...env, payloadIvHex: env.payloadIvHex.slice(0, 12) }, kek, 'farm:42')).toThrow()
    // Reject empty KEK
    expect(() => encryptEnvelopePayload('x', '   ', 'kek-1')).toThrow()
    // Reject mismatched expectedAad vs envelope.aad
    expect(() => decryptEnvelopePayload(env, kek, 'farm:99')).toThrow()
    // Reject unsupported version/alg
    expect(() => decryptEnvelopePayload({ ...env, version: '2.0' as '1.0' }, kek, 'farm:42')).toThrow()
  })

  it('hardens macaroon-capability against delimiter collisions, empty keys, malformed sigs, and caveat DoS', () => {
    const t1 = mintMacaroon('a:b', 'c', 'root-secret-0123456789')
    const t2 = mintMacaroon('a', 'b:c', 'root-secret-0123456789')
    expect(t1.signatureHex).not.toBe(t2.signatureHex)

    expect(() => mintMacaroon('loc', 'id', '')).toThrow()
    expect(() => addMacaroonCaveat({ ...t1, signatureHex: 'not-hex!!' }, 'action=read')).toThrow()

    let cur = t1
    for (let i = 0; i < 64; i++) cur = addMacaroonCaveat(cur, `c=${i}`)
    expect(() => addMacaroonCaveat(cur, 'c=overflow')).toThrow()

    const badVerify = verifyMacaroon({ ...t1, signatureHex: 'zz'.repeat(32) }, 'root-secret-0123456789', () => true)
    expect(badVerify.valid).toBe(false)
    expect(badVerify.reason).toBe('invalid_token')
  })

  it('hardens signed-receipt against delimiter collision, bad version, and short signatures', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    })
    const r1 = createSignedReceipt({
      actor: 'user:1',
      action: 'approve',
      target: 'order:2',
      payload: 'ok',
      privateKeyPem: privateKey,
      receiptId: 'r1',
      issuedAt: '2026-06-01T10:00:00Z',
    })
    expect(verifySignedReceipt(r1, publicKey, 'ok').valid).toBe(true)
    // Colons in actor/action cannot collide with swapped boundary
    const forged = { ...r1, actor: 'user', action: '1:approve' }
    expect(verifySignedReceipt(forged, publicKey, 'ok').valid).toBe(false)
    // Short/malformed signature hex rejected
    expect(verifySignedReceipt({ ...r1, signatureHex: r1.signatureHex.slice(0, 64) }, publicKey, 'ok').valid).toBe(false)
    // Version mismatch rejected
    expect(verifySignedReceipt({ ...r1, version: '2.0' as '1.0' }, publicKey, 'ok').valid).toBe(false)
  })

  it('enforces RFC 7515 crit handling and strict base64url in jws-detached', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    })
    const payload = Buffer.from('detached-orthomosaic-manifest')
    const token = signDetachedJws(payload, privateKey, { kid: 'k1' })
    expect(verifyDetachedJws(token, payload, publicKey).valid).toBe(true)

    // Unknown critical extension must be rejected
    const badHeader = Buffer.from(JSON.stringify({ alg: 'EdDSA', b64: false, crit: ['b64', 'unknown_ext'] })).toString('base64url')
    const sigPart = token.split('..')[1]!
    expect(verifyDetachedJws(`${badHeader}..${sigPart}`, payload, publicKey).valid).toBe(false)
    // Non-base64url characters (+ or =) must be rejected
    expect(verifyDetachedJws(`${token}=`, payload, publicKey).valid).toBe(false)
  })

  it('hardens format-preserving-token with counter-mode HMAC and rejects empty keys', () => {
    expect(() => createFormatPreservingToken('DE-0912345678', '')).toThrow()
    const longInput = 'DE-' + '1234567890'.repeat(6)
    const tok1 = createFormatPreservingToken(longInput, 'secret-key-abc', { preservePrefixLength: 3, domain: 'a:b' })
    const tok2 = createFormatPreservingToken(longInput, 'secret-key-abc', { preservePrefixLength: 3, domain: 'a' })
    expect(tok1.startsWith('DE-')).toBe(true)
    expect(tok1.length).toBe(longInput.length)
    expect(tok1).not.toBe(tok2)
  })

  it('hardens signed-tree-head, clock-skew-guard, cert-chain-guard, permission-matrix, shedder, and event-order-guard', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    })
    const h1 = createSignedTreeHead({ logId: 'log|a', treeSize: 5, rootHashHex: 'a'.repeat(64), nowMs: 1_700_000_000_000 }, privateKey)
    const h2 = createSignedTreeHead({ logId: 'log|a', treeSize: 5, rootHashHex: 'A'.repeat(64), nowMs: 1_700_000_001_000 }, privateKey)
    expect(verifySignedTreeHead(h1, publicKey)).toBe(true)
    expect(verifyTreeHeadExtension(h1, h2, publicKey).consistent).toBe(true)
    expect(verifyTreeHeadExtension(h1, { ...h2, timestampIso: 'not-a-date' }, publicKey).consistent).toBe(false)

    // Clock skew guard fails closed on NaN limits/samples
    expect(validateClockSkew(Date.now(), { maxPastSkewMs: Number.NaN }).valid).toBe(false)
    expect(validateClockSkew(Date.now(), { nowMs: Number.NaN }).valid).toBe(false)
    expect(computeClockDriftStats([10, Number.NaN, 20], 5000).exceedsThreshold).toBe(true)

    // Cert chain guard fails closed on NaN options
    const badCert = validateCertificateChain({ leafCertPem: 'not-a-pem', nowMs: Number.NaN, minRemainingDays: Number.NaN })
    expect(badCert.valid).toBe(false)

    // Permission matrix resists prototype pollution & empty action
    const matrix = compilePermissionMatrix([
      { role: 'farmer', allow: ['security:read'] },
      { role: 'farmer', allow: ['herd:write'] },
    ])
    expect(evaluatePermissionMatrix(matrix, ['constructor', 'toString', '__proto__'], 'security:read').allowed).toBe(false)
    expect(evaluatePermissionMatrix(matrix, ['farmer'], '').allowed).toBe(false)
    expect(evaluatePermissionMatrix(matrix, ['farmer'], 'herd:write').allowed).toBe(true)

    // Adaptive shedder survives NaN latency without poisoning EWMA
    const shedder = createAdaptiveShedder({ initialLimit: 8, targetLatencyMs: 100 })
    const acq = shedder.tryAcquire()
    expect(acq.admitted).toBe(true)
    acq.release!(Number.NaN)
    expect(Number.isFinite(shedder.snapshot().ewmaLatencyMs)).toBe(true)

    // Event order guard rejects NaN/negative/huge forward jumps & bounds sources
    const guard = createEventOrderGuard({ maxReorderWindow: 4, maxForwardJump: 100, maxSources: 2 })
    expect(guard.checkAndAccept('dev1', Number.NaN).accepted).toBe(false)
    expect(guard.checkAndAccept('dev1', 10).accepted).toBe(true)
    expect(guard.checkAndAccept('dev1', 5000).accepted).toBe(false)
    expect(guard.checkAndAccept('dev2', 1).accepted).toBe(true)
    expect(guard.checkAndAccept('dev3', 1).accepted).toBe(true)
    expect(guard.highestFor('dev1')).toBe(-1)
  })

  it('hardens csrf-fetch-metadata, idempotency, sqlite-store, config-schema-guard, webhook-dispatcher & ssrf', async () => {
    // CSRF fails closed when allowedOrigins empty on cookie request
    const csrfRes = verifySameOriginRequest({
      headers: { cookie: 'session=abc', origin: 'https://evil.example' },
    })
    expect(csrfRes.allowed).toBe(false)

    // Idempotency serializes concurrent identical calls & does not cache 429
    const kv = createSqliteKvStore(':memory:')
    const idemStore = createSqliteIdempotencyStore(kv)
    let calls = 0
    const [r1, r2] = await Promise.all([
      withIdempotencyKey({
        scope: 'test',
        idempotencyKey: 'idem-key-12345678',
        payload: { a: 1 },
        store: idemStore,
        execute: async () => {
          calls += 1
          await Bun.sleep(15)
          return Response.json({ ok: true, calls }, { status: 201 })
        },
      }),
      withIdempotencyKey({
        scope: 'test',
        idempotencyKey: 'idem-key-12345678',
        payload: { a: 1 },
        store: idemStore,
        execute: async () => {
          calls += 1
          return Response.json({ ok: true, calls }, { status: 201 })
        },
      }),
    ])
    expect(calls).toBe(1)
    expect(r1.status).toBe(201)
    expect(r2.status).toBe(201)

    // 429 is NOT cached
    let rateCalls = 0
    await withIdempotencyKey({
      scope: 'rate',
      idempotencyKey: 'idem-rate-12345678',
      payload: { x: 1 },
      store: idemStore,
      execute: async () => {
        rateCalls += 1
        return new Response('slow down', { status: 429 })
      },
    })
    await withIdempotencyKey({
      scope: 'rate',
      idempotencyKey: 'idem-rate-12345678',
      payload: { x: 1 },
      store: idemStore,
      execute: async () => {
        rateCalls += 1
        return Response.json({ ok: true })
      },
    })
    expect(rateCalls).toBe(2)

    // SQLite store rejects non-positive/NaN TTLs & supports heartbeats + unified persistent SSE hub
    expect(() => kv.set('ns', 'k', { a: 1 }, 0)).toThrow(RangeError)
    expect(() => kv.set('ns', 'k', { a: 1 }, Number.NaN)).toThrow(RangeError)

    const hbStore = createSqliteJobHeartbeatStore(kv)
    hbStore.record({ jobName: 'PlanHerdMoves', status: 'ok', durationMs: 42 })
    expect(hbStore.get('PlanHerdMoves')?.status).toBe('ok')

    const ring = createPersistentSseRingBuffer(kv)
    const hub = createSseChannelHub({ persistence: ring })
    const ev = hub.publish('farm-7', 'alert', { level: 'high' })
    expect(hub.recentEvents('farm-7')).toHaveLength(1)
    expect(hub.recentEvents('farm-7', ev.id)).toHaveLength(0)
    kv.close()

    // Config schema guard: case-insensitive forbiddenValues, no URL credentials, no value leak
    const cfg = verifyConfigSchema(
      { APP_SECRET: 'CHANGE-ME', WEBHOOK_URL: 'https://user:pass@example.com', MODE: 'secret-invalid' },
      [
        { key: 'APP_SECRET', forbiddenValues: ['change-me'] },
        { key: 'WEBHOOK_URL', requireHttps: true },
        { key: 'MODE', allowedValues: ['strict', 'audit'] },
      ],
    )
    expect(cfg.valid).toBe(false)
    expect(cfg.violations).toHaveLength(3)
    expect(cfg.violations[2]!.message).not.toContain('secret-invalid')

    // SSRF IPv6 & dotted octal/hex & webhook encryption/RFC 9421
    expect(isBlockedSsrfIp('::127.0.0.1').blocked).toBe(true)
    expect(isBlockedSsrfIp('::ffff:0:127.0.0.1').blocked).toBe(true)
    expect(isBlockedSsrfIp('64:ff9b:1::127.0.0.1').blocked).toBe(true)
    expect(isBlockedSsrfIp('2002:7f00:0001::1').blocked).toBe(true)
    expect(isBlockedSsrfIp('fec0::1').blocked).toBe(true)
    expect(isBlockedSsrfIp('0177.0.0.1').blocked).toBe(true)
    expect(validateOutboundSsrfUrl('https://user:pass@example.com/hook').allowed).toBe(false)
    expect(isSafeWebhookUrl('https://hooks.example.com/in', ['::127.0.0.1']).safe).toBe(false)

    const enc = encryptWebhookSecret('whsec_secret_1234', 'master-key-0123456789abcdef')
    expect(decryptWebhookSecret(enc, 'master-key-0123456789abcdef')).toBe('whsec_secret_1234')
    expect(() => decryptWebhookSecret(enc, 'wrong-master-key-0123456789')).toThrow()
    const env = buildSignedWebhookEnvelope(
      { id: 'wh-1', url: 'https://hooks.example.com/in', secret: 'whsec_secret_1234' },
      'alert.created',
      { token: 'Bearer supersecretvalue123456' },
      new Date(),
      { includeRfc9421: true, scrubSecrets: true },
    )
    expect(env.safe).toBe(true)
    expect(env.headers['Signature-Input']).toBeDefined()
    expect(env.body).not.toContain('supersecretvalue123456')
    expect((scrubWebhookSecrets({ apiKey: 'raw' }) as Record<string, unknown>).apiKey).toBe('[REDACTED]')
  })

  it('validates upstreamed validation guards, router form-response/tenant-scope, and sqlite pragmas', async () => {
    // Validation guards
    expect(coerceFiniteNumber('not-a-num', 10)).toBe(10)
    expect(parseStrictFiniteNumber(true)).toBeNull()
    expect(parseStrictFiniteNumber('   ')).toBeNull()
    expect(parseStrictFiniteNumber([42])).toBeNull()
    expect(parseStrictFiniteNumber('42.5', { min: 0, max: 100 })).toBe(42.5)
    expect(parseEnumValue('calm', ['calm', 'shy'] as const)).toBe('calm')
    expect(clampArray([1, 2, 3], 2)).toEqual([1, 2])
    expect(isValidIsoTimestamp('2026-02-31')).toBe(false)
    expect(isValidIsoTimestamp('2026-06-15T10:30:00Z')).toBe(true)

    // Router form-response
    expect(wantsHtml({ headers: { Accept: 'text/html;q=0.9, application/json;q=0.5' } })).toBe(true)
    expect(wantsHtml({ headers: { Accept: 'application/json;q=0.9, text/html;q=0.5' } })).toBe(false)
    expect(isSafeRelativeRedirectPath('/\\evil.com')).toBe(false)
    expect(localizedLocation('/\\evil.com')).toBe('/')
    expect(localePrefixFromRequest(
      { url: 'https://openfarm.ing/api/test', headers: { Referer: 'https://evil.example/de/foo' } },
      { locales: ['en', 'de', 'nl'], defaultLocale: 'en' },
    )).toBe('')
    expect(localePrefixFromRequest(
      { url: 'https://openfarm.ing/api/test', headers: { Referer: 'https://openfarm.ing/de/dashboard' } },
      { locales: ['en', 'de', 'nl'], defaultLocale: 'en' },
    )).toBe('/de')

    // Router correlation & tenant scope
    const corr = createRequestCorrelationMiddleware()
    const fakeReq: { headers: Record<string, string>, requestId?: string } = { headers: { 'X-Request-Id': 'req-12345678' } }
    corr.handle(fakeReq)
    expect(fakeReq.requestId).toBe('req-12345678')

    const scope = createTenantScopeMiddleware({ resolveAllowedTenantIds: async () => [7] })
    await expect(scope.handle(new Request('https://openfarm.ing/dashboard?farm=99'))).rejects.toThrow()
    await expect(scope.handle(new Request('https://openfarm.ing/dashboard?farm=7'))).resolves.toBeUndefined()

    // Database SQLite pragmas per handle
    const applied: string[] = []
    const handle = { run: (sql: string) => { applied.push(sql) } }
    await applySqliteSafetyPragmas(handle)
    await applySqliteSafetyPragmas(handle)
    expect(applied.some(s => s.includes('foreign_keys = ON'))).toBe(true)
    expect(applied.length).toBe(4)
  })
})

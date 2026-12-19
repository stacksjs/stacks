import { describe, expect, it } from 'bun:test'
import { generateKeyPairSync } from 'node:crypto'
import {
  addLaplaceNoise,
  buildOpenMetricsText,
  buildSafeContentDisposition,
  buildSecurityTxt,
  createBloomRevocationFilter,
  createCredentialStuffingGuard,
  createDelegatedGrantStore,
  createKeyTransparencyLog,
  createPersistentSseRingBuffer,
  createScopedApiKeyStore,
  createSignedTreeHead,
  createSqliteIdempotencyStore,
  createSqliteKvStore,
  createSseChannelHub,
  createWebhookSubscriptionStore,
  decodeGeohash,
  encodeGeohash,
  enforceKAnonymityBuckets,
  evaluateAbacPolicy,
  evaluateDelegatedAccess,
  evaluateQuorumVotes,
  mergeAccessibleTenantIds,
  openPrivateKeyPem,
  evaluateGdprErasurePlan,
  redactSensitiveFields,
  requireAppKeyMaterial,
  safeGuardedFetch,
  sanitizeCsvCell,
  inspectUploadedBinary,
  signDetachedJws,
  stripJpegExifMetadata,
  validateSafeRedirectUrl,
  validateSecurityTxt,
  verifyDetachedJws,
  verifySameOriginRequest,
  verifySignedTreeHead,
  withIdempotencyKey,
} from '../src/index'

describe('Stacks Round 5 Audit Hardening (#1-#32)', () => {
  it('#3: rbac-delegate fails closed on NaN expiry, requires resourceId when restricted, and guards prototype keys', () => {
    const grants = [
      { tenantId: 10, role: 'operator', expiresAt: 'not-a-date' },
      { tenantId: 20, role: 'operator', resourceIds: [5, 6] },
      { tenantId: 30, role: 'toString' },
    ]
    expect(mergeAccessibleTenantIds([], grants)).toEqual([20, 30])

    expect(evaluateDelegatedAccess({
      tenantId: 10,
      permission: 'fields:write',
      ownedTenantIds: [],
      grants,
      rolePermissions: { operator: ['fields:write'] },
    }).allowed).toBe(false)

    // Missing or null resourceId must NOT bypass resourceIds restriction
    expect(evaluateDelegatedAccess({
      tenantId: 20,
      permission: 'fields:write',
      ownedTenantIds: [],
      grants,
      rolePermissions: { operator: ['fields:write'] },
    }).allowed).toBe(false)
    expect(evaluateDelegatedAccess({
      tenantId: 20,
      permission: 'fields:write',
      resourceId: 5,
      ownedTenantIds: [],
      grants,
      rolePermissions: { operator: ['fields:write'] },
    }).allowed).toBe(true)

    // Prototype property lookup ("toString") must not throw or allow
    expect(evaluateDelegatedAccess({
      tenantId: 30,
      permission: 'fields:write',
      ownedTenantIds: [],
      grants,
      rolePermissions: { operator: ['fields:write'] },
    }).allowed).toBe(false)
  })

  it('#4: abac-policy fails closed when an explicit deny condition throws', () => {
    const decision = evaluateAbacPolicy(
      { subject: { id: 'u1' }, action: 'read', resource: { type: 'field' } },
      [
        {
          id: 'deny-broken',
          effect: 'deny',
          actions: ['read'],
          condition: () => { throw new Error('policy db down') },
          description: 'Sensitive region blocked',
        },
        {
          id: 'allow-all',
          effect: 'allow',
          actions: ['read'],
          condition: () => true,
        },
      ],
    )
    expect(decision.allowed).toBe(false)
    expect(decision.matchedRuleId).toBe('deny-broken')
  })

  it('#6: magic-bytes scans beyond 1 MiB and strips JPEG APP12/APP13 + post-EOI trailers', () => {
    const bigPdf = new Uint8Array(1_200_000)
    const header = Buffer.from('%PDF-1.7\n')
    bigPdf.set(header, 0)
    const lateJs = Buffer.from('/JavaScript (alert(1))')
    bigPdf.set(lateJs, 1_100_000)
    const scan = inspectUploadedBinary(bigPdf, { allowedMimes: ['application/pdf'] })
    expect(scan.allowed).toBe(false)

    // JPEG with SOI + APP13 (0xED) + SOS + EOI + trailing polyglot payload
    const jpeg = new Uint8Array([
      0xFF, 0xD8,
      0xFF, 0xED, 0x00, 0x06, 0x49, 0x50, 0x54, 0x43,
      0xFF, 0xDA, 0x00, 0x04, 0x01, 0x02,
      0xFF, 0xD9,
      0x3C, 0x73, 0x63, 0x72, 0x69, 0x70, 0x74, 0x3E,
    ])
    const stripped = stripJpegExifMetadata(jpeg)
    expect(stripped.bytes[stripped.bytes.length - 2]).toBe(0xFF)
    expect(stripped.bytes[stripped.bytes.length - 1]).toBe(0xD9)
    expect(stripped.bytes.includes(0xED)).toBe(false)
  })

  it('#7: quorum-consensus validates thresholds, deduplicates by newest timestamp, counts approve voters separately, and rejects ties', () => {
    const now = Date.now()
    // 1 approve + 1 reject tie must NOT approve
    const res = evaluateQuorumVotes([
      { voterId: 'a', decision: 'approve', weight: 2, timestampMs: now - 1000 },
      { voterId: 'b', decision: 'reject', weight: 2, timestampMs: now - 1000 },
    ], { requiredApproveWeight: 2, minDistinctVoters: 2, nowMs: now })
    expect(res.outcome).not.toBe('approved')

    // Deduplication prefers newest timestampMs regardless of array order
    const dedup = evaluateQuorumVotes([
      { voterId: 'a', decision: 'reject', weight: 2, timestampMs: now - 500 },
      { voterId: 'a', decision: 'approve', weight: 2, timestampMs: now - 5000 },
    ], { requiredApproveWeight: 2, minDistinctVoters: 1, nowMs: now })
    expect(dedup.outcome).toBe('rejected')
    expect(dedup.rejectWeight).toBe(2)

    expect(evaluateQuorumVotes([], { requiredApproveWeight: 0 }).outcome).toBe('pending')
    expect(evaluateQuorumVotes([{ voterId: 'a', decision: 'approve', weight: Number.POSITIVE_INFINITY }], { requiredApproveWeight: 1 }).outcome).toBe('pending')
  })

  it('#8: gdpr-export redacts past maxDepth, preserves Date ISO, handles circular refs, and scrubs inline tokens', () => {
    const circular: Record<string, unknown> = {
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      note: 'Authorization: Bearer secret_token_12345678901234567890',
      deep: { a: { b: { c: { secret: 'must-not-leak' } } } },
    }
    circular.self = circular
    const out = redactSensitiveFields(circular, { maxDepth: 2 }) as Record<string, unknown>
    expect(out.createdAt).toBe('2026-01-01T00:00:00.000Z')
    expect(String(out.note)).not.toContain('secret_token_12345678901234567890')
    expect(out.self).toBe('[REDACTED_CIRCULAR]')
    expect(((out.deep as Record<string, unknown>).a as Record<string, unknown>).b).toBe('[REDACTED_MAX_DEPTH]')
  })

  it('#11 & #25: csrf-fetch-metadata enforces allowNonCookieApiClients=false, apex-only www, and rejects foreign origin when allowedOrigins empty', () => {
    const reqNoCookie = new Request('https://app.example.com/api/items', { method: 'POST' })
    expect(verifySameOriginRequest(reqNoCookie, {
      allowedOrigins: ['https://app.example.com'],
      allowNonCookieApiClients: false,
    }).allowed).toBe(false)

    const reqForeignWithBearer = new Request('https://app.example.com/api/items', {
      method: 'POST',
      headers: {
        Origin: 'https://evil.example',
        Cookie: 'session=abc',
        Authorization: 'Bearer tok',
      },
    })
    expect(verifySameOriginRequest(reqForeignWithBearer, {
      allowedOrigins: [],
      allowBearerWithCookie: true,
    }).allowed).toBe(false)

    // Apex www sibling allowed, non-apex subdomain www sibling rejected
    const apexReq = new Request('https://www.openfarm.ing/api/items', {
      method: 'POST',
      headers: { Origin: 'https://openfarm.ing', Cookie: 's=1' },
    })
    expect(verifySameOriginRequest(apexReq, { allowedOrigins: ['https://www.openfarm.ing'], allowWwwSibling: true }).allowed).toBe(true)
    const subReq = new Request('https://www.api.openfarm.ing/api/items', {
      method: 'POST',
      headers: { Origin: 'https://api.openfarm.ing', Cookie: 's=1' },
    })
    expect(verifySameOriginRequest(subReq, { allowedOrigins: ['https://www.api.openfarm.ing'], allowWwwSibling: true }).allowed).toBe(false)
  })

  it('#12 & #13: erasure fails closed on bad statutoryRetainUntil; key-material rejects plaintext by default and validates keyLength', () => {
    const plan = evaluateGdprErasurePlan('user-1', [{
      category: 'security_audit',
      recordCount: 5,
      statutoryRetainUntil: 'not-a-valid-date',
    }])
    expect(plan.decisions[0]!.action).toBe('preserve_legal_hold')

    const derived = requireAppKeyMaterial({
      context: 'test',
      explicitSecret: '0123456789abcdef0123456789abcdef',
      keyLength: Number.NaN,
    })
    expect(derived.length).toBe(32)

    expect(() => openPrivateKeyPem('not-sealed-arbitrary-data', 'ctx', {
      explicitSecret: '0123456789abcdef0123456789abcdef',
    })).toThrow()
    const { privateKey } = generateKeyPairSync('ed25519', {
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    })
    expect(openPrivateKeyPem(privateKey, 'ctx', {
      explicitSecret: '0123456789abcdef0123456789abcdef',
      allowPlaintextFallback: true,
    })).toBe(privateKey)
  })

  it('#16: sqlite-store transaction/update, persistent-sse monotonic sequence, and cross-process idempotency claim', async () => {
    const kv = createSqliteKvStore(':memory:')
    const val = kv.update<number>('counters', 'hits', cur => (cur ?? 0) + 1)
    expect(val).toBe(1)

    const ring1 = createPersistentSseRingBuffer(kv)
    const e1 = ring1.append(1, 'alert', { n: 1 }, 1000)
    // Simulate process restart with new ring buffer instance over same SQLite KV
    const ring2 = createPersistentSseRingBuffer(kv)
    const e2 = ring2.append(1, 'alert', { n: 2 }, 1000)
    expect(e1.id).not.toBe(e2.id)

    const idemStore = createSqliteIdempotencyStore(kv)
    let release!: () => void
    const blocker = new Promise<void>((r) => { release = r })
    const p1 = withIdempotencyKey({
      scope: 'POST:/orders',
      idempotencyKey: 'idem-key-12345678',
      payload: { qty: 1 },
      store: idemStore,
      execute: async () => {
        await blocker
        return Response.json({ created: true }, { status: 201 })
      },
    })
    // Simulate a second worker with a fresh IdempotencyStore wrapper sharing the same SQLite DB
    const worker2Store = createSqliteIdempotencyStore(kv)
    const r2 = await withIdempotencyKey({
      scope: 'POST:/orders',
      idempotencyKey: 'idem-key-12345678',
      payload: { qty: 1 },
      store: worker2Store,
      execute: async () => Response.json({ created: 'duplicate' }, { status: 201 }),
    })
    expect(r2.status).toBe(409)
    release()
    const r1 = await p1
    expect(r1.status).toBe(201)
    kv.close()
  })

  it('#17 & #18: key-transparency, bloom-revocation, credential-stuffing, differential-privacy, JWS/STH canonical encoding', () => {
    const kt = createKeyTransparencyLog()
    kt.append({ entityId: 'drone-1', publicKeyPemOrFingerprint: 'a'.repeat(64), action: 'register', actor: 'ops' })
    kt.append({ entityId: 'drone-1', publicKeyPemOrFingerprint: 'a'.repeat(64), action: 'revoke', actor: 'ops' })
    expect(kt.currentKeyFor('drone-1')).toBeNull()
    expect(kt.verifyKeyHistory({ epoch: 0, entryHash: 'anything' }).valid).toBe(false)

    const bloom = createBloomRevocationFilter({ bitCount: 256, hashCount: 4 })
    bloom.add('tok-1')
    bloom.add('tok-2')
    const restored = createBloomRevocationFilter({ bitCount: 256, hashCount: 4, initialBase64: bloom.serializeBase64() })
    expect(restored.estimatedItemCount()).toBeGreaterThanOrEqual(1)
    expect(() => createBloomRevocationFilter({ bitCount: 256, initialBase64: 'AAAA' })).toThrow(RangeError)

    const guard = createCredentialStuffingGuard({ maxTrackedKeys: 64 })
    guard.recordAttempt({ ip: '1.1.1.1', accountId: 'u1', success: true, geo: { lat: 52.37, lon: 4.89 }, nowMs: 1000 })
    const sameMsHop = guard.recordAttempt({ ip: '2.2.2.2', accountId: 'u1', success: true, geo: { lat: 40.71, lon: -74.0 }, nowMs: 1000 })
    expect(sameMsHop.impossibleTravelDetected).toBe(true)

    expect(() => addLaplaceNoise(Number.NaN, 1, 1)).toThrow(RangeError)
    const buckets = enforceKAnonymityBuckets([
      { bucketKey: 'b1', distinctContributorCount: Number.NaN, aggregateValue: 42 },
    ])
    expect(buckets[0]!.suppressed).toBe(true)

    const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    })
    const jws = signDetachedJws('hello', privateKey)
    const [hdr, , sig] = jws.split('.')
    // Mutate unused trailing bits of last base64url char (64-byte sig -> 86 chars, last char has 4 unused bits)
    const lastChar = sig!.slice(-1)
    const altChar = lastChar === 'A' ? 'B' : 'A'
    const malleable = `${hdr}..${sig!.slice(0, -1)}${altChar}`
    expect(verifyDetachedJws(jws, 'hello', publicKey).valid).toBe(true)
    expect(verifyDetachedJws(malleable, 'hello', publicKey).valid).toBe(false)

    const sth = createSignedTreeHead({ logId: 'audit', treeSize: 1, rootHashHex: 'b'.repeat(64) }, privateKey)
    expect(verifySignedTreeHead(sth, publicKey)).toBe(true)
    expect(verifySignedTreeHead({ ...sth, signatureBase64: `${sth.signatureBase64}\n` }, publicKey)).toBe(false)
  })

  it('#21: safe-redirect, csv-safe, security-txt, geohash, and openmetrics hardening', () => {
    expect(validateSafeRedirectUrl('https://app.example.com:8443/home', { allowedHosts: ['app.example.com'] }).safe).toBe(false)
    expect(validateSafeRedirectUrl('http://app.example.com/home', { allowedHosts: ['app.example.com'], requireHttps: true }).safe).toBe(false)
    expect(buildSafeContentDisposition("report (v1)!.csv")).toContain('%28')
    expect(buildSafeContentDisposition("report (v1)!.csv")).toContain('%21')

    expect(sanitizeCsvCell('  =CMD()')).toBe("'  =CMD()")
    expect(sanitizeCsvCell('\n=SUM(A1)')).toBe(`"'\n=SUM(A1)"`)

    const secTxt = buildSecurityTxt({
      contacts: ['mailto:sec@example.com\nCanonical: http://evil.com'],
      expiresIso: '2027-01-01T00:00:00Z',
    })
    expect(secTxt.split('\n').filter(l => l.startsWith('Canonical:'))).toHaveLength(0)
    const dupExp = validateSecurityTxt('Contact: mailto:sec@example.com\nExpires: 2027-01-01T00:00:00Z\nExpires: 2027-06-01T00:00:00Z', Date.parse('2026-12-01T00:00:00Z'))
    expect(dupExp.valid).toBe(false)

    expect(() => encodeGeohash(Number.NaN, 0)).toThrow(RangeError)
    expect(() => decodeGeohash('!!!')).toThrow(RangeError)

    const om = buildOpenMetricsText([
      { name: 'req_total', help: 'requests', type: 'counter', value: 1, labels: { path: 'a\rb' } },
      { name: 'err_total', help: 'errors', type: 'counter', value: 2 },
      { name: 'req_total', help: 'requests', type: 'counter', value: 3, labels: { path: 'c' } },
    ])
    expect(om).toContain('path="a\\rb"')
    // Family grouping: both req_total samples appear before err_total header
    expect(om.indexOf('req_total{path="c"} 3')).toBeLessThan(om.indexOf('# HELP err_total'))
  })

  it('#2, #29, #30, #31: safeGuardedFetch HEAD 303, SSE closeForUser/sanitizePayload, scoped API keys, webhooks, delegated grant store', async () => {
    const methodsSeen: string[] = []
    const res = await safeGuardedFetch(
      'https://93.184.216.34/start',
      { method: 'HEAD' },
      {
        resolveHost: async () => ['93.184.216.34'],
        fetchImpl: async (url, init) => {
          methodsSeen.push(init?.method ?? 'GET')
          if (String(url).endsWith('/start')) {
            return new Response(null, { status: 303, headers: { Location: 'https://93.184.216.34/final' } })
          }
          return new Response(null, { status: 200 })
        },
      },
    )
    expect(res.status).toBe(200)
    expect(methodsSeen).toEqual(['HEAD', 'HEAD'])

    const hub = createSseChannelHub({
      sanitizePayload: data => ({ scrubbed: true, rawType: typeof data }),
    })
    const resp = hub.createResponse('farm-1', { userId: 'u-1', tokenId: 't-1' })
    expect(resp.status).toBe(200)
    expect(hub.subscriberCount('farm-1')).toBe(1)
    const msg = hub.publish('farm-1', 'alert', 'secret')
    expect(msg.data).toEqual({ scrubbed: true, rawType: 'string' })
    expect(hub.closeForUser('u-1', { tokenId: 't-1' })).toBe(1)
    expect(hub.subscriberCount('farm-1')).toBe(0)

    const kv = createSqliteKvStore(':memory:')
    const keys = createScopedApiKeyStore(kv, { keyPrefix: 'ofk' })
    const issued = keys.issue({ tenantId: 1, name: 'Sensor', scopes: ['telemetry:write'] })
    expect(keys.verify(issued.plaintextKey, { requiredScope: 'telemetry:write' }).valid).toBe(true)
    expect(keys.verify(issued.plaintextKey, { requiredScope: 'admin:write' }).reason).toBe('missing_scope')
    const rotated = keys.rotate(1, issued.record.id, { graceSeconds: 300 })!
    expect(keys.verify(issued.plaintextKey).usedPreviousKey).toBe(true)
    expect(keys.verify(rotated.plaintextKey).usedPreviousKey).toBe(false)
    expect(keys.revoke(1, issued.record.id)).toBe(true)
    expect(keys.verify(rotated.plaintextKey).reason).toBe('revoked')

    const hooks = createWebhookSubscriptionStore(kv, { circuitBreakerThreshold: 2 })
    const sub = hooks.create({ tenantId: 1, url: 'https://hooks.example.com/in', events: ['alert'] })
    hooks.recordDelivery(1, { subscriptionId: sub.id, event: 'alert', statusCode: 500, ok: false, durationMs: 50 })
    hooks.recordDelivery(1, { subscriptionId: sub.id, event: 'alert', statusCode: 500, ok: false, durationMs: 50 })
    expect(hooks.list(1)[0]!.enabled).toBe(false)
    expect(hooks.listDeliveries(1)).toHaveLength(2)

    const grantStore = createDelegatedGrantStore(kv)
    const grant = grantStore.grant({ tenantId: 42, subjectEmail: 'Vet@Example.com', role: 'vet' })
    expect(grantStore.listForSubject('vet@example.com')).toHaveLength(1)
    expect(grantStore.revoke(42, grant.id)?.revokedAt).toBeTruthy()
    expect(grantStore.listForSubject('vet@example.com')).toHaveLength(0)
    kv.close()
  })
})

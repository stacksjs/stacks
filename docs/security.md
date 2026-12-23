---
title: Security
description: What a Stacks app does to protect accounts and data, which setting changes each part, and where each part is documented.
---
# Security

A new Stacks app starts with its protections on. Passwords are stored as hashes, repeated failed sign-ins lock the address, routes generated for a model need a signed-in user, and pages send the browser security headers. This section says what each part does, which setting changes it, and where it stops.

| Topic | What Stacks does | Page |
| --- | --- | --- |
| Signing in | Hashed passwords, a lockout after repeated failures, access tokens that last an hour, passkeys and two-factor sign-in | [Authentication](/security/authentication) |
| What an account may do | Gates, policies, roles and permissions, and rows scoped to their owner on generated routes | [Authorization](/security/authorization) |
| Keeping an environment private | One password in front of a whole deployment, production included, with links that expire | [Password Protection](/security/password-protection) |
| Keeping data unreadable | The app key, encrypted env files and model attributes, TLS and the security headers | [Encryption](/security/encryption) |
| A record of changes | Audit tables kept as hash chains, with commands to verify, export and prune them | [Audit Logging](/compliance/audit-logging) |
| Getting data back | Encrypted database dumps, an offsite copy and a restore test with a dated receipt | [Backups](/compliance/backups) |
| The AWS account | Instances on IMDSv2, buckets that refuse plain HTTP, private and encrypted databases with no password in the config, roles that reach only the app's own resources, the IAM password policy and a root-user alarm | [Infrastructure](/compliance/infrastructure) |

Three more pages cover neighbouring ground:

- [Malware Scanning](/guide/malware-scanning): uploads are scanned before they are stored, and a detection goes to quarantine.
- [Personal Data and GDPR](/guide/gdpr): access and erasure requests, retention, and the processing register.
- [Secure Development](/compliance/secure-development): the CI checks a new app ships with, and the GitHub settings beside them.

## Two commands that check an app

```bash
./buddy security:scan        # the code: leaked credentials, vulnerable dependencies, dangerous calls
./buddy compliance:check     # the settings: what a SOC 2, HIPAA, or GDPR audit asks about
```

- `buddy security:scan` reads the repository: secrets in the code, dependencies with a known vulnerability, calls such as `eval`, unsafe workflow steps, and committed `.env` files or key material. It exits non-zero on a high or critical finding, and a new app's CI runs it on every push. See [Secure Development](/compliance/secure-development).
- `buddy compliance:check` reads the app's settings and reports each control as pass, fail or a check for a person. See [Compliance Check](/guide/buddy/compliance).

## Preparing for an audit

These pages say what the software does. An audit also asks which requirement each feature answers and what shows it:

- [SOC 2](/compliance/soc2), [HIPAA](/compliance/hipaa) and [GDPR](/compliance/gdpr): what each standard asks, what Stacks covers, and what stays with your organization.
- [Control Matrix](/compliance/controls): each control with its feature, its setting and its evidence.
- [Compliance Evidence](/compliance/evidence): one command that collects the files an auditor asks for.
- [Admin Panel Compliance Center](/dashboard/compliance): inspect live controls, written policy templates, framework criteria coverage, auto-detected subprocessors, dynamic risk assessment, and 1-click evidence bundles at `/security/compliance`.

## Security and cyber-physical primitives

Beyond automatic defaults, Stacks exports composable primitives across `@stacksjs/security`, `@stacksjs/auth`, `@stacksjs/database`, and `@stacksjs/hq` for high-assurance and cyber-physical applications:

| Primitive | Package | Purpose |
| --- | --- | --- |
| `sameOriginRequest()`, `isSafeExternalUrl()` | `@stacksjs/security` | Fail-closed Fetch-Metadata (`Sec-Fetch-Site`), `Origin`/`Referer` verification without trusting `Host`, and strict `https:` external URL allowlisting |
| `createChainedRecord()`, `verifyChainedRecords()`, `buildEvidenceManifest()`, `verifyEvidenceManifest()` | `@stacksjs/security` | Tamper-evident SHA-256 hash chains and signed chain-of-custody evidence manifests |
| `computeRetentionExpiry()`, `isEligibleForPurge()`, `createDeletionReceipt()` | `@stacksjs/security` | Automated TTL data retention with Legal Hold purge exemptions and cryptographic deletion receipts |
| `signEnvelope()`, `verifyEnvelope()`, `MemoryNonceReplayStore` | `@stacksjs/security` | Detached Ed25519 signed envelopes with expiry, audience binding, and nonce replay protection (missions, prescriptions, OTA manifests) |
| `hashAccessCode()`, `verifyPrimaryOrDuressCode()` | `@stacksjs/security` | Constant-time scrypt verification distinguishing primary vs. silent duress/coercion codes |
| `createEscalationPlan()`, `evaluateEscalationState()`, `acknowledgeEscalation()` | `@stacksjs/security` | Multi-channel alert escalation ladder with ACK deadlines and SHA-256 acknowledgement receipts |
| `completeSignInForUser()` | `@stacksjs/auth` | Unified sign-in finalizer enforcing TOTP 2FA challenges, passkey-only policy, and MFA enrollment across password, OAuth, and magic-link flows |
| `evaluateStepUpRequirement()`, `stepUpRequiredResponse()` | `@stacksjs/auth` | Asymmetric step-up auth requiring fresh Passkey/TOTP re-verification on high-risk actions while exempting safety kill switches |
| `sqliteSafetyPragmas()`, `applySqliteSafetyPragmas()` | `@stacksjs/database` | Enforces SQLite WAL, foreign keys, `busy_timeout`, `synchronous=NORMAL`, and `PRAGMA secure_delete = ON` |
| `createHqLocalDiscoveryAgent()` | `@stacksjs/hq` | Loopback local-agent bridge rejecting `Origin: null`/cross-site requests, verifying constant-time Bearer tokens, confining `scanRoots` to `$HOME`, and capping `.env` reads |
| `withIdempotencyKey()`, `MemoryIdempotencyStore` | `@stacksjs/security` | Deduplicates retried POST/PUT mutations via `Idempotency-Key` with `409 Conflict` payload-mismatch detection |
| `signCapabilityToken()`, `verifyCapabilityToken()`, `buildSignedCapabilityUrl()` | `@stacksjs/security` | Expiring, scope-bound HMAC-SHA256 guest capability links for rescue pins, evidence views, and contractor passes |
| `computeWeakEtag()`, `respondJsonWithEtag()` | `@stacksjs/security` | SHA-256 `ETag` generation and `If-None-Match` -> `304 Not Modified` responses |
| `safeWebhookDispatch()` | `@stacksjs/security` | SSRF-guarded, HMAC-SHA256 signed outbound webhook delivery with replay timestamps and bounded timeouts |
| `MemoryJobHeartbeatMonitor` | `@stacksjs/queue` | Detects silent cron death when critical scheduled jobs fail to run within their expected window |
| `resolveScopedTenantId()`, `assertTenantAccess()` | `@stacksjs/database` | Enforces explicit tenant ID pinning across multi-tenant queries |
| `sanitizeCsvCell()`, `toSafeCsv()` | `@stacksjs/security` | RFC 4180 CSV serializer neutralizing spreadsheet formula-injection (DDE) payloads |
| `redactSensitiveFields()`, `buildGdprDataExport()` | `@stacksjs/security` | Declarative GDPR Art. 15/20 data-subject export with automatic secret redaction and SHA-256 digest |
| `validateBatchIds()` | `@stacksjs/security` | Bounded, deduplicating bulk-mutation ID guard |
| `detectScheduleConflicts()` | `@stacksjs/security` | Resource and time-window double-booking conflict detector |
| `buildOpenMetricsText()` | `@stacksjs/security` | Prometheus / OpenMetrics 0.0.4 health telemetry serializer |
| `createSseChannelHub()`, `formatSseFrame()` | `@stacksjs/security` | Zero-dependency tenant-scoped SSE hub with `Last-Event-ID` replay buffer, heartbeats, and subscriber caps |
| `issueScopedToken()`, `rotateScopedToken()`, `verifyScopedToken()` | `@stacksjs/security` | Prefixed, SHA-256-hashed machine API keys with scope enforcement and grace-window rotation |
| `createCircuitBreaker()` | `@stacksjs/security` | Sliding-window circuit breaker (`closed` / `open` / `half_open`) for resilient outbound calls |
| `buildSignedWebhookEnvelope()`, `recordWebhookOutcome()` | `@stacksjs/security` | Signed outbound webhook delivery with SSRF guard, dual-secret rotation headers, exponential retry, and auto-pause |
| `capabilityUrlHeaders()`, `privateApiHeaders()` | `@stacksjs/security` | Hardened `Referrer-Policy: no-referrer`, `private, no-store`, and CORP headers for sensitive and capability URLs |
| `evaluateGdprErasurePlan()` | `@stacksjs/security` | GDPR Art. 17 erasure evaluator balancing Legal Hold and statutory retention with SHA-256 receipts |
| `computePolygonAreaHectares()`, `hasRingSelfIntersection()`, `pointInPolygon()`, `normalizeRingToUnitSquare()` | `@stacksjs/security` | Pure-TypeScript WGS84 geospatial polygon validation, geodesic area, and `[0..1]` projection toolkit |
| `createSqliteKvStore()` | `@stacksjs/security` | Crash-safe `bun:sqlite` operational backing store with TTL pruning for idempotency keys, webhooks, tokens, and heartbeats |
| `evaluateDelegatedAccess()`, `mergeAccessibleTenantIds()` | `@stacksjs/security` | Multi-tenant delegated RBAC evaluator with time-bounded expiry and resource-ID narrowing |
| `createSignedAuditBundle()`, `verifySignedAuditBundle()` | `@stacksjs/security` | Multi-artifact compliance bundle packer with per-file SHA-256 digests, root hash, and Ed25519 signature verification |
| `createQuotaTracker()` | `@stacksjs/security` | Sliding-window per-tenant API/webhook quota tracker emitting `X-RateLimit-*` and `Retry-After` headers |
| `containsRawSecret()`, `scrubSecretsFromObject()` | `@stacksjs/security` | Runtime secret and credential scrubber for outbound webhooks, logs, and telemetry |
| `resolveRequestId()`, `createSecurityAuditEvent()` | `@stacksjs/security` | Log-injection-safe `X-Request-Id` validation and secret-scrubbed structured security audit events |
| `buildLivenessProbe()`, `evaluateReadinessProbes()` | `@stacksjs/security` | Standardized Kubernetes/load-balancer liveness and bounded-timeout dependency readiness probes |
| `encodeGeohash()`, `decodeGeohash()`, `geohashNeighbors()` | `@stacksjs/security` | Pure-TypeScript Geohash privacy bucketing and 8-neighbor cell lookup for anonymized regional alerts |
| `computeRollingBaseline()`, `detectNumericAnomaly()` | `@stacksjs/security` | Z-score and hard-ceiling telemetry anomaly detector for sensors, batteries, and latencies |
| `composeOperationalDigest()` | `@stacksjs/security` | HTML-escaped, plain-text, zero-em-dash operational and compliance digest composer |
| `createPersistentNonceStore()` | `@stacksjs/security` | Crash-safe SQLite anti-replay nonce store with automatic TTL expiry for Ed25519 envelopes and capability tokens |
| `createPersistentSseRingBuffer()` | `@stacksjs/security` | SQLite-backed per-tenant SSE ring buffer preserving `Last-Event-ID` reconnect replay across server restarts |
| `createDeviceEnrollmentManager()`, `signEnrollmentChallenge()`, `computePublicKeyFingerprint()` | `@stacksjs/security` | Zero-trust edge hardware onboarding with single-use bootstrap tokens, Ed25519 CSR proof verification, and dual-key rotation |
| `parseCspViolationReports()`, `aggregateCspViolations()` | `@stacksjs/security` | Hardened CSP Level 2 and Reporting API v1 violation sanitizer and deduplicating aggregator |
| `createTenantAuditFeed()`, `maskIpAddress()` | `@stacksjs/security` | Secret-scrubbed, SHA-256 hash-chained per-tenant security audit log backed by `SqliteKvStore` |
| `createLotTraceabilityChain()` | `@stacksjs/security` | Tamper-evident hash-chained supply-chain and EU EC 178/2002 lot traceability ledger |
| `detectBinaryMagic()`, `stripJpegExifMetadata()`, `inspectUploadedBinary()` | `@stacksjs/security` | Binary magic-byte sniffer, polyglot HTML/SVG upload blocker, and lossless JPEG EXIF GPS stripper |
| `buildProblemDetails()`, `problemJsonResponse()` | `@stacksjs/security` | RFC 9457 (`application/problem+json`) structured API error builder with correlation ID and secret scrubbing |
| `evaluateKeyRotationStatus()`, `auditCredentialFleetRotation()` | `@stacksjs/security` | Cryptographic key and certificate age SLA policy evaluator (`healthy` / `rotate_soon` / `overdue`) |
| `verifyInboundWebhookSignature()` | `@stacksjs/security` | Inbound dual-secret HMAC-SHA256 webhook verifier with constant-time compare, timestamp skew guard, and replay rejection |
| `evaluateDataResidencyExport()` | `@stacksjs/security` | EU/EEA data-residency allowlist and unredacted PII field-classification export guard |
| `computeIncidentSlaMetrics()` | `@stacksjs/security` | Incident response timeline analyzer computing MTTA, MTTR, and critical SLA breach counts |
| `createPersistentRateLimiter()` | `@stacksjs/security` | Crash-safe SQLite sliding-window rate limiter emitting `X-RateLimit-*` and `Retry-After` headers across restarts |
| `signFirmwareManifest()`, `verifyFirmwareAttestation()` | `@stacksjs/security` | Ed25519-signed edge/IoT firmware manifest verifier with semver security floor and CVE revocation blocklist |
| `encryptWithKeyRing()`, `decryptWithKeyRing()`, `needsKeyRingReEncryption()` | `@stacksjs/security` | Dual-key AES-256-GCM envelope encryption with key-ID (`kid`) headers for zero-downtime master-key rotation |
| `verifySameOriginRequest()` | `@stacksjs/security` | Fetch-Metadata (`Sec-Fetch-Site`) and `Origin`/`Referer` same-origin CSRF guard for cookie-backed forms |
| `buildBackupManifest()`, `verifyBackupManifest()`, `planGfsBackupRetention()` | `@stacksjs/security` | Signed database backup manifest verifier and Grandfather-Father-Son (GFS) retention pruning planner |
| `evaluateComplianceDeadlines()` | `@stacksjs/security` | Statutory notice-window and renewal deadline countdown evaluator (`green` / `due_30d` / `due_7d` / `overdue`) |
| `createWebhookIdempotencyGuard()` | `@stacksjs/security` | Crash-safe inbound webhook delivery deduplicator and per-tenant dead-letter queue (DLQ) backed by `SqliteKvStore` |
| `maskEmailAddress()`, `maskIban()`, `maskPhoneNumber()`, `maskPiiInText()` | `@stacksjs/security` | Deterministic format-preserving PII masker for logs, support views, and CSV exports |
| `createFeatureGateManager()` | `@stacksjs/security` | Per-tenant deterministic rollout flags and instant SQLite-persisted emergency kill-switches |
| `evaluateProductionSecurityPosture()` | `@stacksjs/security` | Startup config-drift guard catching `APP_DEBUG=true`, weak `APP_KEY`, disabled firewall, or credentialed wildcard CORS |
| `createSignedExportEnvelope()`, `verifySignedExportEnvelope()` | `@stacksjs/security` | Tamper-evident Ed25519 + SHA-256 export wrapper for regulatory CSV and JSON archives |
| `createPersistentTokenBucket()` | `@stacksjs/security` | Burst-tolerant persistent token-bucket rate limiter backed by `SqliteKvStore` for IoT telemetry |
| `createPasskeyChallengeManager()`, `verifyAuthenticatorSignCount()` | `@stacksjs/security` | Single-use WebAuthn / Passkey challenge lifecycle manager and sign-count authenticator clone detector |
| `verifyMtlsClientPin()` | `@stacksjs/security` | Zero-trust mTLS client X.509 SHA-256 fingerprint pin verifier and renewal countdown guard |
| `isBlockedSsrfIp()`, `validateOutboundSsrfUrl()` | `@stacksjs/security` | Hardened SSRF IP/CIDR blocker rejecting loopback, RFC 1918, AWS IMDS, CGNAT, and IPv4-mapped IPv6 bypasses |
| `evaluateRetentionDecisions()` | `@stacksjs/security` | Declarative GDPR Art. 5(1)(e) retention evaluator balancing statutory minimums, TTL ceilings, and Legal Hold locks |
| `createCanaryTokenManager()` | `@stacksjs/security` | Honey-credential tripwire generator and detector raising immediate intrusion alerts if leaked tokens are presented |
| `evaluateSloErrorBudget()` | `@stacksjs/security` | Rolling availability SLO and multi-window error-budget burn-rate calculator |
| `classifyPayload()`, `evaluateEgressPolicy()`, `redactForClearance()` | `@stacksjs/security` | Field-level data classification (`public` to `critical_infra`) and clearance-gated egress DLP redaction guard |
| `createConsentLedger()` | `@stacksjs/security` | Hash-chained GDPR Art. 7 and EU AI Act versioned consent grant/withdrawal ledger with signed proof export |
| `computeContentDigest()`, `signHttpMessage()`, `verifyHttpMessage()` | `@stacksjs/security` | RFC 9421 / RFC 9530 HTTP Message Signatures (`Content-Digest`, `Signature-Input`, `Signature`) over method, path, and body |
| `createTenantQuotaGuard()` | `@stacksjs/security` | Multi-dimensional tenant fair-use quota guard with soft-warn thresholds, burst caps, and `X-Quota-*` / `Retry-After` headers |
| `createJitElevationManager()` | `@stacksjs/security` | Zero-trust Just-In-Time (JIT) break-glass elevation manager with dual-approval, mandatory reason binding, and auto-expiry |
| `toOcsfEvent()`, `toCefLine()`, `exportSiemBatch()` | `@stacksjs/security` | Standards-compliant OCSF v1.1 JSON and ArcSight CEF SIEM event exporter with automatic PII masking |
| `buildMerkleTree()`, `getMerkleProof()`, `verifyMerkleProof()` | `@stacksjs/security` | Domain-separated SHA-256 Merkle tree and `O(log N)` inclusion proof verifier for selective regulatory disclosure |
| `parseCidr()`, `ipMatchesCidr()`, `extractTrustedClientIp()`, `evaluateIpAccessPolicy()` | `@stacksjs/security` | IPv4/IPv6 CIDR allow/deny guard and anti-spoofing rightmost-untrusted-hop `X-Forwarded-For` extractor |
| `signEntitlementToken()`, `verifyEntitlementToken()`, `hasEntitlementFeature()` | `@stacksjs/security` | Offline Ed25519-signed capability and hardware-bound seat entitlement certificates for air-gapped edge nodes |
| `createCredentialStuffingGuard()`, `haversineDistanceKm()` | `@stacksjs/security` | Distributed password-spray, credential-stuffing, and impossible-travel velocity anomaly detector |
| `buildSecurityTxt()`, `validateSecurityTxt()` | `@stacksjs/security` | RFC 9116 `/.well-known/security.txt` builder and CI staleness linter |
| `createCommitment()`, `verifyCommitmentReveal()` | `@stacksjs/security` | Cryptographic `SHA-256(salt \|\| payload)` commit-reveal envelope for pre-committed plans and sealed bids |
| `splitSecret()`, `combineShares()` | `@stacksjs/security` | Information-theoretic GF(256) Shamir Secret Sharing (`k`-of-`n`) for master-key escrow and multi-party recovery |
| `createKeyTransparencyLog()` | `@stacksjs/security` | Append-only hash-chained public-key transparency log with monotonic epochs and equivocation detection |
| `validateSafeRedirectUrl()`, `buildSafeContentDisposition()` | `@stacksjs/security` | Open-redirect blocker (`//evil.com`, `javascript:`, backslashes) and CRLF-safe RFC 6266 download header builder |
| `createBulkheadLimiter()` | `@stacksjs/security` | Adaptive concurrency bulkhead and queue load-shedder isolating slow external dependencies with HTTP 503 |
| `assertSafeSqlIdentifier()`, `resolveSafeOrderBy()`, `resolveSafePagination()` | `@stacksjs/security` | Dynamic SQL column/sort-direction allowlist guard and bounded pagination cap against `LIMIT` DoS |
| `evaluateAbacPolicy()` | `@stacksjs/security` | Explicit-deny-wins Attribute-Based Access Control (ABAC) engine over subject, resource, action, and environment |
| `computeJwkThumbprint()`, `createDpopProof()`, `verifyDpopProof()` | `@stacksjs/security` | RFC 9449 OAuth/API Demonstrating Proof-of-Possession (DPoP) sender-constrained Ed25519 token binding |
| `computeSriIntegrity()`, `buildSriManifest()`, `verifySriIntegrity()` | `@stacksjs/security` | W3C Subresource Integrity (`sha384`/`sha512`) asset manifest builder and tamper verifier |
| `createBloomRevocationFilter()` | `@stacksjs/security` | Compact base64-serializable Bloom revocation filter for offline edge credential and device revocation |
| `sanitizeLogLine()`, `sanitizeLogRecord()` | `@stacksjs/security` | Log-injection firewall stripping ANSI escapes, CRLF newlines, and Unicode BiDi trojan-source overrides |
| `evaluateQuorumVotes()` | `@stacksjs/security` | Weighted M-of-N sensor and operator quorum consensus evaluator with staleness filtering |
| `buildFimBaseline()`, `verifyFimBaseline()` | `@stacksjs/security` | SHA-256 File-Integrity Monitor (FIM) detecting added, modified, or deleted config and firmware files |
| `buildCycloneDxSbom()` | `@stacksjs/security` | EU Cyber Resilience Act (CRA) CycloneDX v1.5 Software Bill of Materials builder with npm PURLs and SHA-256 digest |
| `createSlsaAttestation()`, `verifySlsaAttestation()` | `@stacksjs/security` | Ed25519 DSSE-signed in-toto v1 / SLSA v1.0 build provenance attestations for firmware and compliance artifacts |
| `createSecretLeaseManager()` | `@stacksjs/security` | Ephemeral Vault-style credential lease manager with max-TTL cap, renewal, and prefix bulk revocation |
| `validateRedirectHop()`, `safeGuardedFetch()` | `@stacksjs/security` | Redirect-safe SSRF HTTP fetch wrapper validating every 3xx hop manually against private and IMDS networks |
| `addLaplaceNoise()`, `enforceKAnonymityBuckets()` | `@stacksjs/security` | Differential-privacy Laplace noise and strict `k`-anonymity bucket suppressor for multi-tenant analytics |
| `sealAeadToken()`, `openAeadToken()` | `@stacksjs/security` | Stateless AES-256-GCM authenticated encrypted tokens (`v4.local`) with AAD binding and `nbf`/`exp` enforcement |
| `mintMacaroon()`, `addMacaroonCaveat()`, `verifyMacaroon()` | `@stacksjs/security` | Offline-attenuable HMAC-chained Macaroon capabilities that narrow permissions without server round-trips |
| `createSignedTreeHead()`, `verifySignedTreeHead()`, `verifyTreeHeadExtension()` | `@stacksjs/security` | Ed25519 Signed Tree Heads proving append-only audit log growth without split-view equivocation |
| `zeroizeBuffer()`, `withEphemeralSecret()` | `@stacksjs/security` | Explicit byte-buffer zeroization wiping raw key material in a `finally` block after cryptographic use |
| `createChaosFaultInjector()` | `@stacksjs/security` | Opt-in deterministic latency and HTTP 503 fault injector for safe cyber-physical readiness drills |
| `createEventOrderGuard()` | `@stacksjs/security` | Per-device monotonic sequence and bounded out-of-order window guard for IoT telemetry streams |
| `auditDependencyPolicy()` | `@stacksjs/security` | Supply-chain `package.json` policy auditor catching `*`/`latest`, HTTP tarballs, unpinned git refs, and blocklisted packages |
| `signDetachedJws()`, `verifyDetachedJws()` | `@stacksjs/security` | RFC 7797 detached-payload Ed25519 JWS compact signatures (`header..signature`) for large binary artifacts |
| `createAdaptiveShedder()` | `@stacksjs/security` | Little's Law / Vegas latency-adaptive concurrency shedder scaling in-flight limits from EWMA latency drift |
| `createFormatPreservingToken()`, `verifyFormatPreservingToken()` | `@stacksjs/security` | Deterministic HMAC-keyed format-preserving pseudonymizer for regulated numeric and alphanumeric identifiers |
| `buildChunkedManifest()`, `verifyChunkDigest()`, `verifyChunkedManifest()` | `@stacksjs/security` | Content-addressable SHA-256 chunk manifest builder and per-chunk verifier for resumable multi-GB uploads |
| `evaluatePolicySunset()`, `buildSunsetHeaders()` | `@stacksjs/security` | RFC 8594 `Sunset`/`Deprecation` header builder and scheduled API or regulatory policy cutover evaluator |
| `evaluateAttestationPolicy()` | `@stacksjs/security` | Declarative hardware and edge device attestation policy evaluator (semver firmware, PCR allowlist, secure boot) |
| `wrapDataKey()`, `encryptEnvelopePayload()`, `decryptEnvelopePayload()` | `@stacksjs/security` | AES-256-GCM envelope encryption (KEK/DEK separation) enabling master-key rotation without bulk re-encryption |
| `validateClockSkew()`, `computeClockDriftStats()` | `@stacksjs/security` | NTP/GNSS timestamp freshness and RTC clock-drift guard for signed webhooks, IoT frames, and TOTP windows |
| `createSignedReceipt()`, `verifySignedReceipt()` | `@stacksjs/security` | Ed25519 non-repudiation action and delivery receipts binding actor, action, payload SHA-256, and chain hash |
| `compilePermissionMatrix()`, `evaluatePermissionMatrix()` | `@stacksjs/security` | Declarative RBAC permission matrix compiler with wildcard namespace matching (`security:*`) and deny overrides |
| `validateCertificateChain()` | `@stacksjs/security` | Native X.509 PEM certificate validator checking expiry headroom, SAN/CN hostname match, and CA issuer signatures |
| `verifyConfigSchema()` | `@stacksjs/security` | Fail-closed startup security configuration validator enforcing HTTPS URLs, secret length floors, and forbidden defaults |

## Reporting a vulnerability

To report a vulnerability in Stacks itself, follow the [security policy](https://github.com/stacksjs/stacks/security/policy) rather than opening a public issue.

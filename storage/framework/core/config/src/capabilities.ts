export type CapabilityCategory = 'database' | 'queue' | 'cache' | 'storage' | 'mail' | 'realtime' | 'deploy' | 'malware'
export type CapabilityStatus = 'supported' | 'partial' | 'experimental' | 'unsupported'

/**
 * Where a driver's work actually happens.
 *
 * A closed vocabulary rather than a free string, for two reasons. A typo in a
 * free string is invisible - `in-process` and `inprocess` would sit next to
 * each other in the matrix forever. And the split below is load-bearing:
 * whether a driver depends on something outside this process decides whether
 * calling it `supported` requires a versioned provider contract
 * (stacksjs/stacks#2056).
 */
export type CapabilityTopology = LocalTopology | RemoteTopology

/** Runs inside this process, or on its filesystem. Nothing to version. */
export type LocalTopology =
  | 'embedded'
  | 'inline'
  | 'in-process'
  | 'local-file'
  | 'local-filesystem'
  | 'single-process-websocket'
  | 'worker-and-embedded-sqlite'

/** Depends on something outside this process, whose version is a fact about the claim. */
export type RemoteTopology =
  | 'client-server'
  | 'managed-service'
  | 'managed-object-storage'
  | 'mysql-behind-vtgate'
  | 'smtp-server'
  | 'worker-and-redis'
  | 'hetzner-vm-systemd-rpx'
  | 'ssh-box-systemd-rpx'

/** The remote half, as a value, so a check can ask rather than restate it. */
export const REMOTE_TOPOLOGIES: ReadonlySet<CapabilityTopology> = new Set<CapabilityTopology>([
  'client-server',
  'managed-service',
  'managed-object-storage',
  'mysql-behind-vtgate',
  'smtp-server',
  'worker-and-redis',
  'hetzner-vm-systemd-rpx',
  'ssh-box-systemd-rpx',
])

/** Whether this driver's behaviour depends on a service this repository does not own. */
export function isRemoteTopology(topology: CapabilityTopology): boolean {
  return REMOTE_TOPOLOGIES.has(topology)
}

export interface CapabilityDriver {
  category: CapabilityCategory
  name: string
  status: CapabilityStatus
  implementation: string | null
  testEvidence: string[]
  topology: CapabilityTopology
  prerequisites: string[]
  limitations: string[]
  /**
   * The provider version the `supported` claim was established against, and the
   * workflow that establishes it.
   *
   * Required for a `supported` driver on a remote topology, and enforced in
   * `capabilities.test.ts`. "Redis works" is not a checkable claim; "Redis
   * 8.8.0 works, and this workflow proves it" is, and it is the difference
   * between a matrix a reader can act on and one they have to take on faith.
   */
  liveServiceContract?: { service: string, version: string, workflow: string }
  /** Other names a config may select this driver by, e.g. `libsql` for `turso`. */
  aliases?: readonly string[]
}

export const capabilityRegistry: readonly CapabilityDriver[] = [
  { category: 'database', name: 'sqlite', status: 'supported', implementation: 'storage/framework/core/database/src/drivers/sqlite.ts', testEvidence: ['storage/framework/core/database/tests/integration.test.ts', 'storage/framework/core/database/tests/sqlite-tx-serialization.test.ts'], topology: 'embedded', prerequisites: ['Bun SQLite'], limitations: [] },
  { category: 'database', name: 'mysql', status: 'supported', implementation: 'storage/framework/core/database/src/drivers/mysql.ts', testEvidence: ['storage/framework/core/database/tests/integration.test.ts', 'storage/framework/core/database/tests/affected-rows.test.ts', 'storage/framework/core/database/tests/ensure-database-sessions.test.ts', 'storage/framework/core/auth/tests/session-refresh-mysql.test.ts'], topology: 'client-server', prerequisites: ['MySQL 26.7 service'], limitations: ['The migration files shipped under database/migrations are emitted for a single dialect (SQLite in the default template) and do not replay on MySQL. Regenerate them against MySQL (`buddy generate:migrations`) before migrating.'], liveServiceContract: { service: 'mysql', version: '26.7.0', workflow: '.github/workflows/ci.yml' } },
  { category: 'database', name: 'singlestore', status: 'experimental', implementation: 'storage/framework/core/database/src/drivers/mysql.ts', testEvidence: [], topology: 'client-server', prerequisites: ['SingleStore service'], limitations: ['MySQL wire compatibility exists, but a dedicated conformance matrix is not published.'] },
  { category: 'database', name: 'vitess', status: 'experimental', implementation: 'storage/framework/core/database/src/drivers/mysql.ts', testEvidence: ['storage/framework/core/database/tests/vitess-constraints.test.ts'], topology: 'mysql-behind-vtgate', prerequisites: ['A Vitess cluster reachable at vtgate'], limitations: ['No live cluster in CI; the retained evidence covers unsharded and sharded DDL profiles plus VSchema generation, not a round trip through vtgate.', 'Set DB_VITESS_SHARDED=true for a sharded keyspace; those keyspaces reject cross-shard foreign keys and AUTO_INCREMENT, so use application-generated IDs and a VSchema.', 'Schema changes on sharded keyspaces should go through Vitess online DDL.', 'A transaction spanning shards is best-effort or two-phase, not the single-node ACID the ORM assumes.'] },
  { category: 'database', name: 'postgres', status: 'supported', implementation: 'storage/framework/core/database/src/drivers/postgres.ts', testEvidence: ['storage/framework/core/database/tests/postgres-pivot-timestamptz.test.ts', 'storage/framework/core/database/tests/postgres-transaction-scope.test.ts', 'storage/framework/core/database/tests/affected-rows.test.ts', 'storage/framework/core/database/tests/ensure-database-sessions.test.ts'], topology: 'client-server', prerequisites: ['PostgreSQL 17 service'], limitations: ['The migration files shipped under database/migrations are emitted for a single dialect (SQLite in the default template) and do not replay on PostgreSQL. Regenerate them against PostgreSQL (`buddy generate:migrations`) before migrating.'], liveServiceContract: { service: 'postgres', version: '17.11', workflow: '.github/workflows/ci.yml' } },
  { category: 'database', name: 'turso', aliases: ['libsql'], status: 'experimental', implementation: 'storage/framework/core/database/src/dialect.ts', testEvidence: ['storage/framework/core/database/tests/turso.test.ts'], topology: 'managed-service', prerequisites: ['A Turso database (TURSO_DATABASE_URL, TURSO_AUTH_TOKEN), or a local libSQL server from `turso dev` / sqld'], limitations: ['Proven against a local sqld 0.24.32 (turso CLI 1.0.33 `turso dev`), not a hosted Turso database, and no libSQL service runs in CI yet, so the retained evidence skips its live half there.', 'SQLite SQL over Hrana HTTP: each statement outside a transaction is one request, and a transaction holds one server stream for its duration.', 'sqld refuses VACUUM, ATTACH, temporary tables and every PRAGMA except the read-only ones and foreign_keys.', 'Embedded replicas are not supported; the connection is always remote.', 'Model writes inside transaction() have not been measured on libSQL: on SQLite, PostgreSQL and MySQL they are part of the transaction (stacksjs/stacks#3269), but here write through the tx handle until a live sqld test shows the same.', 'Scheduler onOneServer() locks stay per-host, as they are on SQLite.', '`buddy db:backup` does not dump a Turso database; rely on Turso\'s own point-in-time restore.'] },
  { category: 'database', name: 'dynamodb', status: 'unsupported', implementation: 'storage/framework/core/database/src/drivers/dynamodb.ts', testEvidence: [], topology: 'managed-service', prerequisites: ['DynamoDB'], limitations: ['DynamoDB helpers are not an ORM SQL driver and cannot be selected as database.default.'] },
  { category: 'queue', name: 'sync', status: 'supported', implementation: 'storage/framework/core/queue/src/job.ts', testEvidence: ['storage/framework/core/queue/tests/jobs.test.ts'], topology: 'inline', prerequisites: [], limitations: ['Not durable.'] },
  { category: 'queue', name: 'database', status: 'supported', implementation: 'storage/framework/core/queue/src/job.ts', testEvidence: ['storage/framework/core/queue/tests/integration.test.ts', 'storage/framework/core/queue/tests/failure-path-correctness.test.ts'], topology: 'worker-and-embedded-sqlite', prerequisites: ['Bun SQLite for the retained CI contract'], limitations: ['Other SQL providers require their own provider evidence.'] },
  { category: 'queue', name: 'redis', status: 'supported', implementation: 'storage/framework/core/queue/src/drivers/redis.ts', testEvidence: ['storage/framework/core/queue/tests/redis-contract.test.ts'], topology: 'worker-and-redis', prerequisites: ['Redis 8.8 service'], limitations: ['The retained contract covers queue persistence operations; horizontal scaling and distributed-lock extensions require separate evidence.'], liveServiceContract: { service: 'redis', version: '8.8.0', workflow: '.github/workflows/ci.yml' } },
  { category: 'queue', name: 'sqs', status: 'partial', implementation: 'storage/framework/core/queue/src/drivers/sqs.ts', testEvidence: ['storage/framework/core/queue/tests/laravel-parity.test.ts'], topology: 'managed-service', prerequisites: ['AWS SQS credentials and queue URL/prefix'], limitations: ['CI validates AWS SigV4 signing and SQS JSON 1.0 requests against an injectable transport without a live AWS SQS queue.'] },
  { category: 'queue', name: 'memory', status: 'supported', implementation: 'storage/framework/core/queue/src/drivers/memory.ts', testEvidence: ['storage/framework/core/queue/tests/laravel-parity.test.ts'], topology: 'in-process', prerequisites: [], limitations: ['Not persistent and not shared across processes.'] },
  { category: 'queue', name: 'beanstalkd', status: 'unsupported', implementation: null, testEvidence: [], topology: 'client-server', prerequisites: ['Beanstalkd service'], limitations: ['Reserved driver name; dispatch fails loudly.'] },
  { category: 'cache', name: 'memory', status: 'supported', implementation: 'storage/framework/core/cache/src/drivers/index.ts', testEvidence: ['storage/framework/core/cache/tests/Memory.test.ts', 'storage/framework/core/cache/tests/ttl.test.ts'], topology: 'in-process', prerequisites: [], limitations: ['Not shared across processes.'] },
  { category: 'cache', name: 'lru', status: 'supported', implementation: 'storage/framework/core/cache/src/drivers/lru.ts', testEvidence: ['storage/framework/core/cache/tests/lru.test.ts'], topology: 'in-process', prerequisites: [], limitations: ['Not shared across processes. Bounded by maxKeys: the least recently used key is evicted.'] },
  { category: 'cache', name: 'sqlite', status: 'supported', implementation: 'storage/framework/core/cache/src/drivers/sqlite.ts', testEvidence: ['storage/framework/core/cache/tests/sqlite-cache.test.ts', 'storage/framework/core/cache/tests/sqlite-concurrent-open.test.ts', 'storage/framework/core/cache/tests/tag-index-processes.test.ts'], topology: 'embedded', prerequisites: ['Bun SQLite and a writable persistent file'], limitations: ['Values must be JSON-serializable. Retain the SQLite file across deploys. Stampede protection is process-local; this is not a distributed cache.'] },
  { category: 'cache', name: 'database', status: 'supported', implementation: 'storage/framework/core/cache/src/drivers/database.ts', testEvidence: ['storage/framework/core/cache/tests/database-and-hardening.test.ts'], topology: 'worker-and-embedded-sqlite', prerequisites: ['Configured application SQL database and cache table'], limitations: ['Values must be JSON-serializable. Shared across workers via the configured SQL database.'] },
  { category: 'cache', name: 'redis', status: 'supported', implementation: 'storage/framework/core/cache/src/drivers/index.ts', testEvidence: ['storage/framework/core/cache/tests/redis-contract.test.ts', 'storage/framework/core/cache/tests/redis-config-connection.test.ts', 'storage/framework/core/cache/tests/redis-namespaces.test.ts'], topology: 'client-server', prerequisites: ['Redis 8.8 service'], limitations: ['The retained contract covers core cache and TTL operations, a connection built from host and port, and namespace isolation from the queue and realtime; TLS/authenticated deployments require separate provider evidence.'], liveServiceContract: { service: 'redis', version: '8.8.0', workflow: '.github/workflows/ci.yml' } },
  { category: 'cache', name: 'singlestore', status: 'experimental', implementation: 'storage/framework/core/cache/src/drivers/singlestore.ts', testEvidence: [], topology: 'client-server', prerequisites: ['SingleStore service'], limitations: ['No dedicated CI service matrix.'] },
  { category: 'cache', name: 'failover', status: 'supported', implementation: 'storage/framework/core/cache/src/drivers/failover.ts', testEvidence: ['storage/framework/core/cache/tests/flexible-memo-failover.test.ts'], topology: 'in-process', prerequisites: [], limitations: ['Durability and cross-process sharing depend on the underlying configured stores.'] },
  { category: 'storage', name: 'local', status: 'supported', implementation: 'storage/framework/core/storage/src/adapters/local.ts', testEvidence: ['storage/framework/core/storage/tests/localStorage.test.ts', 'storage/framework/core/storage/tests/deep-integration.test.ts'], topology: 'local-filesystem', prerequisites: [], limitations: [] },
  { category: 'storage', name: 'memory', status: 'supported', implementation: 'storage/framework/core/storage/src/adapters/memory.ts', testEvidence: ['storage/framework/core/storage/tests/memoryAdapter.test.ts'], topology: 'in-process', prerequisites: [], limitations: ['Not persistent.'] },
  { category: 'storage', name: 's3', status: 'partial', implementation: 'storage/framework/core/storage/src/adapters/s3.ts', testEvidence: ['storage/framework/core/storage/tests/s3-presigned-post.test.ts', 'storage/framework/core/storage/tests/s3-roundtrip.test.ts'], topology: 'managed-object-storage', prerequisites: ['S3-compatible service and credentials'], limitations: ['CI covers SigV4 signing and an in-process HTTP wire round trip, not a hosted cloud bucket.'] },
  { category: 'storage', name: 'bun', status: 'partial', implementation: 'storage/framework/core/storage/src/adapters/bun.ts', testEvidence: ['storage/framework/core/storage/tests/bunAdapter.test.ts'], topology: 'local-filesystem', prerequisites: ['Bun runtime'], limitations: ['Adapter-specific feature parity is not fully reported.'] },
  { category: 'storage', name: 'azure', status: 'partial', implementation: 'storage/framework/core/storage/src/adapters/azure.ts', testEvidence: ['storage/framework/core/storage/tests/azure-adapter.test.ts', 'storage/framework/core/storage/tests/azure-signing.test.ts'], topology: 'managed-object-storage', prerequisites: ['An Azure storage account, a container, and an account key or SAS token'], limitations: ['CI covers Shared Key and service-SAS signing plus request construction, not a live container round trip.', 'Visibility is a container property on Azure, so changeVisibility() refuses rather than silently doing nothing; a per-object grant is signedUrl().', 'ensureConfiguredBuckets provisions S3 buckets only, so the container must exist before the disk is used.'] },
  { category: 'storage', name: 'gcs', status: 'partial', implementation: 'storage/framework/core/storage/src/adapters/gcs.ts', testEvidence: ['storage/framework/core/storage/tests/storage-features.test.ts'], topology: 'managed-object-storage', prerequisites: ['A Google Cloud Storage bucket and service account credentials or OAuth2 access token'], limitations: ['CI covers OAuth2/V4 signing and REST request construction against an injectable fetch transport, not a live GCS bucket.'] },
  { category: 'storage', name: 'sftp', status: 'partial', implementation: 'storage/framework/core/storage/src/adapters/sftp.ts', testEvidence: ['storage/framework/core/storage/tests/storage-features.test.ts'], topology: 'client-server', prerequisites: ['An SFTP/SSH server and SSH credentials or custom SftpClientTransport'], limitations: ['CI validates the adapter contract against an injectable transport without a live SSH/SFTP server round trip.'] },
  { category: 'mail', name: 'log', status: 'supported', implementation: 'storage/framework/core/email/src/drivers/log.ts', testEvidence: ['storage/framework/core/email/tests/email.test.ts'], topology: 'local-file', prerequisites: [], limitations: ['Development/testing transport only.'] },
  { category: 'mail', name: 'capture', status: 'supported', implementation: 'storage/framework/core/email/src/drivers/capture.ts', testEvidence: ['storage/framework/core/email/tests/email.test.ts'], topology: 'in-process', prerequisites: [], limitations: ['Testing transport only.'] },
  { category: 'mail', name: 'smtp', status: 'partial', implementation: 'storage/framework/core/email/src/drivers/smtp.ts', testEvidence: ['storage/framework/core/email/tests/driver-credentials.test.ts', 'storage/framework/core/email/tests/smtp-live-roundtrip.test.ts'], topology: 'smtp-server', prerequisites: ['smtp credentials'], limitations: ['CI covers a real loopback TCP RFC-5321 round trip (EHLO, AUTH, DATA, 550 bounce), not a remote mail relay.'] },
  ...['ses', 'sendgrid', 'mailgun', 'mailtrap'].map((name): CapabilityDriver => ({ category: 'mail', name, status: 'partial', implementation: `storage/framework/core/email/src/drivers/${name}.ts`, testEvidence: ['storage/framework/core/email/tests/driver-credentials.test.ts'], topology: 'managed-service', prerequisites: [`${name} credentials`], limitations: ['CI validates configuration and request behavior without a live delivery assertion.'] })),
  { category: 'mail', name: 'commshq', status: 'partial', implementation: 'storage/framework/core/email/src/drivers/commshq.ts', testEvidence: ['storage/framework/core/email/tests/commshq-driver.test.ts'], topology: 'managed-service', prerequisites: ['COMMSHQ_KEY, written by `buddy hq:connect commshq`'], limitations: ['CI validates the request against a stand-in for CommsHQ without a live delivery assertion.', 'Attachments are refused: use the smtp driver for a message that carries one.'] },
  { category: 'mail', name: 'postshiba', status: 'partial', implementation: 'storage/framework/core/email/src/drivers/postshiba.ts', testEvidence: ['storage/framework/core/email/tests/postshiba-driver.test.ts', 'storage/framework/core/email/tests/postshiba-webhook.test.ts'], topology: 'managed-service', prerequisites: ['POSTSHIBA_API_KEY'], limitations: ['CI validates REST sending, bulk sends, webhooks, and ShieldShiba helpers against an injectable transport without a live delivery assertion.'] },
  { category: 'mail', name: 'stacks-mail', status: 'experimental', implementation: 'storage/framework/core/email/src/drivers/stacks-mail.ts', testEvidence: [], topology: 'managed-service', prerequisites: ['Stacks Mail API credentials'], limitations: ['CI does not yet run a live Stacks Mail delivery assertion.'] },
  { category: 'mail', name: 'failover', status: 'supported', implementation: 'storage/framework/core/email/src/drivers/failover.ts', testEvidence: ['storage/framework/core/email/tests/email-features.test.ts'], topology: 'in-process', prerequisites: [], limitations: ['Delivery semantics depend on the underlying configured mail drivers.'] },
  { category: 'mail', name: 'round-robin', status: 'supported', implementation: 'storage/framework/core/email/src/drivers/round-robin.ts', testEvidence: ['storage/framework/core/email/tests/email-features.test.ts'], topology: 'in-process', prerequisites: [], limitations: ['Rotation state is per-process and delivery semantics depend on the underlying configured mail drivers.'] },
  { category: 'realtime', name: 'websocket', status: 'supported', implementation: 'storage/framework/core/realtime/src/server-instance.ts', testEvidence: ['storage/framework/core/realtime/tests/ws-auth.test.ts', 'storage/framework/core/realtime/tests/websocket-options.test.ts'], topology: 'single-process-websocket', prerequisites: ['Bun server'], limitations: ['Scale-out requires an application-provided fan-out layer.'] },
  { category: 'realtime', name: 'redis-invalidations', status: 'experimental', implementation: 'storage/framework/core/realtime/src/redis-invalidations.ts', testEvidence: ['storage/framework/core/realtime/tests/invalidation-bus.test.ts', 'storage/framework/core/realtime/tests/stream-invalidations.test.ts', 'storage/framework/core/realtime/tests/redis-invalidations.test.ts', 'storage/framework/core/realtime/tests/redis-invalidation-process.test.ts'], topology: 'worker-and-redis', prerequisites: ['Explicit createRedisInvalidationBus and createBroadcastResponse invalidations option', 'Bun native Redis Pub/Sub methods (qualified on Bun 1.4.4)', 'Operator-owned Redis URL and application/environment namespace', 'Owned Redis binary for live tests (qualified on Redis 8.8.0)', 'Current per-request/channel authorization'], limitations: ['Metadata-only at-most-once hints; no transcript forwarding, durable delivery or automatic WebSocket cluster fan-out.', 'Bun documents the native Pub/Sub interface as experimental; unsupported runtimes fail only on explicit factory use.', 'Live tests own isolated loopback Redis and skip without STACKS_TEST_REDIS_BINARY or redis-server on PATH; this record does not claim a CI service contract.', 'Reconnect issues resync hints, but producer-only outages can lose hints; applications still need authoritative snapshots/replay or periodic refresh.', 'TLS, ACL and managed cluster configurations require separate qualification.'] },
  { category: 'realtime', name: 'sqlite-replay', status: 'supported', implementation: 'storage/framework/core/realtime/src/durable-replay-sql.ts', testEvidence: ['storage/framework/core/realtime/tests/durable-replay-sql.test.ts', 'storage/framework/core/realtime/tests/durable-replay-process.test.ts', 'storage/framework/core/realtime/tests/durable-replay-http.test.ts'], topology: 'worker-and-embedded-sqlite', prerequisites: ['Opt-in app-owned model-generated channel/event tables', 'Transaction-bound SQLite adapter that resolves after commit', 'Fresh application channel authorization'], limitations: ['Selected explicitly with createSqlDurableReplayStore; this is finite history, not a live transport driver.', 'Idempotency expires with retained events; permanent domain deduplication remains application-owned.', 'Applications bound channel cardinality and prune inactive channels.', 'Nested savepoints cannot publish a committed cursor before the outer transaction commits.'] },
  { category: 'realtime', name: 'postgres-replay', status: 'supported', implementation: 'storage/framework/core/realtime/src/durable-replay-sql.ts', testEvidence: ['storage/framework/core/realtime/tests/durable-replay-sql.test.ts', 'storage/framework/core/realtime/tests/durable-replay-process.test.ts', 'storage/framework/core/realtime/tests/durable-replay-http.test.ts'], topology: 'client-server', prerequisites: ['Opt-in app-owned model-generated channel/event tables', 'Transaction-bound PostgreSQL adapter that resolves after commit', 'Fresh application channel authorization'], limitations: ['Selected explicitly with createSqlDurableReplayStore; this is finite history, not a live transport driver.', 'Idempotency expires with retained events; permanent domain deduplication remains application-owned.', 'Applications bound channel cardinality and prune inactive channels.', 'Nested savepoints cannot publish a committed cursor before the outer transaction commits.'], liveServiceContract: { service: 'postgres', version: '17.11', workflow: '.github/workflows/ci.yml' } },
  { category: 'malware', name: 'auto', status: 'partial', implementation: 'storage/framework/core/malware/src/drivers/resolve.ts', testEvidence: ['storage/framework/core/malware/tests/malware.test.ts'], topology: 'client-server', prerequisites: ['A zavd or clamd socket, or TCP 127.0.0.1:3310, for protection'], limitations: ['With no scanner answering it falls back to none and passes everything, warning once; production should name a driver.'] },
  { category: 'malware', name: 'clamd', status: 'partial', implementation: 'storage/framework/core/malware/src/drivers/clamd.ts', testEvidence: ['storage/framework/core/malware/tests/malware.test.ts', 'storage/framework/core/storage/tests/malware-stream.test.ts'], topology: 'client-server', prerequisites: ['clamd or zavd over a Unix socket or TCP'], limitations: ['CI runs the wire protocol against a fake clamd that decodes real INSTREAM framing; a live ClamAV or zavd round trip runs only when CLAMD_SOCKET or ZAVD_SOCKET is set.', "clamd's StreamMaxLength caps a scan independently of maxScanBytes."] },
  { category: 'malware', name: 'guardian', status: 'experimental', implementation: 'storage/framework/core/malware/src/drivers/resolve.ts', testEvidence: ['storage/framework/core/malware/tests/malware.test.ts'], topology: 'client-server', prerequisites: ['zavd listening on guardian.socket'], limitations: ['Scans through the zavd socket; the in-process engine (@zig-utils/anti-virus over bun:ffi) is not wired until that package ships.'] },
  { category: 'malware', name: 'eicar', status: 'supported', implementation: 'storage/framework/core/malware/src/drivers/simple.ts', testEvidence: ['storage/framework/core/malware/tests/malware.test.ts'], topology: 'in-process', prerequisites: [], limitations: ['Detects only the EICAR test file. For tests and local development, not protection.'] },
  { category: 'malware', name: 'none', status: 'supported', implementation: 'storage/framework/core/malware/src/drivers/simple.ts', testEvidence: ['storage/framework/core/malware/tests/malware.test.ts'], topology: 'in-process', prerequisites: [], limitations: ['Scanning is off: every input is clean.'] },
  { category: 'deploy', name: 'ts-cloud-hetzner', status: 'experimental', implementation: 'storage/framework/core/buddy/src/commands/deploy.ts', testEvidence: ['storage/framework/core/buddy/tests/deploy-ssh-target.test.ts'], topology: 'hetzner-vm-systemd-rpx', prerequisites: ['@stacksjs/ts-cloud', 'Hetzner credentials', 'SSH key'], limitations: ['Live provider evidence and rollback conformance are not yet retained in the protocol report.'] },
  { category: 'deploy', name: 'ts-cloud-ssh', status: 'experimental', implementation: 'storage/framework/core/buddy/src/commands/deploy-ssh-target.ts', testEvidence: ['storage/framework/core/buddy/tests/deploy-ssh-target.test.ts'], topology: 'ssh-box-systemd-rpx', prerequisites: ['@stacksjs/ts-cloud with the ssh driver', 'A 64-bit Debian or Ubuntu host reachable over SSH', 'Passwordless sudo when deploying as a non-root user'], limitations: ['DNS, TLS issuance, CDN and mail reconciliation are skipped for a host on a private address.', 'One app host per project; multi-host ssh fleets are not supported.', 'No live hardware evidence is retained in CI.'] },
  { category: 'deploy', name: 'aws-shield-advanced', status: 'experimental', implementation: 'storage/framework/core/cloud/src/drivers/aws-shield.ts', testEvidence: ['storage/framework/core/cloud/tests/aws-shield.test.ts'], topology: 'managed-service', prerequisites: ['Active AWS Shield Advanced organization/account subscription', 'AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY with shield:* permissions'], limitations: ['AWS Shield Standard is free and automatic on CloudFront, Route 53, ALB, and Elastic IPs without this driver.', 'No live AWS Shield Advanced subscription ($3,000/month) is exercised in CI; verified via signed JSON-RPC contract tests.'] },
  { category: 'deploy', name: 'forge', status: 'experimental', implementation: 'storage/framework/core/cloud/src/drivers/forge.ts', testEvidence: ['storage/framework/core/cloud/tests/forge.test.ts'], topology: 'managed-service', prerequisites: ['Laravel Forge account and FORGE_API_TOKEN'], limitations: ['Forge owns server provisioning and PHP-oriented deploy scripts; use toSshDeployTarget() with ts-cloud-ssh for declarative Stacks deploys.', 'No live Laravel Forge account is exercised in CI; verified via REST v1 contract tests.'] },
  { category: 'deploy', name: 'fastly', status: 'experimental', implementation: 'storage/framework/core/cloud/src/drivers/fastly.ts', testEvidence: ['storage/framework/core/cloud/tests/fastly.test.ts'], topology: 'managed-service', prerequisites: ['Fastly account, FASTLY_API_KEY, and FASTLY_SERVICE_ID (or declarative reconcileService)'], limitations: ['Fronts origins on any cloud or SSH provider independently of the compute provider.', 'No live Fastly account is exercised in CI; verified via REST and purge contract tests.'] },
] as const

export function capabilityDrivers(category: CapabilityCategory): readonly CapabilityDriver[] {
  return capabilityRegistry.filter(driver => driver.category === category)
}

export function findCapability(category: CapabilityCategory, name: string): CapabilityDriver | undefined {
  return capabilityRegistry.find(driver => driver.category === category && (driver.name === name || driver.aliases?.includes(name) === true))
}

export function assertCapabilityAvailable(category: CapabilityCategory, name: string): CapabilityDriver {
  const capability = findCapability(category, name)

  if (!capability) {
    const known = capabilityDrivers(category).map(driver => driver.name).join(', ')
    throw new Error(`[config] Unknown ${category} driver "${name}". Known drivers: ${known}`)
  }

  if (capability.status === 'unsupported')
    throw new Error(`[config] ${category} driver "${name}" is unsupported: ${capability.limitations.join(' ')}`)

  return capability
}

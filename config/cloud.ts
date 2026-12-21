import type { CloudConfig } from '@stacksjs/types'
import type { CloudConfig as TsCloudConfig } from '@stacksjs/ts-cloud'
import process from 'node:process'
import { env } from '@stacksjs/env'

/**
 * Stacks Cloud Configuration
 *
 * This file defines your cloud infrastructure configuration for Stacks.
 * Supports both server mode (Forge-style) and serverless mode (Vapor-style).
 *
 * Environment variables:
 * - CLOUD_ENV: Set the active environment (production, staging, development)
 * - NODE_ENV: Fallback for CLOUD_ENV
 *
 * @see https://github.com/stacksjs/ts-cloud
 */

// ts-cloud configuration for deployment
export const tsCloud: TsCloudConfig = {
  /**
   * Project configuration
   */
  project: {
    name: 'stacks',
    slug: 'stacks',
    region: 'us-east-1', // Default AWS region
  },

  /**
   * Where ts-cloud keeps its machine-local state: the dashboard credentials
   * and session key, the auth encryption key, the control-plane database, the
   * staged dashboard release, cached templates. Stacks keeps every
   * runtime-owned directory under storage/ rather than a `.ts-cloud` in the
   * project root - see `cloudStatePath()` in @stacksjs/path, which also
   * exports this as TS_CLOUD_STATE_DIR for processes that never read a config.
   *
   * This is also where the drivers already record the provisioned box
   * (`storage/cloud/state/<stack>.json`), so all cloud state now sits together.
   */
  stateDir: 'storage/cloud',

  // Deploy compute to Hetzner Cloud (apiToken falls back to HCLOUD_TOKEN env).
  //
  // Set `provider: 'ssh'` instead to deploy to a Linux box you already own that
  // is reachable over SSH, a Raspberry Pi 5 being the case this was built for.
  // Nothing is provisioned through a provider API: the host is adopted, checked
  // and bootstrapped in place, then deployed to exactly like the Hetzner box.
  //
  //   cloud: { provider: 'ssh' },
  //   ssh: {
  //     profile: 'raspberry-pi',        // smaller swap, capped journald, arm checks
  //     hosts: [{ host: 'pi-stacks.local', user: 'pi' }],
  //     publicIp: 'auto',               // discovered at deploy time; omit to stay LAN-only
  //     lan: { tls: 'local-ca' },       // HTTPS on the LAN from the box's own CA
  //   },
  //
  // On the LAN the deploy publishes no DNS and requests no certificate from
  // Let's Encrypt, because neither can work for an address the internet cannot
  // reach. Declare a public domain and give the box a routable address to turn
  // both back on. Host, user, port and key can also come from TS_CLOUD_SSH_HOST,
  // TS_CLOUD_SSH_USER, TS_CLOUD_SSH_PORT and TS_CLOUD_SSH_KEY.
  cloud: {
    provider: 'hetzner',
  },

  // Resolve on the host. The webhook stays in its existing protected env file.
  notifications: {
    discord: {
      webhookUrl: { envFile: '/etc/mail/mail.env', variable: 'DISCORD_WEBHOOK_URL' },
    },
  },

  /**
   * Deployment Mode
   *
   * - 'server': Traditional EC2-based deployment (Forge-style)
   * - 'serverless': Container + static site deployment (Vapor-style)
   */
  mode: 'server',

  /**
   * Environment configurations
   * Each environment can have its own settings
   *
   * Note: Deployment mode is automatically determined by your infrastructure configuration.
   * Simply define the resources you need below (functions, servers, storage, etc.) and
   * ts-cloud will deploy them accordingly. You can mix and match any resources.
   */
  environments: {
    production: {
      type: 'production',
      // Branch that deploys here (main = prod). `domainPrefix` is omitted, so
      // production sites keep their bare apex domains.
      deployBranch: 'main',
      region: 'us-east-1',
      variables: {
        NODE_ENV: 'production',
        LOG_LEVEL: 'info',
      },

      /**
       * Serverless Application (Vapor-style) — optional
       *
       * Deploy one codebase as three AWS Lambda functions sharing one artifact:
       * HTTP (API Gateway v2), a queue worker (SQS, one job per invocation), and
       * a CLI function (EventBridge scheduler + on-demand commands / migrations).
       *
       * Defining `app` opts this environment into the serverless deploy pipeline
       * (`buddy deploy --serverless`). Leave it commented to keep the default
       * server/container deployment. Every option is shown below.
       *
       * @see https://ts-cloud.stacksjs.com/features/serverless
       */
      // app: {
      //   // Runtime + application kind. Common Node versions use the AWS managed
      //   // runtime; Bun and newer Node (e.g. 24) run on a ts-cloud-built
      //   // provided.al2023 custom layer (built once via `buddy cloud` / the
      //   // `serverless:build-{node,bun,php}-layer` ts-cloud CLI commands).
      //   kind: 'node', // 'node' | 'bun' | 'php'
      //   runtimeVersion: '22', // node: 18/20/22 (managed) or 24+ (custom layer); bun: a release
      //   // runtime: 'provided.al2023', // override (usually derived from kind + runtimeVersion)
      //   entry: 'server.ts', // entry exporting { fetch, queue, cli } (node/bun)
      //
      //   // HTTP function.
      //   memory: 1024, // MB
      //   timeout: 28, // seconds (API Gateway v2 caps at 29)
      //   concurrency: undefined, // reserved concurrency, optional
      //   gatewayVersion: 2, // 2 = HTTP API (default), 1 = REST API
      //   warm: 2, // keep N containers warm via scheduled pings
      //
      //   // CLI function (scheduler + commands/migrations).
      //   cliMemory: 1024,
      //   cliTimeout: 900,
      //
      //   // Queue worker.
      //   queues: true, // true = single default queue; or ['emails', { invoices: 10 }]; false = disabled
      //   queueConcurrency: 1000,
      //   queueTimeout: 120,
      //   queueMemory: 1024,
      //   queueTries: 3, // max receives before DLQ
      //
      //   // Scheduler: 'on' | 'off' | 'sub-minute'.
      //   scheduler: 'on',
      //
      //   // Build hooks (local, before packaging) + deploy hooks (remote, via CLI fn).
      //   build: ['bun install', 'bun run build'],
      //   deploy: ['migrate'],
      //
      //   // Persistent mode (Laravel Octane / long-lived server). Lower latency.
      //   octane: false,
      //
      //   // Packaging: 'zip' (default) or 'image' (ECR container, for >250MB apps).
      //   packaging: 'zip',
      //
      //   // Static assets → S3 + CloudFront, exposed as ASSET_URL.
      //   assets: 'public',
      //
      //   // Custom domain + ACM certificate.
      //   domain: 'app.stacksjs.com',
      //   // certificateArn: 'arn:aws:acm:us-east-1:...:certificate/...',
      //
      //   // Managed data (require vpc.subnets — private subnets):
      //   // vpc: { subnets: ['subnet-aaa', 'subnet-bbb'], securityGroups: [] },
      //   // database: { connection: 'aurora-serverless' },
      //   // rdsProxy: true,
      //   cache: { driver: 'dynamodb' }, // 'dynamodb' (zero-NAT default) | 'elasticache'
      //   // storage: { bucket: 'stacks-production-app' },
      //
      //   // Managed WAF in front of the HTTP API.
      //   // firewall: { enabled: true, rateLimit: 2000, rules: ['common', 'sqlInjection'] },
      //
      //   // Env vars + secrets (secrets resolved from Secrets Manager / SSM at deploy).
      //   env: { APP_ENV: 'production' },
      //   // secrets: ['APP_KEY', 'DB_PASSWORD'],
      //
      //   // Ephemeral /tmp size in MB (512–10240).
      //   tmpStorage: 512,
      //
      //   // PHP-only (kind: 'php'):
      //   // phpVersion: '8.3',
      //   // architecture: 'x86_64', // or 'arm64'
      //   // layers: ['arn:aws:lambda:us-east-1:...:layer:tscloud-php-83-x86_64:1'],
      // },
    },
    staging: {
      type: 'staging',
      // Push to `stage` → deploy here. Sites are served at `staging.<domain>`
      // (own Hetzner box `stacks-staging-app`, provisioned on first deploy).
      deployBranch: 'stage',
      domainPrefix: 'staging',
      region: 'us-east-1',
      variables: {
        NODE_ENV: 'staging',
        LOG_LEVEL: 'debug',
      },
    },
    development: {
      type: 'development',
      // Push to `dev` → deploy here, served at `dev.<domain>`. Set
      // `server: 'staging'` to share the staging box instead of a separate one.
      deployBranch: 'dev',
      domainPrefix: 'dev',
      region: 'us-east-1',
      variables: {
        NODE_ENV: 'development',
        LOG_LEVEL: 'debug',
      },
    },
  },

  /**
   * Infrastructure configuration
   * Define your cloud resources here
   */
  infrastructure: {
    /**
     * Compute Configuration
     *
     * For mode: 'server'
     * Defines the EC2 instances running your Stacks/Bun application.
     * When instances > 1, load balancer is automatically enabled.
     *
     * For mode: 'serverless'
     * These settings are not used. See 'containers' configuration instead.
     *
     * @example Single instance (development/staging)
     * compute: { instances: 1, size: 'micro' }
     *
     * @example Multiple instances with auto-scaling (production)
     * compute: {
     *   instances: 3,
     *   size: 'small',
     *   autoScaling: { min: 2, max: 10, scaleUpThreshold: 70 },
     * }
     *
     * @example Mixed instance fleet for cost optimization
     * compute: {
     *   instances: 3,
     *   fleet: [
     *     { size: 'small', weight: 1 },
     *     { size: 'medium', weight: 2 },
     *     { size: 'small', weight: 1, spot: true },
     *   ],
     *   spotConfig: {
     *     baseCapacity: 1,           // Always keep 1 on-demand
     *     onDemandPercentage: 50,    // 50% on-demand, 50% spot
     *     strategy: 'capacity-optimized',
     *   },
     * }
     */
    compute: {
      instances: 1,
      // This is the owner of a busy shared host with many Bun services,
      // dashboards, mail, PostgreSQL, and the rpx gateway. Request CX53 while
      // keeping the current server online when the region has no capacity.
      size: 'xlarge',
      resize: { whenUnavailable: 'keep-current', upgradeDisk: true },
      volumes: {
        deployments: {
          // Leave room to stage releases alongside the retained release history.
          size: 320,
          mountPath: '/var/lib/stacks-deployments',
          deleteProtection: true,
        },
      },
      deploymentStorage: {
        volume: 'deployments',
        migrateExisting: true,
        includeBackups: true,
        locks: ['/run/lock/mail-host-maintenance.lock', '/run/lock/host-backup.lock'],
        dependentUnits: [
          'host-app-backup.service',
          'host-app-backup-retry.service',
          'host-backup-check.service',
          'mail-host-maintenance.service',
        ],
      },
      // Mutable repository packs and artifacts must share the capacity policy
      // with releases. Keep application and backup paths stable across reboot.
      persistentStorage: {
        volume: 'deployments',
        migrateExisting: true,
        locks: ['/run/lock/mail-host-maintenance.lock', '/run/lock/host-backup.lock'],
        deploymentLocks: ['/var/www/reviewos-api/.ts-cloud/deploy.lock', '/var/www/reviewos-reviewos/.ts-cloud/deploy.lock'],
        paths: [
          { path: '/var/www/reviewos-shared/blobs', units: ['reviewos-*.service', 'reviewos-*.timer'], healthChecks: ['https://reviewos.org'] },
          { path: '/var/www/reviewos-reviewos/shared/storage', units: ['reviewos-*.service', 'reviewos-*.timer'], healthChecks: ['https://reviewos.org'] },
        ],
      },
      disk: {
        size: 320,
        type: 'ssd', // Provider-agnostic: 'standard', 'ssd', 'premium'
        encrypted: true,
      },
      // This shared box also hosts mail.stacksjs.com. Hetzner firewalls are
      // reconciled to this declaration on every deploy, so omitting these
      // ports silently removes public mail access even while mail.service is
      // healthy. Keep the mail and DAV listeners explicit and source-owned.
      firewall: {
        enabled: true,
        allowedPorts: [25, 143, 465, 587, 993, 8008, 8443],
      },
      // Deploy-time Bun installs can briefly exceed physical headroom on this
      // shared host. Keep additional headroom while CX53 capacity is unavailable.
      // The minimum includes existing swap and grows without taking it offline.
      swapGb: 12,
      managedServices: {
        vitess: {
          mode: 'cluster',
          cell: 'zone1',
          keyspaces: [{ name: 'predicthq', sharded: false }],
          vtgatePort: 15306,
          username: 'predicthq',
          // This box's own secret, set in its deploy environment. It is read
          // here rather than declared in @stacksjs/env, so an application's
          // `env` does not offer a variable only stacksjs.com has.
          password: process.env.PREDICTHQ_DB_PASSWORD || '',
          bindAddress: '127.0.0.1',
        },
      },
      autoUpdates: true,
      // Interrupted ClamAV database downloads left over 1 GiB in /tmp on the
      // shared host. Retain recent downloads so freshclam can finish; remove
      // only abandoned temp files, never the installed signature database.
      hostCleanup: {
        schedule: 'hourly',
        paths: [
          { path: '/tmp', pattern: 'clamav-*.tmp', maxAgeDays: 2, type: 'file' },
        ],
      },
      monitoring: {
        enabled: true,
        filesystems: [
          '/',
          { path: '/var/lib/stacks-deployments', requiredMount: true },
          { path: '/var/lib/mail-storage', requiredMount: true },
        ],
        alerts: {
          cpuLoadPerCore: 1.5,
          memPercent: 85,
          diskPercent: 80,
        },
      },
      webServer: 'rpx',
      proxy: {
        engine: 'rpx',
        http2: true,
        onDemandTls: true,
        onDemandTlsEmail: 'hello@stacksjs.com',
        // rpx normally stays below 100M. Contain abnormal growth in its own
        // cgroup so it cannot compete with the mail server for the last RAM.
        memoryHigh: '512M',
        memoryMax: '768M',
      },
      // Uncomment for auto-scaling:
      // autoScaling: {
      //   min: 1,
      //   max: 5,
      //   scaleUpThreshold: 70,
      //   scaleDownThreshold: 30,
      // },
      // Uncomment for mixed instance fleet:
      // fleet: [
      //   { size: 'micro', weight: 1 },
      //   { size: 'small', weight: 2 },
      //   { size: 'micro', weight: 1, spot: true },
      // ],
      // spotConfig: {
      //   baseCapacity: 1,
      //   onDemandPercentage: 50,
      //   strategy: 'capacity-optimized',
      // },
    },

    /**
     * Jump Box / Bastion Host
     *
     * Provides SSH access to your private cloud resources.
     * Set to `true` for a default t3.micro jump box, or configure options.
     * It is part of the stack: `buddy deploy` creates it, and removing this
     * and deploying again deletes it. `buddy cloud:add --jump-box` reports
     * whether the deployed stack has one.
     *
     * Connect via: buddy cloud --ssh (an SSM session to the stack's
     * JumpBoxInstanceId output)
     */
    // jumpBox: true,
    // jumpBox: {
    //   enabled: true,
    //   size: 'micro',
    //   keyName: 'stacks-production',
    //   allowedCidrs: ['0.0.0.0/0'],
    //   databaseTools: true,
    //   mountEfs: true,
    // },

    /**
     * Container Configuration (for serverless mode only)
     *
     * Defines ECS Fargate containers running your Bun API.
     * Only used when mode: 'serverless'.
     *
     * @example Basic API container
     * containers: {
     *   api: {
     *     cpu: 256,    // 0.25 vCPU
     *     memory: 512, // 512 MB
     *     port: 3000,
     *     healthCheck: '/health',
     *   }
     * }
     *
     * @example Production API with auto-scaling
     * containers: {
     *   api: {
     *     cpu: 512,
     *     memory: 1024,
     *     port: 3000,
     *     desiredCount: 2,
     *     autoScaling: {
     *       min: 2,
     *       max: 10,
     *       targetCpuUtilization: 70,
     *     },
     *   }
     * }
     */
    containers: {
      api: {
        cpu: 512, // 256, 512, 1024, 2048, 4096
        memory: 1024, // Must be compatible with CPU (512 MB - 16 GB)
        port: 3000,
        healthCheck: '/health',
        desiredCount: 2,
        autoScaling: {
          min: 1,
          max: 10,
          targetCpuUtilization: 70,
          targetMemoryUtilization: 80,
        },
      },
    },

    /**
     * Load Balancer Configuration
     *
     * Controls whether to use an Application Load Balancer (ALB) for traffic distribution.
     * Automatically enabled when compute.instances > 1.
     *
     * Benefits of ALB:
     * - SSL termination with ACM certificates (free)
     * - Health checks and automatic failover
     * - HTTP to HTTPS redirect
     * - Multiple target support
     *
     * When to disable:
     * - Cost optimization (ALB costs ~$16/month minimum)
     * - Simple single-instance deployments
     * - Using Let's Encrypt for SSL instead of ACM
     */
    loadBalancer: {
      enabled: true,
      type: 'application',
      healthCheck: {
        path: '/health',
        interval: 30,
        healthyThreshold: 2,
        unhealthyThreshold: 5,
      },
    },

    /**
     * SSL/TLS Configuration
     *
     * Supports two providers:
     * - 'acm': AWS Certificate Manager (free, requires ALB or CloudFront)
     * - 'letsencrypt': Free certificates (works without ALB, runs on EC2)
     *
     * When loadBalancer.enabled = true:
     *   - Uses ACM by default (recommended)
     *   - Certificates are automatically requested and validated via DNS
     *   - HTTP to HTTPS redirect handled by ALB
     *
     * When loadBalancer.enabled = false:
     *   - Uses Let's Encrypt by default
     *   - Certificates are obtained and renewed automatically on EC2
     *   - Requires port 80 for HTTP-01 challenge or DNS for DNS-01
     */
    ssl: {
      enabled: true,
      provider: 'acm', // 'acm' | 'letsencrypt'
      domains: env.SSL_DOMAINS?.split(',') || ['stacksjs.com', 'www.stacksjs.com'],
      redirectHttp: true,
      // Let's Encrypt configuration (used when provider: 'letsencrypt' or loadBalancer.enabled: false)
      letsEncrypt: {
        email: env.LETSENCRYPT_EMAIL || 'admin@stacksjs.com',
        staging: false, // Set to true for testing
        autoRenew: true,
      },
    },

    /**
     * DNS Configuration
     */
    dns: {
      domain: env.APP_DOMAIN || 'stacksjs.com',
      hostedZoneId: env.AWS_HOSTED_ZONE_ID || 'Z01455702Q7952O6RCY37', // Route53 hosted zone ID
    },

    /**
     * Storage Configuration
     * S3 buckets for frontend, assets, uploads, etc.
     *
     * Mirrors the old CDK StorageStack defaults:
     * - public: website-hosting bucket for frontend (index.html)
     * - private: locked-down bucket for uploads, secrets, etc.
     * - docs: website-hosting bucket for documentation (conditional)
     * - logs: access-log bucket (retained on delete for audit)
     *
     * NOTE: The `public`, `docs`, and `blog` website-hosting buckets below are
     * being SUPERSEDED by the server-static `sites` entries (see `sites` at the
     * bottom of this file), which build each static site locally and ship it to
     * `/var/www/<site>` on the Hetzner box (served by the reverse proxy's
     * `file_server`). They are intentionally LEFT IN PLACE as the rollback path
     * and to keep their existing CloudFront distributions alive during the
     * migration. Once the Hetzner server-static sites are verified in
     * production, these three website-hosting buckets (and their CloudFront)
     * can be decommissioned.
     */
    storage: {
      'public': {
        public: true,
        encryption: true,
        versioning: true,
        website: {
          indexDocument: 'index.html',
          errorDocument: 'index.html',
        },
        /**
         * CloudFront origin failover (off unless set, stacksjs/stacks#1159).
         *
         * Keeps a replica of this bucket in a second region and puts both behind
         * one CloudFront origin group: a GET/HEAD/OPTIONS that the primary
         * answers with one of `statusCodes`, or cannot answer at all, is retried
         * against the replica. The deploy creates the replica (it lives outside
         * the stack, so `buddy cloud:remove` leaves it behind), replicates every
         * write into it, and copies across anything older. Needs CloudFront in
         * front of the bucket: a website bucket plus `dns.domain` and SSL.
         *
         * @see https://stacksjs.com/docs/guide/cloud/origin-failover
         */
        // failover: {
        //   region: 'us-west-2', // must differ from project.region
        //   // bucket: 'stacks-production-public-dr', // default: `<bucket>-<region>`
        //   // statusCodes: [403, 404, 500, 502, 503, 504], // the default; 400, 416 and 429 are allowed too
        //   // Fail over sooner: CloudFront otherwise spends up to 3 x 10s on an unreachable primary.
        //   // connectionAttempts: 1, // 1-3
        //   // connectionTimeout: 3, // seconds, 1-10
        //   // replicate: true, // false: keep the replica in sync yourself
        // },
      },
      'private': {
        encryption: true,
        versioning: true,
      },
      'docs': {
        public: true,
        encryption: true,
        versioning: true,
        path: '/docs',
        pathRewriteStyle: 'flat',
        website: {
          indexDocument: 'index.html',
          errorDocument: '404.html',
        },
      },
      'blog': {
        public: true,
        encryption: true,
        versioning: true,
        path: '/blog',
        website: {
          indexDocument: 'index.html',
          errorDocument: '404.html',
        },
      },
      // Kept when the stack is deleted, with its policy: an audit asks for logs
      // after the system that wrote them is gone. It stays on SSE-S3, because
      // AWS delivers S3 and load balancer access logs to SSE-S3 buckets only,
      // and `encryption: 'kms'` here would stop them arriving.
      'logs': {
        encryption: true,
        versioning: false,
        retain: true,
      },
      'backups': {
        encryption: true,
        versioning: true,
      },
      'email': {
        public: false,
        encryption: true,
        versioning: false,
      },
    },

    /**
     * Functions Configuration (optional)
     * Lambda functions for specific serverless workloads
     *
     * Note: Stacks uses Bun-based routing (./routes) for APIs, not Lambda functions.
     * Only add functions here for specific use cases like:
     * - Background job processing
     * - Event-driven tasks
     * - Image processing
     * - Scheduled tasks
     */
    functions: {
      // Example background worker (optional)
      // 'background-worker': {
      //   handler: 'worker.handler',
      //   runtime: 'nodejs20.x',
      //   timeout: 300,
      //   memorySize: 1024,
      // },
    },

    /**
     * Queue Configuration (SQS)
     * Background job processing, event-driven tasks, and scheduled work.
     *
     * Jobs defined in app/Jobs/*.ts are auto-discovered at deploy time
     * and scheduled via EventBridge rules targeting these queues.
     */
    queues: {
      jobs: {
        visibilityTimeout: 120,
        deadLetterQueue: true,
        maxReceiveCount: 3,
      },
      // Uncomment for ordered processing:
      // orders: {
      //   fifo: true,
      //   contentBasedDeduplication: true,
      // },
    },

    /**
     * Database Configuration (optional)
     */
    databases: {
      // Uncomment to add a database. Its master password is generated in AWS
      // Secrets Manager and never written here: the stack output
      // mainDatabaseSecretArn names the secret.
      // 'main': {
      //   engine: 'postgres',
      //   instanceClass: 'db.t3.micro',
      //   storage: 20,
      //   backupRetentionDays: 7, // 7 to 35
      //   // multiAZ: true, // a standby in a second zone, on by default under the hipaa profile
      // },
    },

    /**
     * CDN Configuration
     * CloudFront distribution for global content delivery
     */
    cdn: {
      // Uncomment to enable CloudFront CDN
      // 'frontend': {
      //   origin: 'stacks-production-frontend.s3.us-east-1.amazonaws.com',
      //   customDomain: 'cdn.stacks-js.org',
      //
      //   // Origin failover (off unless set): a second origin CloudFront retries
      //   // GET/HEAD/OPTIONS against when `origin` answers one of the status codes.
      //   // A string is the domain; the object form also tunes the secondary.
      //   // failoverOrigin: 'stacks-production-frontend-dr.s3.us-west-2.amazonaws.com',
      //   // failoverStatusCodes: [500, 502, 503, 504], // default; add 403/404 for missing objects
      //   // connectionAttempts: 1, // primary origin, 1-3 (default 3)
      //   // connectionTimeout: 3, // primary origin, seconds 1-10 (default 10)
      // },
    },

    /**
     * Redirects Configuration
     * Domain-level and path-level URL redirects.
     *
     * Domain redirects create S3 redirect buckets.
     * Path redirects create CloudFront Functions.
     */
    // redirects: {
    //   // Redirect these domains to your primary domain
    //   // domains: ['www.stacksjs.com', 'stacks.dev'],
    //   // target: 'stacksjs.com',
    //
    //   // Path-level redirects (source -> target)
    //   // paths: {
    //   //   '/old-page': '/new-page',
    //   //   '/blog/old-post': '/blog/new-post',
    //   // },
    // },

    /**
     * Cache Configuration (ElastiCache)
     * Redis or Memcached for in-memory caching
     */
    // Cache temporarily disabled for initial deployment - enable after stack is stable
    // cache: {
    //   type: 'redis',
    //   nodeType: 'cache.t3.micro',
    //   redis: {
    //     engineVersion: '7.1',
    //     numCacheNodes: 2,
    //     automaticFailoverEnabled: true,
    //     snapshotRetentionLimit: 7,
    //   },
    // },

    /**
     * Email Configuration (SES)
     * Amazon SES for transactional email sending
     *
     * Domain is auto-detected from dns.domain if not specified.
     * DNS records (SPF, DKIM, DMARC) are auto-created when hostedZoneId is available.
     *
     * Note: 'email' is not a valid property on InfrastructureConfig.
     * Uncomment and move to a supported config section when the type supports it.
     */
    // email: {
    //   domain: 'stacksjs.com',
    //   configurationSet: true,
    //   enableDkim: true,
    //   server: {
    //     enabled: true,
    //   },
    // },

    /**
     * Search Configuration (OpenSearch)
     * Full-text search engine powered by OpenSearch
     */
    // search: {
    //   instanceType: 't3.small.search',
    //   instanceCount: 1,
    //   volumeSize: 10,
    //   volumeType: 'gp3',
    //   encryption: {
    //     atRest: true,
    //     nodeToNode: true,
    //   },
    //   autoTune: true,
    // },

    /**
     * File System Configuration (EFS)
     * Elastic File System for shared storage across instances
     */
    // fileSystem: {
    //   shared: {
    //     encrypted: true,
    //     performanceMode: 'generalPurpose',
    //     throughputMode: 'bursting',
    //   },
    // },

    /**
     * AI Configuration (Bedrock)
     * Amazon Bedrock for AI/ML model access
     */
    // ai: {
    //   models: ['anthropic.claude-3-5-sonnet-20241022-v2:0'],
    //   allowStreaming: true,
    //   service: 'ecs', // 'ecs' | 'ec2' | 'lambda'
    // },

    /**
     * Tunnel Configuration
     *
     * Deploy a custom tunnel server for `buddy share`.
     * Only needed if you want your own tunnel domain — localtunnel.dev
     * is the shared Stacks default and requires no deployment.
     *
     * Set enabled: true and provide a custom domain to deploy a
     * dedicated tunnel server via `buddy deploy:tunnel`.
     */
    // tunnel: {
    //   enabled: false,
    //   // domain: 'tunnel.mycompany.com',  // must NOT be localtunnel.dev
    //   // region: 'us-east-1',
    //   // ssl: { enabled: true },
    // },

    /**
     * Monitoring Configuration (optional)
     */
    monitoring: {
      // Uncomment to add alarms
      // alarms: {
      //   'high-cpu': {
      //     metricName: 'CPUUtilization',
      //     namespace: 'AWS/EC2',
      //     threshold: 80,
      //     comparisonOperator: 'GreaterThanThreshold',
      //   },
      // },
    },
  },

  /**
   * Sites Configuration (optional)
   * For multi-site deployments
   *
   * Site kinds (resolved by ts-cloud's `resolveSiteKind`):
   *  - `server` + `start`  → server-app  (systemd service behind the reverse proxy)
   *  - `server` + no `start` (has `root`) → server-static (built locally, shipped
   *    to `/var/www/<siteName>`, served by the reverse proxy's `file_server`)
   *  - `bucket`            → upload built `root` to object storage + CDN
   *
   * The static sites below (`docs` and external marketing sites) are the Hetzner
   * server-static replacement for the AWS website-hosting buckets in
   * `infrastructure.storage` (see the supersede note there). `buddy deploy`'s
   * Hetzner path (`deployAllComputeSites`) builds each site's `root`, tars it,
   * and ships it to `/var/www/<siteName>` on the box. No new Hetzner buckets are
   * created. Each site's key maps 1:1 to `/var/www/<key>`:
   *   - `docs`   → /var/www/docs   → served at /docs   on stacksjs.com
   *
   * The blog is not one of them: it is part of the `main` app (see below).
   *
   * The Stacks root is served by the `main` server app; do not add a second
   * static `/` site for stacksjs.com or it will compete with the app route.
   */
  sites: {
    main: {
      // Ship the repo (source only; node_modules/.git excluded by the packager)
      // and install on the server via preStart, matching the Forge-style deploy.
      // server-app: has `start` + `port` (systemd service on :3000).
      root: '.',
      path: '/',
      domain: env.APP_DOMAIN || 'stacksjs.com',
      // The deploy builds a dedicated, minified production entry. This keeps
      // Buddy's general-purpose command dispatcher out of the long-running
      // web process while preserving source-based workspace resolution only
      // during the build step.
      start: 'bun storage/framework/runtime/production/serve.js',
      port: 3000,
      // preStart runs (in order) after the repo is shipped + the resolved
      // production env is in place, before the systemd service starts.
      //   1. install deps
      //   2. migrate the database (stacksjs/stacks#1950) — without this a fresh
      //      box served the API against a schema-less / stale-dev SQLite file.
      //
      // Migrate runs ONLY on `main`, the single DB owner. Migration remains a
      // short-lived CLI task. No `--force`: additive migrations
      // apply on every deploy (a no-op when none pend). A *destructive*
      // change is refused in this
      // non-interactive context — migrate logs the refusal and skips it
      // (leaving prod data intact) rather than dropping columns/tables
      // unattended; apply those deliberately with `--force`.
      //
      // `main` and `api` DO share one database — but nothing in this file makes
      // that true, and nothing here can break it. ts-cloud installs each site
      // under its own base (`/var/www/<slug>-<site>`), so both sites opening
      // `database/stacks.sqlite` used to mean two separate files with only this
      // one ever migrated. The deploy now symlinks that path, for every
      // server-app site, at one project-level file outside both release trees
      // (`/var/www/<slug>-shared/…`, see applyPersistentStatePaths), and only
      // the migrating site may create or seed it.
      preStart: [
        /*
         * Install, and if the box's bun cannot read the lockfile, upgrade it
         * and try once more.
         *
         * `bun.lock` is lockfileVersion 2, written by bun 1.4.x. The box was
         * provisioned with 1.3.14 and fails on
         *
         *     error: Unknown lockfile version
         *     UnknownLockfileVersion: failed to parse lockfile: 'bun.lock'
         *
         * ts-cloud's bootstrap installs bun behind `command -v bun`, so a box
         * that already has one never gets a newer one - `server:setup` will not
         * fix this either. The real fix is that guard checking a version rather
         * than presence, which lives in ts-cloud (stacksjs/ts-cloud#167 area).
         *
         * Written as install-then-remediate rather than a version check on
         * purpose: `bun --version | grep "^1\\.4\\."` hardcodes a line that
         * stops being right the day 1.5 ships, and would then upgrade on every
         * deploy forever. This tests the thing that actually matters - whether
         * this bun can install this lockfile - and does nothing when it can.
         */
        'bun install || (bun upgrade && bun install)',
        'mkdir -p storage/framework/runtime/production',
        'bun build --production --splitting --conditions=development --target=bun --external=localtunnels --external=localtunnels/cloud --external=@stacksjs/bun-queue --external=meilisearch storage/framework/core/buddy/src/serve-entry.ts --outdir storage/framework/runtime/production --entry-naming serve.js --chunk-naming chunks/[name]-[hash].js',
        // `migrate` catches a database and snapshot that predate a framework
        // model rename (Driver -> Courier, stacksjs/stacks#2382) up to the new
        // names before it applies, so this no longer needs a script of its own.
        // Run here it is non-interactive, so it applies the committed
        // migrations and generates none (stacksjs/stacks#2948).
        'bun --conditions development storage/framework/core/buddy/src/cli.ts migrate',
      ],
      // PORT_API is how this site's same-origin `/api` proxy finds the API,
      // which binds loopback-only on 3008 below. Without it the proxy has no
      // upstream and `/api/**` answers 502 while this front page returns 200 -
      // so the health check passes and the deploy reports success. That is the
      // exact failure `apiDeploymentProblem` refuses to ship.
      env: { APP_ENV: 'production', NODE_ENV: 'production', PORT_API: '3008' },
    },

    // API (bun-router) behind `buddy serve`'s same-origin /api proxy.
    // server-app: has `start` + `port` → systemd service on :3008.
    // Intentionally NO `domain`/`path`: ts-cloud's rpx gateway skips
    // domain-less sites, so the service stays loopback-only and is
    // reached exclusively via the :3000 proxy (stacksjs/stacks#1950).
    // Loopback isolation is enforced at the firewall too: the Hetzner
    // deploy strips this port from the provision config
    // (scrubLoopbackSitePortsForFirewall in buddy's deploy command), so
    // ts-cloud never opens :3008 to 0.0.0.0/0 — without that, the
    // HOST=127.0.0.1 bind below would be the only thing keeping the full
    // API off the public internet.
    api: {
      root: '.',
      start: 'bun storage/framework/runtime/production/api.js',
      port: 3008,
      preStart: [
        'bun install',
        'mkdir -p storage/framework/runtime/production',
        // Cors middleware is loaded from the app override tree at runtime and
        // imports the router by package name. Keep that package external so
        // the API and middleware share one router instance instead of retaining
        // a second copy inside a split chunk. Without splitting, Bun emits one
        // small entry and avoids duplicate output paths from prebuilt packages.
        'bun build --production --conditions=development --target=bun --external=localtunnels --external=localtunnels/cloud --external=@stacksjs/router --external=@stacksjs/bun-queue --external=meilisearch storage/framework/core/actions/src/serve/api.ts --outdir storage/framework/runtime/production --entry-naming api.js',
      ],
      env: { HOST: '127.0.0.1', APP_ENV: 'production', NODE_ENV: 'production' },
    },

    // ---- server-static sites (migrated off AWS S3 + CloudFront) ----
    // NO `start`/`port` ⇒ resolveSiteKind() === 'server-static'. The built
    // `root` dir is shipped to /var/www/<key> and served by the reverse proxy's
    // `file_server`. `build` runs locally before packaging to produce `root`.

    // Documentation (BunPress). ~82 MB.
    // BunPress writes the rendered site into the `.bunpress` subdir of --outdir,
    // so the SERVED root is `dist/docs/.bunpress`.
    docs: {
      deploy: 'server',
      root: 'dist/docs/.bunpress',
      path: '/docs',
      domain: env.APP_DOMAIN || 'stacksjs.com',
      build: 'bunx @stacksjs/bunpress build --dir ./docs --outdir ./dist/docs',
      // Extensionless docs URLs resolve to <path>/index.html (BunPress default).
      pathRewriteStyle: 'directory',
    },

    // No `blog` site. /blog is rendered by the `main` app from
    // resources/views/blog.stx and blog/[slug].stx, on the marketing site's own
    // nav and theme, so it falls through to the `/` route above. It used to be
    // a BunPress static build shipped to /var/www/blog; a static site here
    // would claim /blog at the gateway again and serve that stale copy.

    // Redirect-only sites (gateway answers with a 301; nothing is shipped).
    // The alternate adblock domain → canonical, and www → apex for stacksjs.com.
    // MTA-STS policy host. Its own site because RFC 8461 requires the policy at
    // `https://mta-sts.<domain>/.well-known/mta-sts.txt`, served with a
    // certificate valid for that name, and forbids redirects — so it cannot be
    // answered by the main site or pointed anywhere more convenient. Joining
    // the gateway as a site is what gets it into `certsDirServerNames`.
    //
    // The zone has advertised `_mta-sts.stacksjs.com` with nothing serving the
    // policy behind it, which is worse than not advertising at all: senders
    // fetched a 404 and fell back to opportunistic TLS, silently.
    mtaSts: {
      root: '.',
      domain: 'mta-sts.stacksjs.com',
      start: 'bun storage/framework/scripts/mta-sts-server.ts',
      port: 8461,
      // Bun also loads this project's normal preloads. Install their declared
      // dependencies in this release, just as the main and API sites do.
      preStart: ['bun install --frozen-lockfile'],
      // PORT_API is here to satisfy the deploy's API-reachability preflight,
      // which treats every non-API server app as a page server that must be
      // able to proxy `/api/**`. This one cannot and never will: it answers
      // exactly `/.well-known/mta-sts.txt` and 404s everything else.
      //
      // Set to the real API port rather than a placeholder so the value is at
      // least true if anything ever does read it. The preflight is right to be
      // strict — a page server missing this is a silent 502 — so it is fed
      // rather than loosened; the classifier not having a way to express
      // "serves neither pages nor the API" is the actual gap.
      env: { PORT_API: '3008' },
    },

    wwwStacksjs: { domain: 'www.stacksjs.com', redirect: 'https://stacksjs.com' },

    // `www.dashboard` answered nothing: the record resolved here, no site
    // claimed the name, so the gateway fell back to another tenant's
    // certificate and returned 404 — a TLS warning followed by a dead end for
    // anyone who typed the www. A redirect costs nothing and is what the name
    // was always meant to do.
    wwwDashboardStacksjs: { domain: 'www.dashboard.stacksjs.com', redirect: 'https://dashboard.stacksjs.com' },

    // Vanity invite link. Every README/doc links the community as
    // stacksjs.com/discord so the invite code lives in exactly one place (here)
    // and can be rotated without touching thousands of markdown files.
    //
    // This is a path-scoped redirect route on the apex domain: the gateway
    // resolves longest-prefix-first, so `/discord` wins over the `main` app's
    // `/` route without competing with it. `preservePath: false` is required —
    // the default appends the request path, which would send visitors to
    // discord.gg/<invite>
    discord: {
      domain: env.APP_DOMAIN || 'stacksjs.com',
      path: '/discord',
      redirect: { to: 'https://discord.gg/gD8KTSzhBd', preservePath: false },
    },
  },
}

// Stacks cloud configuration (for existing Stacks cloud features)
const config: CloudConfig = {
  /**
   * Projects whose env namespace must never appear in this one are the tenants
   * sharing this box. They deploy from their own repositories with
   * `cloud.attachTo: process.env.CLOUD_ATTACH_TO || undefined` and their own env files.
   *
   * Their names and box-specific host overrides are operator knowledge, so
   * public repos read them from private sources (`STACKS_CLOUD_TENANTS`,
   * `STACKS_CLOUD_HOST_OVERLAY`, `$STACKS_PRIVATE_DIR/{tenants,host-overlay}.json`,
   * `~/.config/stacks/{tenants,host-overlay}.json`, or gitignored
   * `storage/cloud/{tenants,host-overlay}.json`). A `tenants: [...]` array here
   * is still honoured for a private fork.
   */
}

export default config

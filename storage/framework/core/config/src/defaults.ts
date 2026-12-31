import type { StacksOptions } from '@stacksjs/types/stacks'
import { appPath, projectPath } from '@stacksjs/path/project'
import { hqServiceConnectionDefaults } from '@stacksjs/hq/registry'
import { plainEnv } from './plain-env'

const hqServices = hqServiceConnectionDefaults(name => plainEnv(name) || undefined)

/**
 * Framework-wide default scalars. Defining these as named constants
 * (rather than re-spelling the literal in each config section) keeps
 * "where do I change the default region?" answerable from a single
 * line — the previous shape had `'us-east-1'` typed in 4+ places that
 * could drift when a multi-region future lands.
 */
export const FRAMEWORK_DEFAULTS = {
  /** Default AWS region for SES, S3, DynamoDB, CloudFront origin shield. */
  awsRegion: 'us-east-1',
  /** Default scheduler / job timezone. UTC keeps cron predictable across hosts. */
  timezone: 'UTC',
  /** No-reply address for transactional email (override via config.email.from). */
  noReplyEmail: 'no-reply@stacksjs.com',
  /** Default project domain shape for new scaffolds. */
  fallbackDomain: 'stacks.localhost',
} as const

export interface DerivedProjectDefaults {
  name: string
  slug: string
  url: string
  env: string
  debug: boolean
  emailFromName: string
  emailFromAddress: string
}

function extractPublicHostname(rawUrl: string | undefined): string | null {
  const trimmed = rawUrl?.trim()
  if (!trimmed) return null

  try {
    const parsed = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`)
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '')
    if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || /^\d+(?:\.\d+){3}$/.test(host))
      return null

    return host.includes('.') ? host : null
  }
  catch {
    return null
  }
}

/**
 * Derive sane app and email defaults from `package.json` and environment
 * variables so a fresh project gets its real display name, domain, safe
 * production debug flag, and `no-reply@<domain>` sender without boilerplate.
 *
 * Explicit `.env` values and `config/*.ts` files always win over derived values.
 */
export function deriveProjectDefaults(options: {
  packageName?: string
  env?: (key: string) => string | undefined
} = {}): DerivedProjectDefaults {
  const readEnv = options.env ?? (key => plainEnv(key) || undefined)
  const rawPkg = (options.packageName ?? '').trim()
  const slug = rawPkg
    ? rawPkg.replace(/^@[^/]+\//, '').toLowerCase()
    : 'stacks'
  const pkgDisplayName = rawPkg
    ? slug.replace(/[-_]+/g, ' ').replace(/(^|\s)\w/g, c => c.toUpperCase())
    : 'Stacks'
  const envName = readEnv('APP_NAME')?.trim()
  const name = envName || pkgDisplayName
  const appEnv = readEnv('APP_ENV')?.trim() || 'local'
  const url = readEnv('APP_URL')?.trim() || `${slug}.localhost`
  const rawDebug = readEnv('DEBUG')?.trim()
  // Never leave debug enabled in production even if DEBUG=true leaks into env.
  const debug = appEnv === 'production'
    ? false
    : rawDebug !== undefined
      ? rawDebug.toLowerCase() === 'true'
      : true
  const emailFromName = readEnv('MAIL_FROM_NAME')?.trim() || name
  const publicHost = extractPublicHostname(url)
  const emailFromAddress = readEnv('MAIL_FROM_ADDRESS')?.trim()
    || (publicHost ? `no-reply@${publicHost}` : FRAMEWORK_DEFAULTS.noReplyEmail)

  return { name, slug, url, env: appEnv, debug, emailFromName, emailFromAddress }
}

function readPackageName(): string | undefined {
  try {
    const pkgPath = projectPath('package.json')
    // eslint-disable-next-line ts/no-require-imports
    const pkg = require(pkgPath) as { name?: string }
    return pkg.name
  }
  catch {
    return undefined
  }
}

const appDefaults = deriveProjectDefaults({
  packageName: readPackageName(),
  env: () => undefined,
})

export const defaults: StacksOptions = {
  cms: { enabled: false },
  commerce: {
    enabled: false,
    currency: 'USD',
    defaultTaxRate: 0,
    cartRetentionDays: 90,
    cartRecovery: false,
    auction: {
      enabled: true,
      increments: [
        { upTo: 5_000, step: 200 },
        { upTo: 10_000, step: 500 },
        { upTo: 25_000, step: 1_000 },
        { upTo: 50_000, step: 2_500 },
        { upTo: 100_000, step: 5_000 },
        { upTo: 250_000, step: 10_000 },
        { upTo: null, step: 25_000 },
      ],
      antiSnipeMinutes: 2,
      extendOnBidWindowMinutes: 2,
      maxExtensions: 20,
    },
  },
  // No compliance profile: nothing changes until an app opts in (stacksjs/stacks#3599).
  compliance: { profile: false },
  marketing: { enabled: false },
  monitoring: { enabled: false },
  sites: {
    enabled: false,
    baseDomain: plainEnv('APP_URL') || appDefaults.url,
    platformHosts: ['localhost', appDefaults.url],
    strict: false,
    trustProxyHost: true,
    cacheTtlSeconds: 60,
  },
  forms: {
    enabled: false,
    uploads: {
      maxSizeMb: 10,
      allowedTypes: ['pdf', 'png', 'jpg', 'jpeg', 'webp', 'doc', 'docx'],
    },
    spam: {
      honeypot: true,
      minSubmitSeconds: 3,
    },
  },
  sms: {
    enabled: false,
    provider: 'twilio',
    drivers: {},
  },
  ai: {
    deploy: false,
    models: [
      'amazon.nova-lite-v1:0',
      'amazon.titan-embed-text-v2:0',
      'global.anthropic.claude-sonnet-5-5',
      'global.anthropic.claude-haiku-4-5-20251001-v1:0',
    ],
  },

  auth: {
    username: 'email',
    password: 'password',
    defaultTokenName: 'auth-token',
    // The cookie that carries an access token to a browser. Named separately
    // from `defaultTokenName` because that one is a per-token label, not a
    // wire identifier (stacksjs/stacks#2236). `auth-token` keeps the name every
    // existing reader already looks for.
    cookie: {
      name: 'auth-token',
    },
    // Short-lived access token (1 hour). Pair with the refresh token below
    // for a standard "rotate-on-refresh" flow. A non-expiring (or 30-day)
    // bearer token has no recovery path if it leaks — see #1839.
    tokenExpiry: 60 * 60 * 1000, // 1 hour
    refreshTokenExpiry: 30 * 24 * 60 * 60 * 1000, // 30 days
    defaultAbilities: ['*'],
  },

  realtime: {
    enabled: false,
    driver: 'pusher',
  },

  analytics: {
    driver: 'analyticshq',
    environments: ['production', 'staging'],
    injectHead: false,
    drivers: {
      analyticshq: {
        siteId: plainEnv('ANALYTICSHQ_SITE_ID') || '',
      },
    },
  },

  // No identities by default. An application that posts declares its own in
  // `config/socials.ts`; shipping a default here would mean every install
  // claiming to own an account it does not have.
  socials: {
    identities: {},
  },

  // api: {
  //   // version: 'v1',
  //   prefix: 'api',
  //   middleware: ['Api'],
  //   routes: {
  //     index: true,
  //     show: true,
  //     store: true,
  //     update: true,
  //     destroy: true,
  //   },
  // },

  app: {
    name: appDefaults.name,
    description: 'A Stacks application.',
    env: appDefaults.env,
    url: appDefaults.url,
    debug: appDefaults.debug,
    key: '',
    timezone: FRAMEWORK_DEFAULTS.timezone,
    locale: 'en',
    fallbackLocale: 'en',
    cipher: 'AES-256-CBC',
    docMode: false,
    redirectUrls: [],
    maintenanceMode: false,
    comingSoonMode: false,
    comingSoonSecret: '',
  },

  cli: {
    name: 'My Custom CLI',
    command: 'my-custom-cli',
    description: 'Stacks is a full-stack framework for TypeScript.',
    source: appPath('Commands/'),
    deploy: false,
  },

  cache: {
    driver: 'memory',
    prefix: 'stx',
    ttl: 3600,
    maxKeys: -1,
    useClones: true,

    drivers: {
      redis: {
        host: 'localhost',
        port: 6379,
        username: '',
        password: '',
        database: 0,
        tls: false,
      },
      memory: {
        maxKeys: -1,
        checkPeriod: 600,
        deleteOnExpire: true,
      },
    },
  },

  featureFlags: {
    default: 'memory',
    missing: 'false',
    drivers: {
      memory: { cloneValues: true },
      database: { table: 'feature_flags', autoCreate: false },
    },
  },

  malware: {
    driver: (plainEnv('MALWARE_DRIVER') as StacksOptions['malware']['driver'] | undefined) || 'auto',
    failClosed: true,
    maxScanBytes: 512 * 1024 * 1024,
    timeoutMs: 30_000,
    clamd: {
      socket: plainEnv('CLAMD_SOCKET') || undefined,
    },
    guardian: {
      socket: plainEnv('ZAVD_SOCKET') || undefined,
    },
    quarantine: {
      enabled: true,
      disk: 'quarantine',
      path: 'storage/quarantine',
      retentionDays: 30,
    },
    staging: { prefix: 'incoming/' },
    surfaces: { storage: true, forms: true, email: true, ai: true, fileManager: true, validation: true },
  },

  // Geocoding needs no account by default: Nominatim. `MAPS_DRIVER=mapshq`
  // (after `buddy hq:connect mapshq`) switches providers with no code change.
  maps: {
    driver: plainEnv('MAPS_DRIVER') || 'nominatim',
    language: 'en',
    drivers: {
      mapshq: {
        key: plainEnv('MAPSHQ_KEY') || undefined,
        url: plainEnv('MAPSHQ_API_URL') || undefined,
      },
      nominatim: {
        userAgent: undefined,
      },
      photon: {},
    },
  },

  cloud: {
    infrastructure: {
      type: 'serverless',
      driver: 'aws',
      environments: ['production', 'staging', 'development'],

      firewall: {
        enabled: true,
        countryCodes: [],
        ipAddresses: [],
        queryString: [],
        httpHeaders: [],
        // ipSets: [],
        rateLimitPerMinute: 1000,
        useIpReputationLists: true,
        useKnownBadInputsRuleSet: true,
      },

      cdn: {
        allowedMethods: 'GET_HEAD',
        cachedMethods: 'GET_HEAD',
        minTtl: 0,
        defaultTtl: 86400,
        maxTtl: 31536000,
        compress: true,
        priceClass: 'PriceClass_All',
        originShieldRegion: FRAMEWORK_DEFAULTS.awsRegion,
        cookieBehavior: 'none',
        allowList: {
          cookies: [],
          headers: [],
          queryStrings: [],
        },
        realtimeLogs: {
          enabled: true,
          samplingRate: 2,
        },
      },

      fileSystem: false,
      storage: {},
    },

    // Default site configuration
    sites: {
      root: '',
      path: '',
    },
  },

  dashboard: {
    enabled: false,
    sections: {
      library: { enabled: true },
      // content, commerce and marketing follow their own feature instead of
      // defaulting on, so a section is only offered when its pages can load.
      // See stacksjs/stacks#2928.
      analytics: { enabled: true },
      management: { enabled: true },
      utilities: { enabled: true },
    },
  },

  debugbar: {
    // `enabled` is left unset on purpose: unset means "on in local and
    // development while APP_DEBUG is not false", decided by the package.
    allowRemote: false,
    storage: { maxRequests: 200 },
    except: [],
    queries: { slowThresholdMs: 100, nPlusOneThreshold: 5, backtrace: true, maxQueries: 500 },
    shortcut: 'alt+shift+d',
    signInAs: { enabled: true },
  },

  database: {
    default: 'sqlite',
    logging: false,
    connections: {
      sqlite: {
        // `DB_DATABASE_PATH` first, as every app's own config/database.ts
        // reads it. The default is what a project without one gets, and it
        // ignored the variable outright, so `DB_DATABASE_PATH=... buddy migrate`
        // migrated the file it named while the app's queries went to this one.
        database: plainEnv('DB_DATABASE_PATH') || projectPath('database/stacks.sqlite'),
        prefix: '',
      },
    },

    migrations: 'migrations',
    migrationLocks: 'migration_locks',
  },

  dns: {
    driver: 'aws',
    a: [],
    aaaa: [],
    cname: [],
    mx: [],
    txt: [],
    nameservers: [],
  },

  docs: {
    lang: 'en-US',
    // No title or description here on purpose. bunpress prefers a top-level
    // `title` over `markdown.title`, so a framework default wins over the one
    // the application actually set and every scaffolded app published a docs
    // site called "Stacks". Set them in the app's `config/docs.ts`.
    lastUpdated: true,
    deploy: false,

    themeConfig: {
      editLink: {
        pattern: 'https://github.com/stacksjs/stacks/edit/main/docs/docs/:path',
        text: 'Edit this page on GitHub',
      },

      footer: {
        message: 'Released under the MIT License.',
        copyright: 'Copyright © 2024-present Stacks.js, Inc.',
      },

      // algolia: services.algolia,

      // carbonAds: {
      //   code: '',
      //   placement: '',
      // },
    },
  },

  email: {
    from: {
      name: appDefaults.emailFromName,
      address: appDefaults.emailFromAddress,
    },

    mailboxes: [],

    server: {
      enabled: true,
      scan: true,
    },
  },

  errors: {
    messages: {
      'string': 'The {{ field }} field must be a string',
      'email': 'The {{ field }} field must be a valid email address',
      'regex': 'The {{ field }} field format is invalid',
      'url': 'The {{ field }} field must be a valid URL',
      'activeUrl': 'The {{ field }} field must be a valid URL',
      'alpha': 'The {{ field }} field must contain only letters',
      'alphaNumeric': 'The {{ field }} field must contain only letters and numbers',
      'minLength': 'The {{ field }} field must have at least {{ min }} characters',
      'maxLength': 'The {{ field }} field must not be greater than {{ max }} characters',
      'fixedLength': 'The {{ field }} field must be {{ size }} characters long',
      'confirmed': 'The {{ field }} field and {{ otherField }} field must be the same',
      'endsWith': 'The {{ field }} field must end with {{ substring }}',
      'startsWith': 'The {{ field }} field must start with {{ substring }}',
      'sameAs': 'The {{ field }} field and {{ otherField }} field must be the same',
      'notSameAs': 'The {{ field }} field and {{ otherField }} field must be different',
      'in': 'The selected {{ field }} is invalid',
      'notIn': 'The selected {{ field }} is invalid',
      'ipAddress': 'The {{ field }} field must be a valid IP address',
      'uuid': 'The {{ field }} field must be a valid UUID',
      'ascii': 'The {{ field }} field must only contain ASCII characters',
      'creditCard': 'The {{ field }} field must be a valid {{ providersList }} card number',
      'hexCode': 'The {{ field }} field must be a valid hex color code',
      'iban': 'The {{ field }} field must be a valid IBAN number',
      'jwt': 'The {{ field }} field must be a valid JWT token',
      'coordinates': 'The {{ field }} field must contain latitude and longitude coordinates',
      'mobile': 'The {{ field }} field must be a valid mobile phone number',
      'passport': 'The {{ field }} field must be a valid passport number',
      'postalCode': 'The {{ field }} field must be a valid postal code',

      // boolean
      'boolean': 'The value must be a boolean',

      // number
      'number': 'The {{ field }} field must be a number',
      'min': 'The {{ field }} field must be at least {{ min }}',
      'max': 'The {{ field }} field must not be greater than {{ max }}',
      'range': 'The {{ field }} field must be between {{ min }} and {{ max }}',
      'positive': 'The {{ field }} field must be positive',
      'negative': 'The {{ field }} field must be negative',
      'decimal': 'The {{ field }} field must have {{ digits }} decimal places',
      'withoutDecimals': 'The {{ field }} field must not have decimal places',

      // date
      'date': 'The {{ field }} field must be a datetime value',
      'date.equals': 'The {{ field }} field must be a date equal to {{ expectedValue }}',
      'date.after': 'The {{ field }} field must be a date after {{ expectedValue }}',
      'date.before': 'The {{ field }} field must be a date before {{ expectedValue }}',
      'date.afterOrEqual': 'The {{ field }} field must be a date after or equal to {{ expectedValue }}',
      'date.beforeOrEqual': 'The {{ field }} field must be a date before or equal to {{ expectedValue }}',
      'date.sameAs': 'The {{ field }} field and {{ otherField }} field must be the same',
      'date.notSameAs': 'The {{ field }} field and {{ otherField }} field must be different',
      'date.afterField': 'The {{ field }} field must be a date after {{ otherField }}',

      // accepted
      'accepted': 'The {{ field }} field must be accepted',

      // enum
      'enum': 'The selected {{ field }} is invalid',

      // literal
      'literal': 'The {{ field }} field must be {{ expectedValue }}',

      // object
      'object': 'The {{ field }} field must be an object',

      // record
      'record': 'The {{ field }} field must be an object',
      'record.min': 'The {{ field }} field must have at least {{ min }} items',
      'record.maxLength': 'The {{ field }} field must not have more than {{ max }} items',
      'record.fixedLength': 'The {{ field }} field must contain {{ size }} items',

      // array
      'array': 'The {{ field }} field must be an array',
      'array.min': 'The {{ field }} field must have at least {{ min }} items',
      'array.maxLength': 'The {{ field }} field must not have more than {{ max }} items',
      'array.fixedLength': 'The {{ field }} field must contain {{ size }} items',
      'notEmpty': 'The {{ field }} field must not be empty',
      'distinct': 'The {{ field }} field has duplicate values',

      // tuple
      'tuple': 'The {{ field }} field must be an array',

      // union
      'union': 'Invalid value provided for {{ field }} field',
      'unionGroup': 'Invalid value provided for {{ field }} field',
      'unionOfTypes': 'Invalid value provided for {{ field }} field',
    },
  },

  git: {
    hooks: {
      'pre-commit': 'lint-staged',
    },

    scopes: [
      '',
      'ci',
      'deps',
      'dx',
      'release',
      'docs',
      'test',
      'core',
      'actions',
      'arrays',
      'auth',
      'build',
      'cache',
      'cli',
      'cloud',
      'collections',
      'config',
      'database',
      'datetime',
      'errors',
      'git',
      'lint',
      'modules',
      'notifications',
      'objects',
      'path',
      'realtime',
      'router',
      'buddy',
      'security',
      'server',
      'storage',
      'strings',
      'tests',
      'types',
      'ui',
      'utils',
    ],

    messages: {
      type: 'Select the type of change that you\'re committing:',
      scope: 'Select the SCOPE of this change (optional):',
      customScope: 'Select the SCOPE of this change:',
      subject: 'Write a SHORT, IMPERATIVE tense description of the change:\n',
      body: 'Provide a LONGER description of the change (optional). Use "|" to break new line:\n',
      breaking: 'List any BREAKING CHANGES (optional). Use "|" to break new line:\n',
      footerPrefixesSelect: 'Select the ISSUES type of the change list by this change (optional):',
      customFooterPrefixes: 'Input ISSUES prefix:',
      footer: 'List any ISSUES by this change. E.g.: #31, #34:\n',
      confirmCommit: 'Are you sure you want to proceed with the commit above?',
    },

    types: [
      {
        value: 'feat',
        name: 'feat:     ✨  A new feature',
        emoji: ':sparkles:',
      },
      { value: 'fix', name: 'fix:      🐛  A bug fix', emoji: ':bug:' },
      {
        value: 'docs',
        name: 'docs:     📝  Documentation only changes',
        emoji: ':memo:',
      },
      {
        value: 'style',
        name: 'style:    💄  Changes that do not affect the meaning of the code',
        emoji: ':lipstick:',
      },
      {
        value: 'refactor',
        name: 'refactor: ♻️   A code change that neither fixes a bug nor adds a feature',
        emoji: ':recycle:',
      },
      {
        value: 'perf',
        name: 'perf:     ⚡️  A code change that improves performance',
        emoji: ':zap:',
      },
      {
        value: 'test',
        name: 'test:     ✅  Adding missing tests or adjusting existing tests',
        emoji: ':white_check_mark:',
      },
      {
        value: 'build',
        name: 'build:    📦️  Changes that affect the build system or external dependencies',
        emoji: ':package:',
      },
      {
        value: 'ci',
        name: 'ci:       🎡  Changes to our CI configuration files and scripts',
        emoji: ':ferris_wheel:',
      },
      {
        value: 'chore',
        name: 'chore:    🔨  Other changes that don\'t modify src or test files',
        emoji: ':hammer:',
      },
      {
        value: 'revert',
        name: 'revert:   ⏪️  Reverts a previous commit',
        emoji: ':rewind:',
      },
    ],
  },

  hashing: {
    driver: 'bcrypt', // Laravel default
    rehashOnLogin: true,

    bcrypt: {
      rounds: 12, // Laravel default is 10-12, higher = more secure but slower
    },

    argon2: {
      memory: 65536, // memory usage in kibibytes
      // threads: 1,
      time: 2, // the number of iterations
    },
  },

  // Generated imagery is off until a project declares it: every generator
  // here needs assets the framework cannot invent — a font, a capture, a
  // square source icon — so an enabled-by-default build would fail on a fresh
  // scaffold rather than quietly do nothing.
  images: {
    social: { enabled: false, outputDir: 'public/social', publicPath: '/social', presets: ['og', 'square', 'portrait'] },
    appStore: { enabled: false, outputDir: 'resources/app-store/screenshots', displays: ['APP_IPHONE_67', 'APP_IPAD_PRO_3GEN_129', 'APP_DESKTOP'] },
    appIcons: { enabled: false, outputDir: 'resources/app-icons', platforms: ['ios', 'macos'], favicon: false, faviconDir: 'public' },
  },

  library: {
    name: 'hello-world',
    owner: '@stacksjs', // you may or may not add the @ prefix here (it is added automatically)
    repository: 'stacksjs/stacks',
    license: 'MIT',
    author: '',
    contributors: [],
    defaultLanguage: 'en',

    webComponents: {
      name: 'hello-world-elements',
      description: 'Your framework agnostic web component library description.',
      keywords: ['custom-elements', 'web-components', 'library', 'framework-agnostic', 'typescript', 'javascript'],
      tags: [
        {
          name: ['HelloWorld', 'AppHelloWorld'],
          description: 'The Hello World custom element, built via this framework.',
          attributes: [
            {
              name: 'greeting',
              description: 'The greeting.',
            },
          ],
        },
      ],
    },

    functions: {
      name: 'hello-world-fx',
      description: 'Your function library description.',
      keywords: ['functions', 'composables', 'library', 'typescript', 'javascript'],
      shouldGenerateSourcemap: false,
      files: ['counter', 'dark'],
    },
  },

  logging: {
    logsPath: 'storage/logs/stacks.log',
    deploymentsPath: 'storage/logs/deployments.log',
  },

  notification: {
    default: 'email',
  },

  payment: {
    driver: 'stripe',
  },

  server: {
    // Empty by default: `/api/**` and the mutating verbs are already forwarded
    // by `resolveApiProxyRules`, and anything added here shadows a `public/`
    // file of the same name (stacksjs/stacks#2230).
    proxy: {},
  },

  ports: {
    frontend: 3000,
    backend: 3001,
    admin: 3002,
    library: 3003,
    desktop: 3004,
    email: 3005,
    docs: 3006,
    inspect: 3007,
    api: 3008,
    systemTray: 3009,
    database: 3010,
    // mobile: 3010,
  },

  queue: {
    enabled: false,
    default: 'sync',

    connections: {
      sync: {
        driver: 'sync',
      },

      database: {
        driver: 'database',
        table: 'jobs',
        queue: 'default',
        retryAfter: 90,
      },

      redis: {
        driver: 'redis',
        queue: 'default',
        retryAfter: 90,
      },

      sqs: {
        driver: 'sqs',
        key: '',
        secret: '',
        prefix: '',
        suffix: '',
        queue: 'default',
        region: FRAMEWORK_DEFAULTS.awsRegion,
      },
    },
  },

  saas: {
    plans: [
      {
        productName: 'Stacks Hobby',
        description: 'All the Stacks features.',
        pricing: [
          {
            key: 'stacks_hobby_monthly',
            price: 3900,
            interval: 'month',
            currency: 'usd',
          },
          {
            key: 'stacks_hobby_yearly',
            price: 37900,
            interval: 'year',
            currency: 'usd',
          },
        ],
        metadata: {
          createdBy: 'admin',
          version: '1.0.0',
        },
      },
      {
        productName: 'Stacks Pro',
        description: 'All the Stacks features, including being able to invite team members.',
        pricing: [
          {
            key: 'stacks_pro_monthly',
            price: 5900,
            interval: 'month',
            currency: 'usd',
          },
          {
            key: 'stacks_pro_yearly',
            price: 57900,
            interval: 'year',
            currency: 'usd',
          },
        ],
        metadata: {
          createdBy: 'admin',
          version: '1.0.0',
        },
      },
    ],

    webhook: {
      endpoint: '/webhooks/stripe',
      secret: '',
    },

    currencies: ['usd'],

    coupons: [
      {
        code: 'SUMMER2024',
        amountOff: 500,
        duration: 'once',
      },
    ],

    products: [
      {
        name: 'Stacks Pro',
        description: 'All the Stacks features.',
        images: ['url_to_image'],
      },
    ],
  },

  // Meilisearch: like Typesense it runs on a single box (ts-cloud provisions
  // either), where OpenSearch is a managed AWS service. The env enum, the
  // `SearchEngineOptions.driver` doc comment and the app's
  // config/search-engine.ts all name the same default; a test keeps them so.
  searchEngine: {
    driver: (plainEnv('SEARCH_ENGINE_DRIVER') || 'meilisearch') as StacksOptions['searchEngine']['driver'],
    meilisearch: {
      host: plainEnv('MEILISEARCH_HOST') || 'http://127.0.0.1:7700',
      apiKey: plainEnv('MEILISEARCH_KEY') || '',
    },
    typesense: {
      host: plainEnv('TYPESENSE_HOST') || '127.0.0.1',
      port: Number(plainEnv('TYPESENSE_PORT') || 8108),
      protocol: plainEnv('TYPESENSE_PROTOCOL') || 'http',
      apiKey: plainEnv('TYPESENSE_API_KEY') || '',
    },
    zigSearch: {
      mode: (plainEnv('ZIG_SEARCH_MODE') || 'server') as 'server' | 'embedded',
      url: plainEnv('ZIG_SEARCH_URL') || plainEnv('SEARCHHQ_POOL_URL') || (plainEnv('SEARCHHQ_KEY') && !plainEnv('ZIG_SEARCH_HOST') ? 'https://pool.searchhq.org' : ''),
      host: plainEnv('ZIG_SEARCH_HOST') || '127.0.0.1',
      port: Number(plainEnv('ZIG_SEARCH_PORT') || 8108),
      protocol: (plainEnv('ZIG_SEARCH_PROTOCOL') || 'http') as 'http' | 'https',
      apiKey: plainEnv('ZIG_SEARCH_API_KEY') || plainEnv('SEARCHHQ_KEY') || '',
      namespace: plainEnv('ZIG_SEARCH_NAMESPACE') || '',
      dataDir: plainEnv('ZIG_SEARCH_DATA_DIR') || '',
    },
    opensearch: {
      host: plainEnv('OPENSEARCH_HOST') || 'localhost',
      port: Number(plainEnv('OPENSEARCH_PORT') || 9200),
      protocol: (plainEnv('OPENSEARCH_PROTOCOL') || 'http') as 'http' | 'https',
      auth: plainEnv('OPENSEARCH_AUTH') || '',
    },
    algolia: {
      appId: plainEnv('ALGOLIA_APP_ID') || '',
      apiKey: plainEnv('ALGOLIA_API_KEY') || '',
      searchOnlyApiKey: plainEnv('ALGOLIA_SEARCH_KEY') || '',
    },
  },

  security: {
    api: {
      rowScoping: 'deny',
      models: 'own',
    },

    rateLimit: {
      scale: 1,
    },

    firewall: {
      enabled: true,
      countryCodes: [],
      ipAddresses: [],
      queryString: [],
      httpHeaders: [],
      // ipSets: [],
      rateLimitPerMinute: 1000,
      useIpReputationLists: true,
      useKnownBadInputsRuleSet: true,
    },
  },

  services: {
    aws: {
      accountId: '',
      appId: '',
      apiKey: '',
      region: FRAMEWORK_DEFAULTS.awsRegion,
    },

    algolia: {
      appId: '',
      apiKey: '',
    },

    meilisearch: {
      appId: '',
      apiKey: '',
    },

    stripe: {
      appId: '',
      apiKey: '',
    },

    // The HQ services, from the one registry (stacksjs/stacks#3563). Read
    // straight from the environment so an app whose config/services.ts
    // predates these entries still resolves its keys after `buddy hq:connect`
    // writes them.
    ...hqServices,
    supporthq: {
      ...hqServices.supporthq,
      enabled: plainEnv('SUPPORTHQ_ENABLED') === 'true',
      expose: [],
      messenger: { enabled: plainEnv('SUPPORTHQ_MESSENGER') === 'true', loaderUrl: plainEnv('SUPPORTHQ_LOADER_URL') || `${hqServices.supporthq.url.replace(/\/$/, '')}/support.js`, locale: 'en' },
    },
  },

  filesystems: {
    /*
     * `local`, which is the only disk that always exists.
     *
     * This defaulted to `'s3'`, and the s3 disk is built only once
     * `filesystems.s3.bucket` is set - so a project falling back to these
     * defaults got `Disk [s3] is not configured. Available: local, public` from
     * the no-argument `Storage.disk()`, which is the call almost everything
     * makes.
     */
    driver: 'local',
  },

  team: {
    name: appDefaults.name,
    members: {},
  },

  ui: {
    shortcuts: [
      [
        'btn',
        'inline-flex items-center px-4 py-2 ml-2 border border-transparent shadow-sm text-base font-medium rounded-md text-white bg-indigo-600 hover:bg-indigo-700 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-indigo-500 cursor-pointer',
      ],
    ],

    safelist: 'prose prose-sm m-auto text-left',

    trigger: ':stx:',
    classPrefix: 'stx-',
    reset: 'tailwind',

    icons: ['hugeicons'],

    fonts: {
      email: {
        title: 'Mona',
        text: 'Hubot',
      },

      desktop: {
        title: 'Mona',
        text: 'Hubot',
      },

      mobile: {
        title: 'Mona',
        text: 'Hubot',
      },

      web: {
        title: 'Mona',
        text: 'Hubot',
      },
    },
  },
}

export default defaults

import type { ApiConfig } from './api'
import type { FirewallConfig } from './security'

export type CountryCode =
  | 'AD'
  | 'AE'
  | 'AF'
  | 'AG'
  | 'AI'
  | 'AL'
  | 'AM'
  | 'AO'
  | 'AQ'
  | 'AR'
  | 'AS'
  | 'AT'
  | 'AU'
  | 'AW'
  | 'AX'
  | 'AZ'
  | 'BA'
  | 'BB'
  | 'BD'
  | 'BE'
  | 'BF'
  | 'BG'
  | 'BH'
  | 'BI'
  | 'BJ'
  | 'BL'
  | 'BM'
  | 'BN'
  | 'BO'
  | 'BQ'
  | 'BR'
  | 'BS'
  | 'BT'
  | 'BV'
  | 'BW'
  | 'BY'
  | 'BZ'
  | 'CA'
  | 'CC'
  | 'CD'
  | 'CF'
  | 'CG'
  | 'CH'
  | 'CI'
  | 'CK'
  | 'CL'
  | 'CM'
  | 'CN'
  | 'CO'
  | 'CR'
  | 'CU'
  | 'CV'
  | 'CW'
  | 'CX'
  | 'CY'
  | 'CZ'
  | 'DE'
  | 'DJ'
  | 'DK'
  | 'DM'
  | 'DO'
  | 'DZ'
  | 'EC'
  | 'EE'
  | 'EG'
  | 'EH'
  | 'ER'
  | 'ES'
  | 'ET'
  | 'FI'
  | 'FJ'
  | 'FK'
  | 'FM'
  | 'FO'
  | 'FR'
  | 'GA'
  | 'GB'
  | 'GD'
  | 'GE'
  | 'GF'
  | 'GG'
  | 'GH'
  | 'GI'
  | 'GL'
  | 'GM'
  | 'GN'
  | 'GP'
  | 'GQ'
  | 'GR'
  | 'GS'
  | 'GT'
  | 'GU'
  | 'GW'
  | 'GY'
  | 'HK'
  | 'HM'
  | 'HN'
  | 'HR'
  | 'HT'
  | 'HU'
  | 'ID'
  | 'IE'
  | 'IL'
  | 'IM'
  | 'IN'
  | 'IO'
  | 'IQ'
  | 'IR'
  | 'IS'
  | 'IT'
  | 'JE'
  | 'JM'
  | 'JO'
  | 'JP'
  | 'KE'
  | 'KG'
  | 'KH'
  | 'KI'
  | 'KM'
  | 'KN'
  | 'KP'
  | 'KR'
  | 'KW'
  | 'KY'
  | 'KZ'
  | 'LA'
  | 'LB'
  | 'LC'
  | 'LI'
  | 'LK'
  | 'LR'
  | 'LS'
  | 'LT'
  | 'LU'
  | 'LV'
  | 'LY'
  | 'MA'
  | 'MC'
  | 'MD'
  | 'ME'
  | 'MF'
  | 'MG'
  | 'MH'
  | 'MK'
  | 'ML'
  | 'MM'
  | 'MN'
  | 'MO'
  | 'MP'
  | 'MQ'
  | 'MR'
  | 'MS'
  | 'MT'
  | 'MU'
  | 'MV'
  | 'MW'
  | 'MX'
  | 'MY'
  | 'MZ'
  | 'NA'
  | 'NC'
  | 'NE'
  | 'NF'
  | 'NG'
  | 'NI'
  | 'NL'
  | 'NO'
  | 'NP'
  | 'NR'
  | 'NU'
  | 'NZ'
  | 'OM'
  | 'PA'
  | 'PE'
  | 'PF'
  | 'PG'
  | 'PH'
  | 'PK'
  | 'PL'
  | 'PM'
  | 'PN'
  | 'PR'
  | 'PS'
  | 'PT'
  | 'PW'
  | 'PY'
  | 'QA'
  | 'RE'
  | 'RO'
  | 'RS'
  | 'RU'
  | 'RW'
  | 'SA'
  | 'SB'
  | 'SC'
  | 'SD'
  | 'SE'
  | 'SG'
  | 'SH'
  | 'SI'
  | 'SJ'
  | 'SK'
  | 'SL'
  | 'SM'
  | 'SN'
  | 'SO'
  | 'SR'
  | 'SS'
  | 'ST'
  | 'SV'
  | 'SX'
  | 'SY'
  | 'SZ'
  | 'TC'
  | 'TD'
  | 'TF'
  | 'TG'
  | 'TH'
  | 'TJ'
  | 'TK'
  | 'TL'
  | 'TM'
  | 'TN'
  | 'TO'
  | 'TR'
  | 'TT'
  | 'TV'
  | 'TW'
  | 'TZ'
  | 'UA'
  | 'UG'
  | 'UM'
  | 'US'
  | 'UY'
  | 'UZ'
  | 'VA'
  | 'VC'
  | 'VE'
  | 'VG'
  | 'VI'
  | 'VN'
  | 'VU'
  | 'WF'
  | 'WS'
  | 'YE'
  | 'YT'
  | 'ZA'
  | 'ZM'
  | 'ZW'

type Environment = 'development' | 'staging' | 'production'

interface SiteConfig {
  domain: string
  path: string
}

type InfrastructureOptions = Partial<{
  type: 'serverless' // | 'server' coming soon
  driver: 'aws'
  api: ApiConfig
  storage: object

  /**
   * **Firewall Settings**
   *
   * These settings are used to configure the firewall.
   *
   * @see https://stacksjs.com/docs/cloud#firewall
   *
   * @example
   * ```ts
   * firewall: {
   *   enabled: true, // default: true
   *   countryCodes: ['RU', 'IN'], // default: []
   *   ipAddresses: ['56.123.456.789'], // default: []
   *   queryString: ['foo', 'bar'], // default: []
   *   httpHeaders: ['x-foo', 'x-bar'], // default: []
   *   rateLimitPerMinute: 1000, // default: 1000
   *   useIpReputationLists: true, // default: true
   *   useKnownBadInputsRuleSet: true // default: true
   * },
   * ```
   */
  firewall: FirewallConfig

  /**
   * **Environments**
   *
   * These are the environments that your cloud will deploy.
   *
   * @example
   * ```ts
   * environments: ['production', 'staging', 'development']
   * ```
   */
  environments: Environment[]

  cdn: {
    allowedMethods: 'GET_HEAD' | 'GET_HEAD_OPTIONS' | 'ALL'
    cachedMethods: 'GET_HEAD' | 'GET_HEAD_OPTIONS'
    minTtl: number
    defaultTtl: number
    maxTtl: number
    compress: boolean
    priceClass?: 'PriceClass_100' | 'PriceClass_200' | 'PriceClass_All'
    originShieldRegion: string
    cookieBehavior: 'none' | 'allowList' | 'all'

    allowList: {
      cookies: string[]
      headers: string[]
      queryStrings: string[]
    }

    realtimeLogs: {
      enabled: boolean
      samplingRate: number
    }
  }

  ai: boolean
  cli: boolean
  docs: boolean
  fileSystem: boolean

  /**
   * **Tunnel Configuration**
   *
   * Deploy a custom tunnel server for sharing local dev servers.
   * Only needed for custom domains — localtunnel.dev is the shared default.
   *
   * @example
   * ```ts
   * tunnel: {
   *   enabled: true,
   *   domain: 'tunnel.mycompany.com',
   *   ssl: { enabled: true },
   * }
   * ```
   */
  tunnel: TunnelCloudConfig
}>

export interface TunnelCloudConfig {
  /** Enable custom tunnel server deployment (opt-in) */
  enabled: boolean
  /** Custom domain for the tunnel server (must NOT be localtunnel.dev) */
  domain?: string
  /** AWS region to deploy to */
  region?: string
  /** EC2 instance type */
  instanceType?: string
  /** Resource name prefix */
  prefix?: string
  /** SSL configuration */
  ssl?: {
    enabled: boolean
    porkbunApiKey?: string
    porkbunSecretKey?: string
  }
}

export interface CloudOptions {
  sites: {
    root: string
    path: string
    [site: string]: string | SiteConfig
  }

  /**
   * Project slugs that share this project's box, each deploying from its own
   * repository with `cloud.attachTo: '<this project>'`.
   *
   * Tenants bring their own `.env.<environment>`, so none of their values
   * belong here. Declaring them lets the framework recognise a `TENANT_`-
   * prefixed key in this project's env file as somebody else's: `buddy deploy`
   * drops those keys before shipping (it sends the env file to every site, so
   * leaving them writes one tenant's secrets into another site's `.env` on
   * disk) and `buddy env:check` lists them so they can be deleted at source.
   *
   * Prefixes are never inferred. With no tenants declared nothing is ever
   * treated as foreign, because `STRIPE_`, `AWS_` and `MEILISEARCH_` are
   * indistinguishable from a slug prefix.
   */
  tenants: string[]

  /**
   * Keys of `.env.<environment>` that the deploy uses and the server must
   * never receive.
   *
   * `buddy deploy` ships the decrypted env file as each site's `.env`, minus a
   * built-in list of the credentials only the deploy itself reads: the SSH
   * identity (`DEPLOY_SSH_KEY`), the cloud provider tokens (`HCLOUD_TOKEN`,
   * `FLY_API_TOKEN`) and the DNS provider keys (Porkbun, Cloudflare, GoDaddy).
   * The full list is `DEPLOY_ONLY_ENV_KEYS` in `buddy/src/deploy-only-env.ts`.
   *
   * ```ts
   * deployOnlyEnv: {
   *   keys: ['SENTRY_RELEASE_TOKEN'],  // also held back
   *   keep: ['CLOUDFLARE_API_TOKEN'],  // built-in, but this app calls the API at run time
   * }
   * ```
   *
   * A bare array is shorthand for `{ keys }`. AWS credentials are not built
   * in, because the running app sends mail and reads buckets with them; name
   * them in `keys` when yours are used by the deploy alone.
   */
  deployOnlyEnv: string[] | {
    /** More keys to keep off the server. */
    keys?: string[]
    /** Built-in deploy-only keys this app's running code needs after all. */
    keep?: string[]
  }

  infrastructure: InfrastructureOptions
  cdn: Record<string, unknown>
  api: ApiConfig & { deploy?: boolean, [key: string]: unknown }
  firewall: FirewallConfig
}

export type CloudConfig = Partial<CloudOptions>

import type { AiConfig } from './ai'
import type { AnalyticsConfig } from './analytics'
import type { AppConfig } from './app'
import type { AuthConfig } from './auth'
import type { BinaryConfig } from './binary'
import type { CacheConfig } from './cache'
import type { CloudConfig } from './cloud'
import type { CmsConfig } from './cms'
import type { CommerceConfig } from './commerce'
import type { ComplianceConfig } from './compliance'
import type { CorsConfig } from './cors'
import type { DashboardConfig } from './dashboard'
import type { DatabaseConfig } from './database'
import type { DebugbarConfig } from './debugbar'
import type { DnsConfig } from './dns'
import type { DocsConfig } from './docs'
import type { EmailConfig } from './email'
import type { ErrorConfig } from './errors'
import type { FeatureFlagsConfig } from './feature-flags'
import type { FormsConfig } from './forms'
import type { GitConfig } from './git'
import type { HashingConfig } from './hashing'
import type { ImagesConfig } from './images'
import type { LibraryConfig } from './library'
import type { LoggingConfig } from './logging'
import type { MalwareConfig } from './malware'
import type { MapsConfig } from './maps'
import type { MarketingConfig } from './marketing'
import type { MonitoringConfig } from './monitoring'
import type { NotificationConfig } from './notifications'
import type { PaymentConfig } from './payments'
import type { Ports } from './ports'
import type { QueueConfig } from './queue'
import type { RealtimeConfig } from './realtime'
import type { SaasConfig } from './saas'
import type { SearchEngineConfig } from './search-engine'
import type { SecurityConfig } from './security'
import type { ServerConfig } from './server'
import type { ServicesConfig } from './services'
import type { SitesConfig } from './sites'
import type { SmsConfig } from './sms'
import type { SocialsConfig } from './socials'
import type { FilesystemsConfig } from './storage'
import type { Team } from './team'
import type { UiConfig } from './ui'

/**
 * **Stacks Options**
 *
 * This configuration defines all of your Stacks options. Because Stacks is fully-typed,
 * you may hover any of the options below and the definitions will be provided. In case
 * you have any questions, feel free to reach out via Discord or GitHub Discussions.
 */
export interface StacksOptions {
  ai: AiConfig

  /**
   * **Analytics Options**
   *
   * This configuration defines all of your Analytics options. Because Stacks is fully-typed, you
   * may hover any of the options below and the definitions will be provided. In case you
   * have any questions, feel free to reach out via Discord or GitHub Discussions.
   */
  analytics: AnalyticsConfig

  /**
   * **Application Options**
   *
   * This configuration defines all of your Application options. Because Stacks is fully-typed,
   * you may hover any of the options below and the definitions will be provided. In case
   * you have any questions, feel free to reach out via Discord or GitHub Discussions.
   */
  app: AppConfig

  /**
   * **Auth Options**
   *
   * This configuration defines all of your Auth options. Because Stacks is fully-typed, you
   * may hover any of the options below and the definitions will be provided. In case
   * you have any questions, feel free to reach out via Discord or GitHub Discussions.
   */
  auth: AuthConfig

  /**
   * **CORS Options**
   *
   * Cross-origin resource sharing policy applied to API responses.
   * Configured via `config/cors.ts`. See {@link CorsConfig}.
   */
  cors?: CorsConfig

  /**
   * **Realtime Options**
   *
   * This configuration defines all of your Realtime options. Because Stacks is fully-typed,
   * you may hover any of the options below and the definitions will be provided. In case
   * you have any questions, feel free to reach out via Discord or GitHub Discussions.
   */
  realtime: RealtimeConfig

  /**
   * **Cache Options**
   *
   * This configuration defines all of your Cache options. Because Stacks is fully-typed, you
   * may hover any of the options below and the definitions will be provided. In case you
   * have any questions, feel free to reach out via Discord or GitHub Discussions.
   */
  cache: CacheConfig

  /**
   * **CLI / Binary Options**
   *
   * This configuration defines all of your Binary options. Because Stacks is fully-typed, you
   * may hover any of the options below and the definitions will be provided. In case you
   * have any questions, feel free to reach out via Discord or GitHub Discussions.
   */
  cli: BinaryConfig

  /**
   * **Cloud Options**
   *
   * This configuration defines all of your Cloud options. Because Stacks is fully-typed, you
   * may hover any of the options below and the definitions will be provided. In case you
   * have any questions, feel free to reach out via Discord or GitHub Discussions.
   */
  cloud: CloudConfig

  /**
   * **CMS Options**
   *
   * Top-level feature gate for the CMS bundle (Post / Page / Author /
   * Comment / Tag / Category models + content-edit dashboards).
   */
  cms: CmsConfig

  /**
   * **Commerce Options**
   *
   * Top-level feature gate for the commerce bundle plus storefront defaults.
   */
  commerce: CommerceConfig

  /**
   * **Compliance Options**
   *
   * The standard the app is held to (`false`, `'soc2'`, `'hipaa'` or `'gdpr'`). It only
   * fills in settings left unset; see `complianceDefault()` in
   * `@stacksjs/config`.
   */
  compliance: ComplianceConfig

  /**
   * **Dashboard Options**
   *
   * Top-level feature gate plus per-section visibility toggles for the
   * `buddy dev --dashboard` sidebar.
   */
  dashboard: DashboardConfig

  /**
   * **Database Options**
   *
   * This configuration defines all of your Database options. Because Stacks is fully-typed, you
   * may hover any of the options below and the definitions will be provided. In case you
   * have any questions, feel free to reach out via Discord or GitHub Discussions.
   */
  database: DatabaseConfig

  /**
   * **Debugbar Options**
   *
   * Controls `@stacksjs/debugbar`, the request inspector drawn at the foot of
   * each page in development. Nothing here can enable it in production.
   */
  debugbar: DebugbarConfig

  /**
   * **DNS Options**
   *
   * This configuration defines all of your DNS options. Because Stacks is fully-typed, you
   * may hover any of the options below and the definitions will be provided. In case you
   * have any questions, feel free to reach out via Discord or GitHub Discussions.
   */
  dns: DnsConfig

  /**
   * **Docs Options**
   *
   * This configuration defines all of your Docs options. Because Stacks is fully-typed, you
   * may hover any of the options below and the definitions will be provided. In case you
   * have any questions, feel free to reach out via Discord or GitHub Discussions.
   */
  docs: DocsConfig

  /**
   * **Email Options**
   *
   * This configuration defines all of your Email options. Because Stacks is fully-typed, you
   * may hover any of the options below and the definitions will be provided. In case you
   * have any questions, feel free to reach out via Discord or GitHub Discussions.
   */
  email: EmailConfig

  /**
   * **Feature Flag Options**
   *
   * Controls storage and missing-flag behavior for `@stacksjs/feature-flags`.
   */
  featureFlags: FeatureFlagsConfig

  /**
   * **Malware Options**
   *
   * Scanner driver, fail-closed behaviour, quarantine and per-surface switches
   * for `@stacksjs/malware`.
   */
  malware: MalwareConfig

  /**
   * **Maps Options**
   *
   * The geocoding driver `@stacksjs/maps` uses, and the tiles a map loads.
   */
  maps: MapsConfig

  /**
   * **Errors Options**
   *
   * This configuration defines all of your Errors options. Because Stacks is fully-typed, you
   * may hover any of the options below and the definitions will be provided. In case you
   * have any questions, feel free to reach out via Discord or GitHub Discussions.
   */
  errors: ErrorConfig

  /**
   * **Git Options**
   *
   * This configuration defines all of your Git options. Because Stacks is fully-typed, you
   * may hover any of the options below and the definitions will be provided. In case you
   * have any questions, feel free to reach out via Discord or GitHub Discussions.
   */
  git: GitConfig

  /**
   * **Hashing Options**
   *
   * This configuration defines all of your Hashing options. Because Stacks is fully-typed, you
   * may hover any of the options below and the definitions will be provided. In case you
   * have any questions, feel free to reach out via Discord or GitHub Discussions.
   */
  hashing: HashingConfig

  /**
   * **Images Options**
   *
   * This configuration defines all of your generated-imagery options — social
   * cards, App Store screenshots, and app icons. Because Stacks is fully-typed,
   * you may hover any of the options below and the definitions will be provided.
   * In case you have any questions, feel free to reach out via Discord or GitHub
   * Discussions.
   */
  images: ImagesConfig

  /**
   * **Library Options**
   *
   * This configuration defines all of your Library options. Because Stacks is fully-typed, you
   * may hover any of the options below and the definitions will be provided. In case you
   * have any questions, feel free to reach out via Discord or GitHub Discussions.
   */
  library: LibraryConfig

  /**
   * **Logging Options**
   *
   * This configuration defines all of your logging options. Because Stacks is fully-typed, you
   * may hover any of the options below and the definitions will be provided. In case you
   * have any questions, feel free to reach out via Discord or GitHub Discussions.
   */
  logging: LoggingConfig

  /**
   * **Marketing Options**
   *
   * Top-level feature gate for the marketing bundle (`/api/email/subscribe`,
   * `/api/contact`, Campaign / EmailList / SocialPost).
   */
  marketing: MarketingConfig

  /**
   * **Monitoring Options**
   *
   * Top-level feature gate for the monitoring bundle (Error model +
   * error-tracking views and actions).
   */
  monitoring: MonitoringConfig

  /**
   * **Notification Options**
   *
   * This configuration defines all of your Notification options. Because Stacks is fully-typed,
   * you may hover any of the options below and the definitions will be provided. In case
   * you have any questions, feel free to reach out via Discord or GitHub Discussions.
   */
  notification: NotificationConfig

  /**
   * **Payment Options**
   *
   * This configuration defines all of your Payment options. Because Stacks is fully-typed,
   * you may hover any of the options below and the definitions will be provided. In case
   * you have any questions, feel free to reach out via Discord or GitHub Discussions.
   */
  payment: PaymentConfig

  /**
   * **Ports**
   *
   * This configuration defines all of your Ports options. Because Stacks is fully-typed, you
   * may hover any of the options below and the definitions will be provided. In case you
   * have any questions, feel free to reach out via Discord or GitHub Discussions.
   */
  ports: Ports

  /**
   * **Queue Options**
   *
   * This configuration defines all of your Queue options. Because Stacks is fully-typed,
   * you may hover any of the options below and the definitions will be provided. In case
   * you have any questions, feel free to reach out via Discord or GitHub Discussions.
   */
  queue: QueueConfig

  /**
   * **SaaS Options**
   *
   * This configuration defines all of your SaaS options. Because Stacks is fully-typed,
   * you may hover any of the options below and the definitions will be provided. In case
   * you have any questions, feel free to reach out via Discord or GitHub Discussions.
   */
  saas: SaasConfig

  /**
   * **Search Engine Options**
   *
   * This configuration defines all of your Search Engine options. Because Stacks is fully-typed,
   * you may hover any of the options below and the definitions will be provided. In case
   * you have any questions, feel free to reach out via Discord or GitHub Discussions.
   */
  security: SecurityConfig

  /**
   * **Search Engine Options**
   *
   * This configuration defines all of your Search Engine options. Because Stacks is fully-typed,
   * you may hover any of the options below and the definitions will be provided. In case
   * you have any questions, feel free to reach out via Discord or GitHub Discussions.
   */
  searchEngine: SearchEngineConfig

  /**
   * **Services Options**
   *
   * This configuration defines all of your Services options. Because Stacks is fully-typed,
   * you may hover any of the options below and the definitions will be provided. In case
   * you have any questions, feel free to reach out via Discord or GitHub Discussions.
   */
  /**
   * **Server Options**
   *
   * How the views server behaves in the split views/API topology - notably
   * which requests it forwards to the API process. See {@link ServerConfig}.
   */
  server: ServerConfig

  /**
   * **Sites Options**
   *
   * Request-level multi-site tenancy: Host header -> Site resolution for
   * apps that serve many public properties (subdomains + custom domains)
   * from one deployment. See {@link SitesConfig}.
   */
  sites: SitesConfig

  /**
   * **Forms Options**
   *
   * Feature gate plus upload/spam settings for the form-builder bundle.
   */
  forms: FormsConfig

  /**
   * SMS provider, compliance, quiet-hour, and sender configuration.
   * Configured via `config/sms.ts`.
   */
  sms: SmsConfig

  /**
   * **Socials Options**
   *
   * This configuration defines which social accounts this application posts
   * as, and where each one's credentials come from. Because Stacks is
   * fully-typed, you may hover any of the options below and the definitions
   * will be provided. In case you have any questions, feel free to reach out
   * via Discord or GitHub Discussions.
   */
  socials: SocialsConfig

  services: ServicesConfig

  /**
   * **Filesystems Options**
   *
   * This configuration defines all of your Filesystem options. Because Stacks is fully-typed,
   * you may hover any of the options below and the definitions will be provided. In case
   * you have any questions, feel free to reach out via Discord or GitHub Discussions.
   */
  filesystems: FilesystemsConfig

  /**
   * **Team Members**
   *
   * This configuration defines all of your Team members. Because Stacks is fully-typed, you
   * may hover any of the options below and the definitions will be provided. In case you
   * have any questions, feel free to reach out via Discord or GitHub Discussions.
   */
  team: Team

  /**
   * **UI Options**
   *
   * This configuration defines all of your UI options. Because Stacks is fully-typed, you
   * may hover any of the options below and the definitions will be provided. In case you
   * have any questions, feel free to reach out via Discord or GitHub Discussions.
   */
  ui: UiConfig
}

export type StacksConfig = Partial<StacksOptions>

/** One problem a config file's `validate` export reports; `path` is relative to its section. */
export interface ConfigValidatorIssue {
  path?: string
  message: string
}

/** What a config file's `validate` export returns: nothing or `true` when the section is fine. */
export type ConfigValidatorResult = void | undefined | null | boolean | string | Array<string | ConfigValidatorIssue>

/**
 * The optional `validate` export of a `config/*.ts` file. It receives the
 * section the file exports and runs at boot with the framework's validators;
 * anything it reports stops the boot like a framework config issue.
 *
 *   export const validate: ConfigValidator<MapsConfig> = maps =>
 *     maps.engine ? undefined : 'engine is required'
 */
export type ConfigValidator<T = unknown> = (section: T) => ConfigValidatorResult | Promise<ConfigValidatorResult>

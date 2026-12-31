import type {
  AppConfig,
  AuthConfig,
  CacheConfig,
  CdnConfig,
  ChatConfig,
  CliConfig,
  CloudConfig,
  DatabaseConfig,
  DebugbarConfig,
  DependenciesConfig,
  DnsConfig,
  EmailConfig,
  FilesystemsConfig,
  FeatureFlagsConfig,
  MalwareConfig,
  GitConfig,
  HashingConfig,
  ImagesConfig,
  LibraryConfig,
  NotificationConfig,
  PaymentConfig,
  QueueConfig,
  SearchEngineConfig,
  SecurityConfig,
  ServicesConfig,
  SmsConfig,
  StacksConfig,
  StorageConfig,
  UiConfig,
} from '@stacksjs/types'
import { config } from './runtime'

export type LocalUrlType =
  | 'frontend'
  | 'backend'
  | 'api'
  | 'admin'
  | 'library'
  | 'email'
  | 'docs'
  | 'inspect'
  | 'desktop'

export async function localUrl(options: {
  domain?: string
  type?: LocalUrlType
  network?: boolean
  localhost?: boolean
  https?: boolean
} = {}): Promise<string> {
  const rawDomain = (options.domain ?? config.app.url ?? 'stacks').trim()
  const domain = rawDomain
    .replace(/^[a-z][a-z\d+\-.]*:\/\//i, '')
    .replace(/[/?#].*$/, '')
    .replace(/:\d+$/, '')
    || 'stacks'
  const type: LocalUrlType = options.type ?? 'frontend'
  const localhost = options.localhost ?? false
  const https = options.https
  const network = options.network
  let url = domain.replace(/\.[^.]+$/, '.localhost')

  // Dynamically import tunnel only when network mode is requested.
  // Keep the specifier non-literal so `bun build --minify` does not statically
  // bundle `localtunnels` into every module that imports `@stacksjs/config`.
  async function tunnel(port: number): Promise<string> {
    const tunnelPkg = ['@stacksjs', 'tunnel'].join('/')
    const { createLocalTunnel } = await import(tunnelPkg) as typeof import('@stacksjs/tunnel')
    return createLocalTunnel(port)
  }

  switch (type) {
    case 'frontend':
      if (network)
        return await tunnel(config.ports?.frontend || 3000)
      if (localhost)
        return `http://localhost:${config.ports?.frontend || 3000}`
      break
    case 'backend':
      if (network)
        return await tunnel(config.ports?.backend || 3001)
      if (localhost)
        return `http://localhost:${config.ports?.backend || 3001}`

      url = `api.${url}`
      break
    case 'api':
      if (network)
        return await tunnel(config.ports?.api || 3008)
      if (localhost)
        return `http://localhost:${config.ports?.api || 3008}`

      url = `api.${url}`
      break
    case 'admin':
      if (network)
        return await tunnel(config.ports?.admin || 3002)
      if (localhost)
        return `http://localhost:${config.ports?.admin || 3002}`

      url = `admin.${url}`
      break
    case 'library':
      if (network)
        return await tunnel(config.ports?.library || 3003)
      if (localhost)
        return `http://localhost:${config.ports?.library || 3003}`

      url = `libs.${url}`
      break
    case 'email':
      if (network)
        return await tunnel(config.ports?.email || 3005)
      if (localhost)
        return `http://localhost:${config.ports?.email || 3005}`

      url = `email.${url}`
      break
    case 'desktop':
      if (network)
        return await tunnel(config.ports?.desktop || 3004)
      if (localhost)
        return `http://localhost:${config.ports?.desktop || 3004}`

      url = `desktop.${url}`
      break
    case 'docs':
      if (network)
        return await tunnel(config.ports?.docs || 3006)
      if (localhost)
        return `http://localhost:${config.ports?.docs || 3006}`

      url = `docs.${url}`
      break
    case 'inspect':
      if (network)
        return await tunnel(config.ports?.inspect || 3007)
      if (localhost)
        return `http://localhost:${config.ports?.inspect || 3007}`

      url = `inspect.${url}`
      break
    default:
      if (localhost)
        return `http://localhost:${config.ports?.frontend || 3000}`
  }

  if (https)
    return `https://${url}`
  return `http://${url}`
}

export function defineStacksConfig(config: StacksConfig): StacksConfig {
  return config
}

export function defineApp(config: AppConfig): AppConfig {
  return config
}

export function defineAuth(config: AuthConfig): AuthConfig {
  return config
}

export function defineCache(config: CacheConfig): CacheConfig {
  return config
}

/**
 * `config/cloud.ts` is the largest config file in a Stacks application and the
 * one most worth having typed, and it was the one with no helper - along with
 * `auth`. Both types already existed; only the two-line functions were missing
 * (stacksjs/stacks#2581).
 */
export function defineCloud(config: CloudConfig): CloudConfig {
  return config
}

export function defineCdn(config: CdnConfig): CdnConfig {
  return config
}

export function defineChat(config: ChatConfig): ChatConfig {
  return config
}

export function defineCli(config: CliConfig): CliConfig {
  return config
}

export function defineDatabase(config: DatabaseConfig): DatabaseConfig {
  return config
}

export function defineDebugbar(config: DebugbarConfig): DebugbarConfig {
  return config
}

export function defineDependencies(config: DependenciesConfig): DependenciesConfig {
  return config
}

export function defineDns(config: DnsConfig): DnsConfig {
  return config
}

export function defineEmailConfig(config: EmailConfig): EmailConfig {
  return config
}

export function defineEmail(config: EmailConfig): EmailConfig {
  return config
}

export function defineGit(config: GitConfig): GitConfig {
  return config
}

export function defineHashing(config: HashingConfig): HashingConfig {
  return config
}

export function defineImages(config: ImagesConfig): ImagesConfig {
  return config
}

export function defineLibrary(config: LibraryConfig): LibraryConfig {
  return config
}

export function defineNotification(config: NotificationConfig): NotificationConfig {
  return config
}

export function definePayment(config: PaymentConfig): PaymentConfig {
  return config
}

export function defineQueue(config: QueueConfig): QueueConfig {
  return config
}

export function defineSearchEngine(config: SearchEngineConfig): SearchEngineConfig {
  return config
}

export function defineSecurity(config: SecurityConfig): SecurityConfig {
  return config
}

export function defineServices(config: ServicesConfig): ServicesConfig {
  return config
}

export function defineSms(config: SmsConfig): SmsConfig {
  return config
}

export function defineStorage(config: StorageConfig): StorageConfig {
  return config
}

export function defineFilesystems(config: FilesystemsConfig): FilesystemsConfig {
  return config
}

export function defineFeatureFlags(config: FeatureFlagsConfig): FeatureFlagsConfig {
  return config
}

export function defineMalware(config: MalwareConfig): MalwareConfig {
  return config
}

export function defineUi(config: UiConfig): UiConfig {
  return config
}

/**
 * Re-exported rather than redeclared. The local version took `Events` and
 * returned `Events`, which widens: the literal keys and listener names an
 * application writes were thrown away at the boundary, so `keyof typeof events`
 * came back as `string` and every consumer of the map was back to unchecked
 * names. `@stacksjs/events` owns the event types, and its version preserves
 * them.
 */
export { defineEvents } from '@stacksjs/events'

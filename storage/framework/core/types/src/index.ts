import type { StacksOptions } from './stacks'

/**
 * Augmentation target: every model this application has, by the name the ORM
 * exposes it under. Declared in the package entry so `declare module '@stacksjs/types'`
 * merges directly into `ModelNames`.
 */
// eslint-disable-next-line ts/no-empty-object-type -- augmentation target; empty by design
export interface ModelRegistry {}

/**
 * Augmentation target: maps every registered model name (`'Post'`, `'User'`, ...)
 * to its request field shape (attributes + camelCase aliases). Populated from
 * `storage/framework/auto-imports/models` with zero codegen.
 */
// eslint-disable-next-line ts/no-empty-object-type -- augmentation target; empty by design
export interface ModelFieldsRegistry {}

/**
 * Augmentation target: maps route-model-binding parameter names (`'post'`,
 * `'user'`, `'delivery_route'`, `'deliveryRoute'`, ...) to their hydrated
 * model record type. Populated from `storage/framework/auto-imports/models`
 * with zero codegen.
 */
// eslint-disable-next-line ts/no-empty-object-type -- augmentation target; empty by design
export interface BoundModelRegistry {}

/**
 * Augmentation target: maps declared gate names from `app/Gates.ts` to the
 * argument tuple each gate expects after the user. Populated in
 * `storage/framework/types/gates.d.ts` with zero codegen so `request.can()`,
 * `request.cannot()`, and `request.authorize()` check gate names and arguments.
 */
// eslint-disable-next-line ts/no-empty-object-type -- augmentation target; empty by design
export interface RequestGateRegistry {}

/**
 * Augmentation target: every table this application's models write to.
 * Declared in the package entry so `declare module '@stacksjs/types'` merges
 * directly into `TableNames`.
 */
// eslint-disable-next-line ts/no-empty-object-type -- augmentation target; empty by design
export interface TableRegistry {}

/**
 * Augmentation target: maps every searchable model's index name (`'posts'`,
 * `'products'`, ...) to its document row shape. Populated in
 * `storage/framework/types/models.d.ts` with zero codegen from models declaring
 * `traits: { useSearch: ... }`.
 */
// eslint-disable-next-line ts/no-empty-object-type -- augmentation target; empty by design
export interface SearchIndexRegistry {}

/**
 * Augmentation target: application-owned config namespaces (`config/*.ts`).
 * Declared in the package entry so `declare module '@stacksjs/types'` merges
 * directly into `LoadedConfig`.
 */
// eslint-disable-next-line ts/no-empty-object-type -- augmentation target; empty by design
export interface ConfigNamespaces {}

/**
 * **App config namespaces** (stacksjs/stacks#3582)
 *
 * What `config` from `@stacksjs/config` is: the framework's sections plus the app's own.
 */
export type LoadedConfig = StacksOptions & ConfigNamespaces

export * from './ai'
export * from './analytics'
export * from './api'
export * from './app'
export * from './auction'
export * from './auth'
export * from './oauth'
export * from './auto-imports'
export * from './binary'
export * from './buddy-bot'
// `./build` removed — exposed `vite` / `vite-ssg` types we no longer use
// (Stacks builds with Bun). The same applies to `./inspect`, `./pwa`,
// `./ssg`, and `./layout` which all wrapped vite-* plugins.
export * from './cache'
export * from './cdn'
export * from './chat'
export * from './cli'
export * from './cloud'
export * from './cms'
export * from './commands'
export * from './commerce'
export * from './components'
export * from './configure'
export * from './cors'
export * from './cron-jobs'
export * from './dashboard'
export * from './debugbar'
// Module-augments bun-query-builder's BrowserModelDefinition with the
// stacks `dashboard` slot. Importing this file (transitively via the
// barrel) is what makes `defineModel({ dashboard: {...} })` typecheck.
export * from './model-dashboard-augmentation'
export * from './database'
export * from './dependencies'
export * from './deploy'
export * from './dns'
export * from './docs'
export * from './email'
export * from './errors'
export * from './events'
export * from './exit-code'
export * from './file-systems'
export * from './forms'
export * from './feature-flags'
export * from './git'
export * from './hashing'
export * from './helpers'
export * from './i18n'
export * from './images'
export * from './library'
export * from './lint'
export * from './logging'
export * from './compliance'
export * from './malware'
export * from './maps'
export * from './manifest'
export * from './marketing'
export * from './model'
export * from './model-names'
export * from './monitoring'
export * from './desktop'
export * from './mobile'
export * from './notifications'
export * from './pages'
export * from './payments'
export * from './phone'
export * from './ports'
export * from './promise'
export * from './push'
export * from './queue'
export * from './reactivity'
export * from './realtime'
export * from './request'
export * from './response'
export * from './router'
export * from './saas'
export * from './scheduler'
export * from './search-engine'
export * from './security'
export * from './seo'
export * from './server'
export * from './services'
export * from './sites'
export * from './settings-config.ts'
export * from './sms'
export * from './socials'
export * from './stack-extensions'
export * from './stacks'
export * from './storage'
export * from './table-names'
export * from './tables'
export * from './team'
export * from './ui'

export * from './utils'
export * from './validators'

export * from './workflows'

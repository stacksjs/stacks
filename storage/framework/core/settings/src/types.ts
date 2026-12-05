export type SettingFieldKind = 'string' | 'number' | 'boolean' | 'json' | 'array'

export interface SettingFieldSchema<T = unknown> {
  type: SettingFieldKind
  default: T
  nullable?: boolean
  min?: number
  max?: number
  enum?: readonly T[]
  validate?: (value: T) => boolean | string
  description?: string
}

export type SettingsFieldMap = Record<string, SettingFieldSchema<any>>

/**
 * External schema adapter (compatible with Zod, ts-validation, or custom validators).
 */
export interface SettingsCustomSchema<T extends Record<string, unknown>> {
  defaults: T
  parse?: (input: unknown) => T
  safeParse?: (input: unknown) => { success: true, data: T } | { success: false, error: unknown }
  validate?: (input: unknown) => T | { valid: boolean, errors?: unknown, data?: T }
}

export type SettingsSchemaInput<T extends Record<string, unknown>> =
  | { [K in keyof T]: SettingFieldSchema<T[K]> }
  | SettingsCustomSchema<T>

export type InferSettingsValues<S> =
  S extends SettingsCustomSchema<infer T>
    ? T
    : S extends SettingsFieldMap
      ? { [K in keyof S]: S[K] extends SettingFieldSchema<infer V> ? V : unknown }
      : Record<string, unknown>

export interface DefineSettingsOptions<S> {
  schema: S
  /** Field names transparently encrypted with AES-256-GCM before storage. */
  encrypted?: ReadonlyArray<Extract<keyof InferSettingsValues<S>, string>>
  /** Cache TTL in milliseconds (0 disables caching; default: 60_000). */
  cacheTtl?: number
  /** When true, every read/write/forget requires a `tenantId`. */
  tenantScoped?: boolean
}

export interface SettingsDefinition<
  Group extends string = string,
  T extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly group: Group
  readonly schema: SettingsSchemaInput<T>
  readonly encrypted: readonly string[]
  readonly encryptedSet: ReadonlySet<string>
  readonly cacheTtl: number
  readonly tenantScoped: boolean
}

export interface SettingsRecord {
  group: string
  name: string
  tenantId: string
  payload: string
  encrypted: boolean
  updatedAt: string
}

export type SettingsSqlDialect = 'sqlite' | 'postgres' | 'mysql'

export interface SettingsSqlExecutor {
  dialect: SettingsSqlDialect
  query: <Row = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<Row[]> | Row[]
  execute: (sql: string, params?: unknown[]) => Promise<unknown> | unknown
}

export interface SettingsStore {
  ensureSchema?: () => Promise<void>
  getGroup: (group: string, tenantId: string) => Promise<SettingsRecord[]>
  get: (group: string, name: string, tenantId: string) => Promise<SettingsRecord | null>
  setMany: (records: SettingsRecord[]) => Promise<void>
  delete: (group: string, name: string, tenantId: string) => Promise<void>
  deleteGroup: (group: string, tenantId: string) => Promise<void>
}

export interface SettingsCache {
  get: <T = unknown>(key: string) => T | undefined | Promise<T | undefined>
  set: (key: string, value: unknown, ttlMs?: number) => void | Promise<void>
  delete: (key: string) => void | Promise<void>
  clear?: () => void | Promise<void>
}

export interface SettingsReadOptions {
  tenantId?: string
  bypassCache?: boolean
  encryptionKey?: string | Uint8Array
}

export interface SettingsWriteOptions {
  tenantId?: string
  actor?: string
  encryptionKey?: string | Uint8Array
}

export interface SettingsUpdateEvent {
  group: string
  tenantId?: string
  action: 'set' | 'forget'
  keys: string[]
  /** Values written, with every encrypted field replaced by `'[REDACTED]'`. */
  values: Record<string, unknown>
  actor?: string
  timestamp: string
}

export type SettingsUpdateListener = (event: SettingsUpdateEvent) => void | Promise<void>

export type SettingsEventDispatcher = (eventName: 'settings.updated', payload: SettingsUpdateEvent) => void | Promise<void>

export class SettingsError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SettingsError'
  }
}

export class SettingsValidationError extends SettingsError {
  readonly group: string
  readonly issues: readonly string[]

  constructor(group: string, issues: readonly string[]) {
    super(`Invalid settings for group "${group}": ${issues.join('; ')}`)
    this.name = 'SettingsValidationError'
    this.group = group
    this.issues = issues
  }
}

export class SettingsEncryptionError extends SettingsError {
  constructor(message: string) {
    super(message)
    this.name = 'SettingsEncryptionError'
  }
}

import type { SettingsRegistry } from './index'

/** Settings group name with autocomplete from augmented `SettingsRegistry`. */
// eslint-disable-next-line ts/no-empty-object-type
export type KnownSettingsGroup = (keyof SettingsRegistry & string) | (string & {})

/** Value shape for a registered settings group, or `Record<string, unknown>` when unregistered. */
export type SettingsGroupValues<G extends string> =
  G extends keyof SettingsRegistry ? SettingsRegistry[G] : Record<string, unknown>

export type SettingFieldKind = 'string' | 'number' | 'boolean' | 'json' | 'array'

interface BaseSettingFieldSchema<T> {
  default: T
  nullable?: boolean
  validate?(value: T): boolean | string
  description?: string
}

export interface StringSettingFieldSchema<T extends string | null = string> extends BaseSettingFieldSchema<T> {
  type: 'string'
  min?: number
  max?: number
  enum?: readonly Exclude<T, null>[]
}

export interface NumberSettingFieldSchema<T extends number | null = number> extends BaseSettingFieldSchema<T> {
  type: 'number'
  min?: number
  max?: number
  enum?: readonly Exclude<T, null>[]
}

export interface BooleanSettingFieldSchema<T extends boolean | null = boolean> extends BaseSettingFieldSchema<T> {
  type: 'boolean'
}

export interface ArraySettingFieldSchema<T extends readonly unknown[] | null = readonly unknown[]> extends BaseSettingFieldSchema<T> {
  type: 'array'
  min?: number
  max?: number
}

export interface JsonSettingFieldSchema<T = unknown> extends BaseSettingFieldSchema<T> {
  type: 'json'
}

export type SettingFieldSchema<T = unknown> =
  | StringSettingFieldSchema<Extract<T, string | null> extends never ? string | null : Extract<T, string | null>>
  | NumberSettingFieldSchema<Extract<T, number | null> extends never ? number | null : Extract<T, number | null>>
  | BooleanSettingFieldSchema<Extract<T, boolean | null> extends never ? boolean | null : Extract<T, boolean | null>>
  | ArraySettingFieldSchema<Extract<T, readonly unknown[] | null> extends never ? readonly unknown[] | null : Extract<T, readonly unknown[] | null>>
  | JsonSettingFieldSchema<T>

export type SettingsFieldMap = Record<string, SettingFieldSchema<unknown>>

/**
 * External schema adapter (compatible with Zod, ts-validation, or custom validators).
 */
export interface SettingsCustomSchema<T extends Record<string, unknown> = Record<string, unknown>> {
  defaults: T
  parse?: (input: unknown) => T
  safeParse?: (input: unknown) => { success: true, data: T } | { success: false, error: unknown }
  validate?: (input: unknown) => T | { valid: true, data?: T } | { valid: false, errors?: unknown }
}

export type SettingsSchemaInput<T extends Record<string, unknown>> =
  | { [K in keyof T]: SettingFieldSchema<T[K]> }
  | SettingsCustomSchema<T>

type WidenSettingLiteral<T> =
  T extends string ? string
    : T extends number ? number
      : T extends boolean ? boolean
        : T extends readonly (infer U)[] ? WidenSettingLiteral<U>[]
          : T extends Record<string, unknown> ? { -readonly [K in keyof T]: WidenSettingLiteral<T[K]> }
            : T

type InferFieldBaseValue<F> =
  F extends { enum: readonly (infer E)[] }
    ? E
    : F extends { default: infer V }
      ? WidenSettingLiteral<V>
      : unknown

type InferFieldValue<F> =
  F extends { nullable: true }
    ? InferFieldBaseValue<F> | null
    : InferFieldBaseValue<F>

export type InferSettingsValues<S> =
  S extends SettingsCustomSchema<infer T>
    ? T
    : S extends SettingsFieldMap
      ? { -readonly [K in keyof S]: InferFieldValue<S[K]> }
      : Record<string, unknown>

export interface DefineSettingsOptions<S, TenantScoped extends boolean = false> {
  schema: S
  /** Field names transparently encrypted with AES-256-GCM before storage. */
  encrypted?: ReadonlyArray<Extract<keyof InferSettingsValues<S>, string>>
  /** Cache TTL in milliseconds (0 disables caching; default: 60_000). */
  cacheTtl?: number
  /** When true, every read/write/forget requires a `tenantId`. */
  tenantScoped?: TenantScoped
}

export interface SettingsDefinition<
  Group extends string = string,
  T extends Record<string, unknown> = Record<string, unknown>,
  TenantScoped extends boolean = boolean,
> {
  readonly group: Group
  readonly schema: SettingsSchemaInput<T>
  readonly encrypted: readonly Extract<keyof T, string>[]
  readonly encryptedSet: ReadonlySet<string>
  readonly cacheTtl: number
  readonly tenantScoped: TenantScoped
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
  query: <Row = Record<string, unknown>>(sql: string, params?: readonly unknown[]) => Promise<Row[]> | Row[]
  execute: (sql: string, params?: readonly unknown[]) => Promise<unknown> | unknown
}

export interface SettingsStore {
  ensureSchema?: () => Promise<void>
  getGroup: (group: string, tenantId: string) => Promise<SettingsRecord[]>
  get: (group: string, name: string, tenantId: string) => Promise<SettingsRecord | null>
  setMany: (records: readonly SettingsRecord[]) => Promise<void>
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

export interface TenantSettingsReadOptions extends SettingsReadOptions {
  tenantId: string
}

export type SettingsReadOptionsArg<TenantScoped extends boolean> =
  [TenantScoped] extends [true] ? [options: TenantSettingsReadOptions] : [options?: SettingsReadOptions]

export interface SettingsWriteOptions {
  tenantId?: string
  actor?: string
  encryptionKey?: string | Uint8Array
}

export interface TenantSettingsWriteOptions extends SettingsWriteOptions {
  tenantId: string
}

export type SettingsWriteOptionsArg<TenantScoped extends boolean> =
  [TenantScoped] extends [true] ? [options: TenantSettingsWriteOptions] : [options?: SettingsWriteOptions]

export type SettingsUpdateAction = 'set' | 'forget'

export interface SettingsUpdateEvent {
  group: KnownSettingsGroup
  tenantId?: string
  action: SettingsUpdateAction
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

import type { DashboardModelOptions } from '@stacksjs/types'

export interface DashboardValidationRule {
  name?: string
  isRequired?: boolean
  allowedValues?: readonly unknown[]
  min?: number
  max?: number
  validate?: (value: unknown) => { valid?: boolean, errors?: Array<{ code?: string, message?: string }> }
}

export interface DashboardModelAttributeDef {
  type?: string
  fillable?: boolean
  guarded?: boolean
  hidden?: boolean
  sensitive?: boolean
  encrypted?: boolean
  required?: boolean
  nullable?: boolean
  unique?: boolean
  default?: unknown
  order?: number
  validation?: {
    rule?: DashboardValidationRule
    message?: Record<string, string>
  }
}

export interface DashboardQueryGroup {
  whereRaw: (sql: string, ...params: unknown[]) => DashboardQueryGroup
  orWhereRaw: (sql: string, ...params: unknown[]) => DashboardQueryGroup
  where: (...args: unknown[]) => DashboardQueryGroup
  orWhere: (...args: unknown[]) => DashboardQueryGroup
}

export interface DashboardModelQuery {
  where: (...args: unknown[]) => DashboardModelQuery
  whereIn: (column: string, values: unknown[]) => DashboardModelQuery
  whereGroup: (fn: (group: DashboardQueryGroup) => DashboardQueryGroup) => DashboardModelQuery
  whereRaw: (sql: string, ...params: unknown[]) => DashboardModelQuery
  orWhereRaw: (sql: string, ...params: unknown[]) => DashboardModelQuery
  orderBy: (column: string, direction?: 'asc' | 'desc') => DashboardModelQuery
  orderByDesc: (column: string) => DashboardModelQuery
  take: (limit: number) => DashboardModelQuery
  limit: (limit: number) => DashboardModelQuery
  skip: (offset: number) => DashboardModelQuery
  offset: (offset: number) => DashboardModelQuery
  count: () => Promise<number> | number
  get: () => Promise<unknown[]> | unknown[]
  first: () => Promise<unknown> | unknown
}

export interface DashboardModelRecord {
  attributes?: Record<string, unknown>
  delete?: () => Promise<unknown> | unknown
  update?: (data: Record<string, unknown>) => Promise<unknown> | unknown
  save?: () => Promise<unknown> | unknown
  [key: string]: unknown
}

export interface DashboardModelLike {
  readonly name?: string
  readonly table?: string
  readonly primaryKey?: string
  readonly autoIncrement?: boolean
  readonly attributes?: Readonly<Record<string, DashboardModelAttributeDef>>
  readonly traits?: {
    readonly useUuid?: unknown
    readonly useTimestamps?: unknown
    readonly timestampable?: unknown
    readonly useSoftDeletes?: unknown
    readonly softDeletable?: unknown
    readonly useAuth?: unknown
    readonly authenticatable?: unknown
    readonly useSearch?: unknown
    readonly useApi?: unknown
    readonly gdpr?: unknown
    readonly [key: string]: unknown
  }
  readonly dashboard?: DashboardModelOptions & Record<string, unknown>
  readonly indexes?: readonly { readonly name?: unknown, readonly columns?: unknown, readonly unique?: unknown }[]
  readonly belongsTo?: unknown
  readonly hasMany?: unknown
  readonly hasOne?: unknown
  readonly belongsToMany?: unknown
  getDefinition?: () => DashboardModelLike
  query?: () => DashboardModelQuery
  where?: (...args: unknown[]) => DashboardModelQuery
  orderByDesc?: (column: string) => DashboardModelQuery
  find?: (id: number | string) => Promise<DashboardModelRecord | null | undefined> | DashboardModelRecord | null | undefined
  create?: (data: Record<string, unknown>) => Promise<DashboardModelRecord> | DashboardModelRecord
  update?: (id: number | string, data: Record<string, unknown>) => Promise<DashboardModelRecord | null | undefined> | DashboardModelRecord | null | undefined
  delete?: (id: number | string) => Promise<unknown> | unknown
  destroy?: (id: number | string) => Promise<unknown> | unknown
  count?: () => Promise<number> | number
}

export interface WritableDashboardModel extends DashboardModelLike {
  find: (id: number | string) => Promise<DashboardModelRecord | null | undefined> | DashboardModelRecord | null | undefined
  create: (data: Record<string, unknown>) => Promise<DashboardModelRecord> | DashboardModelRecord
  update: (id: number | string, data: Record<string, unknown>) => Promise<DashboardModelRecord | null | undefined> | DashboardModelRecord | null | undefined
  delete: (id: number | string) => Promise<unknown> | unknown
}

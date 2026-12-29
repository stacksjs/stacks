import type { FeatureFlagRegistry } from './index'

export type FeatureScalar = boolean | string | number | null

// eslint-disable-next-line ts/no-empty-object-type
export type KnownFeatureName = (keyof FeatureFlagRegistry & string) | (string & {})

export type FeatureValueFor<N extends string> =
  N extends keyof FeatureFlagRegistry ? FeatureFlagRegistry[N] : FeatureValue

export type FeatureValue =
  | FeatureScalar
  | { [key: string]: FeatureValue }
  | FeatureValue[]

export type FeatureScope = unknown

export interface FeatureScopeKeyProvider {
  featureFlagScope: string | number | (() => string | number)
  featureFlagType?: string | (() => string)
}

export interface FeatureContext<Scope = FeatureScope> {
  name: string
  scope: Scope
  scopeKey: string
}

export type FeatureResolver<Scope = FeatureScope, TValue extends FeatureValue = FeatureValue> = (
  scope: Scope,
  context: FeatureContext<Scope>,
) => TValue | Promise<TValue>

export type FeatureDefinition<Scope = FeatureScope, TValue extends FeatureValue = FeatureValue> =
  | TValue
  | FeatureResolver<Scope, TValue>

export type FeatureAllValues = [keyof FeatureFlagRegistry] extends [never]
  ? Record<string, FeatureValue>
  : { [K in keyof FeatureFlagRegistry]?: FeatureFlagRegistry[K] } & Record<string, FeatureValue | undefined>

export type FeatureDefinitionsMap = {
  [K in keyof FeatureFlagRegistry]?: FeatureDefinition<FeatureScope, FeatureFlagRegistry[K]>
} & Record<string, FeatureDefinition>

export type FeatureEvaluationSource = 'stored' | 'resolver' | 'missing' | 'override' | 'rollout'

export interface FeatureAssignmentOptions {
  /** When the decision lapses; the scope's definition (or rollout) applies again after it. Must be in the future. */
  expiresAt?: Date | string | number | null
}

export interface FeatureRolloutOptions<TValue extends FeatureValue = FeatureValue> extends FeatureAssignmentOptions {
  /** The value scopes inside the rollout get (default `true`). */
  value?: TValue
}

/** An operator's decision for one scope, as `activate`/`deactivate` stored it. */
export interface FeatureAssignment<TValue extends FeatureValue = FeatureValue> {
  scopeKey: string
  value: TValue
  expiresAt: Date | null
}

/** A flag's runtime rollout, as `rollout()` stored it. */
export interface FeatureRollout<TValue extends FeatureValue = FeatureValue> {
  percentage: number
  value: TValue
  expiresAt: Date | null
}

export interface FeatureRuleOperators {
  eq?: unknown
  neq?: unknown
  in?: readonly unknown[]
  notIn?: readonly unknown[]
  startsWith?: string
  endsWith?: string
  contains?: unknown
  gt?: number
  gte?: number
  lt?: number
  lte?: number
  matches?: RegExp | string
}

export type FeatureMissingBehavior = 'false' | 'throw'

export type FeatureSqlDialect = 'sqlite' | 'mysql' | 'postgres'

export type FeatureEvaluationListener = (evaluation: FeatureEvaluation) => void | Promise<void>

export interface FeatureAllCondition {
  all: readonly FeatureRuleCondition[]
}

export interface FeatureAnyCondition {
  any: readonly FeatureRuleCondition[]
}

export type FeatureRuleLeaf = Record<string, FeatureRuleOperators | FeatureScalar>

export type FeatureRuleCondition =
  | FeatureRuleLeaf
  | FeatureAllCondition
  | FeatureAnyCondition

export interface FeatureTargetingRule<TValue extends FeatureValue = FeatureValue> {
  when: FeatureRuleCondition
  value?: TValue
  /** Optional percentage rollout [0, 100] applied only to scopes matching `when`. */
  percentage?: number
  /** Alias for `percentage`. */
  rollout?: number
}

export type FeatureTargetingInput<TValue extends FeatureValue = FeatureValue> =
  | FeatureRuleCondition
  | FeatureTargetingRule<TValue>

export interface FeatureTargetingOptions<TValue extends FeatureValue = FeatureValue> {
  /** Optional fallback percentage rollout [0, 100] when no targeting rule matches. */
  fallbackPercentage?: number
  /** Optional fallback value returned when neither rules nor fallbackPercentage match (default `false`). */
  fallbackValue?: TValue
  /** Value returned when a condition without an explicit `value` matches (default `true`). */
  matchValue?: TValue
}

export interface FeatureEvaluation<Scope = FeatureScope> extends FeatureContext<Scope> {
  value: FeatureValue
  source: FeatureEvaluationSource
}

export interface FeatureLookupPair {
  name: string
  scope: string
}

export interface FeatureLookupResult {
  name: string
  scope: string
  value: FeatureValue | undefined
}

export type FeatureLoadInput =
  | readonly KnownFeatureName[]
  | Partial<Record<KnownFeatureName, FeatureScope | readonly FeatureScope[]>>

export interface DiscoverableFeature<Scope = FeatureScope, TValue extends FeatureValue = FeatureValue> extends FeatureDefinitionOptions {
  name?: string
  resolve: (scope: Scope, context?: FeatureContext<Scope>) => TValue | Promise<TValue>
}

export interface FeatureDefinitionOptions {
  /** What the flag changes, for people reading a list of flags. */
  description?: string
  /**
   * Whether `rollout()` may turn it on for a share of scopes (default true).
   * False for a flag that should only ever be decided scope by scope.
   */
  rollout?: boolean
}

/** A defined flag, as `flags()` lists it. */
export interface FeatureInfo {
  name: string
  description: string | null
  rollout: boolean
}

export interface FeatureDriver {
  get: (name: string, scopeKey: string) => Promise<FeatureValue | undefined>
  /**
   * Fetch multiple `(name, scope)` pairs in one batch to avoid N+1 queries.
   * Optional: managers fall back to parallel `get()` calls when absent.
   */
  getMany?: (pairs: readonly FeatureLookupPair[]) => Promise<FeatureLookupResult[]>
  set: (name: string, scopeKey: string, value: FeatureValue) => Promise<void>
  /**
   * Store `value` unless one is already stored, and return the stored value.
   * A first resolution goes through it, so two processes resolving the same
   * scope at once keep the same answer. Optional: without it the manager
   * uses `set`, and the later of two racing resolutions wins.
   */
  add?: (name: string, scopeKey: string, value: FeatureValue) => Promise<FeatureValue>
  /** Atomically remove an expired row only if its stored value still matches. */
  deleteIfUnchanged?: (name: string, scopeKey: string, expected: FeatureValue) => Promise<void>
  delete: (name: string, scopeKey: string) => Promise<void>
  deleteForAllScopes: (names?: readonly string[]) => Promise<void>
  clear: () => Promise<void>
  stored: (scopeKey: string) => Promise<Record<string, FeatureValue>>
  /**
   * Every stored value of one feature, keyed by scope. Optional: without it
   * `assignments()` cannot list which scopes an operator decided for.
   */
  scopes?: (name: string) => Promise<Record<string, FeatureValue>>
}

export type FeatureDriverFactory = () => FeatureDriver | Promise<FeatureDriver>

export interface FeatureFlagManagerOptions {
  driver?: FeatureDriver | FeatureDriverFactory
  missing?: FeatureMissingBehavior
  scopeResolver?: (scope: FeatureScope) => string
  /** The clock expiries are read against, in epoch milliseconds (default `Date.now`). */
  now?: () => number
  /**
   * Discover feature classes and objects in a directory before the first
   * read: `true` for `app/Features` under the working directory, or a path.
   * The global `Feature` facade discovers `app/Features`.
   */
  discover?: boolean | string
}

export interface DatabaseFeatureFlagDriverOptions {
  table?: string
  autoCreate?: boolean
  dialect?: FeatureSqlDialect
}

export interface FeatureSelectQuery {
  where(column: string, op: string, value: unknown): FeatureSelectQuery
  whereIn?(column: string, values: readonly unknown[]): FeatureSelectQuery
  select(columns: readonly string[]): FeatureSelectQuery
  execute(): Promise<unknown[]>
  executeTakeFirst(): Promise<unknown>
}

export interface FeatureInsertQuery {
  values(row: Record<string, unknown>): FeatureInsertQuery
  execute(): Promise<unknown>
}

export interface FeatureUpdateQuery {
  set(values: Record<string, unknown>): FeatureUpdateQuery
  where(column: string, op: string, value: unknown): FeatureUpdateQuery
  execute(): Promise<unknown>
  executeTakeFirst?(): Promise<unknown>
}

export interface FeatureDeleteQuery {
  where(column: string, op: string, value: unknown): FeatureDeleteQuery
  execute(): Promise<unknown>
  executeTakeFirst?(): Promise<unknown>
}

export type FeatureUnsafeStatement = Promise<unknown> | { execute(): Promise<unknown> }

export interface FeatureDatabaseClient {
  selectFrom(table: string): FeatureSelectQuery
  insertInto(table: string): FeatureInsertQuery
  upsert?: (table: string, rows: Record<string, string>[], conflictColumns: string[], mergeColumns: string[]) => unknown
  updateTable(table: string): FeatureUpdateQuery
  deleteFrom(table: string): FeatureDeleteQuery
  unsafe?(sql: string): FeatureUnsafeStatement
}

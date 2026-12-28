import type { Faker } from '@stacksjs/faker'
import type { ValidationType } from '@stacksjs/ts-validation'
import type { ModelNames, TableNames } from '@stacksjs/types'
import type { DeepPartial } from '.'
import type { DashboardModelOptions } from './dashboard'
import type { SearchOptions } from './search-engine'

/**
 * Model definition type - compatible with bun-query-builder
 *
 * Models can be defined in app/Models/ (userland; overrides defaults by name)
 * or storage/framework/defaults/app/Models/ (framework defaults), and are used
 * to generate the ORM classes, migrations, and API routes.
 */
export type Model = Partial<ModelOptions>

export type OnForeignKeyAction = 'cascade' | 'set null' | 'restrict' | 'no action'

export interface ForeignKeyConfig {
  table: string
  column?: string
  onDelete?: OnForeignKeyAction
  onUpdate?: OnForeignKeyAction
  nullable?: boolean
}

export interface BaseRelation {
  foreignKey?: string
  relationName?: string
  /**
   * What happens to this row when the row it points at is deleted.
   *
   * The database enforces it, which is the point: an application that deletes
   * a parent and then its children has to get the order right in every place
   * it deletes, forever, and the one it misses leaves rows nothing can reach.
   * `'cascade'` on the relation is the same rule written once, and the server
   * applies it to deletes the application never made - a manual `DELETE`, a
   * restore, another service sharing the database.
   *
   * Left undefined the database's default applies, which is `NO ACTION`: the
   * delete is refused while a child still points at the row.
   *
   * Not for a polymorphic pair (`commentable_id` beside `commentable_type`).
   * There is no foreign key on those - the constraint would name one table and
   * reject every row pointing at another - so there is nothing to cascade.
   */
  onDelete?: OnForeignKeyAction
  /** The same for an update to the referenced key. Rare: primary keys are not usually rewritten. */
  onUpdate?: OnForeignKeyAction
}

export interface Relation<T = string> extends BaseRelation {
  model: T
}

export interface HasOne<T = string> extends Array<Relation<T>> {}

export interface MorphTo {
  name: string
}

export interface MorphOne<T = string> extends BaseRelation {
  model: T
  morphName?: string
  type?: string
  id?: string
}

export interface MorphMany<T = string> extends MorphOne<T> {}

export interface HasMany<T = string> extends Array<Relation<T>> {}
export interface BelongsTo<T = string> extends Array<Relation<T>> {}

export interface HasOneThrough<T = string> extends Array<BaseHasOneThrough<T> | T> {}

export interface BaseBelongsToMany<T = string> {
  model: T
  firstForeignKey?: string
  secondForeignKey?: string
  pivotTable?: string
}

export interface PivotColumnAttribute {
  default?: string | number | boolean | Date
  nullable?: boolean
  validation?: {
    rule: ValidationType
    message?: ValidatorMessage
  }
}

export interface PivotConfig {
  columns?: Record<string, PivotColumnAttribute>
  timestamps?: boolean
  uniques?: string[][]
}

export interface BelongsToManyConfig<T = string> {
  model: T
  through?: T
  table?: string
  foreignKey?: string
  relatedKey?: string
  pivot?: PivotConfig
}

export type BelongsToMany<T = string>
  = Array<BaseBelongsToMany<T> | T>
    | Record<string, T | BelongsToManyConfig<T>>

export interface BaseHasOneThrough<T = string> {
  model: T
  through: T
  foreignKey?: string
  throughForeignKey?: string
  relationName?: string
}

export interface BaseHasManyThrough<T = string> {
  model: T
  through: T
  foreignKey?: string
  throughForeignKey?: string
  relationName?: string
}

export interface HasManyThrough<T = string> extends Array<BaseHasManyThrough<T> | T> {}

export interface MorphToMany<T = string> extends Array<T> {}

export interface MorphedByMany<T = string> extends Array<T> {}

export interface FieldArrayElement {
  entity: string
  charValue?: string | null
  // Add other properties as needed
}

export interface ModelElement {
  field: string
  default: string | number | boolean | Date | undefined | null
  unique: boolean
  fillable: boolean
  hidden: boolean
  required: boolean
  fieldArray: FieldArrayElement | null
}

export interface UserAuthOptions {
  useTwoFactor?: boolean
  usePasskey?: boolean
}
export interface LikeableOptions {
  table?: string
  foreignKey?: string
}

/**
 * Vindex types a column vindex may use.
 *
 * A vindex is Vitess's index from a column value to a shard. `hash` is the
 * general-purpose choice for integer keys and the default here; `xxhash`
 * suits non-integer keys; `binary`/`binary_md5` and `unicode_loose_md5`
 * apply to string keys where ordering or case-folding matters.
 */
export type VindexType =
  | 'hash'
  | 'xxhash'
  | 'binary'
  | 'binary_md5'
  | 'unicode_loose_md5'

/**
 * Per-model sharding declaration, read by `buddy generate:vschema`.
 */
export interface ShardingOptions {
  /**
   * Column whose value decides the shard. Rows sharing a value land on the
   * same shard, which is what keeps a join between related tables from
   * scattering across the cluster.
   */
  column?: string
  /** Vindex type mapping that column to a shard. Defaults to `hash`. */
  vindex?: VindexType
  /**
   * Keep this table whole on every shard instead of splitting it.
   *
   * The right choice for small reference tables (countries, currencies,
   * feature flags) that are joined against constantly: splitting them
   * would make every such join a scatter-gather, while duplicating a few
   * hundred rows costs nothing.
   */
  unsharded?: boolean
  /**
   * Sequence table backing this table's primary key.
   *
   * A sharded keyspace cannot use AUTO_INCREMENT, so a table that still
   * wants server-generated integer ids names a sequence living in an
   * unsharded keyspace. Models using `useUuid` do not need this — the
   * application generates the key.
   */
  sequence?: string
}

type ActionPath = string
type ActionName = string
type Action = ActionPath | ActionName | undefined

export type ApiRoutes = 'index' | 'show' | 'store' | 'update' | 'destroy'

export type SocialProviders = 'google' | 'github' | 'apple' | 'twitter' | 'facebook'

export interface SeedOptions {
  count: number
  /**
   * Fixed rows merged over factory output for the first N entries (N = fixtures.length).
   * Keys use model attribute names (camelCase); stored as snake_case columns.
   */
  fixtures?: Array<Record<string, unknown>>
  /**
   * Models this one's factories `pick()` rows from, seeded before it the way a
   * `belongsTo` parent is. Needed for a reference `belongsTo` cannot declare,
   * such as a polymorphic `subject_id`.
   */
  after?: string[]
}

/** Which attributes `traits.useActivityLog` records. See the trait's docblock. */
interface ActivityLogOption {
  /** Record only these. Wins over `include` when both are given. */
  logOnly?: string[]
  /** Spatie's spelling of `logOnly`. */
  include?: string[]
  /** Drop these, after the selection above. */
  exclude?: string[]
}

export interface Relations {
  hasOne: HasOne<ModelNames> | ModelNames[]
  hasMany: HasMany<ModelNames> | ModelNames[]
  belongsTo: BelongsTo<ModelNames> | ModelNames[]
  belongsToMany: BelongsToMany<ModelNames>
}

export type SocialOptions = SocialProviders[]

/**
 * Middleware for the auto-generated REST routes.
 *
 * Omit it and both reads and writes get `auth` — an undeclared read route is
 * how a customer list leaks (stacksjs/stacks#2224). A flat list applies to
 * both sides; the split form states them separately, which is the only way to
 * express the common "public catalog, authenticated writes" shape; and an
 * ability name overrides the side it belongs to, which is the only way to say
 * "may create, may not delete" (stacksjs/stacks#2883):
 *
 * ```ts
 * middleware: ['auth']                        // both sides
 * middleware: []                              // both sides public (warns at boot)
 * middleware: { read: [], write: ['auth'] }   // public reads, guarded writes
 * middleware: { destroy: ['auth', 'role:admin'] }   // only deletes need the role
 * middleware: { write: ['auth'], destroy: ['auth', 'role:admin'] }  // both at once
 * ```
 *
 * `read` covers `index` and `show`, `write` covers `store`, `update` and
 * `destroy`, and `destroy` covers bulk-delete along with the single delete.
 * An omitted side falls back to `auth` rather than to public, and so does an
 * ability whose side is omitted too - declaring one ability never widens
 * another.
 */
export type ApiMiddleware =
  | string
  | readonly string[]
  | (
    { read?: string | readonly string[], write?: string | readonly string[] }
    & { [ability in ApiRoutes]?: string | readonly string[] }
  )

export interface ApiSettings {
  uri: string
  /** Path segment placed after /api and before the resource URI. */
  prefix: string
  middleware: ApiMiddleware
  /** Sensitive attributes authenticated callers may request with `?fields=`. */
  sensitiveFields?: string[]
  routes:
    | {
      [key in ApiRoutes]: Action
    }
    | string[]
  openApi: boolean
}

type ApiOptions = DeepPartial<ApiSettings>

export interface TimestampOptions {
  createdAt?: string // defaults to 'created_at'
  updatedAt?: string
  deletedAt?: string
}

interface ValidatorMessage {
  [key: string]: string
}

export interface SoftDeleteOptions {
  deletedAt?: string // defaults to 'deleted_at' & can be used for localized tables
}

export interface ModelReadAuditOptions {
  /** Record access through generated API and dashboard model reads. */
  reads?: boolean
}

interface Base {}

/**
 * Model.
 */
export interface ModelOptions extends Base {
  /**
   * The name of the model.
   *
   * @default string - The file name of the model.
   */
  name: string // defaults to the file name of the model
  description?: string // defaults to the file name of the model
  table?: string // defaults to the lowercase, plural name of the model name (or the name of the model file)
  primaryKey?: string // defaults to `id`
  audit?: ModelReadAuditOptions
  autoIncrement?: boolean // defaults to true
  /** Reviewed model-owned PostgreSQL prerequisites, emitted by native migration generation. */
  databaseExtensions?: readonly 'vector'[]
  indexes?: CompositeIndex[]
  /**
   * Generic dashboard exposure and sidebar presentation for this model.
   *
   * The full shape is {@link DashboardModelOptions}, which model discovery has
   * always read (`m.dashboard?.icon`, `m.dashboard?.label`, `m.dashboard?.roles`
   * in `defaults/resources/functions/dashboard/sidebar.ts`). Only `highlight`
   * was declared here, so a model that set an icon or a label got what it asked
   * for at runtime and a type error at the same time.
   */
  dashboard?: DashboardModelOptions

  traits?: {
    useUuid?: boolean // defaults to false
    useTimestamps?: boolean | TimestampOptions // defaults to true
    timestampable?: boolean | TimestampOptions // useTimestamps alias
    useSoftDeletes?: boolean | SoftDeleteOptions // defaults to false
    softDeletable?: boolean | SoftDeleteOptions // useSoftDeletes alias
    categorizable?: boolean // defaults to false
    taggable?: boolean // defaults to false
    useMessaging?: boolean
    commentable?: boolean // defaults to false
    useAuth?: boolean | UserAuthOptions // defaults to false
    authenticatable?: boolean | UserAuthOptions // useAuth alias
    /**
     * Seed this model's table from its per-attribute `factory` functions when
     * `./buddy seed` runs. `{ count }` sets how many rows, `{ fixtures }`
     * pins specific rows over the generated ones.
     */
    useSeeder?: boolean | SeedOptions // defaults to a count of 10
    seedable?: boolean | SeedOptions // useSeeder alias
    useSearch?: boolean | SearchOptions // defaults to false
    useSocials?: SocialOptions // defaults to false
    searchable?: boolean | SearchOptions // useSearch alias
    useApi?: ApiOptions | boolean
    observe?: string[] | boolean
    billable?: boolean
    /**
     * Write an `activities` row per create, update and delete.
     *
     * A readable feed - what happened, to which record, by whom, from where -
     * as distinct from `useAudit`, which writes `model_audits` rows carrying an
     * old/new diff for forensics. A model may declare both.
     *
     * `true` records every attribute but the model's `hidden` ones and the
     * shared sensitive-field denylist. The object form narrows it: `logOnly`
     * (or Spatie's `include`) records only what it names, `exclude` drops what
     * it names afterwards. Neither can pull a hidden attribute back in.
     */
    useActivityLog?: boolean | ActivityLogOption

    likeable?: boolean | LikeableOptions

    /** Whose data the rows are, what erasure does to them, and how long they are kept. */
    gdpr?: GdprTraitOptions

    /**
     * How this table is sharded, for engines that shard (Vitess).
     *
     * Ignored entirely on single-node dialects, so declaring it costs
     * nothing on SQLite/MySQL/Postgres. `buddy generate:vschema` reads it to
     * emit the keyspace VSchema.
     *
     * Usually you do not need it: the generator derives a sharding column
     * from the relationship graph, putting a child table on the same shard
     * as its parent so a join between them does not scatter. Set this when
     * the derived choice is wrong — most often on a table that should be
     * replicated to every shard instead of split across them.
     */
    sharding?: ShardingOptions
  }

  attributes?: AttributesElements

  // relationships
  hasOne?: HasOne<ModelNames> | ModelNames[]

  hasMany?: HasMany<ModelNames> | ModelNames[]

  belongsTo?: BelongsTo<ModelNames> | ModelNames[]

  belongsToMany?: BelongsToMany<ModelNames>

  hasOneThrough?: HasOneThrough<ModelNames> | ModelNames[]

  hasManyThrough?: HasManyThrough<ModelNames> | ModelNames[]

  morphOne?: MorphOne<ModelNames> | ModelNames

  morphMany?: MorphMany<ModelNames>[] | ModelNames[]

  morphTo?: MorphTo

  morphToMany?: MorphToMany<ModelNames> | ModelNames[]

  morphedByMany?: MorphedByMany<ModelNames> | ModelNames[]

  scopes?: {
    [key: string]: { bivarianceHack(value: unknown, ...args: never[]): unknown }['bivarianceHack']
  }

  get?: {
    [key: string]: { bivarianceHack(value: Record<string, unknown>): unknown }['bivarianceHack']
  }

  set?: {
    [key: string]: { bivarianceHack(value: Record<string, unknown>): unknown }['bivarianceHack']
  }
}

/*
 * GDPR declarations (stacksjs/stacks#365): `personal` on an attribute and
 * `traits.gdpr` on a model. Declared here, beside the rest of the model
 * vocabulary; `@stacksjs/orm` reads them (`exportSubjectData`, `eraseSubject`,
 * `pruneRetainedData`, `buddy gdpr:register`).
 */

/** What erasure does to a data subject's rows. */
export type GdprErasureAction = 'anonymize' | 'delete' | 'keep'

/** What retention does to rows older than the policy allows. */
export type GdprRetentionAction = 'anonymize' | 'delete'

/** The Article 6 lawful bases, spelled as the register prints them. */
export type GdprLawfulBasis =
  | 'consent'
  | 'contract'
  | 'legal_obligation'
  | 'vital_interests'
  | 'public_task'
  | 'legitimate_interests'

/**
 * Whose data a row is.
 *
 * - a column name: the column holds the subject's user id (`'user_id'`; `'id'`
 *   on the User model itself). Several columns match when ANY of them does.
 * - `{ column, where }`: the same, narrowed by fixed values - for a polymorphic
 *   owner such as `{ column: 'tokenable_id', where: { tokenable_type: 'users' } }`,
 *   which would otherwise match another model's row with the same id.
 * - `{ via }`: the row belongs to a `belongsTo` parent that is itself a
 *   subject's (`{ via: 'Customer' }` on Order). Chains, so OrderItem can go via
 *   Order via Customer.
 * - `{ email }`: the column holds the subject's email address, for ledgers keyed
 *   by address rather than account (consent, suppression, form submissions).
 *
 * Left out, it is derived: `id` on the `User` model, and the foreign key of a
 * `belongsTo: ['User']` everywhere else. A model with neither has no subject -
 * retention still applies to it, access and erasure cannot reach it, and the
 * register says so.
 */
export type GdprSubject =
  | string
  | readonly string[]
  | { readonly column: string | readonly string[], readonly where?: Readonly<Record<string, string | number | boolean>> }
  | { readonly via: string }
  | { readonly email: string }

export interface GdprRetentionPolicy {
  /** Rows older than this many days are pruned. */
  readonly days: number
  /** The timestamp the age is measured from. @default 'created_at' */
  readonly column?: string
  /** @default 'delete' */
  readonly action?: GdprRetentionAction
}

export interface GdprTraitOptions {
  readonly subject?: GdprSubject
  /** @default 'anonymize' */
  readonly erasure?: GdprErasureAction
  readonly retention?: GdprRetentionPolicy
  /** Why the data is processed. Printed in the processing register. */
  readonly purpose?: string
  /** The lawful basis for processing it. Printed in the processing register. */
  readonly basis?: GdprLawfulBasis
}

export interface PersonalAttributeOptions {
  /**
   * The value anonymization writes. Defaults to NULL for a nullable column,
   * and to a type-appropriate placeholder for a NOT NULL one (`'[erased]'`,
   * `erased-<id>` when the column is also unique, `0`, `false`, `'{}'`). A NOT
   * NULL enum or timestamp has no safe placeholder, so it must say.
   */
  readonly anonymize?: string | number | boolean | null
  /**
   * Leave the column out of an access export. For data the subject must not be
   * handed back, such as a password hash, which erasure still clears.
   * @default true
   */
  readonly export?: boolean
}

/** `personal: true`, or the options form. */
export type PersonalAttribute = boolean | PersonalAttributeOptions

export interface Attribute {
  /** Encrypt text, hide it by default, and include it in regulated data controls. */
  sensitive?: boolean
  /** Require a value and emit a NOT NULL database column. */
  required?: boolean
  /** Explicit database nullability override. */
  nullable?: boolean
  type?: string
  /**
   * Total significant digits of a decimal column, as in `decimal(precision, scale)`.
   * bun-query-builder also reads `type: 'decimal(10,2)'`.
   */
  precision?: number
  /** Digits after the decimal point of a decimal column. */
  scale?: number
  default?: string | number | boolean | Date
  unique?: boolean
  order?: number
  hidden?: boolean
  fillable?: boolean
  guarded?: boolean
  /** Personal data: exported by an access request, anonymized by erasure and retention. */
  personal?: PersonalAttribute
  /** Disable, infer, or explicitly configure a foreign-key constraint. */
  foreignKey?: boolean | ForeignKeyConfig
  /**
   * Fake value for seeding. Receives the attributes this record's factories
   * have already produced (those declared above it, by attribute name), so a
   * value can depend on another: `(faker, { discountType }) => ...`.
   *
   * The third argument's `pick(model, column = 'id')` resolves to a value from
   * a row that already exists, for a column whose valid values another row
   * decides: `async (faker, { subjectType }, { pick }) => pick(subjectType)`.
   * The factory may return a promise.
   */
  factory?: (faker: Faker, attributes: Readonly<Record<string, unknown>>, context: { pick: (model: string, column?: string) => Promise<unknown> }) => unknown
  validation: {
    rule: ValidationType
    message?: ValidatorMessage
  }
}

export interface CompositeIndex {
  name: string
  columns: string[]
  /**
   * Emit `UNIQUE` on the index — turns a multi-column index into a
   * multi-column unique constraint. Combine with `where:` for a
   * partial unique index (stacksjs/stacks#1943).
   *
   * @default false
   */
  unique?: boolean
  /**
   * Partial-index `WHERE` clause as a raw SQL expression — e.g.
   * `'user_id IS NOT NULL'`. Lets the constraint apply to a subset of
   * rows; the canonical case is "prevent a logged-in user from flagging
   * the same review twice, but allow anonymous flags (user_id NULL) to
   * repeat" (stacksjs/stacks#1943). Emitted verbatim, so don't
   * interpolate untrusted input.
   */
  where?: string
}

export interface AttributesElements {
  [key: string]: Attribute
}

/**
 * The attribute VALUES of one model row, as handed to a computed getter or
 * setter: `salutationName: (attributes: Attributes) => …`.
 *
 * Not to be confused with `AttributesElements`, which is the map of attribute
 * DEFINITIONS on a model. Built-in models have imported this name since they
 * were written; it was simply never exported, so every one of them was a
 * TS2724 the moment @stacksjs/types started shipping declarations.
 */
export type Attributes = Record<string, unknown>

export interface RelationConfig {
  relationship: string
  model: string
  table: TableNames
  relationModel?: string
  relationTable?: string
  foreignKey: string
  modelKey: string
  pivotKey?: string
  pivotForeign?: string
  relationName?: string
  throughModel?: string
  throughForeignKey?: string
  pivotTable: TableNames
}

/**
 * Helper to define a model with proper type inference.
 * Compatible with bun-query-builder's defineModel pattern.
 *
 * @example
 * ```ts
 * export default defineModel({
 *   name: 'User',
 *   table: 'users',
 *   primaryKey: 'id',
 *   attributes: {
 *     name: { validation: { rule: schema.string() } },
 *     email: { validation: { rule: schema.string().email() }, unique: true },
 *   },
 *   traits: {
 *     useTimestamps: true,
 *     useApi: true,
 *   },
 * })
 * ```
 */
export function defineModel<const T extends Model>(model: T): T {
  return model
}

/**
 * Helper to define multiple models with proper type inference.
 * Useful for building a typed database schema.
 *
 * @example
 * ```ts
 * const models = defineModels({ User, Post, Comment })
 * ```
 */
export function defineModels<const T extends Record<string, Model>>(models: T): T {
  return models
}

/**
 * Type alias for a collection of models
 */
export type ModelRecord = Record<string, Model>

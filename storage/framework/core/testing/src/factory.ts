import type { FactoryModels } from './index'
import { plural, snakeCase } from '@stacksjs/strings'

export const FACTORY_MODEL_SYMBOL: unique symbol = Symbol.for('stacks.testing.factory.model')

export type RowAttributes = Record<string, unknown>

// eslint-disable-next-line ts/no-empty-object-type
export type FactoryModelName = (keyof FactoryModels & string) | (string & {})

export type FactoryDefinitionFn<T extends object = RowAttributes> = (index: number) => T | Promise<T>

export type FactoryStateFn<T extends object = RowAttributes> = (
  attributes: T,
  index: number,
) => Partial<T> | Promise<Partial<T>>

export type FactoryStateInput<T extends object = RowAttributes> =
  | string
  | Partial<T>
  | FactoryStateFn<T>

export type FactorySequenceItem<T extends object = RowAttributes> =
  | Partial<T>
  | ((index: number, attributes: T) => Partial<T> | Promise<Partial<T>>)

export type FactoryHookFn<T extends object = RowAttributes> = (
  record: T,
  index: number,
) => void | T | Promise<void | T>

export type FactoryPersister<T extends object = RowAttributes> = (
  table: string,
  row: RowAttributes,
) => Promise<T>

export interface FactoryDefinitionOptions<T extends object = RowAttributes> {
  table?: string
  insert?: FactoryPersister<T>
}

export type PivotDataInput<T extends object = RowAttributes> =
  | RowAttributes
  | ((parent: T, related: RowAttributes, index: number) => RowAttributes | Promise<RowAttributes>)

interface RegisteredFactory<T extends object = RowAttributes> {
  definition: FactoryDefinitionFn<T>
  table?: string
  insert?: FactoryPersister<T>
}

interface ForRelation {
  parent: RowAttributes | FactoryBuilder<RowAttributes, boolean>
  foreignKey?: string
}

interface HasRelation {
  child: FactoryBuilder<RowAttributes, boolean>
  relationshipOrForeignKey?: string
}

interface HasAttachedRelation<T extends object = RowAttributes> {
  related: FactoryBuilder<RowAttributes, boolean> | RowAttributes | RowAttributes[]
  pivotData?: PivotDataInput<T>
  pivotTable?: string
}

interface FactoryBuilderState<T extends object = RowAttributes> {
  modelName: string
  desiredCount: number | null
  tableOverride?: string
  states: FactoryStateInput<T>[]
  sequences: FactorySequenceItem<T>[][]
  forRelations: ForRelation[]
  hasRelations: HasRelation[]
  hasAttachedRelations: HasAttachedRelation<T>[]
  recycled: Map<string, RowAttributes[]>
  afterMakingHooks: FactoryHookFn<T>[]
  afterCreatingHooks: FactoryHookFn<T>[]
}

/** Compatibility interface matching the original lightweight `ModelFactory`. */
export interface ModelFactory<T extends object = RowAttributes> {
  make: (overrides?: Partial<T>) => Promise<T>
  makeMany: (count: number, overrides?: Partial<T>) => Promise<T[]>
  create: (overrides?: Partial<T>) => Promise<T>
  createMany: (count: number, overrides?: Partial<T>) => Promise<T[]>
}

const FACTORY_STATE_KEY = Symbol.for('stacks.testing.factoryState')
interface TestingFactoryState {
  customFactories: Map<string, RegisteredFactory<object>>
  namedStates: Map<string, Map<string, Partial<RowAttributes> | FactoryStateFn<never>>>
  beforeWriteHooks: Set<() => Promise<void>>
}
const globalFactoryState: TestingFactoryState = ((globalThis as Record<symbol, unknown>)[FACTORY_STATE_KEY] as TestingFactoryState | undefined) ?? (() => {
  const state: TestingFactoryState = {
    customFactories: new Map(),
    namedStates: new Map(),
    beforeWriteHooks: new Set(),
  }
  ;(globalThis as Record<symbol, unknown>)[FACTORY_STATE_KEY] = state
  return state
})()

const customFactories = globalFactoryState.customFactories
const namedStates = globalFactoryState.namedStates
const beforeWriteHooks = globalFactoryState.beforeWriteHooks

/**
 * Internal hook used by `database.ts` (`lazilyRefreshDatabase`) so any
 * `factory().create()` automatically triggers deferred database setup without
 * creating a circular or eager `@stacksjs/database` dependency at root import.
 *
 * @internal
 */
export function registerFactoryBeforeWriteHook(hook: () => Promise<void>): () => void {
  beforeWriteHooks.add(hook)
  return () => {
    beforeWriteHooks.delete(hook)
  }
}

async function runBeforeWriteHooks(): Promise<void> {
  for (const hook of beforeWriteHooks)
    await hook()
}

function tagModelRecord<T extends object>(record: T, modelName: string): T {
  if (record && typeof record === 'object') {
    Object.defineProperty(record, FACTORY_MODEL_SYMBOL, {
      value: modelName,
      enumerable: false,
      configurable: true,
      writable: true,
    })
  }

  return record
}

function detectModelName(record: RowAttributes): string | undefined {
  if (!record || typeof record !== 'object')
    return undefined

  const tagged = (record as Record<symbol, unknown>)[FACTORY_MODEL_SYMBOL]
  if (typeof tagged === 'string' && tagged.length > 0)
    return tagged

  const ctorName = record.constructor?.name
  if (ctorName && ctorName !== 'Object')
    return ctorName

  return undefined
}

function resolveForeignKeyName(foreignKeyOrRelation: string | undefined, targetModelName?: string): string {
  if (foreignKeyOrRelation) {
    if (foreignKeyOrRelation.endsWith('_id'))
      return foreignKeyOrRelation

    return `${snakeCase(foreignKeyOrRelation)}_id`
  }

  if (targetModelName)
    return `${snakeCase(targetModelName)}_id`

  throw new Error(
    'Unable to infer foreign key column name. Pass an explicit foreignKey (e.g. `.for(parent, "user_id")`) or create the parent via `factory(...)`.',
  )
}

function resolveChildForeignKey(relationshipOrForeignKey: string | undefined, parentModelName: string): string {
  if (relationshipOrForeignKey && relationshipOrForeignKey.endsWith('_id'))
    return relationshipOrForeignKey

  return `${snakeCase(parentModelName)}_id`
}

function defaultTableName(modelName: string): string {
  return plural(snakeCase(modelName))
}

function defaultPivotTableName(modelA: string, modelB: string): string {
  return [snakeCase(modelA), snakeCase(modelB)].sort().join('_')
}

function assertPositiveCount(count: number): void {
  if (!Number.isInteger(count) || count < 1)
    throw new RangeError(`Factory expects a positive integer count, got ${count}`)
}

/**
 * Register a named state transformation for `modelName`.
 *
 * @example
 * ```ts
 * defineFactoryState('User', 'admin', () => ({ role: 'admin', is_admin: true }))
 * const admin = await factory('User').state('admin').create()
 * ```
 */
export function defineFactoryState<K extends keyof FactoryModels & string>(
  modelName: K,
  stateName: string,
  state: Partial<FactoryModels[K]> | FactoryStateFn<FactoryModels[K]>,
): void
export function defineFactoryState<T extends object = RowAttributes, K extends string = string>(
  modelName: K extends keyof FactoryModels ? never : K,
  stateName: string,
  state: Partial<T> | FactoryStateFn<T>,
): void
export function defineFactoryState<T extends object = RowAttributes>(
  modelName: string,
  stateName: string,
  state: Partial<T> | FactoryStateFn<T>,
): void {
  let map = namedStates.get(modelName)

  if (!map) {
    map = new Map()
    namedStates.set(modelName, map)
  }

  map.set(stateName, state as Partial<RowAttributes> | FactoryStateFn<never>)
}

/**
 * Register a custom factory definition for `modelName` alongside (or
 * overriding) ORM model attribute factories.
 */
export function defineFactory<K extends keyof FactoryModels & string>(
  modelName: K,
  definition: FactoryDefinitionFn<FactoryModels[K]>,
  options?: FactoryDefinitionOptions<FactoryModels[K]>,
): void
export function defineFactory<T extends object = RowAttributes, K extends string = string>(
  modelName: K extends keyof FactoryModels ? never : K,
  definition: FactoryDefinitionFn<T>,
  options?: FactoryDefinitionOptions<T>,
): void
export function defineFactory<T extends object = RowAttributes>(
  modelName: string,
  definition: FactoryDefinitionFn<T>,
  options: FactoryDefinitionOptions<T> = {},
): void {
  customFactories.set(modelName, {
    definition,
    table: options.table,
    insert: options.insert,
  })
}

/**
 * Remove all custom factory definitions and named states.
 */
export function clearFactoryDefinitions(): void {
  customFactories.clear()
  namedStates.clear()
}

function cloneRecycledMap(source: Map<string, RowAttributes[]>): Map<string, RowAttributes[]> {
  const next = new Map<string, RowAttributes[]>()
  for (const [k, v] of source.entries())
    next.set(k, [...v])
  return next
}

/**
 * Rich, immutable, chainable model factory builder.
 */
export class FactoryBuilder<
  T extends object = RowAttributes,
  TMany extends boolean = false,
> {
  private readonly cfg: FactoryBuilderState<T>

  constructor(modelNameOrState: string | FactoryBuilderState<T>) {
    if (typeof modelNameOrState === 'string') {
      this.cfg = {
        modelName: modelNameOrState,
        desiredCount: null,
        states: [],
        sequences: [],
        forRelations: [],
        hasRelations: [],
        hasAttachedRelations: [],
        recycled: new Map(),
        afterMakingHooks: [],
        afterCreatingHooks: [],
      }
    }
    else {
      this.cfg = modelNameOrState
    }
  }

  get modelName(): string {
    return this.cfg.modelName
  }

  private clone<TNextMany extends boolean = TMany>(
    patch: Partial<FactoryBuilderState<T>>,
  ): FactoryBuilder<T, TNextMany> {
    return new FactoryBuilder<T, TNextMany>({
      modelName: this.cfg.modelName,
      desiredCount: this.cfg.desiredCount,
      tableOverride: this.cfg.tableOverride,
      states: [...this.cfg.states],
      sequences: this.cfg.sequences.map(seq => [...seq]),
      forRelations: [...this.cfg.forRelations],
      hasRelations: [...this.cfg.hasRelations],
      hasAttachedRelations: [...this.cfg.hasAttachedRelations],
      recycled: cloneRecycledMap(this.cfg.recycled),
      afterMakingHooks: [...this.cfg.afterMakingHooks],
      afterCreatingHooks: [...this.cfg.afterCreatingHooks],
      ...patch,
    })
  }

  /** Set the number of records to generate for `make()` / `create()`. */
  count(n: number): FactoryBuilder<T, true> {
    assertPositiveCount(n)
    return this.clone<true>({ desiredCount: n })
  }

  /** Override the target database table name for inserts. */
  table(tableName: string): FactoryBuilder<T, TMany> {
    return this.clone({ tableOverride: tableName })
  }

  /**
   * Apply a named state (registered via `defineFactoryState`), a partial
   * attribute override object, or a state callback `(attributes, index) => partial`.
   */
  state(stateNameOrOverridesOrFn: FactoryStateInput<T>): FactoryBuilder<T, TMany> {
    return this.clone({ states: [...this.cfg.states, stateNameOrOverridesOrFn] })
  }

  /**
   * Round-robin across the given attribute objects or callbacks `(index, attrs) => partial`
   * when generating multiple records.
   */
  sequence(...items: FactorySequenceItem<T>[]): FactoryBuilder<T, TMany> {
    if (items.length === 0)
      return this.clone({})

    return this.clone({ sequences: [...this.cfg.sequences, items] })
  }

  /**
   * Associate generated records with a parent record or parent factory (belongsTo).
   */
  for<P extends object = RowAttributes, PMany extends boolean = boolean>(
    parentModelOrFactory: P | FactoryBuilder<P, PMany>,
    foreignKey?: string,
  ): FactoryBuilder<T, TMany> {
    return this.clone({
      forRelations: [
        ...this.cfg.forRelations,
        { parent: parentModelOrFactory as unknown as RowAttributes | FactoryBuilder<RowAttributes, boolean>, foreignKey },
      ],
    })
  }

  /**
   * Create child records linked to each created parent record (hasMany / hasOne).
   */
  has<C extends object = RowAttributes, CMany extends boolean = boolean>(
    childFactory: FactoryBuilder<C, CMany>,
    relationshipOrForeignKey?: string,
  ): FactoryBuilder<T, TMany> {
    return this.clone({
      hasRelations: [
        ...this.cfg.hasRelations,
        { child: childFactory as unknown as FactoryBuilder<RowAttributes, boolean>, relationshipOrForeignKey },
      ],
    })
  }

  /**
   * Attach related records (or create them from a factory) via a many-to-many
   * pivot table for each created parent record.
   */
  hasAttached<R extends object = RowAttributes, RMany extends boolean = boolean>(
    relatedOrFactory: FactoryBuilder<R, RMany> | R | R[],
    pivotData?: PivotDataInput<T>,
    pivotTable?: string,
  ): FactoryBuilder<T, TMany> {
    return this.clone({
      hasAttachedRelations: [
        ...this.cfg.hasAttachedRelations,
        {
          related: relatedOrFactory as unknown as FactoryBuilder<RowAttributes, boolean> | RowAttributes | RowAttributes[],
          pivotData,
          pivotTable,
        },
      ],
    })
  }

  /**
   * Reuse existing parent model(s) across `.for()` relations instead of
   * creating duplicate parent rows.
   */
  recycle(
    models: RowAttributes | RowAttributes[],
    modelName?: string,
  ): FactoryBuilder<T, TMany> {
    const list = Array.isArray(models) ? models : [models]
    const next = cloneRecycledMap(this.cfg.recycled)

    for (const model of list) {
      const resolvedName = modelName ?? detectModelName(model)
      if (!resolvedName) {
        throw new Error(
          'recycle() could not determine the model name for the provided object. '
          + 'Pass models created by factory() or specify `recycle(model, "User")`.',
        )
      }

      const pool = next.get(resolvedName) ?? []
      pool.push(model)
      next.set(resolvedName, pool)
    }

    return this.clone({ recycled: next })
  }

  /** Register a callback invoked after each record is built (both `make` and `create`). */
  afterMaking(cb: FactoryHookFn<T>): FactoryBuilder<T, TMany> {
    return this.clone({ afterMakingHooks: [...this.cfg.afterMakingHooks, cb] })
  }

  /** Register a callback invoked after each record is persisted in `create`/`createMany`. */
  afterCreating(cb: FactoryHookFn<T>): FactoryBuilder<T, TMany> {
    return this.clone({ afterCreatingHooks: [...this.cfg.afterCreatingHooks, cb] })
  }

  private resolveTableName(): string {
    if (this.cfg.tableOverride)
      return this.cfg.tableOverride

    const registered = customFactories.get(this.cfg.modelName)
    if (registered?.table)
      return registered.table

    return defaultTableName(this.cfg.modelName)
  }

  private async buildRawRecords(count: number): Promise<T[]> {
    assertPositiveCount(count)
    const registered = customFactories.get(this.cfg.modelName)

    if (registered) {
      const rows: T[] = []

      for (let i = 0; i < count; i++) {
        const built = await registered.definition(i)
        rows.push({ ...built } as T)
      }

      return rows
    }

    const { makeModelRecords } = await import('@stacksjs/database')
    const rows = await makeModelRecords(this.cfg.modelName, count, {})
    return rows.map(row => ({ ...row }) as T)
  }

  private async resolveForRelationAttributes(
    relation: ForRelation,
    index: number,
    persistParents: boolean,
    createdParentCache: Map<ForRelation, RowAttributes>,
  ): Promise<RowAttributes> {
    const { parent, foreignKey } = relation

    if (parent instanceof FactoryBuilder) {
      const fk = resolveForeignKeyName(foreignKey, parent.modelName)
      const recycledPool = this.cfg.recycled.get(parent.modelName)

      if (recycledPool && recycledPool.length > 0) {
        const chosen = recycledPool[index % recycledPool.length]!
        return { [fk]: chosen.id }
      }

      let resolvedParent = createdParentCache.get(relation)

      if (!resolvedParent) {
        const parentWithRecycle = this.propagateRecycleTo(parent)
        const createdParent = (persistParents
          ? (await parentWithRecycle.createMany(1))[0]
          : (await parentWithRecycle.makeMany(1))[0]) as RowAttributes
        resolvedParent = createdParent
        createdParentCache.set(relation, createdParent)
      }

      return { [fk]: resolvedParent.id }
    }

    const parentModelName = detectModelName(parent)
    const fk = resolveForeignKeyName(foreignKey, parentModelName)
    return { [fk]: parent.id }
  }

  private propagateRecycleTo<U extends RowAttributes, M extends boolean>(
    target: FactoryBuilder<U, M>,
    extraModels: Array<{ modelName: string, record: RowAttributes }> = [],
  ): FactoryBuilder<U, M> {
    let next: FactoryBuilder<U, M> = target

    for (const [name, records] of this.cfg.recycled.entries()) {
      next = next.recycle(records, name)
    }

    for (const extra of extraModels) {
      next = next.recycle(extra.record, extra.modelName)
    }

    return next
  }

  private async buildRecords(
    count: number,
    overrides: Partial<T>,
    persistParents: boolean,
  ): Promise<T[]> {
    const rawRows = await this.buildRawRecords(count)
    const createdParentCache = new Map<ForRelation, RowAttributes>()
    const results: T[] = []

    for (let i = 0; i < rawRows.length; i++) {
      let row: RowAttributes = { ...rawRows[i] }

      // 1. Apply chained `.state(...)` entries in order
      for (const stateInput of this.cfg.states) {
        if (typeof stateInput === 'string') {
          const modelStates = namedStates.get(this.cfg.modelName)
          const registeredState = modelStates?.get(stateInput)
          if (!registeredState) {
            throw new Error(
              `Factory state "${stateInput}" is not defined for model "${this.cfg.modelName}". `
              + `Register it with defineFactoryState('${this.cfg.modelName}', '${stateInput}', ...).`,
            )
          }

          const patch = typeof registeredState === 'function'
            ? await registeredState({ ...row } as never, i)
            : registeredState
          row = { ...row, ...patch }
        }
        else if (typeof stateInput === 'function') {
          const patch = await stateInput({ ...row } as T, i)
          row = { ...row, ...patch }
        }
        else {
          row = { ...row, ...stateInput }
        }
      }

      // 2. Apply chained `.sequence(...)` entries in order
      for (const sequenceItems of this.cfg.sequences) {
        const item = sequenceItems[i % sequenceItems.length]!
        const patch = typeof item === 'function'
          ? await item(i, { ...row } as T)
          : item
        row = { ...row, ...patch }
      }

      // 3. Apply `.for(...)` belongsTo foreign keys
      for (const relation of this.cfg.forRelations) {
        const fkPatch = await this.resolveForRelationAttributes(
          relation,
          i,
          persistParents,
          createdParentCache,
        )
        row = { ...row, ...fkPatch }
      }

      // 4. Apply explicit call-site overrides last so they always win
      row = { ...row, ...overrides }

      // 5. Run `afterMaking` hooks
      for (const hook of this.cfg.afterMakingHooks) {
        const maybeUpdated = await hook(row as T, i)
        if (maybeUpdated && typeof maybeUpdated === 'object')
          row = maybeUpdated as RowAttributes
      }

      results.push(tagModelRecord(row as T, this.cfg.modelName))
    }

    return results
  }

  private async insertRow(table: string, row: RowAttributes): Promise<T> {
    const registered = customFactories.get(this.cfg.modelName)

    if (registered?.insert) {
      const inserted = await registered.insert(table, row)
      return tagModelRecord(inserted as T, this.cfg.modelName)
    }

    const { db } = await import('@stacksjs/database')
    const result = await db.insertInto(table).values(row).returningAll().executeTakeFirst()
    const finalRow = (result ?? row) as T
    return tagModelRecord({ ...finalRow }, this.cfg.modelName)
  }

  private async insertPivotRow(pivotTable: string, row: RowAttributes): Promise<void> {
    const { db } = await import('@stacksjs/database')
    await db.insertInto(pivotTable).values(row).execute()
  }

  private async createChildAndPivotRelations(parent: T): Promise<void> {
    const parentRow = parent as RowAttributes
    // `.has(...)` children
    for (const hasRel of this.cfg.hasRelations) {
      const fk = resolveChildForeignKey(hasRel.relationshipOrForeignKey, this.cfg.modelName)
      const childBuilder = this.propagateRecycleTo(hasRel.child, [
        { modelName: this.cfg.modelName, record: parentRow },
      ])
      const childCount = childBuilder.cfg.desiredCount ?? 1
      await childBuilder.createMany(childCount, { [fk]: parentRow.id })
    }

    // `.hasAttached(...)` many-to-many pivot rows
    for (const attached of this.cfg.hasAttachedRelations) {
      let relatedRecords: RowAttributes[] = []
      let relatedModelName: string | undefined

      if (attached.related instanceof FactoryBuilder) {
        relatedModelName = attached.related.modelName
        const relatedBuilder = this.propagateRecycleTo(attached.related, [
          { modelName: this.cfg.modelName, record: parentRow },
        ])
        const relatedCount = relatedBuilder.cfg.desiredCount ?? 1
        relatedRecords = await relatedBuilder.createMany(relatedCount)
      }
      else if (Array.isArray(attached.related)) {
        relatedRecords = attached.related
        relatedModelName = relatedRecords.length > 0 ? detectModelName(relatedRecords[0]!) : undefined
      }
      else {
        relatedRecords = [attached.related]
        relatedModelName = detectModelName(attached.related)
      }

      if (relatedRecords.length === 0)
        continue

      const resolvedRelatedName = relatedModelName ?? 'related'
      const pivotTable = attached.pivotTable ?? defaultPivotTableName(this.cfg.modelName, resolvedRelatedName)
      const parentFk = `${snakeCase(this.cfg.modelName)}_id`
      const relatedFk = `${snakeCase(resolvedRelatedName)}_id`

      for (let i = 0; i < relatedRecords.length; i++) {
        const rel = relatedRecords[i]!
        const extra = typeof attached.pivotData === 'function'
          ? await attached.pivotData(parent, rel, i)
          : (attached.pivotData ?? {})

        await this.insertPivotRow(pivotTable, {
          [parentFk]: parentRow.id,
          [relatedFk]: rel.id,
          ...extra,
        })
      }
    }
  }

  /**
   * Build record(s) in memory without writing to the database.
   * Returns a single record unless `.count(n)` was chained, in which case it
   * returns an array of `n` records.
   */
  async make(overrides: Partial<T> = {}): Promise<TMany extends true ? T[] : T> {
    if (this.cfg.desiredCount !== null) {
      return (await this.makeMany(this.cfg.desiredCount, overrides)) as TMany extends true ? T[] : T
    }

    const rows = await this.buildRecords(1, overrides, false)
    return rows[0]! as TMany extends true ? T[] : T
  }

  /** Build `count` records in memory without writing to the database. */
  async makeMany(count: number, overrides: Partial<T> = {}): Promise<T[]> {
    return this.buildRecords(count, overrides, false)
  }

  /**
   * Persist record(s) to the database (plus any `.for()`, `.has()`, and
   * `.hasAttached()` relationships). Returns a single record unless `.count(n)`
   * was chained, in which case it returns an array of `n` records.
   */
  async create(overrides: Partial<T> = {}): Promise<TMany extends true ? T[] : T> {
    if (this.cfg.desiredCount !== null) {
      return (await this.createMany(this.cfg.desiredCount, overrides)) as TMany extends true ? T[] : T
    }

    const rows = await this.createMany(1, overrides)
    return rows[0]! as TMany extends true ? T[] : T
  }

  /** Persist `count` records to the database and return them. */
  async createMany(count: number, overrides: Partial<T> = {}): Promise<T[]> {
    assertPositiveCount(count)
    await runBeforeWriteHooks()

    const built = await this.buildRecords(count, overrides, true)
    const table = this.resolveTableName()
    const inserted: T[] = []

    for (let i = 0; i < built.length; i++) {
      let persisted = await this.insertRow(table, built[i]! as RowAttributes)
      await this.createChildAndPivotRelations(persisted)

      for (const hook of this.cfg.afterCreatingHooks) {
        const maybeUpdated = await hook(persisted, i)
        if (maybeUpdated && typeof maybeUpdated === 'object')
          persisted = tagModelRecord(maybeUpdated, this.cfg.modelName)
      }

      inserted.push(persisted)
    }

    return inserted
  }
}

/**
 * Create a chainable {@link FactoryBuilder} for `modelName`.
 *
 * Backward compatible with `factory('User').make()`, `.makeMany(n)`,
 * `.create()`, and `.createMany(n)`, while supporting `.count()`, `.state()`,
 * `.sequence()`, `.for()`, `.has()`, `.hasAttached()`, `.recycle()`,
 * `.afterMaking()`, and `.afterCreating()`.
 */
export function factory<K extends keyof FactoryModels & string>(
  modelName: K,
): FactoryBuilder<FactoryModels[K], false>
export function factory<T extends object = RowAttributes>(
  modelName: FactoryModelName,
): FactoryBuilder<T, false>

export function factory<T extends object = RowAttributes>(modelName: string): FactoryBuilder<T, false> {
  return new FactoryBuilder<T, false>(modelName)
}

export interface FactoryFacade {
  define: typeof defineFactory
  state: typeof defineFactoryState
  for: typeof factory
  make: typeof factory
  clear: typeof clearFactoryDefinitions
  reset: typeof clearFactoryDefinitions
}

/**
 * Static facade for registering custom test factories and states alongside ORM
 * model definitions.
 */
export const Factory: FactoryFacade = {
  define: defineFactory,
  state: defineFactoryState,
  for: factory,
  make: factory,
  clear: clearFactoryDefinitions,
  reset: clearFactoryDefinitions,
}

/**
 * Declarative Model State Machines.
 *
 * Supports both inline `defineModel({ states: { status: { ... } } })`
 * declarations and standalone `defineStateMachine(...)` definitions.
 * Enforces allowed transition graphs, synchronous or async guards,
 * `before`/`after` hooks, initial-state defaults on create, and optional
 * per-record transition history tracking.
 */

import { isPretending } from '@stacksjs/database/runtime'
import { snakeCase } from '@stacksjs/strings'
import { executeOrmWrite, quoteSqlIdent } from './relations-runtime'

export type StateTransitionContext = Record<string, unknown>

export type StateGuardResult =
  | boolean
  | string
  | { allowed: boolean, reason?: string }

export type StateGuardFn<TModel = Record<string, unknown>, TContext = StateTransitionContext> = {
  bivarianceHack(model: TModel, context?: TContext): StateGuardResult | Promise<StateGuardResult>
}['bivarianceHack']

export interface StateTransitionHookPayload<
  TModel = Record<string, unknown>,
  TState extends string = string,
  TContext = StateTransitionContext,
> {
  model: TModel
  field: string
  from: TState
  to: TState
  context?: TContext
}

// eslint-disable-next-line pickier/no-unused-vars
export type StateTransitionHookFn<TModel = Record<string, unknown>, TState extends string = string, TContext = StateTransitionContext> = {
  bivarianceHack(payload: StateTransitionHookPayload<TModel, TState, TContext>): void | Promise<void>
}['bivarianceHack']

export type StateTransitionPattern<TState extends string = string> =
  | `${TState}->${TState}`
  | `${TState}->*`
  | `*->${TState}`
  | TState
  | '*'
  // eslint-disable-next-line ts/no-empty-object-type -- `(string & {})` preserves edge autocomplete while keeping dynamic keys valid
  | (string & {})

export type StateTransitionHooks<
  TModel = Record<string, unknown>,
  TState extends string = string,
  TContext = StateTransitionContext,
> =
  | StateTransitionHookFn<TModel, TState, TContext>
  | Readonly<Partial<Record<StateTransitionPattern<TState>, StateTransitionHookFn<TModel, TState, TContext>>>>

export interface StateMachineConfig<
  TState extends string = string,
  TModel = Record<string, unknown>,
  TContext = StateTransitionContext,
> {
  /** Optional field name when using a standalone state machine (defaults to `'status'`). */
  readonly field?: string
  /** Initial state applied when creating a record with the field omitted. */
  readonly initial?: TState
  /** Map of `fromState -> allowedTargetStates[]`. Supports `'*'` wildcard source. */
  readonly transitions: Readonly<Record<string, readonly TState[]>>
  /**
   * Optional transition guards. Keys may be:
   * - `'from->to'` (specific edge, e.g. `'pending->paid'`)
   * - `'to'` (entering target state, e.g. `'shipped'`)
   * - `'from->*'` (leaving source state)
   * - `'*->to'` (entering target state)
   * - `'*'` (all transitions)
   */
  readonly guards?: Readonly<Partial<Record<StateTransitionPattern<TState>, StateGuardFn<TModel, TContext>>>>
  /** Hook(s) invoked after validation/guards pass and before persisting the new state. */
  readonly before?: StateTransitionHooks<TModel, TState, TContext>
  /** Hook(s) invoked after the new state is persisted. */
  readonly after?: StateTransitionHooks<TModel, TState, TContext>
  /** Record transition history entries (`{ from, to, at, context }`). Defaults to `true`. */
  readonly trackHistory?: boolean
}

export type ModelStatesConfig = Readonly<Record<string, StateMachineConfig<string, Record<string, unknown>, StateTransitionContext> | StateMachine<string, Record<string, unknown>, StateTransitionContext>>>

export interface StateTransitionHistoryEntry<TState extends string = string> {
  from: TState
  to: TState
  at: string
  context?: StateTransitionContext
}

export interface StateTransitionCheckResult {
  allowed: boolean
  reason?: string
}

/**
 * Thrown when a state transition violates the transition graph, fails a guard,
 * or attempts to initialize a record with an unrecognized state.
 */
export class InvalidTransitionError extends Error {
  override readonly name = 'InvalidTransitionError'
  readonly from: string
  readonly to: string
  readonly field: string
  readonly reason?: string

  constructor(from: string, to: string, field: string, reason?: string) {
    const detail = reason ? `: ${reason}` : ''
    super(`Invalid state transition on "${field}" from "${from}" to "${to}"${detail}`)
    this.from = from
    this.to = to
    this.field = field
    this.reason = reason
  }
}

export interface StateMachine<
  TState extends string = string,
  TModel = Record<string, unknown>,
  TContext = StateTransitionContext,
> extends StateMachineConfig<TState, TModel, TContext> {
  readonly _isStateMachine: true
  readonly field: string
  readonly states: ReadonlySet<TState>
  isValidState(state: string): state is TState
  availableTransitions(from: TState): TState[]
  checkTransition(from: TState, to: TState, model?: TModel, context?: TContext): Promise<StateTransitionCheckResult>
  canTransition(from: TState, to: TState, model?: TModel, context?: TContext): Promise<boolean>
  transition(model: TModel, to: TState, context?: TContext): Promise<TModel>
  history(model: TModel): StateTransitionHistoryEntry<TState>[]
}

type TransitionTargetsOf<TTrans> = {
  [K in keyof TTrans]: TTrans[K] extends readonly (infer TTarget)[] ? TTarget : never
}[keyof TTrans]

/** Extract the union of valid state literals from a `StateMachine` or inline `StateMachineConfig`. */
export type StateValuesOf<TMachine> =
  TMachine extends { readonly isValidState: (state: string) => state is infer TState extends string }
    ? TState
    : TMachine extends {
      readonly initial?: infer TInit
      readonly transitions: infer TTrans extends Readonly<Record<string, readonly unknown[]>>
    }
      ? Extract<
          | (TInit extends string ? TInit : never)
          | Exclude<keyof TTrans & string, '*'>
          | TransitionTargetsOf<TTrans>,
          string
        > extends infer TResolved extends string
        ? [TResolved] extends [never] ? string : TResolved
        : string
      : string

/** Union of state-managed field names declared under a model's `states` map. */
export type StateFieldNameOf<TStates> =
  TStates extends Readonly<Record<string, unknown>>
    ? string extends keyof TStates ? string : keyof TStates & string
    : string

/** Default state field (`'status'` when declared, otherwise the configured field union). */
export type DefaultStateFieldOf<TStates> =
  'status' extends StateFieldNameOf<TStates>
    ? 'status'
    : StateFieldNameOf<TStates>

/** Union of valid states for a specific field on a model's `states` map. */
export type StateValueForField<TStates, TField extends string> =
  TStates extends Readonly<Record<string, unknown>>
    ? TField extends keyof TStates
      ? StateValuesOf<TStates[TField]>
      : string
    : string

export interface ModelStateMachineMethods<
  TModel = Record<string, unknown>,
  TStates = unknown,
> {
  canTransitionTo: (
    target: StateValueForField<TStates, DefaultStateFieldOf<TStates>>,
    context?: StateTransitionContext,
  ) => Promise<boolean>
  canTransitionFieldTo: <TField extends StateFieldNameOf<TStates>>(
    field: TField,
    target: StateValueForField<TStates, TField>,
    context?: StateTransitionContext,
  ) => Promise<boolean>
  availableTransitions: <TField extends StateFieldNameOf<TStates> = DefaultStateFieldOf<TStates>>(
    field?: TField,
  ) => StateValueForField<TStates, TField>[]
  transitionTo: (
    target: StateValueForField<TStates, DefaultStateFieldOf<TStates>>,
    context?: StateTransitionContext,
  ) => Promise<TModel>
  transitionFieldTo: <TField extends StateFieldNameOf<TStates>>(
    field: TField,
    target: StateValueForField<TStates, TField>,
    context?: StateTransitionContext,
  ) => Promise<TModel>
  stateHistory: <TField extends StateFieldNameOf<TStates> = DefaultStateFieldOf<TStates>>(
    field?: TField,
  ) => StateTransitionHistoryEntry<StateValueForField<TStates, TField>>[]
}

interface StateMachineModelRecord {
  _definition?: { table?: string, name?: string, primaryKey?: string }
  _attributes?: Record<string, unknown>
  _original?: Record<string, unknown>
  _exists?: boolean
  save?: () => unknown
  [key: string]: unknown
}

const MAX_TRACKED_RECORDS = 2000
const MAX_HISTORY_PER_FIELD = 200

/** Bounded history keyed by `table:pk:field` so reloaded instances see prior transitions. */
const persistedRecordHistory = new Map<string, StateTransitionHistoryEntry[]>()
/** Fallback history for unsaved/plain objects without a table + primary key. */
const transientInstanceHistory = new WeakMap<object, Map<string, StateTransitionHistoryEntry[]>>()

export function clearStateHistory(): void {
  persistedRecordHistory.clear()
}

function recordHistoryKey(model: unknown, field: string): string | null {
  if (!model || typeof model !== 'object') return null

  const record = model as StateMachineModelRecord
  const def = record._definition
  if (!def) return null

  const table = def.table || def.name
  if (!table) return null

  const pkName = def.primaryKey || 'id'
  const attrs = record._attributes
  const pkVal = attrs?.[pkName] ?? record[pkName]
  if (pkVal === undefined || pkVal === null) return null

  return `${table}:${String(pkVal)}:${field}`
}

function appendHistoryEntry(model: unknown, field: string, entry: StateTransitionHistoryEntry): void {
  const key = recordHistoryKey(model, field)

  if (key) {
    let list = persistedRecordHistory.get(key)

    if (!list) {
      if (persistedRecordHistory.size >= MAX_TRACKED_RECORDS) {
        const oldestKey = persistedRecordHistory.keys().next().value
        if (oldestKey !== undefined) persistedRecordHistory.delete(oldestKey)
      }

      list = []
      persistedRecordHistory.set(key, list)
    }

    list.push(entry)

    if (list.length > MAX_HISTORY_PER_FIELD) {
      list.splice(0, list.length - MAX_HISTORY_PER_FIELD)
    }

    return
  }

  if (model && typeof model === 'object') {
    let byField = transientInstanceHistory.get(model)

    if (!byField) {
      byField = new Map<string, StateTransitionHistoryEntry[]>()
      transientInstanceHistory.set(model, byField)
    }

    let list = byField.get(field)

    if (!list) {
      list = []
      byField.set(field, list)
    }

    list.push(entry)

    if (list.length > MAX_HISTORY_PER_FIELD) {
      list.splice(0, list.length - MAX_HISTORY_PER_FIELD)
    }
  }
}

export function getRecordedStateHistory<TState extends string = string>(
  model: unknown,
  field: string,
): StateTransitionHistoryEntry<TState>[] {
  const key = recordHistoryKey(model, field)

  if (key) {
    const entries = persistedRecordHistory.get(key)
    return entries ? entries.map(e => ({ ...e })) as StateTransitionHistoryEntry<TState>[] : []
  }

  if (model && typeof model === 'object') {
    const entries = transientInstanceHistory.get(model)?.get(field)
    return entries ? entries.map(e => ({ ...e })) as StateTransitionHistoryEntry<TState>[] : []
  }

  return []
}

function collectKnownStates<TState extends string>(config: Pick<StateMachineConfig<TState, never, never>, 'initial' | 'transitions'>): Set<TState> {
  const known = new Set<TState>()
  if (config.initial !== undefined) known.add(config.initial)

  for (const [from, targets] of Object.entries(config.transitions ?? {})) {
    if (from !== '*') known.add(from as TState)

    if (Array.isArray(targets)) {
      for (const target of targets) known.add(target)
    }
  }

  return known
}

function allowedTargetsFor<TState extends string>(
  config: Pick<StateMachineConfig<TState, never, never>, 'transitions'>,
  from: string,
): TState[] {
  const transitions = config.transitions ?? {}
  const direct = Object.hasOwn(transitions, from) && Array.isArray(transitions[from]) ? transitions[from]! : []
  const wildcard = Object.hasOwn(transitions, '*') && Array.isArray(transitions['*']) ? transitions['*']! : []
  if (wildcard.length === 0) return [...direct]

  return [...new Set([...direct, ...wildcard])]
}

function matchingGuards<TModel, TContext>(
  guards: Readonly<Partial<Record<string, StateGuardFn<TModel, TContext>>>> | undefined,
  from: string,
  to: string,
): Array<[string, StateGuardFn<TModel, TContext>]> {
  if (!guards) return []

  const candidates = [`${from}->${to}`, `${from}->*`, `*->${to}`, to, '*']
  const matched: Array<[string, StateGuardFn<TModel, TContext>]> = []
  const seen = new Set<string>()

  for (const key of candidates) {
    if (seen.has(key)) continue

    seen.add(key)
    if (!Object.hasOwn(guards, key)) continue

    const fn = guards[key]
    if (typeof fn === 'function') matched.push([key, fn])
  }

  return matched
}

function matchingHooks<TModel, TState extends string, TContext>(
  hooks: StateTransitionHooks<TModel, TState, TContext> | undefined,
  from: string,
  to: string,
): StateTransitionHookFn<TModel, TState, TContext>[] {
  if (!hooks) return []
  if (typeof hooks === 'function') return [hooks]

  const candidates = [`${from}->${to}`, `${from}->*`, `*->${to}`, to, '*']
  const matched: StateTransitionHookFn<TModel, TState, TContext>[] = []
  const seen = new Set<string>()

  for (const key of candidates) {
    if (seen.has(key)) continue

    seen.add(key)
    if (!Object.hasOwn(hooks, key)) continue

    const fn = hooks[key]
    if (typeof fn === 'function') matched.push(fn)
  }

  return matched
}

function normalizeGuardResult(result: StateGuardResult): StateTransitionCheckResult {
  if (result === true) return { allowed: true }
  if (result === false) return { allowed: false, reason: 'Transition blocked by guard' }

  if (typeof result === 'string') {
    return result.length > 0 ? { allowed: false, reason: result } : { allowed: true }
  }

  if (result && typeof result === 'object') {
    return result.allowed
      ? { allowed: true }
      : { allowed: false, reason: result.reason || 'Transition blocked by guard' }
  }

  return { allowed: Boolean(result), reason: result ? undefined : 'Transition blocked by guard' }
}

function readModelStateValue(model: unknown, field: string, fallback?: string): string {
  if (!model || typeof model !== 'object') return fallback ?? ''

  const record = model as StateMachineModelRecord
  const attrs = record._attributes
  const snake = snakeCase(field)
  const raw = (attrs && (Object.hasOwn(attrs, field) ? attrs[field] : Object.hasOwn(attrs, snake) ? attrs[snake] : undefined))
    ?? record[field]
    ?? (snake !== field ? record[snake] : undefined)
  if (raw === undefined || raw === null) return fallback ?? ''

  return String(raw)
}

function writeModelStateValue(model: unknown, field: string, value: string): void {
  if (!model || typeof model !== 'object') return

  const record = model as StateMachineModelRecord
  const attrs = record._attributes
  const snake = snakeCase(field)

  if (attrs) {
    if (Object.hasOwn(attrs, field)) {
      record[field] = value
      return
    }

    if (snake !== field && Object.hasOwn(attrs, snake)) {
      record[snake] = value
      return
    }
  }

  record[field] = value
}

async function evaluateTransition<TState extends string, TModel, TContext>(
  config: StateMachineConfig<TState, TModel, TContext>,
  from: string,
  to: string,
  model?: TModel,
  context?: TContext,
): Promise<StateTransitionCheckResult> {
  const allowed = allowedTargetsFor(config, from)
  if (!allowed.includes(to as TState)) {
    return {
      allowed: false,
      reason: `Transition from "${from}" to "${to}" is not allowed (allowed: ${allowed.length > 0 ? allowed.join(', ') : 'none'})`,
    }
  }

  for (const [, guard] of matchingGuards(config.guards, from, to)) {
    try {
      const outcome = normalizeGuardResult(await guard(model as TModel, context))
      if (!outcome.allowed) return outcome
    }
    catch (err) {
      if (err instanceof InvalidTransitionError) {
        return { allowed: false, reason: err.reason || err.message }
      }

      throw err
    }
  }

  return { allowed: true }
}

/**
 * Move the stored row out of the state this instance was loaded in, provided
 * it still is in it. Two requests that both loaded a pending order can both
 * pass the check in memory; only one of them finds the row still pending.
 *
 * Returns how to put the row back, for a save that then fails, or `null` when
 * there is no stored state to compare with.
 */
async function claimStoredState(model: unknown, field: string, from: string, to: string): Promise<(() => Promise<void>) | null> {
  const record = model as StateMachineModelRecord
  const def = record._definition
  const original = record._original
  const pk = def?.primaryKey || 'id'
  const pkVal = original?.[pk]
  const column = original && [snakeCase(field), field].find(name => Object.hasOwn(original, name))
  if (!def?.table || !original || pkVal == null || !column || isPretending())
    return null

  const stored = original[column]
  if (stored === to)
    return null

  const [table, key, state] = [quoteSqlIdent(def.table), quoteSqlIdent(pk), quoteSqlIdent(column)]
  const moved = await executeOrmWrite(
    `UPDATE ${table} SET ${state} = ? WHERE ${key} = ? AND ${stored == null ? `${state} IS NULL` : `${state} = ?`}`,
    stored == null ? [to, pkVal] : [to, pkVal, stored],
  )
  if (moved === 0)
    throw new InvalidTransitionError(from, to, field, 'the record has left that state since it was loaded')

  return async () => {
    await executeOrmWrite(`UPDATE ${table} SET ${state} = ? WHERE ${key} = ? AND ${state} = ?`, [stored ?? null, pkVal, to])
  }
}

async function executeTransition<TState extends string, TModel, TContext>(
  config: StateMachineConfig<TState, TModel, TContext>,
  field: string,
  model: TModel,
  to: TState,
  context?: TContext,
): Promise<TModel> {
  const from = readModelStateValue(model, field, config.initial) as TState
  const check = await evaluateTransition(config, from, to, model, context)
  if (!check.allowed) {
    throw new InvalidTransitionError(from, to, field, check.reason)
  }

  const hookPayload: StateTransitionHookPayload<TModel, TState, TContext> = {
    model,
    field,
    from,
    to,
    context,
  }

  for (const beforeHook of matchingHooks(config.before, from, to)) {
    await beforeHook(hookPayload)
  }

  // Persist to DB when operating on a saved Stacks model instance.
  const saveable = model as { _exists?: boolean, save?: () => unknown }
  const persists = typeof saveable?.save === 'function' && saveable._exists !== false
  const release = persists ? await claimStoredState(model, field, from, to) : null

  writeModelStateValue(model, field, to)

  if (persists) {
    try {
      if (await saveable.save!() === false)
        throw new InvalidTransitionError(from, to, field, 'a hook cancelled the save')
    }
    catch (err) {
      // Revert the state, here and in the table, if persistence failed.
      writeModelStateValue(model, field, from)
      await release?.()
      throw err
    }
  }

  if (config.trackHistory !== false) {
    const entry: StateTransitionHistoryEntry<TState> = {
      from,
      to,
      at: new Date().toISOString(),
      ...(context !== undefined ? { context: context as StateTransitionContext } : {}),
    }
    appendHistoryEntry(model, field, entry)
  }

  for (const afterHook of matchingHooks(config.after, from, to)) {
    await afterHook(hookPayload)
  }

  return model
}

/**
 * Define a reusable state machine that can run standalone on plain objects/models
 * or be attached directly to `defineModel({ states: { status: machine } })`.
 */
export function defineStateMachine<
  const TState extends string = string,
  TModel = Record<string, unknown>,
  TContext = StateTransitionContext,
>(config: StateMachineConfig<TState, TModel, TContext>): StateMachine<TState, TModel, TContext> {
  const field = config.field || 'status'
  const knownStates = collectKnownStates(config)

  return {
    ...config,
    _isStateMachine: true as const,
    field,
    states: knownStates,
    isValidState(state: string): state is TState {
      return knownStates.has(state as TState)
    },
    availableTransitions(from: TState): TState[] {
      return allowedTargetsFor(config, from)
    },
    checkTransition(from: TState, to: TState, model?: TModel, context?: TContext): Promise<StateTransitionCheckResult> {
      return evaluateTransition(config, from, to, model, context)
    },
    async canTransition(from: TState, to: TState, model?: TModel, context?: TContext): Promise<boolean> {
      const result = await evaluateTransition(config, from, to, model, context)
      return result.allowed
    },
    transition(model: TModel, to: TState, context?: TContext): Promise<TModel> {
      return executeTransition(config, field, model, to, context)
    },
    history(model: TModel): StateTransitionHistoryEntry<TState>[] {
      return getRecordedStateHistory<TState>(model, field)
    },
  }
}

/**
 * Resolve the default state field for a model's `states` map when the caller
 * invokes `canTransitionTo` / `transitionTo` / `availableTransitions()` / `stateHistory()`
 * without specifying a field name.
 */
export function resolveDefaultStateField(states: ModelStatesConfig | undefined, explicitField?: string): string {
  if (!states || Object.keys(states).length === 0) {
    throw new Error('[ORM] Model has no declarative state machines configured under `states`')
  }

  if (explicitField) {
    if (!Object.hasOwn(states, explicitField)) {
      throw new Error(`[ORM] No state machine configured for field "${explicitField}". Configured fields: ${Object.keys(states).join(', ')}`)
    }

    return explicitField
  }

  if (Object.hasOwn(states, 'status')) return 'status'

  return Object.keys(states)[0]!
}

/**
 * Apply initial state defaults and validate explicitly provided state values
 * on a `Model.create(...)` / `createMany(...)` payload.
 */
export function applyStateDefaultsToPayload(
  states: ModelStatesConfig | undefined,
  data: Record<string, unknown>,
): Record<string, unknown> {
  if (!states || !data || typeof data !== 'object' || Array.isArray(data)) return data

  let result: Record<string, unknown> | null = null

  for (const [field, rawConfig] of Object.entries(states)) {
    if (!rawConfig) continue

    const snake = snakeCase(field)
    const hasField = Object.hasOwn(data, field) && data[field] !== undefined
    const hasSnake = snake !== field && Object.hasOwn(data, snake) && data[snake] !== undefined

    if (!hasField && !hasSnake) {
      if (rawConfig.initial !== undefined) {
        result ??= { ...data }
        result[field] = rawConfig.initial
      }
      continue
    }

    const provided = hasField ? data[field] : data[snake]
    if (provided === null) continue

    const known = collectKnownStates(rawConfig)
    if (known.size > 0 && !known.has(String(provided))) {
      throw new InvalidTransitionError(
        rawConfig.initial ?? '',
        String(provided),
        field,
        `Invalid initial state "${String(provided)}" (expected one of: ${[...known].join(', ')})`,
      )
    }
  }

  return result ?? data
}

/**
 * Build the state machine instance methods for a wrapped `ModelInstance`.
 */
export function createModelStateMachineHelper<
  TModel = Record<string, unknown>,
  const TStates extends ModelStatesConfig = ModelStatesConfig,
>(
  instance: TModel,
  states: TStates,
): ModelStateMachineMethods<TModel, TStates> {
  const getMachine = (field?: string): { field: string, config: StateMachineConfig<string, TModel, StateTransitionContext> } => {
    const resolvedField = resolveDefaultStateField(states, field)
    return {
      field: resolvedField,
      config: states[resolvedField]! as StateMachineConfig<string, TModel, StateTransitionContext>,
    }
  }

  return {
    async canTransitionTo(target: string, context?: StateTransitionContext): Promise<boolean> {
      const { field, config } = getMachine()
      const from = readModelStateValue(instance, field, config.initial)
      const result = await evaluateTransition(config, from, target, instance, context)
      return result.allowed
    },
    async canTransitionFieldTo(field: string, target: string, context?: StateTransitionContext): Promise<boolean> {
      const { field: resolvedField, config } = getMachine(field)
      const from = readModelStateValue(instance, resolvedField, config.initial)
      const result = await evaluateTransition(config, from, target, instance, context)
      return result.allowed
    },
    availableTransitions(field?: string) {
      const { field: resolvedField, config } = getMachine(field)
      const from = readModelStateValue(instance, resolvedField, config.initial)
      return allowedTargetsFor(config, from)
    },
    async transitionTo(target: string, context?: StateTransitionContext): Promise<TModel> {
      const { field, config } = getMachine()
      return await executeTransition(config, field, instance, target, context)
    },
    async transitionFieldTo(field: string, target: string, context?: StateTransitionContext): Promise<TModel> {
      const { field: resolvedField, config } = getMachine(field)
      return await executeTransition(config, resolvedField, instance, target, context)
    },
    stateHistory(field?: string) {
      const { field: resolvedField } = getMachine(field)
      return getRecordedStateHistory(instance, resolvedField)
    },
  } as ModelStateMachineMethods<TModel, TStates>
}

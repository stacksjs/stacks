/**
 * Durable Multi-Step Workflows & Sagas.
 *
 * Provides durable execution with step memoization, persisted timers (`sleep`),
 * external signals (`waitForSignal` with timeout), and automatic reverse-LIFO
 * saga compensation when any step fails permanently.
 *
 * Includes an in-memory store (`MemoryWorkflowStore`) and a SQL-backed durable
 * store (`DatabaseWorkflowStore`) backed by `workflow_executions` and
 * `workflow_steps` tables.
 */

import { randomUUID } from 'node:crypto'
import { log } from '@stacksjs/logging'
import { createTableIfMissing } from './create-table'

export type WorkflowStatus =
  | 'pending'
  | 'running'
  | 'sleeping'
  | 'waiting'
  | 'completed'
  | 'compensating'
  | 'compensated'
  | 'failed'
  | 'cancelled'

export type WorkflowStepStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'sleeping'
  | 'waiting'
  | 'compensated'

export interface WorkflowCompensationEntry {
  stepName: string
  status: 'completed' | 'failed'
  error?: string
  at: number
}

export interface WorkflowExecution<TInput = unknown, TOutput = unknown> {
  id: string
  name: string
  status: WorkflowStatus
  input: TInput
  output?: TOutput
  error?: string
  errorName?: string
  wakeAt: number | null
  waitingForSignal: string | null
  signalTimeoutAt: number | null
  signals: Record<string, unknown>
  compensations: WorkflowCompensationEntry[]
  createdAt: number
  updatedAt: number
  completedAt: number | null
}

export interface WorkflowStepRecord {
  workflowId: string
  stepName: string
  status: WorkflowStepStatus
  output?: unknown
  error?: string
  attempts: number
  wakeAt: number | null
  waitingForSignal: string | null
  startedAt: number
  completedAt: number | null
}

export interface WorkflowStore {
  createExecution: (execution: WorkflowExecution) => Promise<void>
  getExecution: (id: string) => Promise<WorkflowExecution | null>
  updateExecution: (id: string, patch: Partial<WorkflowExecution>) => Promise<void>
  /**
   * Add one signal to those already recorded, as one atomic step, so two
   * signals arriving together are both kept. Resolves false when there is no
   * such execution.
   *
   * Optional so a store written before it existed keeps working; without it
   * `Workflow.signal()` reads the signals and writes them all back, and two at
   * once can lose one.
   */
  addSignal?: (id: string, name: string, payload: unknown, now: number) => Promise<boolean>
  listDueSleeping: (now?: number) => Promise<WorkflowExecution[]>
  /**
   * Everything that can go on without anyone asking: sleepers that are due,
   * waiters whose signal arrived or whose deadline passed, and executions last
   * touched before `staleBefore` by a process that has since stopped.
   */
  listResumable?: (now: number, staleBefore: number) => Promise<WorkflowExecution[]>
  /** Take an execution to resume it. False when it changed since it was read, so one of two callers wins. */
  claimExecution?: (execution: WorkflowExecution, now: number) => Promise<boolean>
  getStep: (workflowId: string, stepName: string) => Promise<WorkflowStepRecord | null>
  listSteps: (workflowId: string) => Promise<WorkflowStepRecord[]>
  saveStep: (step: WorkflowStepRecord) => Promise<void>
}

export interface WorkflowStepOptions<T = unknown> {
  /** Saga compensation callback executed in reverse LIFO order if a later step fails. */
  compensate?: (result: T, error: unknown) => void | Promise<void>
  /** Number of retry attempts after the initial attempt fails. Defaults to `0`. */
  retries?: number
  /** Delay between retries in milliseconds. Defaults to `0`. */
  retryDelayMs?: number
}

export interface WorkflowWaitSignalOptions {
  /** Optional timeout in milliseconds. If exceeded on resume, throws `WorkflowTimeoutError`. */
  timeoutMs?: number
  /** Optional explicit step name (defaults to `__signal_<signalName>`). */
  stepName?: string
}

export interface WorkflowContext {
  readonly workflowId: string
  readonly workflowName: string
  /**
   * Run a memoized durable step. On resume/restart, completed steps immediately
   * return their cached output without re-executing `fn` (while still registering
   * their `compensate` handler on the active LIFO stack).
   */
  step: <T>(stepName: string, fn: () => T | Promise<T>, options?: WorkflowStepOptions<T>) => Promise<T>
  /**
   * Pause the workflow for `durationMs` milliseconds by persisting a `wakeAt`
   * timestamp. Resuming before `wakeAt` keeps status `'sleeping'`; resuming at
   * or after `wakeAt` continues seamlessly.
   */
  sleep: (durationMs: number, stepName?: string) => Promise<void>
  /**
   * Pause the workflow (`status: 'waiting'`) until `Workflow.signal(id, signalName, payload)`
   * delivers a payload. Throws `WorkflowTimeoutError` if `timeoutMs` elapses first.
   */
  waitForSignal: <T = unknown>(signalName: string, options?: WorkflowWaitSignalOptions) => Promise<T>
}

export interface WorkflowDefinition<TInput = unknown, TOutput = unknown> {
  readonly name: string
  handle(ctx: WorkflowContext, input: TInput): Promise<TOutput> | TOutput
}

export interface WorkflowRunOptions {
  /** Optional explicit workflow execution ID (defaults to random UUID). */
  id?: string
  /** Store implementation to use (defaults to the configured default store). */
  store?: WorkflowStore
  /** Optional deterministic clock override for tests (`() => number` or epoch ms). */
  now?: number | (() => number)
  /** When true, rethrow unhandled workflow failures after compensation & persistence. */
  rethrow?: boolean
}

export interface WorkflowSignalOptions extends WorkflowRunOptions {
  /** If provided, immediately resumes the workflow after recording the signal. */
  workflow?: WorkflowDefinition<unknown, unknown>
}

export interface WorkflowResumeDueOptions extends WorkflowRunOptions {
  /** How long an execution may go untouched while running before it counts as abandoned (default: 5 minutes). */
  staleAfterMs?: number
}

export type WorkflowRegistry =
  | Map<string, WorkflowDefinition<unknown, unknown>>
  | Readonly<Record<string, WorkflowDefinition<unknown, unknown>>>
  | ReadonlyArray<WorkflowDefinition<unknown, unknown>>

/** Thrown by `ctx.waitForSignal()` when `timeoutMs` has elapsed without receiving the signal. */
export class WorkflowTimeoutError extends Error {
  override readonly name = 'WorkflowTimeoutError'
  readonly workflowId: string
  readonly signalName: string

  constructor(workflowId: string, signalName: string) {
    super(`Workflow "${workflowId}" timed out waiting for signal "${signalName}"`)
    this.workflowId = workflowId
    this.signalName = signalName
  }
}

/** Thrown internally when a cancelled workflow attempts to advance. */
export class WorkflowCancelledError extends Error {
  override readonly name = 'WorkflowCancelledError'
  readonly workflowId: string

  constructor(workflowId: string) {
    super(`Workflow "${workflowId}" was cancelled`)
    this.workflowId = workflowId
  }
}

/** Internal control-flow sentinel used to suspend execution cleanly on sleep/signal. */
class WorkflowPauseSignal {
  constructor(
    readonly kind: 'sleeping' | 'waiting',
    readonly wakeAt: number | null,
    readonly signalName: string | null,
    readonly timeoutAt: number | null,
  ) {}
}

function cloneJson<T>(value: T): T {
  if (value === undefined) return undefined as T

  return JSON.parse(JSON.stringify(value)) as T
}

function resolveNow(now?: number | (() => number)): number {
  if (typeof now === 'function') return now()
  if (typeof now === 'number') return now

  return Date.now()
}

const DEFAULT_STALE_AFTER_MS = 5 * 60_000
const HEARTBEAT_MS = 30_000

/** Whether an execution can go on now. The one rule both stores apply. */
function isResumable(execution: WorkflowExecution, now: number, staleBefore: number): boolean {
  switch (execution.status) {
    case 'sleeping':
      return execution.wakeAt !== null && execution.wakeAt <= now
    case 'waiting':
      return (execution.signalTimeoutAt !== null && execution.signalTimeoutAt <= now)
        || (execution.waitingForSignal !== null && Object.hasOwn(execution.signals ?? {}, execution.waitingForSignal))
    case 'pending':
    case 'running':
    case 'compensating':
      return execution.updatedAt <= staleBefore
    default:
      return false
  }
}

/** An execution that was being rolled back is still being rolled back once claimed. */
function claimedStatus(status: WorkflowStatus): WorkflowStatus {
  return status === 'compensating' ? 'compensating' : 'running'
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function errorName(err: unknown): string {
  return err instanceof Error ? err.name : 'Error'
}

/**
 * In-memory `WorkflowStore` implementation. Deep-clones via JSON on write/read
 * so step outputs and inputs enforce the same serializability contract as durable stores.
 */
export class MemoryWorkflowStore implements WorkflowStore {
  private readonly executions = new Map<string, WorkflowExecution>()
  private readonly steps = new Map<string, Map<string, WorkflowStepRecord>>()

  async createExecution(execution: WorkflowExecution): Promise<void> {
    this.executions.set(execution.id, cloneJson(execution))

    if (!this.steps.has(execution.id)) {
      this.steps.set(execution.id, new Map())
    }
  }

  async getExecution(id: string): Promise<WorkflowExecution | null> {
    const exec = this.executions.get(id)
    return exec ? cloneJson(exec) : null
  }

  async updateExecution(id: string, patch: Partial<WorkflowExecution>): Promise<void> {
    const existing = this.executions.get(id)
    if (!existing) throw new Error(`Workflow execution "${id}" not found`)

    this.executions.set(id, cloneJson({ ...existing, ...patch }))
  }

  async addSignal(id: string, name: string, payload: unknown, now: number): Promise<boolean> {
    const existing = this.executions.get(id)
    if (!existing) return false

    this.executions.set(id, { ...existing, signals: { ...existing.signals, [name]: cloneJson(payload ?? null) }, updatedAt: now })
    return true
  }

  async listDueSleeping(now: number = Date.now()): Promise<WorkflowExecution[]> {
    const due: WorkflowExecution[] = []
    for (const exec of this.executions.values()) {
      if (exec.status === 'sleeping' && exec.wakeAt !== null && exec.wakeAt <= now) {
        due.push(cloneJson(exec))
      }
    }
    return due.sort((a, b) => (a.wakeAt ?? 0) - (b.wakeAt ?? 0))
  }

  async listResumable(now: number, staleBefore: number): Promise<WorkflowExecution[]> {
    return [...this.executions.values()]
      .filter(execution => isResumable(execution, now, staleBefore))
      .sort((a, b) => a.updatedAt - b.updatedAt)
      .map(execution => cloneJson(execution))
  }

  async claimExecution(execution: WorkflowExecution, now: number): Promise<boolean> {
    const current = this.executions.get(execution.id)
    if (!current || current.status !== execution.status || current.updatedAt !== execution.updatedAt)
      return false

    this.executions.set(execution.id, { ...current, status: claimedStatus(current.status), updatedAt: now })
    return true
  }

  async getStep(workflowId: string, stepName: string): Promise<WorkflowStepRecord | null> {
    const step = this.steps.get(workflowId)?.get(stepName)
    return step ? cloneJson(step) : null
  }

  async listSteps(workflowId: string): Promise<WorkflowStepRecord[]> {
    const map = this.steps.get(workflowId)
    if (!map) return []

    return Array.from(map.values()).map(s => cloneJson(s))
  }

  async saveStep(step: WorkflowStepRecord): Promise<void> {
    let map = this.steps.get(step.workflowId)

    if (!map) {
      map = new Map()
      this.steps.set(step.workflowId, map)
    }

    map.set(step.stepName, cloneJson(step))
  }

  clear(): void {
    this.executions.clear()
    this.steps.clear()
  }
}

export interface DatabaseWorkflowStoreOptions {
  /** Override executions table name (default: `'workflow_executions'`). */
  executionsTable?: string
  /** Override steps table name (default: `'workflow_steps'`). */
  stepsTable?: string
}

/**
 * SQL-backed durable `WorkflowStore` using `@stacksjs/database/runtime`.
 * Automatically ensures `workflow_executions` and `workflow_steps` tables exist.
 */
export class DatabaseWorkflowStore implements WorkflowStore {
  readonly executionsTable: string
  readonly stepsTable: string
  private ensured = false

  constructor(options: DatabaseWorkflowStoreOptions = {}) {
    this.executionsTable = options.executionsTable ?? 'workflow_executions'
    this.stepsTable = options.stepsTable ?? 'workflow_steps'
  }

  /** Reset table-ensured flag (e.g. after switching databases in tests). */
  resetSchemaCache(): void {
    this.ensured = false
  }

  async ensureTables(): Promise<void> {
    if (this.ensured) return

    const { db, getDatabaseDialect, sqlHelpers } = await import('@stacksjs/database/runtime')
    const dialect = getDatabaseDialect()
    const sql = sqlHelpers(dialect)
    const bigInt = sql.bigInteger

    await createTableIfMissing(db, `
      CREATE TABLE IF NOT EXISTS ${this.executionsTable} (
        id VARCHAR(128) PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        status VARCHAR(32) NOT NULL,
        input TEXT,
        output TEXT,
        error TEXT,
        error_name VARCHAR(128),
        wake_at ${bigInt},
        waiting_for_signal VARCHAR(255),
        signal_timeout_at ${bigInt},
        signals TEXT,
        compensations TEXT,
        created_at ${bigInt} NOT NULL,
        updated_at ${bigInt} NOT NULL,
        completed_at ${bigInt}
      )
    `)

    await createTableIfMissing(db, `
      CREATE TABLE IF NOT EXISTS ${this.stepsTable} (
        workflow_id VARCHAR(128) NOT NULL,
        step_name VARCHAR(255) NOT NULL,
        status VARCHAR(32) NOT NULL,
        output TEXT,
        error TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        wake_at ${bigInt},
        waiting_for_signal VARCHAR(255),
        started_at ${bigInt} NOT NULL,
        completed_at ${bigInt},
        PRIMARY KEY (workflow_id, step_name)
      )
    `)

    this.ensured = true
  }

  private deserializeExecution(row: Record<string, unknown>): WorkflowExecution {
    const parseJson = (v: unknown, fallback: unknown = undefined): unknown => {
      if (v === null || v === undefined) return fallback
      if (typeof v !== 'string') return v

      try { return JSON.parse(v) }
      catch { return fallback }
    }
    const toNumOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v))

    return {
      id: String(row.id),
      name: String(row.name),
      status: String(row.status) as WorkflowStatus,
      input: parseJson(row.input, undefined),
      output: parseJson(row.output, undefined),
      error: row.error != null ? String(row.error) : undefined,
      errorName: row.error_name != null ? String(row.error_name) : undefined,
      wakeAt: toNumOrNull(row.wake_at),
      waitingForSignal: row.waiting_for_signal != null ? String(row.waiting_for_signal) : null,
      signalTimeoutAt: toNumOrNull(row.signal_timeout_at),
      signals: (parseJson(row.signals, {}) as Record<string, unknown>) ?? {},
      compensations: (parseJson(row.compensations, []) as WorkflowCompensationEntry[]) ?? [],
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      completedAt: toNumOrNull(row.completed_at),
    }
  }

  private deserializeStep(row: Record<string, unknown>): WorkflowStepRecord {
    const parseJson = (v: unknown): unknown => {
      if (v === null || v === undefined) return undefined
      if (typeof v !== 'string') return v

      try { return JSON.parse(v) }
      catch { return v }
    }
    const toNumOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v))

    return {
      workflowId: String(row.workflow_id),
      stepName: String(row.step_name),
      status: String(row.status) as WorkflowStepStatus,
      output: parseJson(row.output),
      error: row.error != null ? String(row.error) : undefined,
      attempts: Number(row.attempts ?? 0),
      wakeAt: toNumOrNull(row.wake_at),
      waitingForSignal: row.waiting_for_signal != null ? String(row.waiting_for_signal) : null,
      startedAt: Number(row.started_at),
      completedAt: toNumOrNull(row.completed_at),
    }
  }

  async createExecution(execution: WorkflowExecution): Promise<void> {
    await this.ensureTables()
    const { db } = await import('@stacksjs/database/runtime')
    await db.insertInto(this.executionsTable).values({
      id: execution.id,
      name: execution.name,
      status: execution.status,
      input: execution.input !== undefined ? JSON.stringify(execution.input) : null,
      output: execution.output !== undefined ? JSON.stringify(execution.output) : null,
      error: execution.error ?? null,
      error_name: execution.errorName ?? null,
      wake_at: execution.wakeAt,
      waiting_for_signal: execution.waitingForSignal,
      signal_timeout_at: execution.signalTimeoutAt,
      signals: JSON.stringify(execution.signals ?? {}),
      compensations: JSON.stringify(execution.compensations ?? []),
      created_at: execution.createdAt,
      updated_at: execution.updatedAt,
      completed_at: execution.completedAt,
    } as never).execute()
  }

  async getExecution(id: string): Promise<WorkflowExecution | null> {
    await this.ensureTables()
    const { db } = await import('@stacksjs/database/runtime')
    const rows = await db
      .selectFrom(this.executionsTable)
      .selectAll()
      .where('id', '=', id)
      .execute() as Array<Record<string, unknown>>
    return rows?.[0] ? this.deserializeExecution(rows[0]) : null
  }

  async updateExecution(id: string, patch: Partial<WorkflowExecution>): Promise<void> {
    await this.ensureTables()
    const { db } = await import('@stacksjs/database/runtime')
    const values: Record<string, unknown> = {}
    if ('status' in patch) values.status = patch.status
    if ('output' in patch) values.output = patch.output !== undefined ? JSON.stringify(patch.output) : null
    if ('error' in patch) values.error = patch.error ?? null
    if ('errorName' in patch) values.error_name = patch.errorName ?? null
    if ('wakeAt' in patch) values.wake_at = patch.wakeAt ?? null
    if ('waitingForSignal' in patch) values.waiting_for_signal = patch.waitingForSignal ?? null
    if ('signalTimeoutAt' in patch) values.signal_timeout_at = patch.signalTimeoutAt ?? null
    if ('signals' in patch) values.signals = JSON.stringify(patch.signals ?? {})
    if ('compensations' in patch) values.compensations = JSON.stringify(patch.compensations ?? [])
    if ('updatedAt' in patch) values.updated_at = patch.updatedAt
    if ('completedAt' in patch) values.completed_at = patch.completedAt ?? null

    if (Object.keys(values).length === 0) return

    await db
      .updateTable(this.executionsTable)
      .set(values as never)
      .where('id', '=', id)
      .execute()
  }

  async addSignal(id: string, name: string, payload: unknown, now: number): Promise<boolean> {
    await this.ensureTables()
    const { db, lockRow, sqliteWriteOptions } = await import('@stacksjs/database/runtime')
    // The row stays locked from the read to the write: signals share one
    // column, so whoever writes has to have read what the other wrote.
    return await db.transaction(async (tx) => {
      const row = await lockRow(tx, this.executionsTable, { id })
      if (!row) return false

      const { signals } = this.deserializeExecution(row as Record<string, unknown>)
      await tx
        .updateTable(this.executionsTable)
        .set({ signals: JSON.stringify({ ...signals, [name]: payload ?? null }), updated_at: now } as never)
        .where('id', '=', id)
        .execute()
      return true
    }, sqliteWriteOptions())
  }

  async listDueSleeping(now: number = Date.now()): Promise<WorkflowExecution[]> {
    await this.ensureTables()
    const { db } = await import('@stacksjs/database/runtime')
    const rows = await db
      .selectFrom(this.executionsTable)
      .selectAll()
      .where('status', '=', 'sleeping')
      .where('wake_at', '<=', now)
      .orderBy('wake_at', 'asc')
      .execute() as Array<Record<string, unknown>>
    return (rows ?? []).map(r => this.deserializeExecution(r))
  }

  async listResumable(now: number, staleBefore: number): Promise<WorkflowExecution[]> {
    await this.ensureTables()
    const { db } = await import('@stacksjs/database/runtime')
    const from = () => db.selectFrom(this.executionsTable).selectAll()
    const groups = [
      from().where('status', '=', 'sleeping').where('wake_at', '<=', now).execute(),
      from().where('status', '=', 'waiting').where('signal_timeout_at', '<=', now).execute(),
      from().where('status', '=', 'waiting').where('signals', '!=', '{}').execute(),
      from().where('status', 'in', ['pending', 'running', 'compensating']).where('updated_at', '<=', staleBefore).execute(),
    ] as unknown as Array<Array<Record<string, unknown>>>

    const found = new Map<string, WorkflowExecution>()

    for (const row of (await Promise.all(groups)).flat()) {
      const execution = this.deserializeExecution(row)
      if (isResumable(execution, now, staleBefore))
        found.set(execution.id, execution)
    }

    return [...found.values()].sort((a, b) => a.updatedAt - b.updatedAt)
  }

  async claimExecution(execution: WorkflowExecution, now: number): Promise<boolean> {
    await this.ensureTables()
    const { db, mutationCount } = await import('@stacksjs/database/runtime')
    return mutationCount(await db
      .updateTable(this.executionsTable)
      .set({ status: claimedStatus(execution.status), updated_at: now } as never)
      .where('id', '=', execution.id)
      .where('status', '=', execution.status)
      .where('updated_at', '=', execution.updatedAt)
      .execute()) > 0
  }

  async getStep(workflowId: string, stepName: string): Promise<WorkflowStepRecord | null> {
    await this.ensureTables()
    const { db } = await import('@stacksjs/database/runtime')
    const rows = await db
      .selectFrom(this.stepsTable)
      .selectAll()
      .where('workflow_id', '=', workflowId)
      .where('step_name', '=', stepName)
      .execute() as Array<Record<string, unknown>>
    return rows?.[0] ? this.deserializeStep(rows[0]) : null
  }

  async listSteps(workflowId: string): Promise<WorkflowStepRecord[]> {
    await this.ensureTables()
    const { db } = await import('@stacksjs/database/runtime')
    const rows = await db
      .selectFrom(this.stepsTable)
      .selectAll()
      .where('workflow_id', '=', workflowId)
      .orderBy('started_at', 'asc')
      .execute() as Array<Record<string, unknown>>
    return (rows ?? []).map(r => this.deserializeStep(r))
  }

  async saveStep(step: WorkflowStepRecord): Promise<void> {
    await this.ensureTables()
    const { db } = await import('@stacksjs/database/runtime')
    const existing = await this.getStep(step.workflowId, step.stepName)
    const serializedOutput = step.output !== undefined ? JSON.stringify(step.output) : null

    if (existing) {
      await db
        .updateTable(this.stepsTable)
        .set({
          status: step.status,
          output: serializedOutput,
          error: step.error ?? null,
          attempts: step.attempts,
          wake_at: step.wakeAt,
          waiting_for_signal: step.waitingForSignal,
          started_at: step.startedAt,
          completed_at: step.completedAt,
        } as never)
        .where('workflow_id', '=', step.workflowId)
        .where('step_name', '=', step.stepName)
        .execute()
    }
    else {
      await db.insertInto(this.stepsTable).values({
        workflow_id: step.workflowId,
        step_name: step.stepName,
        status: step.status,
        output: serializedOutput,
        error: step.error ?? null,
        attempts: step.attempts,
        wake_at: step.wakeAt,
        waiting_for_signal: step.waitingForSignal,
        started_at: step.startedAt,
        completed_at: step.completedAt,
      } as never).execute()
    }
  }
}

/**
 * Declare a durable workflow / saga.
 */
export function defineWorkflow<TInput = unknown, TOutput = unknown>(
  definition: WorkflowDefinition<TInput, TOutput>,
): WorkflowDefinition<TInput, TOutput> {
  if (!definition.name || typeof definition.name !== 'string') {
    throw new TypeError('[queue/workflow] defineWorkflow requires a non-empty string `name`')
  }

  if (typeof definition.handle !== 'function') {
    throw new TypeError(`[queue/workflow] Workflow "${definition.name}" requires a \`handle\` function`)
  }

  return definition
}

let defaultStore: WorkflowStore = new MemoryWorkflowStore()

function resolveStore(opts?: { store?: WorkflowStore }): WorkflowStore {
  return opts?.store ?? defaultStore
}

interface RegisteredCompensation {
  stepName: string
  result: unknown
  compensate(result: unknown, error: unknown): void | Promise<void>
}

async function runWorkflowExecution<TInput, TOutput>(
  workflowId: string,
  wf: WorkflowDefinition<TInput, TOutput>,
  store: WorkflowStore,
  opts: WorkflowRunOptions = {},
): Promise<WorkflowExecution<TInput, TOutput>> {
  const execution = await store.getExecution(workflowId) as WorkflowExecution<TInput, TOutput> | null
  if (!execution) {
    throw new Error(`[queue/workflow] Execution "${workflowId}" not found`)
  }

  if (execution.status === 'completed' || execution.status === 'compensated' || execution.status === 'cancelled') {
    return execution
  }

  const now = (): number => resolveNow(opts.now)

  // If sleeping and not yet due, remain sleeping without invoking handler.
  if (execution.status === 'sleeping' && execution.wakeAt !== null && now() < execution.wakeAt) {
    return execution
  }

  // The process rolling this one back stopped before it was done. Its handler
  // is replayed only to find the compensations still owed: no step runs, and
  // the failure that started the rollback is thrown again where it happened.
  const unwinding = execution.status === 'compensating'
  const originalFailure = (): Error => Object.assign(
    new Error(execution.error ?? 'Workflow failed'),
    { name: execution.errorName ?? 'Error' },
  )

  await store.updateExecution(workflowId, {
    status: claimedStatus(execution.status),
    wakeAt: null,
    waitingForSignal: null,
    signalTimeoutAt: null,
    updatedAt: now(),
  })

  const compensationStack: RegisteredCompensation[] = []
  let sleepCounter = 0

  const assertNotCancelled = async (): Promise<void> => {
    const latest = await store.getExecution(workflowId)
    if (latest?.status === 'cancelled') {
      throw new WorkflowCancelledError(workflowId)
    }
  }

  const ctx: WorkflowContext = {
    workflowId,
    workflowName: wf.name,

    async step<T>(stepName: string, fn: () => T | Promise<T>, stepOpts: WorkflowStepOptions<T> = {}): Promise<T> {
      await assertNotCancelled()

      const existing = await store.getStep(workflowId, stepName)
      if (existing && existing.status === 'completed') {
        const cached = existing.output as T

        if (typeof stepOpts.compensate === 'function') {
          compensationStack.push({ stepName, result: cached, compensate: stepOpts.compensate })
        }

        return cached
      }
      if (unwinding) {
        if (existing?.status === 'compensated')
          return existing.output as T

        throw originalFailure()
      }

      const maxAttempts = 1 + Math.max(0, Math.floor(stepOpts.retries ?? 0))
      const retryDelayMs = Math.max(0, Math.floor(stepOpts.retryDelayMs ?? 0))
      let attempts = existing?.attempts ?? 0
      const startedAt = existing?.startedAt ?? now()
      let lastError: unknown

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        attempts++
        await store.saveStep({
          workflowId,
          stepName,
          status: 'running',
          attempts,
          wakeAt: null,
          waitingForSignal: null,
          startedAt,
          completedAt: null,
        })

        try {
          const result = await fn()
          await store.saveStep({
            workflowId,
            stepName,
            status: 'completed',
            output: result,
            attempts,
            wakeAt: null,
            waitingForSignal: null,
            startedAt,
            completedAt: now(),
          })

          if (typeof stepOpts.compensate === 'function') {
            compensationStack.push({ stepName, result, compensate: stepOpts.compensate })
          }

          return result
        }
        catch (err) {
          lastError = err

          if (err instanceof WorkflowPauseSignal || err instanceof WorkflowCancelledError) {
            throw err
          }

          if (attempt < maxAttempts && retryDelayMs > 0) {
            await new Promise(resolve => setTimeout(resolve, retryDelayMs))
          }
        }
      }

      await store.saveStep({
        workflowId,
        stepName,
        status: 'failed',
        error: errorMessage(lastError),
        attempts,
        wakeAt: null,
        waitingForSignal: null,
        startedAt,
        completedAt: now(),
      })
      throw lastError
    },

    async sleep(durationMs: number, stepName?: string): Promise<void> {
      await assertNotCancelled()
      sleepCounter++
      const key = stepName ?? `__sleep_${sleepCounter}`
      const existing = await store.getStep(workflowId, key)
      if (existing && existing.status === 'completed') return
      if (unwinding) throw originalFailure()

      const currentNow = now()

      if (existing && existing.status === 'sleeping' && existing.wakeAt !== null) {
        if (currentNow >= existing.wakeAt) {
          await store.saveStep({
            ...existing,
            status: 'completed',
            completedAt: currentNow,
          })
          return
        }

        throw new WorkflowPauseSignal('sleeping', existing.wakeAt, null, null)
      }

      if (durationMs <= 0) {
        await store.saveStep({
          workflowId,
          stepName: key,
          status: 'completed',
          attempts: 1,
          wakeAt: currentNow,
          waitingForSignal: null,
          startedAt: currentNow,
          completedAt: currentNow,
        })
        return
      }

      const wakeAt = currentNow + durationMs
      await store.saveStep({
        workflowId,
        stepName: key,
        status: 'sleeping',
        attempts: 1,
        wakeAt,
        waitingForSignal: null,
        startedAt: currentNow,
        completedAt: null,
      })
      throw new WorkflowPauseSignal('sleeping', wakeAt, null, null)
    },

    async waitForSignal<T = unknown>(signalName: string, waitOpts: WorkflowWaitSignalOptions = {}): Promise<T> {
      await assertNotCancelled()
      const key = waitOpts.stepName ?? `__signal_${signalName}`
      const existing = await store.getStep(workflowId, key)
      if (existing && existing.status === 'completed') {
        return existing.output as T
      }

      if (unwinding) throw originalFailure()

      const currentNow = now()
      const latestExec = await store.getExecution(workflowId)
      const signals = latestExec?.signals ?? {}

      if (Object.hasOwn(signals, signalName)) {
        const payload = signals[signalName] as T
        await store.saveStep({
          workflowId,
          stepName: key,
          status: 'completed',
          output: payload,
          attempts: (existing?.attempts ?? 0) + 1,
          wakeAt: null,
          waitingForSignal: signalName,
          startedAt: existing?.startedAt ?? currentNow,
          completedAt: currentNow,
        })
        return payload
      }

      // Check timeout if we already persisted a waiting step with a deadline.
      if (existing && existing.status === 'waiting' && existing.wakeAt !== null && currentNow >= existing.wakeAt) {
        const timeoutErr = new WorkflowTimeoutError(workflowId, signalName)
        await store.saveStep({
          ...existing,
          status: 'failed',
          error: timeoutErr.message,
          completedAt: currentNow,
        })
        throw timeoutErr
      }

      const timeoutAt = existing?.wakeAt
        ?? (waitOpts.timeoutMs != null ? currentNow + waitOpts.timeoutMs : null)

      await store.saveStep({
        workflowId,
        stepName: key,
        status: 'waiting',
        attempts: existing?.attempts ?? 1,
        wakeAt: timeoutAt,
        waitingForSignal: signalName,
        startedAt: existing?.startedAt ?? currentNow,
        completedAt: null,
      })

      throw new WorkflowPauseSignal('waiting', null, signalName, timeoutAt)
    },
  }

  // Shows a long step is still being worked on, so `resumeDue()` in another
  // process leaves this execution alone.
  const heartbeat = setInterval(() => {
    void (async () => store.updateExecution(workflowId, { updatedAt: now() }))().catch(() => {})
  }, HEARTBEAT_MS)
  heartbeat.unref?.()

  try {
    const output = await wf.handle(ctx, execution.input)
    if (unwinding) throw originalFailure()

    const finishedAt = now()
    await store.updateExecution(workflowId, {
      status: 'completed',
      output,
      wakeAt: null,
      waitingForSignal: null,
      signalTimeoutAt: null,
      updatedAt: finishedAt,
      completedAt: finishedAt,
    })
    return (await store.getExecution(workflowId)) as WorkflowExecution<TInput, TOutput>
  }
  catch (err) {
    if (err instanceof WorkflowPauseSignal) {
      await store.updateExecution(workflowId, {
        status: err.kind,
        wakeAt: err.wakeAt,
        waitingForSignal: err.signalName,
        signalTimeoutAt: err.timeoutAt,
        updatedAt: now(),
      })
      return (await store.getExecution(workflowId)) as WorkflowExecution<TInput, TOutput>
    }

    if (err instanceof WorkflowCancelledError) {
      await store.updateExecution(workflowId, {
        status: 'cancelled',
        updatedAt: now(),
        completedAt: now(),
      })
      return (await store.getExecution(workflowId)) as WorkflowExecution<TInput, TOutput>
    }

    // Permanent step/workflow failure: execute saga compensations in reverse LIFO order.
    const errMsg = errorMessage(err)
    const errNm = errorName(err)
    const trace: WorkflowCompensationEntry[] = [...(execution.compensations ?? [])]
    let compensationFailed = unwinding && trace.some(entry => entry.status === 'failed')

    if (compensationStack.length > 0) {
      await store.updateExecution(workflowId, {
        status: 'compensating',
        error: errMsg,
        errorName: errNm,
        updatedAt: now(),
      })

      for (let i = compensationStack.length - 1; i >= 0; i--) {
        const entry = compensationStack[i]!

        try {
          await entry.compensate(entry.result, err)
          const at = now()
          trace.push({ stepName: entry.stepName, status: 'completed', at })
          const stepRec = await store.getStep(workflowId, entry.stepName)

          if (stepRec) {
            await store.saveStep({ ...stepRec, status: 'compensated' })
          }
        }
        catch (compErr) {
          compensationFailed = true
          trace.push({
            stepName: entry.stepName,
            status: 'failed',
            error: errorMessage(compErr),
            at: now(),
          })
        }

        await store.updateExecution(workflowId, { compensations: trace, updatedAt: now() })
      }
    }

    const finalStatus: WorkflowStatus = (compensationStack.length > 0 || unwinding) && !compensationFailed
      ? 'compensated'
      : 'failed'
    const finishedAt = now()

    await store.updateExecution(workflowId, {
      status: finalStatus,
      error: errMsg,
      errorName: errNm,
      compensations: trace,
      wakeAt: null,
      waitingForSignal: null,
      signalTimeoutAt: null,
      updatedAt: finishedAt,
      completedAt: finishedAt,
    })

    if (opts.rethrow) {
      throw err
    }

    return (await store.getExecution(workflowId)) as WorkflowExecution<TInput, TOutput>
  }
  finally {
    clearInterval(heartbeat)
  }
}

function lookupWorkflowInRegistry(
  registry: WorkflowRegistry,
  name: string,
): WorkflowDefinition<unknown, unknown> | undefined {
  if (registry instanceof Map) return registry.get(name)
  if (Array.isArray(registry)) return registry.find(w => w.name === name)

  return (registry as Record<string, WorkflowDefinition<unknown, unknown>>)[name]
}

/**
 * Facade for starting, resuming, signaling, inspecting, cancelling, and
 * waking durable workflows.
 */
export const Workflow = {
  /** Configure the default store used when `opts.store` is omitted. */
  setDefaultStore(store: WorkflowStore): void {
    defaultStore = store
  },

  /** Return the currently configured default `WorkflowStore`. */
  getDefaultStore(): WorkflowStore {
    return defaultStore
  },

  /** Start a new execution of `wf` with `input`. */
  async start<TInput, TOutput>(
    wf: WorkflowDefinition<TInput, TOutput>,
    input: TInput,
    opts: WorkflowRunOptions = {},
  ): Promise<WorkflowExecution<TInput, TOutput>> {
    const store = resolveStore(opts)
    const id = opts.id ?? randomUUID()
    const createdAt = resolveNow(opts.now)

    const execution: WorkflowExecution<TInput, TOutput> = {
      id,
      name: wf.name,
      status: 'pending',
      input,
      wakeAt: null,
      waitingForSignal: null,
      signalTimeoutAt: null,
      signals: {},
      compensations: [],
      createdAt,
      updatedAt: createdAt,
      completedAt: null,
    }

    await store.createExecution(execution)
    return await runWorkflowExecution(id, wf, store, opts)
  },

  /** Resume an existing workflow execution (e.g. after sleep, signal, or restart). */
  async resume<TInput, TOutput>(
    workflowId: string,
    wf: WorkflowDefinition<TInput, TOutput>,
    opts: WorkflowRunOptions = {},
  ): Promise<WorkflowExecution<TInput, TOutput>> {
    const store = resolveStore(opts)
    return await runWorkflowExecution(workflowId, wf, store, opts)
  },

  /**
   * Deliver a named signal payload to a workflow. If `opts.workflow` is provided,
   * immediately resumes the workflow and returns the post-resume execution.
   */
  async signal<TPayload = unknown>(
    workflowId: string,
    signalName: string,
    payload: TPayload,
    opts: WorkflowSignalOptions = {},
  ): Promise<WorkflowExecution> {
    const store = resolveStore(opts)
    const at = resolveNow(opts.now)

    if (store.addSignal) {
      if (!await store.addSignal(workflowId, signalName, payload, at))
        throw new Error(`[queue/workflow] Execution "${workflowId}" not found`)
    }
    else {
      const exec = await store.getExecution(workflowId)
      if (!exec)
        throw new Error(`[queue/workflow] Execution "${workflowId}" not found`)

      await store.updateExecution(workflowId, {
        signals: { ...(exec.signals ?? {}), [signalName]: payload ?? null },
        updatedAt: at,
      })
    }

    if (opts.workflow) {
      return await runWorkflowExecution(workflowId, opts.workflow, store, opts)
    }

    return (await store.getExecution(workflowId))!
  },

  /** Inspect the persisted status and step history of a workflow execution. */
  async status(
    workflowId: string,
    opts: { store?: WorkflowStore } = {},
  ): Promise<(WorkflowExecution & { steps: WorkflowStepRecord[] }) | null> {
    const store = resolveStore(opts)
    const exec = await store.getExecution(workflowId)
    if (!exec) return null
    const steps = await store.listSteps(workflowId)
    return { ...exec, steps }
  },

  /** Cancel a running, sleeping, or waiting workflow execution. */
  async cancel(
    workflowId: string,
    opts: { store?: WorkflowStore, now?: number | (() => number) } = {},
  ): Promise<WorkflowExecution | null> {
    const store = resolveStore(opts)
    const exec = await store.getExecution(workflowId)
    if (!exec) return null

    if (exec.status === 'completed' || exec.status === 'compensated' || exec.status === 'failed') {
      return exec
    }

    const at = resolveNow(opts.now)
    await store.updateExecution(workflowId, {
      status: 'cancelled',
      wakeAt: null,
      waitingForSignal: null,
      signalTimeoutAt: null,
      updatedAt: at,
      completedAt: at,
    })
    return await store.getExecution(workflowId)
  },

  /**
   * Find all sleeping workflows whose `wakeAt <= now` and resume each one
   * using the matching workflow definition from `registry`.
   */
  async resumeDueSleeping(
    registry: WorkflowRegistry,
    opts: WorkflowRunOptions = {},
  ): Promise<WorkflowExecution[]> {
    const store = resolveStore(opts)
    const currentNow = resolveNow(opts.now)
    const due = await store.listDueSleeping(currentNow)
    const results: WorkflowExecution[] = []

    for (const exec of due) {
      const wf = lookupWorkflowInRegistry(registry, exec.name)
      if (!wf || store.claimExecution && !await store.claimExecution(exec, currentNow)) continue

      const updated = await runWorkflowExecution(exec.id, wf, store, {
        ...opts,
        store,
        now: opts.now ?? currentNow,
      })
      results.push(updated)
    }

    return results
  },

  /**
   * Resume everything that can go on: due sleepers, waiters whose signal
   * arrived or timed out, and executions whose process stopped partway.
   *
   * Call it from the scheduler (the default `ResumeSleepingWorkflowsJob` does)
   * with a store every process shares, such as `DatabaseWorkflowStore`. The
   * default store lives in one process's memory and is lost with it.
   *
   * Finished steps are not run again. A step that was running when its process
   * stopped is, so make steps safe to repeat.
   */
  async resumeDue(
    registry: WorkflowRegistry,
    opts: WorkflowResumeDueOptions = {},
  ): Promise<WorkflowExecution[]> {
    const store = resolveStore(opts)
    if (!store.listResumable)
      return await Workflow.resumeDueSleeping(registry, opts)

    const currentNow = resolveNow(opts.now)
    const staleAfterMs = opts.staleAfterMs ?? DEFAULT_STALE_AFTER_MS
    if (!Number.isFinite(staleAfterMs) || staleAfterMs < 0)
      throw new RangeError('[queue/workflow] staleAfterMs must be a non-negative number of milliseconds')

    const results: WorkflowExecution[] = []

    for (const exec of await store.listResumable(currentNow, currentNow - staleAfterMs)) {
      const wf = lookupWorkflowInRegistry(registry, exec.name)
      if (!wf || store.claimExecution && !await store.claimExecution(exec, currentNow)) continue

      try {
        results.push(await runWorkflowExecution(exec.id, wf, store, { ...opts, store }))
      }
      catch (error) {
        if (opts.rethrow) throw error
        // One broken execution must not keep the others from resuming.
        log.error(`[queue/workflow] Could not resume "${exec.name}" (${exec.id})`, error as Error)
      }
    }

    return results
  },
}

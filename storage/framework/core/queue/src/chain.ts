/**
 * Native Job Chaining (`Bus.chain` / `jobChain` / `ChainBuilder`).
 *
 * Works across Stacks' native `Job` / `job()` pipeline and every queue driver
 * (`sync`, `memory`, `database`, `redis`, `sqs`, and `FakeQueue`).
 *
 * Remaining chain steps are persisted as serializable JSON inside each job's
 * `JobEnvelope.chain` metadata so worker restarts continue chains cleanly.
 */

import type { ContextSnapshot } from '@stacksjs/utils'
import type { Job, JobPayloadArgs } from './action'
import type { QueueDriver } from './driver'
import type { ChainEnvelopeState, JobEnvelope, SerializableChainStep } from './envelope'
import type { QueueConnectionName } from './index'
import type { JobName, JobPayload } from './job'
import { log } from '@stacksjs/logging'
import { deliverPayload } from './delivery'
import { resolveQueueDriver, waitForSyncDelay } from './driver'
import {
  captureContextSnapshot,
  createEnvelope,
  encryptEnvelopePayload,
  openChainState,
  runWithContextSnapshot,
  sealChainState,
  serializeEnvelope,
} from './envelope'
import { emitQueueEvent, hasQueueEventListeners } from './events'
import { ExpiringRegistry } from './expiring-registry'
import type { BackoffSettings } from './backoff'
import { backoffSettings } from './backoff'
import type { InlineJobEntry } from './inline-registry'
import { registerInlineJob, unregisterInlineJob } from './inline-registry'

export type ChainCatchHandler = (error: Error) => void | Promise<void>

export interface ChainStepOptions extends BackoffSettings {
  queue?: string
  delay?: number
  tries?: number
  timeout?: number
  encrypted?: boolean
  connection?: QueueConnectionName
}

type RequiredOrOptionalPayload<T> = unknown extends T
  ? { payload?: T }
  : undefined extends T
    ? { payload?: T }
    : { payload: T }

type NamedChainJobStep = {
  [K in JobName]: {
    job: K
    options?: ChainStepOptions
  } & RequiredOrOptionalPayload<JobPayload<K>>
}[JobName]

/**
 * Anything that can appear inside `Bus.chain([...])`.
 */
export type ChainableJob =
  | Job<never>
  | JobName
  | NamedChainJobStep
  | {
    job: Job<never>
    payload?: unknown
    options?: ChainStepOptions
  }
  | {
    toChainStep: () => NormalizedChainInput
  }

/**
 * One chain step whose payload is type-checked against its job instance:
 * `Bus.chain([chainable(SendWelcomeEmail, { email: 'a@example.com' })])`.
 */
export function chainable<T>(
  job: Job<T>,
  ...args: unknown extends T
    ? [payload?: T, options?: ChainStepOptions]
    : undefined extends T
      ? [payload?: T, options?: ChainStepOptions]
      : [payload: T, options?: ChainStepOptions]
): { job: Job<T>, payload?: T, options?: ChainStepOptions } {
  const [payload, options] = args
  return options !== undefined ? { job, payload, options } : { job, payload }
}

export interface NormalizedChainInput {
  jobName: string
  payload?: unknown
  jobInstance?: Job<never>
  options?: ChainStepOptions
}

export interface DispatchedChainResult {
  chainId: string
  status: 'queued' | 'completed' | 'failed'
}

/** What this process keeps for a chain: its `.catch(fn)` handlers and its inline steps. */
interface LocalChain {
  handlers: ChainCatchHandler[]
  totalSteps: number
}

interface LocalChainStore {
  /** Chains that end in this process, on the `sync` and `memory` drivers. */
  own: Map<string, LocalChain>
  /** Chains a worker in another process may end without this one hearing of it. */
  shared: ExpiringRegistry<LocalChain>
}

const CHAIN_CALLBACKS_KEY = Symbol.for('stacks.queue.chainCallbacks')
const MAX_SHARED_CHAINS = 1000
const SHARED_CHAIN_TTL_MS = 24 * 60 * 60 * 1000

function getLocalChains(): LocalChainStore {
  const g = globalThis as unknown as Record<symbol, LocalChainStore | undefined>
  return g[CHAIN_CALLBACKS_KEY] ??= {
    own: new Map(),
    shared: new ExpiringRegistry<LocalChain>({
      max: MAX_SHARED_CHAINS,
      ttlMs: SHARED_CHAIN_TTL_MS,
      onDrop: (chainId, chain) => unregisterInlineSteps(chainId, chain.totalSteps),
    }),
  }
}

function unregisterInlineSteps(chainId: string, totalSteps: number): void {
  for (let i = 0; i < totalSteps; i++)
    unregisterInlineJob(`chain:${chainId}:${i}`)
}

function isProcessLocalDriver(driver: string): boolean {
  return driver === 'sync' || driver === 'memory'
}

function cleanupChainResources(chainId: string, totalSteps: number): void {
  const chains = getLocalChains()
  chains.own.delete(chainId)
  chains.shared.delete(chainId)
  unregisterInlineSteps(chainId, totalSteps)
}

let warnedAboutLocalCatch = false

/** Said once: a function cannot reach a worker in another process. */
function warnAboutLocalCatch(driver: string): void {
  if (warnedAboutLocalCatch) return

  warnedAboutLocalCatch = true
  log.warn(
    `[queue] A chain on the '${driver}' queue has a .catch(fn) handler. It runs only if the step fails in the process that `
    + `dispatched the chain, so a separate worker (buddy queue:work) will not call it. Use .catchJob('JobName') to be told from any worker.`,
  )
}

function isJobInstance(value: unknown): value is Job<never> {
  return Boolean(
    value
    && typeof value === 'object'
    && ('handle' in value || 'action' in value)
    && 'dispatch' in value
    && typeof (value as { dispatch?: unknown }).dispatch === 'function',
  )
}

function normalizeChainItem(item: ChainableJob): NormalizedChainInput {
  if (typeof item === 'string') {
    return { jobName: item }
  }

  if (item && typeof item === 'object' && 'toChainStep' in item && typeof item.toChainStep === 'function') {
    return item.toChainStep()
  }

  if (isJobInstance(item)) {
    return {
      jobName: item.name || item.constructor.name || 'AnonymousJob',
      jobInstance: item,
      options: {
        queue: item.queue,
        tries: typeof item.tries === 'number' ? item.tries : undefined,
        timeout: item.timeout,
        ...backoffSettings(item),
        encrypted: item.encrypted,
      },
    }
  }

  if (item && typeof item === 'object' && 'job' in item) {
    const inner = item.job
    if (typeof inner === 'string') {
      return {
        jobName: inner,
        payload: item.payload,
        options: item.options,
      }
    }

    if (isJobInstance(inner)) {
      return {
        jobName: inner.name || inner.constructor.name || 'AnonymousJob',
        payload: item.payload,
        jobInstance: inner,
        options: {
          queue: item.options?.queue ?? inner.queue,
          delay: item.options?.delay,
          tries: item.options?.tries ?? (typeof inner.tries === 'number' ? inner.tries : undefined),
          timeout: item.options?.timeout ?? inner.timeout,
          ...backoffSettings(item.options, inner),
          encrypted: item.options?.encrypted ?? inner.encrypted,
          connection: item.options?.connection,
        },
      }
    }
  }

  throw new Error('[queue/chain] Unsupported item passed to Bus.chain(...)')
}

/**
 * A step given by name runs with the job file's own queue and encryption.
 * (Its tries, timeout and backoff are read from the file by the worker.)
 */
async function withDeclaredOptions(step: NormalizedChainInput): Promise<NormalizedChainInput> {
  if (step.jobInstance)
    return step

  const { jobDefaults } = await import('./job')
  const declared = await jobDefaults(step.jobName)
  return {
    ...step,
    options: {
      ...step.options,
      queue: step.options?.queue ?? declared.queue,
      encrypted: step.options?.encrypted ?? declared.encrypted,
    },
  }
}

/** The envelope as it is stored: its payload, and any later step's, encrypted when asked. */
async function wireChainEnvelope(envelope: JobEnvelope): Promise<JobEnvelope> {
  const sealed = await sealChainState(envelope)
  return sealed.encrypted ? encryptEnvelopePayload(sealed) : sealed
}

/** Pauses before each further attempt at queueing a chain's next step. */
const CHAIN_DISPATCH_RETRY_MS = [100, 500, 2000]

/**
 * Queue the next step of a chain whose current step has already finished.
 *
 * That step is gone from the queue by now, so nothing would ever try again: a
 * dispatch that failed once used to end the chain with a warning in the log.
 * It is retried, and if the queue stays unreachable the step is recorded in
 * `failed_jobs`, where `buddy queue:retry` picks the chain up again.
 */
async function dispatchNextStep(envelope: JobEnvelope, driver: QueueDriver, queueName: string, delay?: number): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await dispatchChainEnvelope(envelope, driver, queueName, delay)
    }
    catch (cause) {
      const pause = CHAIN_DISPATCH_RETRY_MS[attempt]

      if (pause !== undefined) {
        await new Promise(resolve => setTimeout(resolve, pause))
        continue
      }

      const error = cause instanceof Error ? cause : new Error(String(cause))
      const { moveToFailedJobs } = await import('./worker')
      const payload = serializeEnvelope(await wireChainEnvelope(envelope))
      const kept = await moveToFailedJobs(
        { queue: queueName, payload, connection: driver },
        error,
        { attempts: 0, maxAttempts: envelope.options?.tries ?? 1, durationMs: 0 },
      )
      if (!kept)
        throw error

      await log.error(`[queue/chain] Could not queue "${envelope.jobName}", the next step of chain ${envelope.chain?.chainId}. It is in failed_jobs; run \`buddy queue:retry\` to continue the chain.`, error)
      return
    }
  }
}

async function dispatchChainEnvelope(
  envelope: JobEnvelope,
  driver: QueueDriver,
  queueName: string,
  delay?: number,
): Promise<void> {
  const wireEnvelope = await wireChainEnvelope(envelope)
  await deliverPayload(driver, queueName, serializeEnvelope(wireEnvelope), { delay })

  if (hasQueueEventListeners('job:added')) {
    await emitQueueEvent('job:added', {
      jobName: wireEnvelope.jobName,
      queueName,
      data: wireEnvelope.payload,
    })
  }
}

/**
 * Called by workers after a job carrying `envelope.chain` completes
 * successfully. Dispatches the next remaining step (preserving serializable
 * chain state, context snapshot, and traceId) or cleans up when done.
 */
export async function advanceJobChain(completedEnvelope: JobEnvelope): Promise<boolean> {
  if (!completedEnvelope.chain) return false

  const chain = await openChainState(completedEnvelope.chain)

  if (!chain.remaining || chain.remaining.length === 0) {
    cleanupChainResources(chain.chainId, chain.totalSteps)
    return false
  }

  const [nextStep, ...rest] = chain.remaining

  if (!nextStep) {
    cleanupChainResources(chain.chainId, chain.totalSteps)
    return false
  }

  const nextChainState: ChainEnvelopeState = {
    chainId: chain.chainId,
    stepIndex: chain.stepIndex + 1,
    totalSteps: chain.totalSteps,
    queue: chain.queue,
    connection: chain.connection,
    remaining: rest,
    catchJob: chain.catchJob,
  }

  const targetQueue = nextStep.options?.queue || chain.queue || 'default'
  const driver = resolveQueueDriver(nextStep.options?.connection ?? chain.connection)

  const nextEnvelope = createEnvelope(
    nextStep.jobName,
    nextStep.payload,
    {
      queue: targetQueue,
      tries: nextStep.options?.tries,
      timeout: nextStep.options?.timeout,
      ...backoffSettings(nextStep.options),
      lease: nextStep.options?.lease,
    },
    completedEnvelope.traceId,
    undefined,
    {
      encrypted: nextStep.options?.encrypted,
      contextSnapshot: completedEnvelope.contextSnapshot,
      chain: nextChainState,
      inlineJobKey: nextStep.inlineJobKey,
    },
  )

  if (driver === 'sync') {
    const { runJob } = await import('./job')

    try {
      await waitForSyncDelay(nextStep.options?.delay)
      await runJob(nextEnvelope.jobName, {
        payload: nextEnvelope.payload,
        traceId: nextEnvelope.traceId,
        contextSnapshot: nextEnvelope.contextSnapshot,
        inlineJobKey: nextEnvelope.inlineJobKey,
      })
      await advanceJobChain(nextEnvelope)
    }
    catch (error) {
      await failJobChain(nextChainState, error instanceof Error ? error : new Error(String(error)))
    }

    return true
  }

  try {
    await dispatchNextStep(nextEnvelope, driver, targetQueue, nextStep.options?.delay)
  }
  catch (error) {
    await failJobChain(nextChainState, error instanceof Error ? error : new Error(String(error)))
    throw error
  }

  return true
}

/**
 * Called by workers when a job in a chain fails permanently.
 * Stops the chain (never dispatching remaining steps) and invokes any
 * registered `.catch(err)` callbacks (and persistent `catchJob` if configured).
 */
export async function failJobChain(state: ChainEnvelopeState | undefined, error: Error): Promise<void> {
  if (!state) return

  const chain = await openChainState(state)

  const chains = getLocalChains()
  const handlers = (chains.own.get(chain.chainId) ?? chains.shared.get(chain.chainId))?.handlers ?? []
  cleanupChainResources(chain.chainId, chain.totalSteps)

  for (const handler of handlers) {
    try {
      await handler(error)
    }
    catch {
      // Catch handler errors must not crash the worker loop
    }
  }

  if (chain.catchJob) {
    try {
      const { job } = await import('./job')
      const basePayload = (chain.catchJob.payload && typeof chain.catchJob.payload === 'object')
        ? (chain.catchJob.payload as Record<string, unknown>)
        : {}
      await job(chain.catchJob.jobName as never, {
        ...basePayload,
        chainId: chain.chainId,
        error: error.message,
      } as never).dispatch()
    }
    catch {
      // Best-effort persistent catch job dispatch
    }
  }
}

/**
 * Fluent builder for native job chains (`Bus.chain([...])` / `jobChain([...])`).
 */
export class ChainBuilder {
  private readonly items: ChainableJob[]
  private queueName?: string
  private connectionName?: string
  private catchHandlers: ChainCatchHandler[] = []
  private persistentCatchJob?: { jobName: string, payload?: unknown }
  private delaySeconds?: number

  constructor(jobs: ChainableJob[]) {
    this.items = [...jobs]
  }

  /**
   * Append another job to this chain.
   */
  append(job: ChainableJob): this {
    this.items.push(job)
    return this
  }

  /**
   * Set the queue name for jobs in the chain (individual job queues can still override if set).
   */
  onQueue(queue: string): this {
    this.queueName = queue
    return this
  }

  /**
   * Set the queue connection/driver for this chain (`'sync' | 'memory' | 'database' | 'redis' | 'sqs'`).
   */
  onConnection(connection: QueueConnectionName): this {
    this.connectionName = connection
    return this
  }

  /**
   * Delay the first job in the chain by `seconds`.
   */
  delay(seconds: number): this {
    this.delaySeconds = seconds
    return this
  }

  /**
   * Register a handler invoked if any job in the chain fails permanently.
   *
   * A function stays in the process that dispatched the chain. On the
   * `database`, `redis` and `sqs` drivers a separate worker cannot call it:
   * use {@link catchJob} there.
   */
  catch(handler: ChainCatchHandler): this {
    this.catchHandlers.push(handler)
    return this
  }

  /**
   * Register a persistent job name to dispatch if the chain fails across worker restarts.
   */
  catchJob<const N extends JobName>(jobName: N, ...payload: JobPayloadArgs<JobPayload<N>>): this {
    this.persistentCatchJob = { jobName, payload: payload[0] }
    return this
  }

  /**
   * Dispatch the chain onto the configured queue driver.
   */
  async dispatch(): Promise<DispatchedChainResult> {
    const chainId = crypto.randomUUID()
    const normalized = await Promise.all(this.items.map(async item => withDeclaredOptions(normalizeChainItem(item))))

    // Testing fake mode
    const { isFaked, getFakeQueue } = await import('./testing')

    if (isFaked()) {
      getFakeQueue()?.recordChain(
        normalized.map(step => ({
          name: step.jobName,
          payload: step.payload,
          options: step.options as Record<string, unknown> | undefined,
        })),
        {
          chainId,
          queue: this.queueName || 'default',
          connection: this.connectionName,
        },
      )
      return { chainId, status: 'queued' }
    }

    if (normalized.length === 0) {
      return { chainId, status: 'completed' }
    }

    const driver = resolveQueueDriver(this.connectionName)
    const contextSnapshot: ContextSnapshot | undefined = captureContextSnapshot()

    // Only execute the initial run of sync steps here. The first queued step
    // carries the remaining steps, including any later sync overrides.
    const drivers = normalized.map(step => resolveQueueDriver(step.options?.connection ?? driver))
    const firstQueued = drivers.findIndex(connection => connection !== 'sync')
    const initialDelay = this.delaySeconds ?? normalized[0]!.options?.delay

    if (firstQueued !== 0) {
      const syncCount = firstQueued === -1 ? normalized.length : firstQueued

      for (let i = 0; i < syncCount; i++) {
        const step = normalized[i]!

        try {
          await waitForSyncDelay(i === 0 ? initialDelay : step.options?.delay)

          if (step.jobInstance) {
            await runWithContextSnapshot(contextSnapshot, async () => {
              await (step.jobInstance!.dispatchNow as (payload?: unknown) => Promise<unknown>)(step.payload)
            })
          }
          else {
            const { runJob } = await import('./job')
            await runJob(step.jobName, {
              payload: step.payload,
              contextSnapshot,
            })
          }
        }
        catch (err) {
          const error = err instanceof Error ? err : new Error(String(err))
          getLocalChains().own.set(chainId, { handlers: [...this.catchHandlers], totalSteps: normalized.length })
          const hadHandlers = this.catchHandlers.length > 0 || Boolean(this.persistentCatchJob)
          await failJobChain(
            {
              chainId,
              stepIndex: i,
              totalSteps: normalized.length,
              queue: this.queueName,
              connection: this.connectionName,
              remaining: [],
              catchJob: this.persistentCatchJob,
            },
            error,
          )

          if (!hadHandlers) {
            throw error
          }

          return { chainId, status: 'failed' }
        }
      }

      if (firstQueued === -1) return { chainId, status: 'completed' }
    }

    const serializableSteps: SerializableChainStep[] = normalized.slice(firstQueued).map((step, offset) => {
      const index = firstQueued + offset
      let inlineJobKey: string | undefined

      if (step.jobInstance && (typeof step.jobInstance.handle === 'function' || step.jobInstance.action)) {
        inlineJobKey = `chain:${chainId}:${index}`
        registerInlineJob(inlineJobKey, {
          name: step.jobName,
          handle: step.jobInstance.handle as InlineJobEntry['handle'],
          action: step.jobInstance.action as string | (() => unknown) | undefined,
          middleware: step.jobInstance.middleware,
          tries: typeof step.jobInstance.tries === 'number' ? step.jobInstance.tries : undefined,
          timeout: step.jobInstance.timeout,
          backoff: (typeof step.jobInstance.backoff === 'number' || Array.isArray(step.jobInstance.backoff))
            ? step.jobInstance.backoff
            : undefined,
          encrypted: step.jobInstance.encrypted,
        })
      }

      return {
        jobName: step.jobName,
        payload: step.payload,
        options: {
          queue: step.options?.queue ?? this.queueName,
          delay: step.options?.delay,
          tries: step.options?.tries,
          timeout: step.options?.timeout,
          ...backoffSettings(step.options),
          encrypted: step.options?.encrypted,
          connection: step.options?.connection,
        },
        ...(inlineJobKey ? { inlineJobKey } : {}),
      }
    })

    // Preserve original indexes for the worker and chain handler cleanup.
    const local: LocalChain = { handlers: [...this.catchHandlers], totalSteps: normalized.length }
    const elsewhere = drivers.slice(firstQueued).find(connection => !isProcessLocalDriver(connection))

    if (local.handlers.length > 0 || serializableSteps.some(step => step.inlineJobKey)) {
      if (elsewhere) {
        const waits = normalized.reduce((total, step) => total + (step.options?.delay ?? 0), this.delaySeconds ?? 0)
        getLocalChains().shared.set(chainId, local, waits * 1000)
      }
      else {
        getLocalChains().own.set(chainId, local)
      }
    }

    if (elsewhere && local.handlers.length > 0)
      warnAboutLocalCatch(elsewhere)

    const [firstStep, ...remaining] = serializableSteps
    const firstQueue = firstStep!.options?.queue || this.queueName || 'default'
    const firstDelay = firstQueued === 0 ? initialDelay : firstStep!.options?.delay

    const chainState: ChainEnvelopeState = {
      chainId,
      stepIndex: firstQueued,
      totalSteps: normalized.length,
      queue: this.queueName,
      connection: this.connectionName ?? driver,
      remaining,
      catchJob: this.persistentCatchJob,
    }

    let traceId: string | undefined

    try {
      const { getTraceId } = await import('@stacksjs/router')
      traceId = getTraceId()
    }
    catch {
      // Optional router trace context
    }

    const firstEnvelope = createEnvelope(
      firstStep!.jobName,
      firstStep!.payload,
      {
        queue: firstQueue,
        tries: firstStep!.options?.tries,
        timeout: firstStep!.options?.timeout,
        ...backoffSettings(firstStep!.options),
      },
      traceId,
      undefined,
      {
        encrypted: firstStep!.options?.encrypted,
        contextSnapshot,
        chain: chainState,
        inlineJobKey: firstStep!.inlineJobKey,
      },
    )

    const firstDriver = drivers[firstQueued]!

    try {
      await dispatchChainEnvelope(firstEnvelope, firstDriver, firstQueue, firstDelay)
    }
    catch (err) {
      cleanupChainResources(chainId, normalized.length)
      throw err
    }

    return { chainId, status: 'queued' }
  }
}

/**
 * Create a native job chain builder.
 */
export function jobChain(jobs: ChainableJob[]): ChainBuilder {
  return new ChainBuilder(jobs)
}

/**
 * Laravel-style `Bus` facade for dispatching chains, batches, and jobs.
 */
export const Bus = {
  /**
   * Create a fluent job chain (`Bus.chain([j1, j2]).onQueue('default').catch(fn).dispatch()`).
   */
  chain(jobs: ChainableJob[]): ChainBuilder {
    return new ChainBuilder(jobs)
  },

  /**
   * Create a fluent job batch (`Bus.batch([...]).dispatch()`).
   */
  batch(jobs: readonly import('./batch').BatchEntry[]): import('./batch').PendingBatch {
    // eslint-disable-next-line ts/no-require-imports
    const { PendingBatch } = require('./batch') as typeof import('./batch')
    return new PendingBatch(jobs)
  },
}

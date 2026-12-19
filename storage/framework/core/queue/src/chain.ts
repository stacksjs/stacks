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
import type { Job } from './action'
import type { QueueDriver } from './driver'
import type { ChainEnvelopeState, JobEnvelope, SerializableChainStep } from './envelope'
import type { JobName, JobPayload } from './job'
import { resolveQueueDriver } from './driver'
import {
  assertEnvelopeSerializable,
  captureContextSnapshot,
  createEnvelope,
  encryptEnvelopePayload,
  runWithContextSnapshot,
  serializeEnvelope,
} from './envelope'
import { emitQueueEvent, hasQueueEventListeners } from './events'
import { registerInlineJob, unregisterInlineJob } from './inline-registry'

export type ChainCatchHandler = (error: Error) => void | Promise<void>

export interface ChainStepOptions {
  queue?: string
  delay?: number
  tries?: number
  timeout?: number
  backoff?: number | number[]
  encrypted?: boolean
  connection?: string
}

type NamedChainJobStep = {
  [K in JobName]: {
    job: K
    payload?: JobPayload<K>
    options?: ChainStepOptions
  }
}[JobName]

/**
 * Anything that can appear inside `Bus.chain([...])`.
 */
export type ChainableJob =
  | Job<any>
  | JobName
  | NamedChainJobStep
  | {
    job: Job<any>
    payload?: unknown
    options?: ChainStepOptions
  }
  | {
    toChainStep: () => NormalizedChainInput
  }

export interface NormalizedChainInput {
  jobName: string
  payload?: unknown
  jobInstance?: Job<any>
  options?: {
    queue?: string
    delay?: number
    tries?: number
    timeout?: number
    backoff?: number | number[]
    encrypted?: boolean
    connection?: string
  }
}

export interface DispatchedChainResult {
  chainId: string
  status: 'queued' | 'completed' | 'failed'
}

const CHAIN_CALLBACKS_KEY = Symbol.for('stacks.queue.chainCallbacks')

function getChainCallbackStore(): Map<string, ChainCatchHandler[]> {
  const g = globalThis as unknown as Record<symbol, Map<string, ChainCatchHandler[]> | undefined>
  return g[CHAIN_CALLBACKS_KEY] ??= new Map()
}

function registerChainCatchCallbacks(chainId: string, handlers: ChainCatchHandler[]): void {
  if (handlers.length > 0) {
    getChainCallbackStore().set(chainId, [...handlers])
  }
}

function cleanupChainResources(chainId: string, totalSteps: number): void {
  getChainCallbackStore().delete(chainId)
  for (let i = 0; i < totalSteps; i++) {
    unregisterInlineJob(`chain:${chainId}:${i}`)
  }
}

function isJobInstance(value: unknown): value is Job<any> {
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
        backoff: (typeof item.backoff === 'number' || Array.isArray(item.backoff)) ? item.backoff : undefined,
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
          backoff: item.options?.backoff ?? ((typeof inner.backoff === 'number' || Array.isArray(inner.backoff)) ? inner.backoff : undefined),
          encrypted: item.options?.encrypted ?? inner.encrypted,
          connection: item.options?.connection,
        },
      }
    }
  }

  throw new Error('[queue/chain] Unsupported item passed to Bus.chain(...)')
}

async function dispatchChainEnvelope(
  envelope: JobEnvelope,
  driver: QueueDriver,
  queueName: string,
  delay?: number,
): Promise<void> {
  const wireEnvelope = envelope.encrypted
    ? await encryptEnvelopePayload(envelope)
    : envelope

  if (driver === 'memory') {
    const payloadJson = serializeEnvelope(wireEnvelope)
    const { getMemoryQueue } = await import('./drivers/memory')
    getMemoryQueue(queueName).push(payloadJson, {
      queue: queueName,
      delay,
      maxTries: wireEnvelope.options?.tries,
      timeout: wireEnvelope.options?.timeout,
      backoff: wireEnvelope.options?.backoff,
    })
  }
  else if (driver === 'database') {
    const payloadJson = serializeEnvelope(wireEnvelope)
    const now = Math.floor(Date.now() / 1000)
    const availableAt = delay && delay > 0 ? now + delay : now
    const { db } = await import('@stacksjs/database/runtime')
    await db
      .insertInto('jobs')
      .values({
        queue: queueName,
        payload: payloadJson,
        attempts: 0,
        reserved_at: null,
        available_at: availableAt,
        created_at: new Date().toISOString().slice(0, 19).replace('T', ' '),
      })
      .execute()
  }
  else if (driver === 'redis') {
    assertEnvelopeSerializable(wireEnvelope)
    const { sharedRedisQueue } = await import('./drivers/redis')
    const { queue: queueConfig } = await import('@stacksjs/config')
    const redisConfig = queueConfig?.connections?.redis
    if (!redisConfig) {
      throw new Error('Redis queue connection is not configured. Check config/queue.ts')
    }
    const q = sharedRedisQueue(queueName, redisConfig as Parameters<typeof sharedRedisQueue>[1])
    await q.add(wireEnvelope, {
      delay,
      maxTries: wireEnvelope.options?.tries,
      timeout: wireEnvelope.options?.timeout,
      backoff: wireEnvelope.options?.backoff,
    })
  }
  else if (driver === 'sqs') {
    const payloadJson = serializeEnvelope(wireEnvelope)
    const { getConfiguredSqsQueue } = await import('./drivers/sqs')
    const sqs = await getConfiguredSqsQueue(queueName)
    await sqs.sendMessage(payloadJson, {
      queue: queueName,
      delaySeconds: delay,
    })
  }
  else {
    throw new Error(`[queue/chain] Unsupported queue driver "${driver}" for async chain dispatch`)
  }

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
  const chain = completedEnvelope.chain
  if (!chain) return false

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
      backoff: nextStep.options?.backoff,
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
      const delay = nextStep.options?.delay
      if (delay && delay > 0) await new Promise(resolve => setTimeout(resolve, delay * 1000))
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

  await dispatchChainEnvelope(nextEnvelope, driver, targetQueue, nextStep.options?.delay)
  return true
}

/**
 * Called by workers when a job in a chain fails permanently.
 * Stops the chain (never dispatching remaining steps) and invokes any
 * registered `.catch(err)` callbacks (and persistent `catchJob` if configured).
 */
export async function failJobChain(chain: ChainEnvelopeState | undefined, error: Error): Promise<void> {
  if (!chain) return

  const handlers = getChainCallbackStore().get(chain.chainId) ?? []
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
  onConnection(connection: string): this {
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
   */
  catch(handler: ChainCatchHandler): this {
    this.catchHandlers.push(handler)
    return this
  }

  /**
   * Register a persistent job name to dispatch if the chain fails across worker restarts.
   */
  catchJob(jobName: string, payload?: unknown): this {
    this.persistentCatchJob = { jobName, payload }
    return this
  }

  /**
   * Dispatch the chain onto the configured queue driver.
   */
  async dispatch(): Promise<DispatchedChainResult> {
    const chainId = crypto.randomUUID()
    const normalized = this.items.map(normalizeChainItem)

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
          const delay = i === 0 ? initialDelay : step.options?.delay
          if (delay && delay > 0) await new Promise(resolve => setTimeout(resolve, delay * 1000))
          if (step.jobInstance) {
            await runWithContextSnapshot(contextSnapshot, async () => {
              await step.jobInstance!.dispatchNow(step.payload)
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
          registerChainCatchCallbacks(chainId, this.catchHandlers)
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

    // Preserve original indexes for the worker and chain handler cleanup.
    registerChainCatchCallbacks(chainId, this.catchHandlers)

    const serializableSteps: SerializableChainStep[] = normalized.slice(firstQueued).map((step, offset) => {
      const index = firstQueued + offset
      let inlineJobKey: string | undefined
      if (step.jobInstance && (typeof step.jobInstance.handle === 'function' || step.jobInstance.action)) {
        inlineJobKey = `chain:${chainId}:${index}`
        registerInlineJob(inlineJobKey, {
          name: step.jobName,
          handle: step.jobInstance.handle as ((payload: any, context?: any) => unknown) | undefined,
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
          backoff: step.options?.backoff,
          encrypted: step.options?.encrypted,
          connection: step.options?.connection,
        },
        ...(inlineJobKey ? { inlineJobKey } : {}),
      }
    })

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
        backoff: firstStep!.options?.backoff,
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
  batch(jobs: Array<Job<any> | import('./batch').BatchableJob>): import('./batch').PendingBatch {
    // eslint-disable-next-line ts/no-require-imports
    const { PendingBatch } = require('./batch') as typeof import('./batch')
    return new PendingBatch(jobs)
  },
}

import type { JobOptions } from '@stacksjs/types'
import type { JobEnvelope } from './envelope'
import type { JobMiddleware } from './middleware'
import { runNamedAction } from './action-runner'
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
import { registerInlineJob } from './inline-registry'
import { runJobMiddleware } from './middleware'
import { getFakeQueue as getFakeQueueSync, isFaked as isFakedSync } from './testing'
import { resolveAfterCommitDefault } from './utils'

let testingModule: Promise<typeof import('./testing')> | undefined
let databaseModule: Promise<typeof import('@stacksjs/database/runtime')> | undefined

function getQueueDriver(): string {
  return resolveQueueDriver()
}

export interface JobConstructorOptions<T = unknown> extends JobOptions<T> {
  queue?: string
  timeout?: number
  /** Native middleware executed in order around `handle(payload)`. */
  middleware?: JobMiddleware[]
  /** Encrypt the serialized job payload with `APP_KEY` before persisting. */
  encrypted?: boolean
  /** Laravel-style alias for `encrypted`. */
  shouldBeEncrypted?: boolean
  /** Override transaction commit buffering (`true` = defer until commit, `false` = dispatch immediately). */
  afterCommit?: boolean
}

/**
 * The payload argument list for a job.
 *
 * A job that declares what it takes must be given it; one that declares
 * nothing (`T` left as `unknown`) may still be dispatched bare, which is what
 * a job like `Inspire` does.
 */
export type JobPayloadArgs<T> = unknown extends T ? [payload?: T] : [payload: T]

export class Job<T = unknown> {
  name: JobOptions['name']
  description: JobOptions['description']
  action?: JobOptions['action']
  handle?: JobOptions<T>['handle']
  queue?: string
  rate: JobOptions['rate']
  tries: JobOptions['tries']
  timeout?: number
  backoff: JobOptions['backoff']
  backoffConfig: JobOptions['backoffConfig']
  enabled: JobOptions['enabled']
  middleware?: JobMiddleware[]
  encrypted?: boolean
  afterCommit?: boolean

  constructor(options: JobConstructorOptions<T>) {
    this.name = options.name
    this.description = options.description
    this.handle = options.handle
    this.queue = options.queue
    this.rate = options.rate
    this.action = options.action
    this.tries = options.tries
    this.timeout = options.timeout
    this.backoff = options.backoff
    this.backoffConfig = options.backoffConfig
    this.enabled = options.enabled
    this.middleware = options.middleware
    this.encrypted = options.encrypted ?? options.shouldBeEncrypted
    this.afterCommit = options.afterCommit
  }

  /**
   * Dispatch the job to the configured queue driver.
   *
   * Respects active database transactions (`afterCommit` / `QUEUE_AFTER_COMMIT`
   * / `config.queue.afterCommit`), `FakeQueue`, `Context` propagation, and
   * payload encryption (`encrypted: true`).
   */
  async dispatch(...[payload]: JobPayloadArgs<T>): Promise<void> {
    // Check if queue is faked (testing mode)
    const { isFaked, getFakeQueue } = await (testingModule ??= import('./testing').catch((error) => {
      testingModule = undefined
      throw error
    }))
    if (isFaked()) {
      getFakeQueue()?.dispatch(this.name || 'UnknownJob', payload, {
        queue: this.queue,
        tries: this.tries,
        timeout: this.timeout,
        encrypted: this.encrypted,
      })
      return
    }

    // Transaction-aware buffering (matching `job()` in ./job.ts).
    // Only touch databaseModule/config when not explicitly opted out, and check
    // afterCommit synchronously where possible to avoid extra microtask yields.
    const envAfterCommit = process.env.QUEUE_AFTER_COMMIT
    const explicitlyDisabled = this.afterCommit === false
      || (this.afterCommit === undefined && (envAfterCommit === 'false' || envAfterCommit === '0'))
    if (!explicitlyDisabled) {
      const dbRuntime = await (databaseModule ??= import('@stacksjs/database/runtime').catch((error) => {
        databaseModule = undefined
        throw error
      }))
      if (dbRuntime.isInTransaction()) {
        const shouldDefer = this.afterCommit === true || (await resolveAfterCommitDefault()) !== false
        if (shouldDefer) {
          const snapshot = captureContextSnapshot()
          const enqueued = dbRuntime.enqueueAfterCommit(async () => {
            await runWithContextSnapshot(snapshot, () => this.dispatchImmediate(payload))
          })
          if (enqueued) return
        }
      }
    }

    await this.dispatchImmediate(payload)
  }

  private async dispatchImmediate(payload: T | undefined, opts?: { delay?: number }): Promise<void> {
    const driver = getQueueDriver()

    if (driver === 'sync') {
      if (opts?.delay && opts.delay > 0) {
        await new Promise(resolve => setTimeout(resolve, opts.delay! * 1000))
      }
      await this.dispatchNow(...([payload] as JobPayloadArgs<T>))
    }
    else if (driver === 'memory') {
      await this.dispatchToMemory(payload, opts)
    }
    else if (driver === 'sqs') {
      await this.dispatchToSqs(payload, opts)
    }
    else if (driver === 'redis') {
      await this.dispatchToRedis(payload, opts)
    }
    else if (driver === 'database') {
      await this.dispatchToDatabase(payload, opts)
    }
    else if (driver === 'beanstalkd') {
      throw new Error(
        `[queue] Driver "${driver}" is not implemented yet. `
        + `Set QUEUE_DRIVER to one of: redis, database, sqs, memory, sync.`,
      )
    }
    else {
      throw new Error(
        `[queue] Unknown QUEUE_DRIVER "${driver}". `
        + `Allowed values: redis, database, sqs, memory, sync.`,
      )
    }

    // Only when somebody listens, so an unobserved dispatch builds no payload.
    if (hasQueueEventListeners('job:added')) {
      await emitQueueEvent('job:added', {
        jobName: this.name || 'UnknownJob',
        queueName: this.queue || 'default',
        data: payload,
      })
    }
  }

  /**
   * Dispatch only if the condition is true.
   */
  async dispatchIf(condition: boolean, ...[payload]: JobPayloadArgs<T>): Promise<void> {
    if (condition) {
      return this.dispatch(...([payload] as JobPayloadArgs<T>))
    }
  }

  /**
   * Dispatch unless the condition is true.
   */
  async dispatchUnless(condition: boolean, ...[payload]: JobPayloadArgs<T>): Promise<void> {
    if (!condition) {
      return this.dispatch(...([payload] as JobPayloadArgs<T>))
    }
  }

  /**
   * Dispatch with a delay (in seconds).
   */
  async dispatchAfter(delaySeconds: number, ...[payload]: JobPayloadArgs<T>): Promise<void> {
    if (isFakedSync()) {
      getFakeQueueSync()?.dispatch(this.name || 'UnknownJob', payload, {
        queue: this.queue,
        delay: delaySeconds,
        tries: this.tries,
        timeout: this.timeout,
        encrypted: this.encrypted,
      })
      return
    }

    const driver = getQueueDriver()

    if (driver === 'redis') {
      return this.dispatchToRedis(payload, { delay: delaySeconds })
    }

    if (driver === 'database') {
      return this.dispatchToDatabase(payload, { delay: delaySeconds })
    }

    if (driver === 'memory') {
      return this.dispatchToMemory(payload, { delay: delaySeconds })
    }

    if (driver === 'sqs') {
      return this.dispatchToSqs(payload, { delay: delaySeconds })
    }

    if (driver === 'sync') {
      await new Promise(resolve => setTimeout(resolve, delaySeconds * 1000))
      return await this.dispatchNow(...([payload] as JobPayloadArgs<T>))
    }

    if (driver === 'beanstalkd') {
      throw new Error(
        `[queue] Driver "${driver}" is not implemented yet. `
        + `Set QUEUE_DRIVER to one of: redis, database, sqs, memory, sync.`,
      )
    }

    throw new Error(
      `[queue] Unknown QUEUE_DRIVER "${driver}". `
      + `Allowed values: redis, database, sqs, memory, sync.`,
    )
  }

  /**
   * Execute the job immediately, bypassing the queue.
   * Preserves active `Context` in an isolated scope and runs any configured
   * `middleware` around `handle(payload)`.
   */
  async dispatchNow(...[payload]: JobPayloadArgs<T>): Promise<void> {
    const snapshot = captureContextSnapshot()
    await runWithContextSnapshot(snapshot, async () => {
      const execute = async (): Promise<void> => {
        if (typeof this.handle === 'function') {
          await this.handle(payload as T)
        }
        else if (typeof this.action === 'string') {
          await runNamedAction(this.action)
        }
        else if (typeof this.action === 'function') {
          await (this.action as () => unknown | Promise<unknown>)()
        }
        else {
          throw new Error(`Job ${this.name} does not have a valid handler`)
        }
      }

      if (this.middleware && this.middleware.length > 0) {
        await runJobMiddleware(
          this.middleware,
          {
            jobName: this.name || this.constructor.name || 'UnknownJob',
            payload,
            attempt: 1,
            maxTries: typeof this.tries === 'number' ? this.tries : 1,
            queue: this.queue || 'default',
            throwOnRelease: false,
          },
          execute,
        )
      }
      else {
        await execute()
      }
    })
  }

  private buildPlainEnvelope(payload?: unknown, registerInline = false): JobEnvelope {
    const jobName = this.name ?? this.constructor.name
    let inlineJobKey: string | undefined
    if (registerInline && (typeof this.handle === 'function' || this.action)) {
      inlineJobKey = `inline:${jobName}:${crypto.randomUUID()}`
      registerInlineJob(inlineJobKey, {
        name: jobName,
        handle: this.handle as ((payload: any, context?: any) => unknown) | undefined,
        action: this.action as string | (() => unknown) | undefined,
        middleware: this.middleware,
        tries: typeof this.tries === 'number' ? this.tries : undefined,
        timeout: this.timeout,
        backoff: (Array.isArray(this.backoff) || typeof this.backoff === 'number') ? this.backoff : undefined,
        encrypted: this.encrypted,
      })
    }

    return createEnvelope(
      jobName,
      payload,
      {
        queue: this.queue ?? 'default',
        tries: typeof this.tries === 'number' ? this.tries : undefined,
        timeout: this.timeout,
        backoff: (Array.isArray(this.backoff) || typeof this.backoff === 'number') ? this.backoff : undefined,
      },
      undefined,
      undefined,
      {
        encrypted: this.encrypted,
        inlineJobKey,
      },
    )
  }

  private async dispatchToDatabase(payload?: any, opts?: { delay?: number }): Promise<void> {
    const now = Math.floor(Date.now() / 1000)
    const availableAt = opts?.delay ? now + opts.delay : now

    // Build and serialize synchronously before awaiting databaseModule (unless encrypted)
    let envelope = this.buildPlainEnvelope(payload, false)
    if (this.encrypted) {
      envelope = await encryptEnvelopePayload(envelope)
    }
    const payloadJson = serializeEnvelope(envelope)

    const { db } = await (databaseModule ??= import('@stacksjs/database/runtime').catch((error) => {
      databaseModule = undefined
      throw error
    }))

    await db
      .insertInto('jobs')
      .values({
        queue: this.queue || 'default',
        payload: payloadJson,
        attempts: 0,
        reserved_at: null,
        available_at: availableAt,
        created_at: new Date().toISOString().slice(0, 19).replace('T', ' '),
      })
      .execute()
  }

  private async dispatchToMemory(payload?: any, opts?: { delay?: number }): Promise<void> {
    let envelope = this.buildPlainEnvelope(payload, true)
    if (this.encrypted) {
      envelope = await encryptEnvelopePayload(envelope)
    }
    const payloadJson = serializeEnvelope(envelope)
    const { getMemoryQueue } = await import('./drivers/memory')
    getMemoryQueue(this.queue || 'default').push(payloadJson, {
      queue: this.queue || 'default',
      delay: opts?.delay,
      maxTries: typeof this.tries === 'number' ? this.tries : undefined,
      timeout: this.timeout,
      backoff: (Array.isArray(this.backoff) || typeof this.backoff === 'number') ? this.backoff : undefined,
    })
  }

  private async dispatchToSqs(payload?: any, opts?: { delay?: number }): Promise<void> {
    let envelope = this.buildPlainEnvelope(payload, false)
    if (this.encrypted) {
      envelope = await encryptEnvelopePayload(envelope)
    }
    const payloadJson = serializeEnvelope(envelope)
    const { getConfiguredSqsQueue } = await import('./drivers/sqs')
    const sqs = await getConfiguredSqsQueue(this.queue || 'default')
    await sqs.sendMessage(payloadJson, {
      queue: this.queue || 'default',
      delaySeconds: opts?.delay,
    })
  }

  private async dispatchToRedis(payload?: any, opts?: { delay?: number }): Promise<void> {
    let envelope = this.buildPlainEnvelope(payload, false)
    if (this.encrypted) {
      envelope = await encryptEnvelopePayload(envelope)
    }
    assertEnvelopeSerializable(envelope)

    const { sharedRedisQueue } = await import('./drivers/redis')
    const { queue: queueConfig } = await import('@stacksjs/config')
    const redisConfig = queueConfig?.connections?.redis

    if (!redisConfig) {
      throw new Error('Redis queue connection is not configured. Check config/queue.ts')
    }

    const queue = sharedRedisQueue(this.queue || 'default', redisConfig as Parameters<typeof sharedRedisQueue>[1])

    await queue.add(
      envelope,
      {
        delay: opts?.delay,
        maxTries: typeof this.tries === 'number' ? this.tries : undefined,
        timeout: this.timeout,
        backoff: (Array.isArray(this.backoff) || typeof this.backoff === 'number') ? this.backoff : undefined,
      },
    )
  }
}

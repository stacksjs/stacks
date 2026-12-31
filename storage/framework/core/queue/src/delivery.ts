import type { BackoffSettings } from './backoff'
import type { QueueWriteRunner } from './claim'
import type { QueueDriver } from './driver'
import type { JobEnvelopeOptions, JobLeaseOptions } from './envelope'
import { backoffSettings } from './backoff'
import { resolveQueueDriver } from './driver'

export interface DeliveryOptions extends BackoffSettings {
  /** Seconds before the job may run. */
  delay?: number
  maxTries?: number
  timeout?: number
  lease?: JobLeaseOptions
  /** Query runner of an open transaction, for the database connection. */
  runner?: QueueWriteRunner
}

/**
 * Put an already serialized envelope on one connection.
 *
 * Scheduled runs, chain steps, failed-job retries and dead-letter retries all
 * go through here. Each of them used to write its own insert, and three of
 * them only knew the SQL `jobs` table, which a Redis or SQS worker never
 * reads: the job was reported as queued and then never ran.
 *
 * `sync` has no queue of its own. A worker started under it reads the database,
 * so that is where a job that must wait for a worker goes.
 */
export async function deliverPayload(
  connection: QueueDriver,
  queue: string,
  payload: string,
  options: DeliveryOptions = {},
): Promise<void> {
  if (connection === 'memory') {
    const { getMemoryQueue } = await import('./drivers/memory')
    getMemoryQueue(queue).push(payload, {
      queue,
      delay: options.delay,
      ...await settings(payload, options),
    })
    return
  }

  if (connection === 'redis') {
    const { queue: queueConfig } = await import('@stacksjs/config')
    const redisConfig = queueConfig?.connections?.redis
    if (!redisConfig)
      throw new Error('Redis queue connection is not configured. Check config/queue.ts')

    const { sharedRedisQueue } = await import('./drivers/redis')
    // bun-queue retries, times out and leases from the options stored with the
    // job, so they are resolved here rather than when the job runs.
    await sharedRedisQueue(queue, redisConfig as Parameters<typeof sharedRedisQueue>[1]).add(JSON.parse(payload), {
      delay: options.delay,
      ...await settings(payload, options),
    })
    return
  }

  if (connection === 'sqs') {
    const { getConfiguredSqsQueue } = await import('./drivers/sqs')
    const sqs = await getConfiguredSqsQueue(queue)
    await sqs.sendMessage(payload, { queue, delaySeconds: options.delay })
    return
  }

  const delay = options.delay && options.delay > 0 ? options.delay : 0
  const runner = options.runner ?? (await import('@stacksjs/database/runtime')).db
  await runner
    .insertInto('jobs')
    .values({
      queue,
      payload,
      attempts: 0,
      reserved_at: null,
      available_at: Math.floor(Date.now() / 1000 + delay),
      created_at: new Date().toISOString().slice(0, 19).replace('T', ' '),
    })
    .execute()
}

/** The caller's settings, then the envelope's own, then the job file's. */
async function settings(payload: string, options: DeliveryOptions): Promise<Pick<DeliveryOptions, 'maxTries' | 'timeout' | 'backoff' | 'backoffConfig' | 'lease'>> {
  let envelope: { jobName?: unknown, options?: JobEnvelopeOptions } = {}
  try { envelope = JSON.parse(payload) ?? {} }
  catch { /* delivered as it is; the worker reports what it cannot read */ }
  const { jobDefaults } = await import('./job')
  const declared = typeof envelope.jobName === 'string' ? await jobDefaults(envelope.jobName) : {}
  return {
    maxTries: options.maxTries ?? envelope.options?.tries ?? declared.tries,
    timeout: options.timeout ?? envelope.options?.timeout ?? declared.timeout,
    ...backoffSettings(options, envelope.options, declared),
    lease: options.lease ?? envelope.options?.lease ?? declared.lease,
  }
}

/**
 * The connection a stored failure has to go back to.
 *
 * Rows written before the real connection was recorded all say `database`,
 * whichever worker ran the job. One that a database worker claimed on Linux
 * carries the claiming process; any other is taken to belong to the connection
 * this app runs on now, because that is the one with a worker.
 */
export function storedConnection(recorded: unknown, payload: string): QueueDriver {
  if (recorded === 'redis' || recorded === 'sqs')
    return recorded

  const active = resolveQueueDriver()
  if ((active === 'redis' || active === 'sqs') && !payload.includes('"_queueProcessOwner":'))
    return active

  return 'database'
}

/** Drop what one claim stamped on a payload, and mark the retry when asked. */
export function payloadForRetry(payload: string, retriedFromFailed: boolean): string {
  try {
    const envelope = JSON.parse(payload || '{}')
    if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope))
      return payload

    delete envelope._queueProcessOwner
    delete envelope._queueLeaseSec
    delete envelope._queueReleases
    delete envelope._queueAttemptsMade
    if (retriedFromFailed)
      envelope._retriedFromFailed = true
    return JSON.stringify(envelope)
  }
  catch {
    // Not JSON: put back exactly what was stored.
    return payload
  }
}

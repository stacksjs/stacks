/**
 * Queue Testing Utilities for Stacks
 *
 * Provides helpers for testing jobs and queue operations.
 */

import type { JobOptions } from '@stacksjs/types'
import type { QueueConnectionName } from './index'
import type { JobName, JobPayload } from './job'

// eslint-disable-next-line ts/no-empty-object-type
export type OpenJobName = JobName | (string & {})

// eslint-disable-next-line ts/no-empty-object-type
type OpenQueueConnectionName = QueueConnectionName | (string & {})

/**
 * What a test reads back for `N`. `Record<string, unknown>` where the job says nothing about its
 * payload, and for every job until `generate:types` has run: lets ordinary
 * assertions read `job.data.userId` without leaking `any`.
 */
export type RecordedPayload<N extends JobName> = unknown extends JobPayload<N> ? Record<string, unknown> : JobPayload<N>

/**
 * Dispatched job record for assertions
 */
export interface DispatchedJob<T = Record<string, unknown>> {
  name: string
  data: T
  options: Partial<JobOptions> & { delay?: number, encrypted?: boolean, connection?: OpenQueueConnectionName }
  dispatchedAt: Date
  queue: string
}

export interface DispatchedChainStep {
  name: string
  payload?: unknown
  options?: Record<string, unknown>
}

export interface DispatchedChain {
  chainId: string
  jobs: DispatchedChainStep[]
  queue: string
  connection?: OpenQueueConnectionName
  dispatchedAt: Date
}

export interface DispatchedBatchRecord {
  batchId: string
  name?: string
  jobs: Array<{ name: string, payload?: unknown }>
  queue: string
  allowFailures?: boolean
  dispatchedAt: Date
}

/**
 * Fake queue for testing
 */
export class FakeQueue {
  private dispatchedJobs: DispatchedJob[] = []
  private pushedJobs: DispatchedJob[] = []
  private processedJobs: DispatchedJob[] = []
  private failedJobs: Array<{ job: DispatchedJob, error: Error }> = []
  private dispatchedChains: DispatchedChain[] = []
  private dispatchedBatches: DispatchedBatchRecord[] = []

  /**
   * Record a dispatched job
   */
  dispatch<T>(name: OpenJobName, data: T, options: Partial<JobOptions> & { delay?: number, encrypted?: boolean, connection?: OpenQueueConnectionName } = {}): void {
    this.dispatchedJobs.push({
      name,
      data: data as Record<string, unknown>,
      options,
      dispatchedAt: new Date(),
      queue: options.queue || 'default',
    })
  }

  /**
   * Record a pushed job (for delayed jobs)
   */
  push<T>(name: OpenJobName, data: T, options: Partial<JobOptions> & { delay?: number, encrypted?: boolean } = {}): void {
    this.pushedJobs.push({
      name,
      data: data as Record<string, unknown>,
      options,
      dispatchedAt: new Date(),
      queue: options.queue || 'default',
    })
  }

  /**
   * Get all dispatched jobs
   */
  dispatched<N extends JobName>(name: N): DispatchedJob<RecordedPayload<N>>[]
  dispatched(name?: OpenJobName): DispatchedJob[]
  dispatched(name?: string): DispatchedJob[] {
    if (name) {
      return this.dispatchedJobs.filter(j => j.name === name)
    }

    return [...this.dispatchedJobs]
  }

  /**
   * Get all pushed jobs
   */
  pushed<N extends JobName>(name: N): DispatchedJob<RecordedPayload<N>>[]
  pushed(name?: OpenJobName): DispatchedJob[]
  pushed(name?: string): DispatchedJob[] {
    if (name) {
      return this.pushedJobs.filter(j => j.name === name)
    }

    return [...this.pushedJobs]
  }

  /**
   * Check if a job was dispatched
   */
  assertDispatched<N extends JobName>(name: N, callback?: (job: DispatchedJob<RecordedPayload<N>>) => boolean): void
  assertDispatched(name: OpenJobName, callback?: (job: DispatchedJob) => boolean): void
  assertDispatched(name: string, callback?: (job: DispatchedJob) => boolean): void {
    const jobs = this.dispatched(name)

    if (jobs.length === 0) {
      throw new Error(`Expected job "${name}" to be dispatched, but it was not.`)
    }

    if (callback) {
      const matching = jobs.filter(callback)
      if (matching.length === 0) {
        throw new Error(`Expected job "${name}" to be dispatched matching the callback, but no matching jobs were found.`)
      }
    }
  }

  /**
   * Check if a job was not dispatched (or no dispatched job matched `callback`).
   */
  assertNotDispatched<N extends JobName>(name: N, callback?: (job: DispatchedJob<RecordedPayload<N>>) => boolean): void
  assertNotDispatched(name: OpenJobName, callback?: (job: DispatchedJob) => boolean): void
  assertNotDispatched(name: string, callback?: (job: DispatchedJob) => boolean): void {
    const jobs = this.dispatched(name)
    const matching = callback ? jobs.filter(callback) : jobs

    if (matching.length > 0) {
      throw new Error(
        callback
          ? `Expected job "${name}" matching predicate not to be dispatched, but ${matching.length} matched.`
          : `Expected job "${name}" to not be dispatched, but it was dispatched ${jobs.length} time(s).`,
      )
    }
  }

  /**
   * Check dispatched count
   */
  assertDispatchedTimes(name: OpenJobName, times: number): void {
    const jobs = this.dispatched(name)

    if (jobs.length !== times) {
      throw new Error(`Expected job "${name}" to be dispatched ${times} time(s), but it was dispatched ${jobs.length} time(s).`)
    }
  }

  /**
   * Check if nothing was dispatched
   */
  assertNothingDispatched(): void {
    if (this.dispatchedJobs.length > 0) {
      const names = [...new Set(this.dispatchedJobs.map(j => j.name))].join(', ')
      throw new Error(`Expected no jobs to be dispatched, but found: ${names}`)
    }
  }

  /**
   * Check if a job was pushed (delayed)
   */
  assertPushed<N extends JobName>(name: N, callback?: (job: DispatchedJob<RecordedPayload<N>>) => boolean): void
  assertPushed(name: OpenJobName, callback?: (job: DispatchedJob) => boolean): void
  assertPushed(name: string, callback?: (job: DispatchedJob) => boolean): void {
    const jobs = this.pushed(name)

    if (jobs.length === 0) {
      throw new Error(`Expected job "${name}" to be pushed, but it was not.`)
    }

    if (callback) {
      const matching = jobs.filter(callback)
      if (matching.length === 0) {
        throw new Error(`Expected job "${name}" to be pushed matching the callback, but no matching jobs were found.`)
      }
    }
  }

  /**
   * Check if a job was pushed with delay
   */
  assertPushedWithDelay(name: OpenJobName, delay: number): void {
    const jobs = this.pushed(name)
    const matching = jobs.filter(j => (j.options as { delay?: number } | undefined)?.delay === delay)

    if (matching.length === 0) {
      throw new Error(`Expected job "${name}" to be pushed with delay ${delay}ms, but no matching jobs were found.`)
    }
  }

  /**
   * Check if a job was pushed on a specific queue
   */
  assertPushedOn(queue: string, name: OpenJobName): void {
    const jobs = this.pushed(name).filter(j => j.queue === queue)

    if (jobs.length === 0) {
      throw new Error(`Expected job "${name}" to be pushed on queue "${queue}", but it was not.`)
    }
  }

  /**
   * Simulate processing a job
   */
  async processJob<N extends JobName>(name: N, handler: (data: RecordedPayload<N>) => Promise<unknown>): Promise<void>
  async processJob<T = unknown>(name: OpenJobName, handler: (data: T) => Promise<unknown>): Promise<void>
  async processJob(name: string, handler: (data: never) => Promise<unknown>): Promise<void> {
    const job = this.dispatchedJobs.find(j => j.name === name)
    if (!job) {
      throw new Error(`No dispatched job found with name "${name}"`)
    }

    try {
      await handler(job.data as never)
      this.processedJobs.push(job)
    }
    catch (error) {
      this.failedJobs.push({ job, error: error as Error })
      throw error
    }
  }

  /**
   * Get processed jobs
   */
  processed<N extends JobName>(name: N): DispatchedJob<RecordedPayload<N>>[]
  processed(name?: OpenJobName): DispatchedJob[]
  processed(name?: string): DispatchedJob[] {
    if (name) {
      return this.processedJobs.filter(j => j.name === name)
    }

    return [...this.processedJobs]
  }

  /**
   * Get failed jobs
   */
  failed<N extends JobName>(name: N): Array<{ job: DispatchedJob<RecordedPayload<N>>, error: Error }>
  failed(name?: OpenJobName): Array<{ job: DispatchedJob, error: Error }>
  failed(name?: string): Array<{ job: DispatchedJob, error: Error }> {
    if (name) {
      return this.failedJobs.filter(f => f.job.name === name)
    }
    return [...this.failedJobs]
  }

  /**
   * Record a dispatched job chain (`Bus.chain(...)`).
   */
  recordChain(
    jobs: DispatchedChainStep[],
    options: { chainId?: string, queue?: string, connection?: string } = {},
  ): DispatchedChain {
    const record: DispatchedChain = {
      chainId: options.chainId ?? crypto.randomUUID(),
      jobs: jobs.map(j => ({ ...j })),
      queue: options.queue || 'default',
      connection: options.connection,
      dispatchedAt: new Date(),
    }
    this.dispatchedChains.push(record)
    return record
  }

  /**
   * Get all dispatched chains.
   */
  chained(): DispatchedChain[] {
    return [...this.dispatchedChains]
  }

  /**
   * Assert that a chain matching `expectedChain` (names or job objects) was dispatched in order.
   */
  assertChained(
    expectedChain: ReadonlyArray<OpenJobName | { name?: string }>,
    callback?: (chain: DispatchedChain) => boolean,
  ): void {
    const expectedNames = expectedChain.map(item =>
      typeof item === 'string' ? item : (item.name || 'UnknownJob'),
    )

    const matching = this.dispatchedChains.filter((chain) => {
      if (chain.jobs.length !== expectedNames.length)
        return false

      for (let i = 0; i < expectedNames.length; i++) {
        if (chain.jobs[i]?.name !== expectedNames[i])
          return false
      }

      return callback ? callback(chain) : true
    })

    if (matching.length === 0) {
      const actual = this.dispatchedChains
        .map(c => `[${c.jobs.map(j => j.name).join(' -> ')}]`)
        .join(', ')
      throw new Error(
        `Expected job chain [${expectedNames.join(' -> ')}] to be dispatched`
        + (actual ? `, but found: ${actual}` : ', but no chains were dispatched.'),
      )
    }
  }

  /**
   * Assert that no chains were dispatched.
   */
  assertNothingChained(): void {
    if (this.dispatchedChains.length > 0) {
      throw new Error(`Expected no job chains to be dispatched, but ${this.dispatchedChains.length} chain(s) were dispatched.`)
    }
  }

  /**
   * Record a dispatched batch (`Batch.create(...)` / `jobBatch(...)`).
   */
  recordBatch(
    jobs: Array<{ name: string, payload?: unknown }>,
    options: { batchId?: string, name?: string, queue?: string, allowFailures?: boolean } = {},
  ): DispatchedBatchRecord {
    const record: DispatchedBatchRecord = {
      batchId: options.batchId ?? crypto.randomUUID(),
      name: options.name,
      jobs: jobs.map(j => ({ ...j })),
      queue: options.queue || 'default',
      allowFailures: options.allowFailures,
      dispatchedAt: new Date(),
    }
    this.dispatchedBatches.push(record)
    return record
  }

  /**
   * Get all dispatched batches.
   */
  batched(): DispatchedBatchRecord[] {
    return [...this.dispatchedBatches]
  }

  /**
   * Assert that at least one batch (optionally matching `callback`) was dispatched.
   */
  assertBatched(callback?: (batch: DispatchedBatchRecord) => boolean): void {
    if (this.dispatchedBatches.length === 0) {
      throw new Error('Expected a job batch to be dispatched, but none were dispatched.')
    }
    if (callback && !this.dispatchedBatches.some(callback)) {
      throw new Error('Expected a dispatched batch matching the callback, but none matched.')
    }
  }

  /**
   * Assert exact number of dispatched batches.
   */
  assertBatchCount(count: number): void {
    if (this.dispatchedBatches.length !== count) {
      throw new Error(`Expected ${count} batch(es) to be dispatched, but ${this.dispatchedBatches.length} were dispatched.`)
    }
  }

  /**
   * Assert no batches were dispatched.
   */
  assertNothingBatched(): void {
    if (this.dispatchedBatches.length > 0) {
      throw new Error(`Expected no batches to be dispatched, but ${this.dispatchedBatches.length} batch(es) were dispatched.`)
    }
  }

  /**
   * Reset all recorded jobs, chains, and batches
   */
  reset(): void {
    this.dispatchedJobs = []
    this.pushedJobs = []
    this.processedJobs = []
    this.failedJobs = []
    this.dispatchedChains = []
    this.dispatchedBatches = []
  }
}

// Global fake queue instance
let fakeQueue: FakeQueue | null = null

/**
 * Enable fake queue for testing
 */
export function fake(): FakeQueue {
  fakeQueue = new FakeQueue()
  return fakeQueue
}

/**
 * Get the fake queue instance
 */
export function getFakeQueue(): FakeQueue | null {
  return fakeQueue
}

/**
 * Check if queue is faked
 */
export function isFaked(): boolean {
  return fakeQueue !== null
}

/**
 * Restore real queue behavior
 */
export function restore(): void {
  fakeQueue = null
}

/**
 * Queue testing helper class
 */
export class QueueTester {
  private readonly queue: FakeQueue

  constructor() {
    this.queue = fake()
  }

  /**
   * Dispatch a job for testing
   */
  dispatch<T>(name: string, data: T, options: Partial<JobOptions> & { delay?: number, encrypted?: boolean } = {}): this {
    this.queue.dispatch(name, data, options)
    return this
  }

  /**
   * Push a delayed job for testing
   */
  push<T>(name: string, data: T, options: Partial<JobOptions> & { delay?: number, encrypted?: boolean } = {}): this {
    this.queue.push(name, data, options)
    return this
  }

  /**
   * Assert a job was dispatched
   */
  assertDispatched(name: string, callback?: (job: DispatchedJob) => boolean): this {
    this.queue.assertDispatched(name, callback)
    return this
  }

  /**
   * Assert a job was not dispatched
   */
  assertNotDispatched(name: string): this {
    this.queue.assertNotDispatched(name)
    return this
  }

  /**
   * Assert dispatched count
   */
  assertDispatchedTimes(name: string, times: number): this {
    this.queue.assertDispatchedTimes(name, times)
    return this
  }

  /**
   * Assert nothing was dispatched
   */
  assertNothingDispatched(): this {
    this.queue.assertNothingDispatched()
    return this
  }

  /**
   * Get dispatched jobs
   */
  dispatched(name?: string): DispatchedJob[] {
    return this.queue.dispatched(name)
  }

  /**
   * Assert a job chain was dispatched in order
   */
  assertChained(
    expectedChain: Array<string | { name?: string }>,
    callback?: (chain: DispatchedChain) => boolean,
  ): this {
    this.queue.assertChained(expectedChain, callback)
    return this
  }

  /**
   * Assert a batch was dispatched
   */
  assertBatched(callback?: (batch: DispatchedBatchRecord) => boolean): this {
    this.queue.assertBatched(callback)
    return this
  }

  /**
   * Assert exact batch count
   */
  assertBatchCount(count: number): this {
    this.queue.assertBatchCount(count)
    return this
  }

  /**
   * Reset the queue
   */
  reset(): this {
    this.queue.reset()
    return this
  }

  /**
   * Cleanup
   */
  cleanup(): void {
    restore()
  }
}

/**
 * Create a queue tester instance
 */
export function createQueueTester(): QueueTester {
  return new QueueTester()
}

/**
 * Test helper to run a job synchronously
 */
export async function runJob<T, R>(
  jobModule: { handle: (data: T) => Promise<R> | R },
  data: T,
): Promise<R> {
  return await jobModule.handle(data)
}

/**
 * Test helper to expect a job to fail
 */
export async function expectJobToFail<T>(
  jobModule: { handle: (data: T) => Promise<unknown> },
  data: T,
  expectedError?: string | RegExp,
): Promise<Error> {
  try {
    await jobModule.handle(data)
    throw new Error('Expected job to fail, but it succeeded')
  }
  catch (error) {
    if ((error as Error).message === 'Expected job to fail, but it succeeded') {
      throw error
    }

    if (expectedError) {
      const message = (error as Error).message

      if (typeof expectedError === 'string') {
        if (!message.includes(expectedError)) {
          throw new Error(`Expected error to contain "${expectedError}", got "${message}"`)
        }
      }
      else if (!expectedError.test(message)) {
        throw new Error(`Expected error to match ${expectedError}, got "${message}"`)
      }
    }

    return error as Error
  }
}

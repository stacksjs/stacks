/**
 * @stacksjs/queue
 *
 * A thin wrapper around bun-queue that integrates with Stacks conventions.
 *
 * Everything is on this one entry, including `Queue`, `Worker`, `dispatch` and
 * the middleware classes. Those used to sit behind a `@stacksjs/queue/bun-queue`
 * subpath, on the theory that a bun-queue with unresolvable dependencies would
 * otherwise take the whole barrel down with it. It never did - bun-queue is a
 * declared dependency of this package - and the split cost more than it saved:
 * the subpath had no `dist` file for its entire life, so the documented import
 * typechecked and then threw (stacksjs/stacks#2581). One entry cannot drift
 * from itself.
 */

// =============================================================================
// bun-queue: Queue, Worker, dispatch, middleware, batching, rate limiting
// =============================================================================
// `Job` is deliberately NOT among these. The name belongs to the Stacks job
// class below - the one `app/Jobs/*.ts` files construct - and bun-queue's is
// re-exported as `BunJob`. Two different `Job`s under one name would resolve
// to whichever export came last.
export * from './bun-queue'

// =============================================================================
// Stacks Job class for file-based jobs (app/Jobs/*.ts)
// =============================================================================
export { Job } from './action'
export type { JobConstructorOptions, JobPayloadArgs } from './action'
export { captureProcessLeaseOwner, processLeaseOwnerStatus } from './process-owner'
export { describeReservation, getReservationTtlSec, type ReservationLease } from './lease'
export type { ProcessLeaseOwner } from './process-owner'

// How a job runs an action it names by string. `@stacksjs/actions` registers
// itself here on import; see ./action-runner for why the queue asks rather
// than imports.
export { type ActionRunner, getActionRunner, setActionRunner } from './action-runner'

// =============================================================================
// Stacks job helper for dispatching file-based jobs
// =============================================================================
/**
 * Augmentation target for configured queue connections from `config/queue.ts`.
 * Populated via `storage/framework/types/registries.d.ts` with zero codegen.
 */
// eslint-disable-next-line ts/no-empty-object-type -- augmentation target; empty by design
export interface QueueConnections {}

/** Narrowed union of configured queue connection names. */
export type QueueConnectionName = keyof QueueConnections extends never
  ? 'sync' | 'memory' | 'database' | 'redis' | 'sqs'
  : keyof QueueConnections & string

export { Jobs, job, jobBatch, resolveJobFile, runJob } from './job'
export type { DispatchResult, JobDispatchOptions, RunJobOptions } from './job'

// =============================================================================
// Native Job Chaining (`Bus.chain` / `jobChain` / `ChainBuilder`)
// =============================================================================
export {
  advanceJobChain,
  Bus,
  chainable,
  ChainBuilder,
  failJobChain,
  jobChain,
} from './chain'
export type {
  ChainableJob,
  ChainCatchHandler,
  ChainStepOptions,
  DispatchedChainResult,
  NormalizedChainInput,
} from './chain'

// =============================================================================
// Native Job Middleware (WithoutOverlapping, RateLimited, ThrottlesExceptions, Skip, FailOnException)
// =============================================================================
export {
  FailOnException,
  FailOnExceptionMiddlewareImpl,
  JobPermanentFailError,
  JobReleasedError,
  RateLimited,
  RateLimitedMiddlewareImpl,
  resetMiddlewareStores,
  runJobMiddleware,
  Skip,
  SkipMiddlewareImpl,
  ThrottlesExceptions,
  ThrottlesExceptionsMiddlewareImpl,
  WithoutOverlapping,
  WithoutOverlappingMiddlewareImpl,
} from './middleware'
export type {
  CounterStore,
  ErrorConstructor,
  ErrorMatcher,
  JobMiddleware,
  JobMiddlewareContext,
  JobMiddlewareFn,
  JobMiddlewareObject,
  JobMiddlewareRunResult,
  KeyResolver,
  RateLimitedOptions,
  SkipCondition,
  ThrottlesExceptionsOptions,
  WithoutOverlappingOptions,
} from './middleware'

// =============================================================================
// Inline job registry (process-local fallback for inline Job instances & queued listeners)
// =============================================================================
export {
  clearInlineJobs,
  getInlineJob,
  registerInlineJob,
  unregisterInlineJob,
} from './inline-registry'
export type { InlineJobEntry } from './inline-registry'
// Unique jobs (stacksjs/stacks#3571).
export { acquireUniqueLock, releaseUniqueLock, renewUniqueLock, uniqueLockClaim, unlockUniqueJob } from './unique-lock'
export type { UniqueJobOptions, UniqueLockClaim } from './unique-lock'
// The generated name union and its payload type. Exported because a caller
// building a name-to-job map wants a rename to be a compile error rather than a
// dispatch that fails at runtime (stacksjs/stacks#2578).
export type { JobName, JobPayload } from './job'

// =============================================================================
// Job dispatch idempotency (stacksjs/stacks#1872 Q-8)
// =============================================================================
export { claimDispatchKey, hasDispatchedKey, recordDispatchedKey, releaseDispatchKey } from './idempotency'
export type { DispatchKeyClaim } from './idempotency'

// =============================================================================
// Dead-letter queue + poison detection + circuit breaker
// (stacksjs/stacks#1885, Q-13 from #1872)
// =============================================================================
export {
  listDeadLetterJobs,
  moveToDeadLetter,
  purgeDeadLetterJobs,
  retryDeadLetterJob,
} from './dead-letter'
export type { DeadLetterReason, DeadLetterRecord, ListDeadLetterFilter } from './dead-letter'
export {
  hashPayload,
  isQuarantined,
  listQuarantined,
  quarantineJob,
  recordFailureForPoison,
  unquarantineJob,
} from './poison'
export type { PoisonConfig } from './poison'
export {
  isCircuitOpen,
  listCircuitState,
  pauseQueue,
  recordCircuitFailure,
  recordCircuitSuccess,
  resumeQueue,
} from './circuit-breaker'
export type { CircuitBreakerConfig } from './circuit-breaker'

// =============================================================================
// Unified job envelope (stacksjs/stacks#1884 — Q-6 from #1872)
// Single shape across database + redis drivers; back-compat parser
// handles the pre-#1884 implicit-v0 shape and the Laravel-import
// legacy `{ job, data }` form.
//
// `serializeEnvelope` / `assertEnvelopeSerializable` are part of the surface
// too (stacksjs/stacks#2282 item 6): the JSON round-trip contract is a rule
// application code has to keep, so it needs a way to ask whether a payload
// keeps it. Without them exported the only way to find out was to dispatch and
// see, which on the redis driver meant finding out from inside bun-queue.
// =============================================================================
export {
  assertEnvelopeSerializable,
  captureContextSnapshot,
  clearEnvelopeWarnings,
  createEnvelope,
  decryptEnvelopePayload,
  encryptEnvelopePayload,
  JOB_ENVELOPE_VERSION,
  parseEnvelope,
  runWithContextSnapshot,
  serializeEnvelope,
} from './envelope'
export type {
  ChainEnvelopeState,
  JobEnvelope,
  JobEnvelopeExtra,
  JobEnvelopeOptions,
  JobLeaseOptions,
  ParsedEnvelope,
  SerializableChainStep,
} from './envelope'

// =============================================================================
// Per-job progress + cancellation (cache-backed; safe across processes)
// =============================================================================
export { setJobProgress, getJobProgress, cancelJob, isJobCancelled, clearJobState } from './job-progress'

// =============================================================================
// Job discovery (for app/Jobs directory)
// =============================================================================
export {
  discoverJobs,
  executeJob,
  getAllJobs,
  getJob,
  getScheduledJobs,
  jobRegistry,
  toJobOptions,
  type DiscoveredJob,
  type JobConfig,
} from './discovery'

// =============================================================================
// Stacks scheduler (integrates with job discovery)
// =============================================================================
export {
  getRegisteredJobs,
  getSchedulerStatus,
  isSchedulerRunning,
  startScheduler,
  stopScheduler,
  triggerJob,
} from './scheduler'

// =============================================================================
// Stacks queue events (integrates with Stacks logging)
// =============================================================================
export {
  emitQueueEvent,
  getGlobalMetrics,
  getQueueEvents,
  getWorkerTracker,
  hasQueueEventListeners,
  onQueueEvent,
  OnQueueEvent,
  QueueEvents,
  QueueMetrics,
  WorkerTracker,
  withEvents,
  type QueueEventHandler,
  type QueueEventMap,
  type QueueEventPayload,
  type QueueEventType,
  type TrackedWorker,
} from './events'

// =============================================================================
// Health checks
// =============================================================================
export {
  checkQueueHealth,
  createHealthCheckHandler,
  failedJobCutoff,
  isQueueHealthy,
  queuedJobState,
  type HealthAlert,
  type HealthCheckConfig,
  type HealthStatus,
  type QueueHealthResult,
  type QueueMetrics as HealthQueueMetrics,
  type QueuedJobState,
  type QueueStatus,
  type WorkerStatus,
} from './health'

// =============================================================================
// Failed job notifications
// =============================================================================
export {
  configureFailedJobNotifications,
  FailedJobNotifier,
  getFailedJobNotifier,
  notifyJobFailed,
  type FailedJobInfo,
  type FailedJobNotificationConfig,
  type NotificationChannel,
} from './notifications'

// =============================================================================
// Testing utilities
// =============================================================================
export {
  createQueueTester,
  expectJobToFail,
  fake,
  FakeQueue,
  getFakeQueue,
  isFaked,
  QueueTester,
  restore,
  runJob as runTestJob,
  type DispatchedBatchRecord,
  type DispatchedChain,
  type DispatchedChainStep,
  type DispatchedJob,
  type OpenJobName,
  type RecordedPayload,
} from './testing'

// =============================================================================
// Job batches
// =============================================================================
export {
  Batch,
  batchable,
  DispatchedBatch,
  PendingBatch,
  getBatchCallbacks,
  isBatchCancelled,
  pruneJobBatches,
  recordBatchJobCompletion,
  recordBatchJobFailure,
  type BatchableJob,
  type BatchEntry,
  type BatchOptions,
  type BatchRecord,
  type BatchStatus,
  type StoredBatchJob,
} from './batch'

// =============================================================================
// Worker functions (for queue:work command)
// =============================================================================
export {
  drainMemoryQueue,
  executeFailedJobs,
  forgetFailedJob,
  getActiveJobCount,
  heartbeat,
  isWorkerRunning,
  processNextMemoryJob,
  pruneFailedJobs,
  retryFailedJob,
  startProcessor,
  stopProcessor,
} from './worker'

// =============================================================================
// Queue drivers (Redis, Memory, SQS)
// =============================================================================
// Lazily loaded, so an app that does not use Redis does not pay for the driver
// at import time. Reach it through `getRedisQueue()` rather than a subpath: the
// package has one public entry, and the driver moving files should not be a
// breaking change for anyone.
export async function getRedisQueue(): Promise<typeof import('./drivers/redis').RedisQueue> {
  const { RedisQueue } = await import('./drivers/redis')
  return RedisQueue
}

export {
  getMemoryQueue,
  MemoryQueue,
  resetMemoryQueues,
} from './drivers/memory'

export type {
  MemoryFailedJob,
  MemoryPushOptions,
  MemoryQueueConfig,
  MemoryQueueItem,
} from './drivers/memory'

export {
  createSqsQueue,
  getConfiguredSqsQueue,
  signAwsV4Request,
  SqsError,
  SqsQueue,
} from './drivers/sqs'

export type {
  SignedAwsRequest,
  SqsMessage,
  SqsMessageAttribute,
  SqsQueueConfig,
  SqsReceiveMessageOptions,
  SqsSendMessageOptions,
  SqsSendMessageResult,
} from './drivers/sqs'

export { isMissingTable } from './missing-table'
export { resolveQueueDriver } from './driver'
export type { QueueDriver } from './driver'

export { aggregateWorkerMetrics, readWorkerSnapshots } from './worker-monitor'
export type { WorkerMetrics, WorkerSnapshot } from './worker-monitor'

// =============================================================================
// Graceful worker restart signal (`buddy queue:restart`)
// =============================================================================
export {
  clearQueueRestartSignal,
  defaultQueueRestartFilePath,
  getQueueRestartTimestamp,
  shouldWorkerRestart,
  signalQueueRestart,
} from './restart'
export type { QueueRestartOptions, QueueRestartStore } from './restart'

// =============================================================================
// Horizon-style multi-process supervisor & autoscaler
// =============================================================================
export {
  computeBalancedProcesses,
  createQueueSupervisor,
  QueueSupervisor,
} from './supervisor'
export type {
  BalanceConfig,
  QueueDepthMetric,
  QueueSupervisorOptions,
  SpawnWorkerContext,
  SupervisedWorkerHandle,
  SupervisedWorkerStats,
  SupervisorBalanceStrategy,
  SupervisorEvent,
  SupervisorEventType,
  SupervisorState,
  SupervisorStatus,
  SupervisorWorkerStatus,
} from './supervisor'

// =============================================================================
// Per-job scope isolation & observability helpers
// =============================================================================
export { recordJobObservability, runInJobScopes } from './observability'
export type { JobObservabilityInput } from './observability'

// =============================================================================
// Durable Multi-Step Workflows & Sagas
// =============================================================================
export {
  DatabaseWorkflowStore,
  defineWorkflow,
  MemoryWorkflowStore,
  Workflow,
  WorkflowCancelledError,
  WorkflowTimeoutError,
} from './workflow'
export type {
  DatabaseWorkflowStoreOptions,
  WorkflowCompensationEntry,
  WorkflowContext,
  WorkflowDefinition,
  WorkflowExecution,
  WorkflowRegistry,
  WorkflowResumeDueOptions,
  WorkflowRunOptions,
  WorkflowSignalOptions,
  WorkflowStatus,
  WorkflowStepOptions,
  WorkflowStepRecord,
  WorkflowStepStatus,
  WorkflowStore,
  WorkflowWaitSignalOptions,
} from './workflow'

export * from './job-heartbeat'

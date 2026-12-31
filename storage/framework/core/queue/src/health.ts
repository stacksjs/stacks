/**
 * Queue Health Check Endpoint for Stacks
 *
 * Provides health check functionality for queue monitoring.
 */

import { log } from '@stacksjs/logging'
import { getGlobalMetrics, getWorkerTracker } from './events'

/**
 * Health status
 */
export type HealthStatus = 'healthy' | 'degraded' | 'unhealthy'

/** What a row in the `jobs` table is currently doing. */
export type QueuedJobState = 'pending' | 'processing' | 'delayed'

/**
 * Derive a queued job's state from the columns that hold it.
 *
 * There is no `status` column: a worker claims a job by stamping
 * `reserved_at`, and `available_at` in the future means it is not eligible
 * yet. Dashboards and health checks both need this rule, and reading it off a
 * `status` column - which several of them tried - silently reports every job
 * as pending forever.
 */
/**
 * A `jobs` row, in the terms this module reads it.
 *
 * `jobs` reaches `database/types.d.ts` from the migration corpus
 * (stacksjs/stacks#2409), so `selectAll()` now answers real columns rather than
 * the generic record that made this file cast its whole result to `any[]`.
 *
 * This shape is kept as the narrower statement of what the module reads: the
 * generated entry types a column as the driver returns it (sqlite hands back
 * 0/1 and date strings), where this says what the field means here.
 */
interface QueuedJobRow {
  queue?: string | null
  created_at?: string | number | null
  available_at?: unknown
  reserved_at?: unknown
}

export function queuedJobState(
  job: { reserved_at?: unknown, available_at?: unknown },
  nowTimestamp: number = Math.floor(Date.now() / 1000),
): QueuedJobState {
  if (job.reserved_at)
    return 'processing'

  const availableAt = typeof job.available_at === 'number'
    ? job.available_at
    : typeof job.available_at === 'string' && job.available_at.trim()
      ? Number(job.available_at)
      : Number.NaN

  if (Number.isFinite(availableAt) && availableAt > nowTimestamp)
    return 'delayed'

  return 'pending'
}

/**
 * Queue health check result
 */
export interface QueueHealthResult {
  status: HealthStatus
  timestamp: string
  queues: QueueStatus[]
  workers: WorkerStatus[]
  metrics: QueueMetrics
  alerts: HealthAlert[]
}

/**
 * Individual queue status
 */
export interface QueueStatus {
  name: string
  status: HealthStatus
  pending: number
  processing: number
  delayed: number
  failed: number
  oldestJobAge?: number // in seconds
}

/**
 * Worker status
 */
export interface WorkerStatus {
  id: string
  status: 'active' | 'idle' | 'stopped'
  queue: string
  processedCount: number
  failedCount: number
  lastActivityAt?: string
}

/**
 * Queue metrics summary
 */
export interface QueueMetrics {
  totalPending: number
  totalProcessing: number
  totalDelayed: number
  totalFailed: number
  throughputPerMinute: number
  averageProcessingTime: number
  /**
   * Failed jobs over finished ones, of the jobs this process ran itself; null
   * in a process that ran none, such as a web server.
   */
  errorRate: number | null
}

/**
 * Health alert
 */
export interface HealthAlert {
  level: 'warning' | 'critical'
  message: string
  queue?: string
  timestamp: string
}

/**
 * Health check configuration
 */
export interface HealthCheckConfig {
  maxPendingWarning?: number
  maxPendingCritical?: number
  maxFailedWarning?: number
  maxFailedCritical?: number
  maxJobAgeWarning?: number
  maxJobAgeCritical?: number
  maxErrorRateWarning?: number
  maxErrorRateCritical?: number
  /**
   * How far back a failed job still counts, in hours (default 24; 0 counts
   * every row). `failed_jobs` keeps its history until it is pruned, so
   * without a window one bad week reports an unhealthy queue forever.
   */
  failedWindowHours?: number
  /**
   * Failures needed before the error rate is judged (default 5): one failure
   * in a process that just started is a 100% error rate and nothing wrong.
   */
  minFailedForErrorRate?: number
  queues?: string[]
}

const defaultConfig: HealthCheckConfig = {
  maxPendingWarning: 1000,
  maxPendingCritical: 5000,
  maxFailedWarning: 10,
  maxFailedCritical: 100,
  maxJobAgeWarning: 3600,
  maxJobAgeCritical: 86400,
  maxErrorRateWarning: 0.1,
  maxErrorRateCritical: 0.5,
  failedWindowHours: 24,
  minFailedForErrorRate: 5,
}

/**
 * Perform queue health check
 */
export async function checkQueueHealth(config: HealthCheckConfig = {}): Promise<QueueHealthResult> {
  const cfg = { ...defaultConfig, ...config }
  const alerts: HealthAlert[] = []
  const now = new Date()
  const nowTimestamp = Math.floor(now.getTime() / 1000)

  try {
    const { db } = await import('@stacksjs/database/runtime')
    // Project only the columns health checks need instead of pulling full job
    // payloads and stack traces into memory.
    const jobs = await db.selectFrom('jobs').select(['queue', 'reserved_at', 'available_at', 'created_at'] as never).execute() as unknown as QueuedJobRow[]
    const failedQuery = db.selectFrom('failed_jobs').select(['queue'] as never)
    const failedSince = failedJobCutoff(cfg.failedWindowHours, now.getTime())
    const failedJobs = await (failedSince
      ? failedQuery.where('failed_at' as never, '>=', failedSince as never)
      : failedQuery).execute() as unknown as QueuedJobRow[]

    // Group jobs by queue
    const queueMap = new Map<string, { pending: number; processing: number; delayed: number; oldestAge?: number }>()

    for (const job of jobs) {
      const queueName = job.queue || 'default'

      if (!queueMap.has(queueName)) {
        queueMap.set(queueName, { pending: 0, processing: 0, delayed: 0 })
      }

      const stats = queueMap.get(queueName)!

      const state = queuedJobState(job, nowTimestamp)

      if (state === 'processing') {
        stats.processing++
      }
      else if (state === 'delayed') {
        stats.delayed++
      }
      else {
        stats.pending++

        if (job.created_at) {
          const createdAt = typeof job.created_at === 'number'
            ? job.created_at
            : utcSeconds(job.created_at)
          const age = nowTimestamp - createdAt

          if (!stats.oldestAge || age > stats.oldestAge) {
            stats.oldestAge = age
          }
        }
      }
    }

    // Group failed jobs by queue
    const failedByQueue = new Map<string, number>()

    for (const fj of failedJobs) {
      const queueName = fj.queue || 'default'
      failedByQueue.set(queueName, (failedByQueue.get(queueName) || 0) + 1)
    }

    // Build queue statuses
    const queueStatuses: QueueStatus[] = []
    const allQueues = new Set([...queueMap.keys(), ...failedByQueue.keys()])

    const queuesToCheck = cfg.queues
      ? [...allQueues].filter(q => cfg.queues!.includes(q))
      : [...allQueues]

    let totalPending = 0
    let totalProcessing = 0
    let totalDelayed = 0
    let totalFailed = 0

    for (const queueName of queuesToCheck) {
      const stats = queueMap.get(queueName) || { pending: 0, processing: 0, delayed: 0 }
      const failed = failedByQueue.get(queueName) || 0

      totalPending += stats.pending
      totalProcessing += stats.processing
      totalDelayed += stats.delayed
      totalFailed += failed

      let status: HealthStatus = 'healthy'

      if (stats.pending >= cfg.maxPendingCritical!) {
        status = 'unhealthy'
        alerts.push({
          level: 'critical',
          message: `Queue "${queueName}" has ${stats.pending} pending jobs (threshold: ${cfg.maxPendingCritical})`,
          queue: queueName,
          timestamp: now.toISOString(),
        })
      }
      else if (stats.pending >= cfg.maxPendingWarning!) {
        status = 'degraded'
        alerts.push({
          level: 'warning',
          message: `Queue "${queueName}" has ${stats.pending} pending jobs (threshold: ${cfg.maxPendingWarning})`,
          queue: queueName,
          timestamp: now.toISOString(),
        })
      }

      if (failed >= cfg.maxFailedCritical!) {
        status = 'unhealthy'
        alerts.push({
          level: 'critical',
          message: `Queue "${queueName}" has ${failed} failed jobs (threshold: ${cfg.maxFailedCritical})`,
          queue: queueName,
          timestamp: now.toISOString(),
        })
      }
      else if (failed >= cfg.maxFailedWarning!) {
        if (status === 'healthy') status = 'degraded'
        alerts.push({
          level: 'warning',
          message: `Queue "${queueName}" has ${failed} failed jobs (threshold: ${cfg.maxFailedWarning})`,
          queue: queueName,
          timestamp: now.toISOString(),
        })
      }

      if (stats.oldestAge) {
        if (stats.oldestAge >= cfg.maxJobAgeCritical!) {
          status = 'unhealthy'
          alerts.push({
            level: 'critical',
            message: `Queue "${queueName}" has a job waiting for ${Math.floor(stats.oldestAge / 3600)} hours`,
            queue: queueName,
            timestamp: now.toISOString(),
          })
        }
        else if (stats.oldestAge >= cfg.maxJobAgeWarning!) {
          if (status === 'healthy') status = 'degraded'
          alerts.push({
            level: 'warning',
            message: `Queue "${queueName}" has a job waiting for ${Math.floor(stats.oldestAge / 60)} minutes`,
            queue: queueName,
            timestamp: now.toISOString(),
          })
        }
      }

      queueStatuses.push({
        name: queueName,
        status,
        pending: stats.pending,
        processing: stats.processing,
        delayed: stats.delayed,
        failed,
        oldestJobAge: stats.oldestAge,
      })
    }

    // Get real metrics from the global QueueMetrics instance
    const metrics = getGlobalMetrics()
    const metricsData = metrics.getMetrics()
    const throughputPerMinute = metricsData.throughputPerMinute
    const averageProcessingTime = metricsData.averageDuration

    // A finished job leaves the `jobs` table, so the tables cannot give a rate:
    // against the jobs still queued, five failures on an idle queue read as
    // 100% however many thousands had succeeded.
    const { completed, failed: failedHere } = metricsData.counts
    const errorRate = completed + failedHere > 0 ? failedHere / (completed + failedHere) : null

    // Determine overall status
    let overallStatus: HealthStatus = 'healthy'

    if (queueStatuses.some(q => q.status === 'unhealthy')) {
      overallStatus = 'unhealthy'
    }
    else if (queueStatuses.some(q => q.status === 'degraded')) {
      overallStatus = 'degraded'
    }

    const judgeErrorRate = failedHere >= cfg.minFailedForErrorRate!

    if (judgeErrorRate && errorRate !== null && errorRate >= cfg.maxErrorRateCritical!) {
      overallStatus = 'unhealthy'
      alerts.push({
        level: 'critical',
        message: `Overall error rate is ${(errorRate * 100).toFixed(1)}% (threshold: ${cfg.maxErrorRateCritical! * 100}%)`,
        timestamp: now.toISOString(),
      })
    }
    else if (judgeErrorRate && errorRate !== null && errorRate >= cfg.maxErrorRateWarning!) {
      if (overallStatus === 'healthy') overallStatus = 'degraded'
      alerts.push({
        level: 'warning',
        message: `Overall error rate is ${(errorRate * 100).toFixed(1)}% (threshold: ${cfg.maxErrorRateWarning! * 100}%)`,
        timestamp: now.toISOString(),
      })
    }

    // Get real worker statuses from the tracker
    const trackedWorkers = getWorkerTracker().getAll()
    const workerStatuses: WorkerStatus[] = trackedWorkers.map(w => ({
      id: w.id,
      status: w.status,
      queue: w.queue,
      processedCount: w.processedCount,
      failedCount: w.failedCount,
      lastActivityAt: w.lastActivityAt,
    }))

    return {
      status: overallStatus,
      timestamp: now.toISOString(),
      queues: queueStatuses,
      workers: workerStatuses,
      metrics: {
        totalPending,
        totalProcessing,
        totalDelayed,
        totalFailed,
        throughputPerMinute,
        averageProcessingTime,
        errorRate,
      },
      alerts,
    }
  }
  catch (error) {
    log.error('Failed to perform queue health check:', error)

    // Still return worker data even if DB is down
    const trackedWorkers = getWorkerTracker().getAll()
    const workerStatuses: WorkerStatus[] = trackedWorkers.map(w => ({
      id: w.id,
      status: w.status,
      queue: w.queue,
      processedCount: w.processedCount,
      failedCount: w.failedCount,
      lastActivityAt: w.lastActivityAt,
    }))

    return {
      status: 'unhealthy',
      timestamp: now.toISOString(),
      queues: [],
      workers: workerStatuses,
      metrics: {
        totalPending: 0,
        totalProcessing: 0,
        totalDelayed: 0,
        totalFailed: 0,
        throughputPerMinute: 0,
        averageProcessingTime: 0,
        errorRate: null,
      },
      alerts: [{
        level: 'critical',
        message: `Health check failed: ${(error as Error).message}`,
        timestamp: now.toISOString(),
      }],
    }
  }
}

/**
 * Create a health check HTTP handler
 */
export function createHealthCheckHandler(config: HealthCheckConfig = {}): (req: Request) => Promise<Response> {
  return async (_req: Request) => {
    const result = await checkQueueHealth(config)

    const statusCode = result.status === 'healthy' ? 200 : result.status === 'degraded' ? 207 : 503

    return new Response(JSON.stringify(result, null, 2), {
      status: statusCode,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
      },
    })
  }
}

/**
 * Quick health check - returns just the status
 */
export async function isQueueHealthy(config: HealthCheckConfig = {}): Promise<boolean> {
  const result = await checkQueueHealth(config)
  return result.status === 'healthy'
}

/**
 * Seconds since the epoch for a stored `created_at`.
 *
 * Jobs are written with a UTC time and no zone - `2026-10-05 10:00:00` - and
 * `new Date()` reads that as LOCAL time. East of UTC every job looked hours
 * old and the health check reported a stalled queue; west of UTC ages went
 * negative and it never alerted. A value with its own zone is read as is.
 */
export function utcSeconds(value: string): number {
  const text = String(value).trim()
  const zoned = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)
  return Math.floor(new Date(zoned ? text : `${text.replace(' ', 'T')}Z`).getTime() / 1000)
}

/**
 * The oldest `failed_at` the health check still counts, in the zoneless UTC
 * form the worker stores it in; `null` when every row counts.
 */
export function failedJobCutoff(hours: number | undefined, nowMs: number = Date.now()): string | null {
  if (!hours || !Number.isFinite(hours) || hours <= 0)
    return null

  return new Date(nowMs - hours * 3_600_000).toISOString().slice(0, 19).replace('T', ' ')
}

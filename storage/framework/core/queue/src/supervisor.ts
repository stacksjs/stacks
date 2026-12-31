/**
 * Horizon-Style Multi-Process Queue Supervisor & Autoscaler.
 *
 * Manages pools of queue worker processes across one or more queues with:
 * - Dynamic autoscaling (`balance: 'auto' | 'simple' | 'false'`) driven by
 *   queue depth and wait time (`computeBalancedProcesses`).
 * - Gradual shift clamping (`balanceMaxShift`) and cooldown windows (`balanceCooldownMs`).
 * - Automatic worker recycling on `maxJobs`, `maxMemoryMb`, and `maxTimeSeconds`.
 * - Crash detection with exponential backoff restarts.
 * - Rolling zero-downtime restarts triggered by `signalQueueRestart()`.
 * - Live status snapshots (`status()`) for dashboards and CLI commands.
 */
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import process from 'node:process'
import { log } from '@stacksjs/logging'
import type { QueueRestartOptions } from './restart'
import { getQueueRestartTimestamp, shouldWorkerRestart } from './restart'
import { resolveQueueDriver } from './driver'
import type { WorkerSnapshot } from './worker-monitor'
import { readWorkerSnapshots } from './worker-monitor'

export type SupervisorBalanceStrategy = 'auto' | 'simple' | 'false'

export interface QueueDepthMetric {
  queue: string
  /** Number of pending/ready jobs waiting in the queue. */
  pending: number
  /** Estimated wait time in seconds for the oldest pending job (default: 0). */
  waitTimeSeconds?: number
  /** Number of currently active/processing jobs (optional). */
  active?: number
}

export interface BalanceConfig {
  queues: string[]
  minProcesses: number
  maxProcesses: number
  balance: SupervisorBalanceStrategy
  /** Maximum processes to add or remove per queue in a single scale step (default: 1). */
  balanceMaxShift?: number
  /** Current per-queue process counts (enables `balanceMaxShift` smoothing). */
  currentProcesses?: Record<string, number>
  /** Target wait time threshold in seconds used to compute wait-time pressure (default: 30). */
  targetWaitTimeSeconds?: number
  /** Approximate pending jobs each worker should absorb when scaling up (default: 10). */
  jobsPerProcess?: number
}

export interface SupervisedWorkerStats {
  jobsProcessed?: number
  memoryMb?: number
  activeJobs?: number
}

export interface SupervisedWorkerHandle {
  /** Optional unique ID (supervisor assigns one if omitted). */
  id?: string
  /** Optional OS process ID. */
  pid?: number
  /** Queue(s) this worker is serving. */
  queue: string
  /** Gracefully stop this worker (drain in-flight job, then exit). */
  stop: () => Promise<void> | void
  /** Forcefully terminate this worker if graceful stop is bypassed or times out. */
  kill?: () => Promise<void> | void
  /** Optional live metrics reported by the worker (for maxJobs / maxMemoryMb recycling). */
  getStats?: () => Promise<SupervisedWorkerStats> | SupervisedWorkerStats
  /** Register an unexpected-exit callback so the supervisor can recover crashed workers. */
  onExit?: (callback: (code: number | null, signal?: string | null) => void) => void
}

export interface SpawnWorkerContext {
  id: string
  queue: string
  supervisorName: string
  maxJobs: number
  maxMemoryMb: number
  maxTimeSeconds: number
}

export type SupervisorState = 'idle' | 'running' | 'paused' | 'terminated'

export type SupervisorEventType =
  | 'supervisor:started'
  | 'supervisor:paused'
  | 'supervisor:continued'
  | 'supervisor:scaled'
  | 'supervisor:terminated'
  | 'supervisor:rolling-restart'
  | 'worker:spawned'
  | 'worker:stopped'
  | 'worker:recycled'
  | 'worker:crashed'
  | 'worker:restarted'

export interface SupervisorEvent {
  type: SupervisorEventType
  timestamp: number
  queue?: string
  workerId?: string
  reason?: string
  detail?: Record<string, unknown>
}

export interface QueueSupervisorOptions {
  /** Supervisor identifier (default: 'supervisor-1'). */
  name?: string
  /** Queues managed by this supervisor (default: ['default']). */
  queues?: string[]
  /** Minimum worker processes per queue, or total when `balance: 'false'` (default: 1). */
  minProcesses?: number
  /** Maximum total worker processes across all queues (default: 4). */
  maxProcesses?: number
  /** Balancing strategy: 'auto' | 'simple' | 'false' (default: 'auto'). */
  balance?: SupervisorBalanceStrategy
  /** Max process count change per queue per scaling cycle (default: 1). */
  balanceMaxShift?: number
  /** Minimum milliseconds between autoscaling passes (default: 3000). */
  balanceCooldownMs?: number
  /** Target wait time threshold in seconds for 'auto' balancing (default: 30). */
  targetWaitTimeSeconds?: number
  /** Pending jobs per worker threshold for 'auto' balancing (default: 10). */
  jobsPerProcess?: number
  /** Recycle a worker after processing this many jobs (0 = unlimited, default: 0). */
  maxJobs?: number
  /** Recycle a worker when memory exceeds this many MB (0 = unlimited, default: 512). An idle worker starts at around 250.. */
  maxMemoryMb?: number
  /** Recycle a worker after running for this many seconds (0 = unlimited, default: 0). */
  maxTimeSeconds?: number
  /** Monitor loop polling interval in milliseconds (default: 1000; 0 disables background timer). */
  sleepMs?: number
  /** Base backoff in milliseconds before restarting a crashed worker (default: 500). */
  crashBackoffMs?: number
  /** Maximum backoff in milliseconds for repeated crashes (default: 30000). */
  maxCrashBackoffMs?: number
  /** Options forwarded to `shouldWorkerRestart()` / `getQueueRestartTimestamp()`. */
  restartOptions?: QueueRestartOptions
  /** Injectable worker spawner (defaults to spawning a `buddy queue:work` child process). */
  spawnWorker?: (ctx: SpawnWorkerContext) => Promise<SupervisedWorkerHandle> | SupervisedWorkerHandle
  /** Injectable queue metrics fetcher (defaults to inspecting the configured queue driver). */
  getQueueMetrics?: (queues: string[]) => Promise<QueueDepthMetric[]> | QueueDepthMetric[]
  /** Injectable clock function for deterministic testing (default: `Date.now`). */
  now?: () => number
  /** Optional lifecycle event hook. */
  onEvent?: (event: SupervisorEvent) => void
}

export interface SupervisorWorkerStatus {
  id: string
  pid?: number
  queue: string
  startedAt: number
  uptimeSeconds: number
  jobsProcessed: number
  memoryMb: number
  activeJobs: number
  state: 'running' | 'stopping' | 'restarting'
}

export interface SupervisorStatus {
  name: string
  state: SupervisorState
  balance: SupervisorBalanceStrategy
  queues: string[]
  minProcesses: number
  maxProcesses: number
  startedAt: number | null
  lastScaledAt: number | null
  totalProcesses: number
  processesByQueue: Record<string, number>
  targetByQueue: Record<string, number>
  workers: SupervisorWorkerStatus[]
  stats: {
    spawned: number
    recycled: number
    crashed: number
    restarted: number
    rollingRestarts: number
  }
  pendingRestarts: number
}

interface InternalWorker {
  id: string
  pid?: number
  queue: string
  startedAt: number
  handle: SupervisedWorkerHandle
  state: 'running' | 'stopping' | 'restarting'
  intentionalStop: boolean
  jobsProcessed: number
  memoryMb: number
  activeJobs: number
}

interface PendingCrashRestart {
  queue: string
  readyAt: number
  attempt: number
}

function normalizeQueues(queues?: string[]): string[] {
  if (!Array.isArray(queues) || queues.length === 0)
    return ['default']

  const unique = [...new Set(queues.map(q => q.trim()).filter(Boolean))]
  return unique.length > 0 ? unique : ['default']
}

function normalizeMetricsMap(
  queues: string[],
  metrics: QueueDepthMetric[] | Record<string, Omit<QueueDepthMetric, 'queue'>>,
): Map<string, { pending: number, waitTimeSeconds: number, active: number }> {
  const map = new Map<string, { pending: number, waitTimeSeconds: number, active: number }>()
  for (const q of queues) {
    map.set(q, { pending: 0, waitTimeSeconds: 0, active: 0 })
  }

  if (Array.isArray(metrics)) {
    for (const item of metrics) {
      if (!item || typeof item.queue !== 'string')
        continue

      map.set(item.queue, {
        pending: Math.max(0, Number(item.pending) || 0),
        waitTimeSeconds: Math.max(0, Number(item.waitTimeSeconds) || 0),
        active: Math.max(0, Number(item.active) || 0),
      })
    }
  }
  else if (metrics && typeof metrics === 'object') {
    for (const [q, item] of Object.entries(metrics)) {
      map.set(q, {
        pending: Math.max(0, Number(item?.pending) || 0),
        waitTimeSeconds: Math.max(0, Number(item?.waitTimeSeconds) || 0),
        active: Math.max(0, Number(item?.active) || 0),
      })
    }
  }

  return map
}

/**
 * Compute target worker counts per queue according to the Horizon balancing strategy:
 * - `'false'`: Fixed `minProcesses` workers serving all queues together in priority order.
 * - `'simple'`: Distributes `maxProcesses` evenly across all queues regardless of load.
 * - `'auto'`: Dynamically scales between `minProcesses` and `maxProcesses` proportional
 *   to queue depth (`pending`) and wait time (`waitTimeSeconds`), smoothed by `balanceMaxShift`
 *   when `currentProcesses` is supplied.
 */
export function computeBalancedProcesses(
  metrics: QueueDepthMetric[] | Record<string, Omit<QueueDepthMetric, 'queue'>>,
  config: BalanceConfig,
): Record<string, number> {
  const queues = normalizeQueues(config.queues)
  const minProcesses = Math.max(1, Math.floor(config.minProcesses || 1))
  const maxProcesses = Math.max(minProcesses, Math.floor(config.maxProcesses || minProcesses))
  const balance: SupervisorBalanceStrategy = config.balance ?? 'auto'

  // Strategy: 'false' — single fixed-size pool handling all queues in priority order.
  if (balance === 'false') {
    const key = queues.join(',')
    return { [key]: minProcesses }
  }

  // Strategy: 'simple' — split `maxProcesses` evenly across queues.
  if (balance === 'simple') {
    const result: Record<string, number> = {}
    const base = Math.floor(maxProcesses / queues.length)
    let remainder = maxProcesses % queues.length

    for (const q of queues) {
      result[q] = base + (remainder > 0 ? 1 : 0)
      if (remainder > 0)
        remainder--
    }

    return result
  }

  // Strategy: 'auto' — dynamic scaling based on pending depth and wait time.
  const metricMap = normalizeMetricsMap(queues, metrics)
  const jobsPerProcess = Math.max(1, Number(config.jobsPerProcess) || 10)
  const targetWaitSec = Math.max(1, Number(config.targetWaitTimeSeconds) || 30)

  // Baseline floor per queue, guaranteed not to exceed `maxProcesses` in total.
  const baselinePerQueue: Record<string, number> = {}
  let remainingCapacity = maxProcesses
  const affordableMin = Math.floor(maxProcesses / queues.length)
  const floor = Math.min(minProcesses, affordableMin)

  for (const q of queues) {
    baselinePerQueue[q] = floor
    remainingCapacity -= floor
  }

  // If maxProcesses < queues.length, assign 1 to the highest-priority queues until budget is used.
  if (floor === 0 && remainingCapacity > 0) {
    for (const q of queues) {
      if (remainingCapacity <= 0)
        break

      baselinePerQueue[q] = 1
      remainingCapacity--
    }
  }

  // Compute each queue's extra demand beyond its floor.
  const extraDemand: Record<string, number> = {}
  const pressureScore: Record<string, number> = {}
  let totalExtraDemand = 0
  let totalPressure = 0

  for (const q of queues) {
    const m = metricMap.get(q) ?? { pending: 0, waitTimeSeconds: 0, active: 0 }
    const depthWorkers = m.pending > 0 ? Math.ceil(m.pending / jobsPerProcess) : 0
    const waitWorkers = m.waitTimeSeconds > 0 ? Math.ceil(m.waitTimeSeconds / targetWaitSec) : 0
    const base = baselinePerQueue[q]!
    // A worker with a job in hand is in use. Counting only what waits made a
    // queue look idle the moment its last job was picked up, and the scale-down
    // that followed stopped the workers running them.
    const busyWorkers = Math.min(m.active, Math.max(0, Math.floor(config.currentProcesses?.[q] ?? m.active)))
    const neededTotal = Math.max(base, depthWorkers, waitWorkers, busyWorkers)
    const extra = Math.max(0, neededTotal - base)

    // Weighted pressure combines backlog size and wait time urgency so congested
    // queues get proportionally larger shares when total demand exceeds maxProcesses.
    const score = m.pending + busyWorkers + (m.waitTimeSeconds * (jobsPerProcess / targetWaitSec) * 2)

    extraDemand[q] = extra
    pressureScore[q] = extra > 0 ? Math.max(score, extra) : 0
    totalExtraDemand += extra
    totalPressure += pressureScore[q]
  }

  const desired: Record<string, number> = { ...baselinePerQueue }

  if (remainingCapacity > 0 && totalExtraDemand > 0) {
    if (totalExtraDemand <= remainingCapacity) {
      for (const q of queues) {
        desired[q] = (desired[q] ?? 0) + (extraDemand[q] ?? 0)
      }
    }
    else {
      // Proportional allocation of `remainingCapacity` by pressure score,
      // using largest-remainder rounding so we utilize full capacity cleanly.
      const shares = queues.map((q) => {
        const exact = totalPressure > 0 ? ((pressureScore[q] ?? 0) / totalPressure) * remainingCapacity : 0
        const whole = Math.min(extraDemand[q] ?? 0, Math.floor(exact))
        return { queue: q, whole, frac: exact - Math.floor(exact) }
      })

      let allocated = 0

      for (const item of shares) {
        desired[item.queue] = (desired[item.queue] ?? 0) + item.whole
        allocated += item.whole
      }

      let leftover = remainingCapacity - allocated
      // Sort descending by fractional remainder (preserve queue priority on ties).
      const byRemainder = [...shares].sort((a, b) => b.frac - a.frac)

      while (leftover > 0) {
        let progressed = false

        for (const item of byRemainder) {
          if (leftover <= 0)
            break

          if ((desired[item.queue] ?? 0) < (baselinePerQueue[item.queue] ?? 0) + (extraDemand[item.queue] ?? 0) && (pressureScore[item.queue] ?? 0) > 0) {
            desired[item.queue] = (desired[item.queue] ?? 0) + 1
            leftover--
            progressed = true
          }
        }

        if (!progressed)
          break
      }
    }
  }

  // Apply `balanceMaxShift` smoothing when current process counts are known.
  if (config.currentProcesses && config.balanceMaxShift !== undefined && config.balanceMaxShift > 0) {
    const maxShift = Math.max(1, Math.floor(config.balanceMaxShift))
    const shifted: Record<string, number> = {}

    for (const q of queues) {
      const current = Math.max(0, Math.floor(config.currentProcesses[q] ?? 0))
      const target = desired[q] ?? 0

      if (target > current) {
        shifted[q] = Math.min(target, current + maxShift)
      }
      else if (target < current) {
        shifted[q] = Math.max(target, current - maxShift)
      }
      else {
        shifted[q] = target
      }
    }

    // Ensure shifted total never exceeds `maxProcesses`.
    let total = Object.values(shifted).reduce((sum, n) => sum + n, 0)

    while (total > maxProcesses) {
      // Trim from a queue that is above its desired target first, else highest count above baseline.
      let candidate = queues.find(q => (shifted[q] ?? 0) > (desired[q] ?? 0) && (shifted[q] ?? 0) > (baselinePerQueue[q] ?? 0))

      if (!candidate) {
        candidate = [...queues]
          .filter(q => (shifted[q] ?? 0) > (baselinePerQueue[q] ?? 0))
          .sort((a, b) => (shifted[b] ?? 0) - (shifted[a] ?? 0))[0]
      }

      if (!candidate) {
        candidate = [...queues].sort((a, b) => (shifted[b] ?? 0) - (shifted[a] ?? 0))[0]
      }

      if (!candidate || (shifted[candidate] ?? 0) <= 0)
        break

      shifted[candidate] = (shifted[candidate] ?? 0) - 1
      total--
    }

    return shifted
  }

  return desired
}

/**
 * Default production queue metrics reader. Inspects the active queue driver
 * (memory or database) and returns pending count and approximate wait time.
 */
async function defaultGetQueueMetrics(queues: string[]): Promise<QueueDepthMetric[]> {
  const driver = resolveQueueDriver()
  const nowSec = Math.floor(Date.now() / 1000)

  if (driver === 'memory') {
    try {
      const { getMemoryQueue } = await import('./drivers/memory')
      const mem = getMemoryQueue()
      return queues.map((queue) => {
        return { queue, pending: mem.readySize(queue), waitTimeSeconds: 0, active: mem.reservedSize(queue) }
      })
    }
    catch {
      return queues.map(queue => ({ queue, pending: 0, waitTimeSeconds: 0, active: 0 }))
    }
  }

  if (driver === 'redis') {
    const { queue: queueConfig } = await import('@stacksjs/config')
    const redisConfig = queueConfig?.connections?.redis
    if (!redisConfig)
      throw new Error('Redis queue connection is not configured. Check config/queue.ts')

    const { sharedRedisQueue } = await import('./drivers/redis')
    return Promise.all(queues.map(async (queue) => {
      const counts = await sharedRedisQueue(queue, redisConfig as Parameters<typeof sharedRedisQueue>[1]).getJobCounts()
      return { queue, pending: Number(counts.waiting ?? 0), waitTimeSeconds: 0, active: Number(counts.active ?? 0) }
    }))
  }

  if (driver === 'sqs') {
    const { getConfiguredSqsQueue } = await import('./drivers/sqs')
    return Promise.all(queues.map(async (queue) => {
      const counts = await (await getConfiguredSqsQueue(queue))
        .getQueueAttributes(['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible'], queue)
      return {
        queue,
        pending: Number(counts.ApproximateNumberOfMessages ?? 0),
        waitTimeSeconds: 0,
        active: Number(counts.ApproximateNumberOfMessagesNotVisible ?? 0),
      }
    }))
  }

  // Database driver (single SQL GROUP BY aggregate rather than loading all job rows into JS heap)
  try {
    const { db } = await import('@stacksjs/database/runtime')
    const emptyByQueue = new Map<string, QueueDepthMetric>()
    for (const queue of queues)
      emptyByQueue.set(queue, { queue, pending: 0, waitTimeSeconds: 0, active: 0 })

    if (queues.length === 0)
      return []

    const placeholders = queues.map(() => '?').join(', ')
    const aggregateSql = `SELECT queue,
      SUM(CASE WHEN reserved_at IS NOT NULL THEN 1 ELSE 0 END) AS active_count,
      SUM(CASE WHEN reserved_at IS NULL AND COALESCE(available_at, ?) <= ? THEN 1 ELSE 0 END) AS pending_count,
      MIN(CASE WHEN reserved_at IS NULL AND COALESCE(available_at, ?) <= ? THEN COALESCE(available_at, ?) ELSE NULL END) AS oldest_available
      FROM jobs
      WHERE queue IN (${placeholders})
      GROUP BY queue`

    const rawResult = await db.unsafe(aggregateSql, [nowSec, nowSec, nowSec, nowSec, nowSec, ...queues]).execute()
    const rows = (Array.isArray(rawResult) ? rawResult : (rawResult as { rows?: unknown[] })?.rows ?? []) as Array<{
      queue?: string
      active_count?: number | string | null
      pending_count?: number | string | null
      oldest_available?: number | string | null
    }>

    for (const row of rows) {
      if (!row.queue || !emptyByQueue.has(row.queue)) continue

      const pending = Number(row.pending_count ?? 0)
      const active = Number(row.active_count ?? 0)
      const oldest = row.oldest_available != null ? Number(row.oldest_available) : Number.POSITIVE_INFINITY
      const waitTimeSeconds = pending > 0 && Number.isFinite(oldest)
        ? Math.max(0, nowSec - oldest)
        : 0
      emptyByQueue.set(row.queue, { queue: row.queue, pending, waitTimeSeconds, active })
    }

    return queues.map(q => emptyByQueue.get(q)!)
  }
  catch {
    return queues.map(queue => ({ queue, pending: 0, waitTimeSeconds: 0, active: 0 }))
  }
}

/** `queue:work` drains for 10 seconds and gives its child 5 more. Killing it sooner cuts off a job that was finishing. */
const WORKER_STOP_TIMEOUT_MS = 20_000

let snapshotCache: { at: number, read: Promise<WorkerSnapshot[]> } | undefined

/** What a spawned worker last reported about itself, so a busy one is not the one stopped. */
async function reportedStats(workerId: string, spawnedAt: number): Promise<SupervisedWorkerStats> {
  const now = Date.now()
  if (!snapshotCache || now - snapshotCache.at > 2_000)
    snapshotCache = { at: now, read: readWorkerSnapshots(now) }
  // The newest first, and none left behind by an earlier supervisor of the same name.
  const snapshot = (await snapshotCache.read).find(entry => entry.supervisorWorkerId === workerId && entry.heartbeatAt >= spawnedAt)
  return snapshot
    ? { activeJobs: snapshot.activeJobs, memoryMb: snapshot.memoryMb, jobsProcessed: snapshot.metrics.completed + snapshot.metrics.failed }
    : {}
}

/**
 * Default production worker spawner. Launches a `buddy queue:work` child process
 * bound to the assigned queue and wires graceful SIGTERM stop & exit callbacks.
 */
function defaultSpawnWorker(ctx: SpawnWorkerContext): SupervisedWorkerHandle {
  const buddy = join(process.cwd(), 'buddy')
  const args = ['queue:work', `--queue=${ctx.queue}`]
  if (ctx.maxJobs > 0)
    args.push(`--max-jobs=${ctx.maxJobs}`)
  if (ctx.maxMemoryMb > 0)
    args.push(`--memory=${ctx.maxMemoryMb}`)
  if (ctx.maxTimeSeconds > 0)
    args.push(`--max-time=${ctx.maxTimeSeconds}`)

  const child = spawn(buddy, args, {
    cwd: process.cwd(),
    stdio: 'inherit',
    env: {
      ...process.env,
      STACKS_SUPERVISOR_NAME: ctx.supervisorName,
      STACKS_SUPERVISOR_WORKER_ID: ctx.id,
    },
  })

  const spawnedAt = Date.now()
  const exitListeners: Array<(code: number | null, signal?: string | null) => void> = []
  let exited = false
  const notifyExit = (code: number | null, signal?: string | null): void => {
    if (exited)
      return

    exited = true

    for (const cb of exitListeners) {
      cb(code, signal)
    }
  }

  child.on('exit', (code, signal) => {
    notifyExit(code, signal)
  })
  child.on('error', (err) => {
    log.error(`[queue/supervisor] Failed to spawn worker ${ctx.id}: ${err instanceof Error ? err.message : String(err)}`)
    notifyExit(1, null)
  })

  return {
    id: ctx.id,
    pid: child.pid,
    queue: ctx.queue,
    stop: async () => {
      if (exited)
        return

      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try {
            child.kill('SIGKILL')
          }
          catch { /* already dead */ }
          resolve()
        }, WORKER_STOP_TIMEOUT_MS)
        child.once('exit', () => {
          clearTimeout(timer)
          resolve()
        })
        try {
          child.kill('SIGTERM')
        }
        catch {
          clearTimeout(timer)
          resolve()
        }
      })
    },
    getStats: () => reportedStats(ctx.id, spawnedAt),
    kill: () => {
      if (!exited) {
        try {
          child.kill('SIGKILL')
        }
        catch { /* already dead */ }
      }
    },
    onExit: (cb) => {
      exitListeners.push(cb)
    },
  }
}

/**
 * Multi-process Queue Supervisor & Autoscaler.
 */
export class QueueSupervisor {
  private readonly name: string
  private readonly queues: string[]
  private readonly minProcesses: number
  private readonly maxProcesses: number
  private readonly balance: SupervisorBalanceStrategy
  private readonly balanceMaxShift: number
  private readonly balanceCooldownMs: number
  private readonly targetWaitTimeSeconds: number
  private readonly jobsPerProcess: number
  private readonly maxJobs: number
  private readonly maxMemoryMb: number
  private readonly maxTimeSeconds: number
  private readonly sleepMs: number
  private readonly crashBackoffMs: number
  private readonly maxCrashBackoffMs: number
  private readonly restartOptions: QueueRestartOptions
  private readonly spawnWorkerFn: (ctx: SpawnWorkerContext) => Promise<SupervisedWorkerHandle> | SupervisedWorkerHandle
  private readonly getQueueMetricsFn: (queues: string[]) => Promise<QueueDepthMetric[]> | QueueDepthMetric[]
  private readonly now: () => number
  private readonly onEvent?: (event: SupervisorEvent) => void

  private state: SupervisorState = 'idle'
  private startedAt: number | null = null
  private lastScaledAt: number | null = null
  private restartBaselineMs = 0
  private workerSeq = 0
  private timer: ReturnType<typeof setInterval> | null = null
  private ticking = false

  private readonly workers = new Map<string, InternalWorker>()
  private targetByQueue: Record<string, number> = {}
  private readonly pendingCrashRestarts: PendingCrashRestart[] = []
  private readonly consecutiveCrashesByQueue = new Map<string, number>()

  private readonly stats = {
    spawned: 0,
    recycled: 0,
    crashed: 0,
    restarted: 0,
    rollingRestarts: 0,
  }

  constructor(options: QueueSupervisorOptions = {}) {
    this.name = options.name || 'supervisor-1'
    this.queues = normalizeQueues(options.queues)
    this.minProcesses = Math.max(1, Math.floor(options.minProcesses ?? 1))
    this.maxProcesses = Math.max(this.minProcesses, Math.floor(options.maxProcesses ?? Math.max(4, this.minProcesses)))
    this.balance = options.balance ?? 'auto'
    this.balanceMaxShift = Math.max(1, Math.floor(options.balanceMaxShift ?? 1))
    this.balanceCooldownMs = Math.max(0, Math.floor(options.balanceCooldownMs ?? 3000))
    this.targetWaitTimeSeconds = Math.max(1, options.targetWaitTimeSeconds ?? 30)
    this.jobsPerProcess = Math.max(1, options.jobsPerProcess ?? 10)
    this.maxJobs = Math.max(0, Math.floor(options.maxJobs ?? 0))
    this.maxMemoryMb = Math.max(0, Number(options.maxMemoryMb ?? 512))
    this.maxTimeSeconds = Math.max(0, Number(options.maxTimeSeconds ?? 0))
    this.sleepMs = Math.max(0, Math.floor(options.sleepMs ?? 1000))
    this.crashBackoffMs = Math.max(0, Math.floor(options.crashBackoffMs ?? 500))
    this.maxCrashBackoffMs = Math.max(this.crashBackoffMs, Math.floor(options.maxCrashBackoffMs ?? 30_000))
    this.restartOptions = options.restartOptions ?? {}
    this.spawnWorkerFn = options.spawnWorker ?? defaultSpawnWorker
    this.getQueueMetricsFn = options.getQueueMetrics ?? defaultGetQueueMetrics
    this.now = options.now ?? (() => Date.now())
    this.onEvent = options.onEvent
  }

  private emit(type: SupervisorEventType, extra: Omit<SupervisorEvent, 'type' | 'timestamp'> = {}): void {
    if (!this.onEvent)
      return

    try {
      this.onEvent({ type, timestamp: this.now(), ...extra })
    }
    catch {
      // User event callbacks must never break supervisor control loop.
    }
  }

  private currentCountsByQueue(): Record<string, number> {
    const counts: Record<string, number> = {}
    const poolKeys = this.balance === 'false' ? [this.queues.join(',')] : this.queues

    for (const q of poolKeys) {
      counts[q] = 0
    }

    for (const worker of this.workers.values()) {
      if (worker.state === 'running') {
        counts[worker.queue] = (counts[worker.queue] ?? 0) + 1
      }
    }

    return counts
  }

  private async spawnForQueue(queue: string): Promise<InternalWorker> {
    this.workerSeq++
    const id = `${this.name}-worker-${this.workerSeq}`
    const handle = await this.spawnWorkerFn({
      id,
      queue,
      supervisorName: this.name,
      maxJobs: this.maxJobs,
      maxMemoryMb: this.maxMemoryMb,
      maxTimeSeconds: this.maxTimeSeconds,
    })

    const resolvedId = handle.id || id
    const entry: InternalWorker = {
      id: resolvedId,
      pid: handle.pid,
      queue: handle.queue || queue,
      startedAt: this.now(),
      handle,
      state: 'running',
      intentionalStop: false,
      jobsProcessed: 0,
      memoryMb: 0,
      activeJobs: 0,
    }

    this.workers.set(resolvedId, entry)
    this.stats.spawned++

    handle.onExit?.((code, signal) => {
      this.handleUnexpectedExit(entry, code, signal)
    })

    this.emit('worker:spawned', { queue: entry.queue, workerId: entry.id })
    return entry
  }

  private handleUnexpectedExit(entry: InternalWorker, code: number | null, signal?: string | null): void {
    if (entry.intentionalStop || !this.workers.has(entry.id))
      return

    this.workers.delete(entry.id)

    // A clean exit is a worker that reached one of its limits or was told to
    // restart: replace it on the next tick, with no crash to back off from.
    if (code === 0) {
      this.stats.recycled++
      this.emit('worker:recycled', { queue: entry.queue, workerId: entry.id, reason: 'exited' })
      if (this.state === 'running')
        this.pendingCrashRestarts.push({ queue: entry.queue, readyAt: this.now(), attempt: 0 })
      return
    }

    this.stats.crashed++

    const uptimeMs = this.now() - entry.startedAt
    const prevCrashes = uptimeMs >= 5000 || entry.jobsProcessed > 0
      ? 0
      : (this.consecutiveCrashesByQueue.get(entry.queue) ?? 0)
    const crashes = prevCrashes + 1
    this.consecutiveCrashesByQueue.set(entry.queue, crashes)

    const delayMs = this.crashBackoffMs === 0
      ? 0
      : Math.min(this.maxCrashBackoffMs, this.crashBackoffMs * (2 ** (crashes - 1)))

    this.emit('worker:crashed', {
      queue: entry.queue,
      workerId: entry.id,
      detail: { code, signal, backoffMs: delayMs, attempt: crashes },
    })

    if (this.state === 'running') {
      this.pendingCrashRestarts.push({
        queue: entry.queue,
        readyAt: this.now() + delayMs,
        attempt: crashes,
      })
    }
  }

  private async stopWorker(entry: InternalWorker, reason: string, force = false): Promise<void> {
    if (!this.workers.has(entry.id))
      return

    entry.intentionalStop = true
    entry.state = 'stopping'
    this.workers.delete(entry.id)

    try {
      if (force && typeof entry.handle.kill === 'function')
        await entry.handle.kill()
      else
        await entry.handle.stop()
    }
    catch (error) {
      log.warn(`[queue:supervisor] Error stopping worker ${entry.id}: ${error instanceof Error ? error.message : String(error)}`)
    }

    this.emit('worker:stopped', { queue: entry.queue, workerId: entry.id, reason })
  }

  /**
   * Start the supervisor: compute initial process counts, spawn workers, and
   * start the periodic monitoring/autoscaling loop (when `sleepMs > 0`).
   */
  async start(): Promise<void> {
    if (this.state === 'running')
      return

    const now = this.now()
    this.state = 'running'
    this.startedAt = now
    this.restartBaselineMs = now
    this.lastScaledAt = null
    this.pendingCrashRestarts.length = 0
    this.consecutiveCrashesByQueue.clear()

    await this.scale({ force: true })

    if (this.sleepMs > 0) {
      this.timer = setInterval(() => {
        void this.tick().catch((err) => {
          log.error(`[queue/supervisor] tick failed: ${err instanceof Error ? err.message : String(err)}`)
        })
      }, this.sleepMs)
      if (typeof this.timer === 'object' && this.timer && 'unref' in this.timer)
        (this.timer as { unref: () => void }).unref()
    }

    this.emit('supervisor:started', { detail: { queues: this.queues, balance: this.balance } })
  }

  /**
   * Pause the supervisor: gracefully stops active workers and halts autoscaling
   * and crash restarts until `continue()` is called.
   */
  async pause(): Promise<void> {
    if (this.state !== 'running')
      return

    this.state = 'paused'
    this.pendingCrashRestarts.length = 0

    const active = [...this.workers.values()]
    await Promise.all(active.map(w => this.stopWorker(w, 'paused')))
    this.emit('supervisor:paused')
  }

  /**
   * Resume a paused supervisor, resetting crash backoff and scaling back up.
   */
  async continue(): Promise<void> {
    if (this.state !== 'paused')
      return

    this.state = 'running'
    this.consecutiveCrashesByQueue.clear()
    this.restartBaselineMs = this.now()
    await this.scale({ force: true })
    this.emit('supervisor:continued')
  }

  /**
   * Compute target worker counts and scale worker pools up or down to match.
   * Respects `balanceCooldownMs` unless `options.force` is true (or on first scale).
   */
  async scale(options: { force?: boolean } = {}): Promise<Record<string, number>> {
    if (this.state !== 'running')
      return { ...this.targetByQueue }

    const now = this.now()

    if (!options.force && this.lastScaledAt !== null && this.balanceCooldownMs > 0) {
      if (now - this.lastScaledAt < this.balanceCooldownMs) {
        return { ...this.targetByQueue }
      }
    }

    let metrics: QueueDepthMetric[]

    try {
      metrics = await this.getQueueMetricsFn(this.queues)
    }
    catch (error) {
      // An unreadable queue is not an empty one: keep the workers there are.
      log.warn(`[queue/supervisor] Could not read queue depth: ${error instanceof Error ? error.message : String(error)}`)

      if (this.workers.size > 0) {
        this.lastScaledAt = now
        return { ...this.targetByQueue }
      }

      metrics = []
    }

    const current = this.currentCountsByQueue()
    const isInitialScale = this.lastScaledAt === null

    const target = computeBalancedProcesses(metrics, {
      queues: this.queues,
      minProcesses: this.minProcesses,
      maxProcesses: this.maxProcesses,
      balance: this.balance,
      // On initial startup, jump directly to desired count; apply balanceMaxShift on subsequent adjustments.
      ...(isInitialScale ? {} : { balanceMaxShift: this.balanceMaxShift, currentProcesses: current }),
      targetWaitTimeSeconds: this.targetWaitTimeSeconds,
      jobsPerProcess: this.jobsPerProcess,
    })

    this.targetByQueue = { ...target }
    this.lastScaledAt = now

    // Scale up or down per queue pool.
    for (const [queue, desiredCount] of Object.entries(target)) {
      const queueWorkers = [...this.workers.values()].filter(w => w.queue === queue && w.state === 'running')
      const diff = desiredCount - queueWorkers.length

      if (diff > 0) {
        for (let i = 0; i < diff; i++) {
          if (this.state !== 'running')
            break

          await this.spawnForQueue(queue)
        }
      }
      else if (diff < 0) {
        // Prefer stopping idle workers first, then oldest workers.
        const toStop = [...queueWorkers]
          .sort((a, b) => (a.activeJobs - b.activeJobs) || (a.startedAt - b.startedAt))
          .slice(0, Math.abs(diff))
        await Promise.all(toStop.map(w => this.stopWorker(w, 'scale-down')))
      }
    }

    // Stop workers belonging to any queue no longer in the target map.
    for (const worker of [...this.workers.values()]) {
      if (!(worker.queue in target)) {
        await this.stopWorker(worker, 'queue-removed')
      }
    }

    this.emit('supervisor:scaled', { detail: { target: { ...target }, current: this.currentCountsByQueue() } })
    return { ...target }
  }

  /**
   * Perform a single control-loop iteration:
   * 1. Detect `signalQueueRestart()` and rolling-restart workers cleanly.
   * 2. Inspect worker stats and recycle any exceeding `maxJobs`, `maxMemoryMb`, or `maxTimeSeconds`.
   * 3. Process crash-recovery restarts whose backoff timer has elapsed.
   * 4. Autoscale if `balanceCooldownMs` has elapsed.
   */
  async tick(): Promise<void> {
    if (this.state !== 'running' || this.ticking)
      return

    this.ticking = true

    try {
      // 1. Graceful rolling restart on `signalQueueRestart()`.
      if (await shouldWorkerRestart(this.restartBaselineMs, this.restartOptions)) {
        const signalTs = await getQueueRestartTimestamp(this.restartOptions)
        this.restartBaselineMs = Math.max(signalTs ?? this.now(), this.now())
        await this.rollingRestart()
        return
      }

      // 2. Check worker limits (maxJobs, maxMemoryMb, maxTimeSeconds) and recycle.
      await this.recycleExceededWorkers()

      // 3. Process due crash restarts with backoff.
      await this.processPendingCrashRestarts()

      // 4. Autoscale (cooldown enforced inside `scale()`).
      await this.scale()
    }
    finally {
      this.ticking = false
    }
  }

  private async rollingRestart(): Promise<void> {
    const snapshot = [...this.workers.values()].filter(w => w.state === 'running')
    this.stats.rollingRestarts++
    this.emit('supervisor:rolling-restart', { detail: { workerCount: snapshot.length } })

    for (const worker of snapshot) {
      if (this.state !== 'running')
        break

      const queue = worker.queue
      worker.state = 'restarting'
      await this.stopWorker(worker, 'restart-signal')
      if (this.state !== 'running')
        break

      const replacement = await this.spawnForQueue(queue)
      this.stats.restarted++
      this.emit('worker:restarted', {
        queue,
        workerId: replacement.id,
        reason: 'restart-signal',
      })
    }
  }

  private async recycleExceededWorkers(): Promise<void> {
    const now = this.now()
    const snapshot = [...this.workers.values()].filter(w => w.state === 'running')

    for (const worker of snapshot) {
      if (this.state !== 'running' || !this.workers.has(worker.id))
        continue

      if (typeof worker.handle.getStats === 'function') {
        try {
          const stats = await worker.handle.getStats()
          if (typeof stats.jobsProcessed === 'number')
            worker.jobsProcessed = stats.jobsProcessed
          if (typeof stats.memoryMb === 'number')
            worker.memoryMb = stats.memoryMb
          if (typeof stats.activeJobs === 'number')
            worker.activeJobs = stats.activeJobs
        }
        catch {
          // Ignore transient stats read failures
        }
      }

      let recycleReason: string | null = null

      if (this.maxJobs > 0 && worker.jobsProcessed >= this.maxJobs) {
        recycleReason = `maxJobs (${worker.jobsProcessed}/${this.maxJobs})`
      }
      else if (this.maxMemoryMb > 0 && worker.memoryMb > this.maxMemoryMb) {
        recycleReason = `maxMemoryMb (${worker.memoryMb}MB/${this.maxMemoryMb}MB)`
      }
      else if (this.maxTimeSeconds > 0 && (now - worker.startedAt) / 1000 >= this.maxTimeSeconds) {
        recycleReason = `maxTimeSeconds (${Math.floor((now - worker.startedAt) / 1000)}s/${this.maxTimeSeconds}s)`
      }

      if (recycleReason) {
        const queue = worker.queue
        worker.state = 'restarting'
        await this.stopWorker(worker, recycleReason)
        this.stats.recycled++
        this.emit('worker:recycled', { queue, workerId: worker.id, reason: recycleReason })

        if (this.state === 'running') {
          const replacement = await this.spawnForQueue(queue)
          this.stats.restarted++
          this.emit('worker:restarted', { queue, workerId: replacement.id, reason: recycleReason })
        }
      }
    }
  }

  private async processPendingCrashRestarts(): Promise<void> {
    if (this.pendingCrashRestarts.length === 0)
      return

    const now = this.now()
    const due: PendingCrashRestart[] = []
    const remaining: PendingCrashRestart[] = []

    for (const item of this.pendingCrashRestarts) {
      if (now >= item.readyAt)
        due.push(item)
      else
        remaining.push(item)
    }

    this.pendingCrashRestarts.length = 0
    this.pendingCrashRestarts.push(...remaining)

    for (const item of due) {
      if (this.state !== 'running')
        break

      const targetForQueue = this.targetByQueue[item.queue] ?? this.minProcesses
      const currentForQueue = this.currentCountsByQueue()[item.queue] ?? 0

      if (currentForQueue < targetForQueue) {
        const replacement = await this.spawnForQueue(item.queue)
        this.stats.restarted++
        this.emit('worker:restarted', {
          queue: item.queue,
          workerId: replacement.id,
          reason: `crash-recovery (attempt ${item.attempt})`,
        })
      }
    }
  }

  /**
   * Gracefully terminate the supervisor and all managed workers.
   */
  async terminate(options: { force?: boolean } = {}): Promise<void> {
    if (this.state === 'terminated')
      return

    this.state = 'terminated'

    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }

    this.pendingCrashRestarts.length = 0

    const active = [...this.workers.values()]
    await Promise.all(active.map(w => this.stopWorker(w, 'terminated', options.force === true)))
    this.workers.clear()
    this.emit('supervisor:terminated')
  }

  /**
   * Return a live snapshot of supervisor state, per-queue allocations, workers,
   * and lifecycle counters for dashboards and CLI monitoring.
   */
  status(): SupervisorStatus {
    const now = this.now()
    const workers: SupervisorWorkerStatus[] = [...this.workers.values()].map(w => ({
      id: w.id,
      ...(w.pid !== undefined ? { pid: w.pid } : {}),
      queue: w.queue,
      startedAt: w.startedAt,
      uptimeSeconds: Math.max(0, Math.floor((now - w.startedAt) / 1000)),
      jobsProcessed: w.jobsProcessed,
      memoryMb: w.memoryMb,
      activeJobs: w.activeJobs,
      state: w.state,
    }))

    return {
      name: this.name,
      state: this.state,
      balance: this.balance,
      queues: [...this.queues],
      minProcesses: this.minProcesses,
      maxProcesses: this.maxProcesses,
      startedAt: this.startedAt,
      lastScaledAt: this.lastScaledAt,
      totalProcesses: workers.length,
      processesByQueue: this.currentCountsByQueue(),
      targetByQueue: { ...this.targetByQueue },
      workers,
      stats: { ...this.stats },
      pendingRestarts: this.pendingCrashRestarts.length,
    }
  }
}

/**
 * Factory helper to create a configured `QueueSupervisor` instance.
 */
export function createQueueSupervisor(options: QueueSupervisorOptions = {}): QueueSupervisor {
  return new QueueSupervisor(options)
}

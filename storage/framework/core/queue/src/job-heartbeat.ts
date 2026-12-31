/**
 * Scheduled-job heartbeat monitor for detecting silent cron death.
 *
 * Critical background jobs (GDPR retention purges, backups, sensor heartbeats,
 * billing syncs) record a heartbeat on each successful run; health endpoints
 * and watchdogs call `checkMissedHeartbeats()` to alert before silent drift
 * turns into a compliance or safety failure.
 */

export interface JobHeartbeatRecord {
  jobName: string
  lastRunAt: string
  status: 'ok' | 'failed'
  durationMs?: number
  detail?: string
}

export interface ExpectedJobSchedule {
  jobName: string
  /** Maximum acceptable age in seconds before flagging the job overdue. */
  maxAgeSeconds: number
}

export interface JobHeartbeatAudit {
  healthy: boolean
  overdueJobs: Array<{ jobName: string, reason: string, lastRunAt: string | null }>
  okJobs: string[]
  checkedAt: string
}

export class MemoryJobHeartbeatMonitor {
  private readonly records = new Map<string, JobHeartbeatRecord>()

  record(jobName: string, options: { status?: 'ok' | 'failed', durationMs?: number, detail?: string, now?: Date } = {}): JobHeartbeatRecord {
    const entry: JobHeartbeatRecord = {
      jobName,
      lastRunAt: (options.now ?? new Date()).toISOString(),
      status: options.status ?? 'ok',
      ...(options.durationMs !== undefined ? { durationMs: options.durationMs } : {}),
      ...(options.detail ? { detail: options.detail } : {}),
    }
    this.records.set(jobName, entry)
    return entry
  }

  get(jobName: string): JobHeartbeatRecord | null {
    return this.records.get(jobName) ?? null
  }

  all(): JobHeartbeatRecord[] {
    return [...this.records.values()]
  }

  checkMissedHeartbeats(expected: readonly ExpectedJobSchedule[], now: Date = new Date()): JobHeartbeatAudit {
    const nowMs = now.getTime()
    const overdueJobs: JobHeartbeatAudit['overdueJobs'] = []
    const okJobs: string[] = []

    for (const spec of expected) {
      const rec = this.records.get(spec.jobName)

      if (!rec) {
        overdueJobs.push({ jobName: spec.jobName, reason: 'Job has never recorded a heartbeat.', lastRunAt: null })
        continue
      }

      if (rec.status === 'failed') {
        overdueJobs.push({ jobName: spec.jobName, reason: `Last run failed${rec.detail ? `: ${rec.detail}` : ''}.`, lastRunAt: rec.lastRunAt })
        continue
      }

      const ageSec = (nowMs - new Date(rec.lastRunAt).getTime()) / 1000

      if (!Number.isFinite(ageSec) || ageSec > spec.maxAgeSeconds) {
        overdueJobs.push({
          jobName: spec.jobName,
          reason: `Heartbeat overdue (${Math.round(ageSec)}s > ${spec.maxAgeSeconds}s max).`,
          lastRunAt: rec.lastRunAt,
        })
        continue
      }

      okJobs.push(spec.jobName)
    }

    return {
      healthy: overdueJobs.length === 0,
      overdueJobs,
      okJobs,
      checkedAt: now.toISOString(),
    }
  }
}

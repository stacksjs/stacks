import { describe, expect, test } from 'bun:test'
import { MemoryJobHeartbeatMonitor } from '../src/job-heartbeat'

describe('MemoryJobHeartbeatMonitor', () => {
  test('detects never-run, failed, and overdue scheduled jobs', () => {
    const monitor = new MemoryJobHeartbeatMonitor()
    const t0 = new Date('2026-12-17T06:00:00.000Z')
    monitor.record('PurgeExpiredSecurityClips', { status: 'ok', durationMs: 42, now: t0 })
    monitor.record('MonitorSecurityHeartbeats', { status: 'failed', detail: 'DB lock', now: t0 })

    const audit = monitor.checkMissedHeartbeats([
      { jobName: 'PurgeExpiredSecurityClips', maxAgeSeconds: 4200 },
      { jobName: 'MonitorSecurityHeartbeats', maxAgeSeconds: 600 },
      { jobName: 'RunSecurityReadinessDrill', maxAgeSeconds: 700_000 },
    ], new Date('2026-12-17T06:30:00.000Z'))

    expect(audit.healthy).toBe(false)
    expect(audit.okJobs).toEqual(['PurgeExpiredSecurityClips'])
    expect(audit.overdueJobs.map(j => j.jobName)).toEqual(['MonitorSecurityHeartbeats', 'RunSecurityReadinessDrill'])
  })
})

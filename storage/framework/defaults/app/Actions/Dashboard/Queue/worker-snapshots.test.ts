import { describe, expect, test } from 'bun:test'
import type { WorkerSnapshot } from '@stacksjs/queue'
import type { RequestInstance } from '@stacksjs/types'
import { batchStore } from './batch-store'
import { quarantineJobName } from './quarantine-name'
import { queuePauseSeconds } from './QueuePauseAction'
import { dashboardWorker } from './QueueWorkersAction'
import { readDashboardWorkerSnapshots } from './worker-snapshots'

/**
 * Worker heartbeats are telemetry beside the jobs. A missing `queue_workers`
 * table must leave the Queue and Jobs pages their counts; any other failure
 * must still fail them.
 */
describe('readDashboardWorkerSnapshots', () => {
  test('reads the heartbeats when the table exists, without asking the catalog', async () => {
    const snapshot = { worker: { id: 'w1' } } as unknown as WorkerSnapshot
    const read = await readDashboardWorkerSnapshots(async () => [snapshot], async () => { throw new Error('the catalog must not be asked') })
    expect(read).toEqual({ snapshots: [snapshot], migrated: true })
  })

  test('a missing queue_workers table answers no workers and migrated: false', async () => {
    const asked: string[] = []
    const read = await readDashboardWorkerSnapshots(
      async () => { throw new Error('relation "queue_workers" does not exist') },
      async (table) => { asked.push(table); return true },
    )
    expect(read).toEqual({ snapshots: [], migrated: false })
    expect(asked).toEqual(['queue_workers'])
  })

  test('any other failure is rethrown', async () => {
    const outage = new Error('connection refused')
    await expect(readDashboardWorkerSnapshots(async () => { throw outage }, async () => false)).rejects.toBe(outage)
  })
})

test('honors the configured batch store even when the queue driver is different', () => {
  expect(batchStore('database', 'redis')).toBe('database')
  expect(batchStore('redis', 'database')).toBe('redis')
  expect(batchStore('', 'redis')).toBe('redis')
  expect(batchStore('', 'sqs')).toBe('database')
})

test('keeps stopped worker uptime fixed at the final heartbeat', () => {
  const start = '2026-07-10T12:00:00Z'
  const snapshot: WorkerSnapshot = {
    worker: {
      id: 'reports', queue: 'reports', status: 'stopped', processedCount: 12, failedCount: 0,
      startedAt: start, lastActivityAt: start,
    },
    activeJobs: 0,
    heartbeatAt: Date.parse('2026-07-10T14:30:00Z'),
    metrics: { completed: 12, failed: 0, throughputPerMinute: 0, averageDuration: 0 },
  }
  const now = Date.parse('2026-07-12T15:00:00Z')
  expect(dashboardWorker(snapshot, now).uptime).toBe('2h')
  expect(dashboardWorker({ ...snapshot, worker: { ...snapshot.worker, status: 'active' } }, now).uptime).toBe('2d 3h')
})

test('uses snake case quarantine names when the route parameter is empty', () => {
  const request = {
    getParam: () => '',
    get: (key: string) => key === 'job_name' ? '  GenerateReport  ' : '',
  } as unknown as RequestInstance
  expect(quarantineJobName(request)).toBe('GenerateReport')
})

test('never reports a successful zero-second pause when given a fractional duration', () => {
  expect(queuePauseSeconds('0.5')).toBe(1)
  expect(queuePauseSeconds('')).toBe(300)
  expect(queuePauseSeconds('300000')).toBe(86400)
})

import type { WorkerSnapshot } from '@stacksjs/queue'
import { Action } from '@stacksjs/actions/runtime'
import { dashboardOperationalError } from '../dashboard-response'
import { readDashboardWorkerSnapshots } from './worker-snapshots'

export function dashboardWorker({ worker, heartbeatAt }: WorkerSnapshot, now: number) {
  const status = worker.status === 'active' || worker.status === 'idle' ? 'running' : 'stopped'
  const startedAt = new Date(worker.startedAt)
  const elapsedMs = Math.max(0, (status === 'stopped' ? heartbeatAt : now) - startedAt.getTime())
  const elapsedHours = Math.floor(elapsedMs / 3_600_000)
  const elapsedDays = Math.floor(elapsedHours / 24)
  const uptime = elapsedDays > 0 ? `${elapsedDays}d ${elapsedHours % 24}h` : `${elapsedHours}h`

  return {
    id: worker.id,
    name: worker.id,
    status,
    queues: [worker.queue],
    jobs_processed: worker.processedCount,
    failed_jobs: worker.failedCount,
    uptime,
    last_heartbeat: new Date(heartbeatAt).toISOString(),
    memory: '-',
  }
}

export default new Action({
  name: 'QueueWorkersAction',
  description: 'Returns queue worker information from the framework worker tracker.',
  method: 'GET',
  async handle() {
    try {
      const { snapshots, migrated } = await readDashboardWorkerSnapshots()
      const now = Date.now()
      const data = snapshots.map(snapshot => dashboardWorker(snapshot, now))

      return {
        data,
        worker_running: data.some(worker => worker.status === 'running'),
        active_jobs: snapshots.reduce((sum, snapshot) => sum + snapshot.activeJobs, 0),
        workers_migrated: migrated,
      }
    }
    catch (error) {
      return dashboardOperationalError(error, 'Queue workers could not be loaded.', 'QueueWorkersAction')
    }
  },
})

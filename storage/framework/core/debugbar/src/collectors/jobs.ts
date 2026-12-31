import type { Collector } from '../collectors'
import type { JobEntry } from '../types'
import { redact, redactString } from '../redact'

interface QueuePayload {
  jobName?: string
  queueName?: string
  jobId?: string
  data?: unknown
  error?: Error
}

export const jobsCollector: Collector = {
  name: 'jobs',
  label: 'Jobs',
  async install({ current }) {
    const { onQueueEvent } = await import('@stacksjs/queue')
    return onQueueEvent('*', (event: string, payload: QueuePayload) => {
      const collection = current()
      if (!collection || !event.startsWith('job:') && !event.startsWith('batch:'))
        return

      collection.push<JobEntry>('jobs', {
        event,
        name: payload?.jobName ?? payload?.jobId ?? 'unknown',
        queue: payload?.queueName ?? 'default',
        at: collection.elapsed(),
        payload: payload?.data === undefined ? undefined : redact(payload.data, { maxDepth: 4, maxKeys: 30 }),
        error: payload?.error ? redactString(String(payload.error.message ?? payload.error)) : undefined,
      }, 200)
    })
  },
  collect(collection) {
    const jobs = collection.list<JobEntry>('jobs')
    return jobs.length > 0 ? jobs : undefined
  },
}

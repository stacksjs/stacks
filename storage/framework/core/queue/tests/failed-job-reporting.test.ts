import type { ErrorReport } from '@stacksjs/types'
import { afterEach, describe, expect, it } from 'bun:test'
import { registerErrorReporter } from '@stacksjs/error-handling/reporters'
import { createEnvelope, serializeEnvelope } from '../src/envelope'
import { clearInlineJobs, registerInlineJob } from '../src/inline-registry'
import { getMemoryQueue, resetMemoryQueues } from '../src/drivers/memory'
import { processNextMemoryJob } from '../src/worker'

/**
 * A job that fails for good reaches the error reporters once; an attempt that
 * will be retried does not (stacksjs/stacks#3656).
 */

const detach: Array<() => void> = []

function captured(): ErrorReport[] {
  const events: ErrorReport[] = []
  detach.push(registerErrorReporter({ name: 'test', report: event => { events.push(event) } }))
  return events
}

afterEach(() => {
  for (const off of detach.splice(0)) off()
  clearInlineJobs()
  resetMemoryQueues()
})

describe('failed job reporting (stacksjs/stacks#3656)', () => {
  it('reports the final failure with the job and the dispatcher trace', async () => {
    const events = captured()
    registerInlineJob('ReportedJob', { handle: async () => { throw new Error('job boom') } })
    const envelope = createEnvelope('ReportedJob', { id: 1 }, { tries: 1 }, 'trace-abc')
    getMemoryQueue('reporting').push(serializeEnvelope(envelope))

    expect(await processNextMemoryJob('reporting')).toBe(true)

    expect(events).toHaveLength(1)
    expect(events[0].error.message).toBe('job boom')
    expect(events[0].context).toMatchObject({
      job: 'ReportedJob',
      queue: 'reporting',
      connection: 'memory',
      attempts: 1,
      maxAttempts: 1,
      trace_id: 'trace-abc',
      label: '[Queue] ReportedJob failed',
    })
  })

  it('does not report an attempt that will be retried', async () => {
    const events = captured()
    let runs = 0
    registerInlineJob('RetriedJob', { handle: async () => { runs++; throw new Error(`attempt ${runs}`) } })
    getMemoryQueue('reporting').push(serializeEnvelope(createEnvelope('RetriedJob', {}, { tries: 2 })), { maxTries: 2 })

    await processNextMemoryJob('reporting')
    expect(runs).toBe(1)
    expect(events).toHaveLength(0)
  })

  it('reports a 4xx a job throws, since a job has no client', async () => {
    const events = captured()
    registerInlineJob('UpstreamJob', {
      handle: async () => { throw Object.assign(new Error('upstream 404'), { status: 404 }) },
    })
    getMemoryQueue('reporting').push(serializeEnvelope(createEnvelope('UpstreamJob', {}, { tries: 1 })))

    await processNextMemoryJob('reporting')
    expect(events).toHaveLength(1)
    expect(events[0].context).toMatchObject({ job: 'UpstreamJob', status: 404 })
  })
})

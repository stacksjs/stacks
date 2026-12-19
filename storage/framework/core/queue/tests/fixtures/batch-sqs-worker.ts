import assert from 'node:assert/strict'
import { db } from '@stacksjs/database/runtime'
import { queue } from '@stacksjs/config'
import type { SqsQueueConfig } from '../../src'
import { Batch, Job, registerInlineJob, startProcessor, stopProcessor } from '../../src'

assert.equal(process.env.DB_CONNECTION, 'sqlite')
assert.notEqual(queue.batching?.driver, 'redis')
assert(!(queue.connections?.sqs as Partial<SqsQueueConfig> | undefined)?.endpoint)
await db.unsafe('CREATE TABLE failed_jobs (id INTEGER PRIMARY KEY, uuid TEXT, connection TEXT, queue TEXT, payload TEXT, exception TEXT, attempts INTEGER, max_attempts INTEGER, duration_ms INTEGER, failed_at TEXT)').execute()
await db.unsafe('CREATE TABLE job_batches (id TEXT PRIMARY KEY, name TEXT, total_jobs INTEGER, pending_jobs INTEGER, failed_jobs INTEGER, failed_job_ids TEXT, options TEXT, cancelled_at TEXT, created_at TEXT, finished_at TEXT, then_handler TEXT, catch_handler TEXT, finally_handler TEXT)').execute()

// Deliver one message at a time. A visibility change makes it available again
// on the next poll, with an increased receive count and a new receipt handle.
const messages: Array<{ MessageId: string, Body: string, attempts: number }> = []
const deleted: string[] = []
const released: string[] = []
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request) {
    const body = await request.json() as { MessageBody: string, ReceiptHandle: string }
    const current = messages[0]
    switch (request.headers.get('x-amz-target')) {
      case 'AmazonSQS.SendMessage': {
        const MessageId = String(messages.length + 1)
        messages.push({ MessageId, Body: body.MessageBody, attempts: 0 })
        return Response.json({ MessageId })
      }
      case 'AmazonSQS.ReceiveMessage': {
        if (!current) {
          await stopProcessor()
          return Response.json({})
        }
        current.attempts++
        return Response.json({ Messages: [{
          MessageId: current.MessageId,
          Body: current.Body,
          ReceiptHandle: `${current.MessageId}:${current.attempts}`,
          Attributes: { ApproximateReceiveCount: String(current.attempts) },
        }] })
      }
      case 'AmazonSQS.ChangeMessageVisibility':
        released.push(body.ReceiptHandle)
        return Response.json({})
      case 'AmazonSQS.DeleteMessage':
        deleted.push(body.ReceiptHandle)
        messages.shift()
        return Response.json({})
      default:
        return new Response('unexpected request', { status: 400 })
    }
  },
})
process.env.SQS_ENDPOINT = server.url.href
try {
  const calls: string[] = []
  let retryAttempts = 0
  const member = new Job<{ outcome: string }>({
    name: 'SqsBatchMember',
    encrypted: true,
    tries: 2,
    handle({ outcome }) {
      calls.push(outcome)
      if (outcome === 'failure' || (outcome === 'retry' && ++retryAttempts === 1))
        throw new Error('member error')
    },
  })
  registerInlineJob('SqsBatchMember', { name: 'SqsBatchMember', handle: member.handle })
  const entry = (outcome: string) => ({ job: member, payload: { outcome } })
  const cancelled = await Batch.create([entry('cancelled')]).dispatch()
  await cancelled.cancel()
  let progress = 0
  const completed = await Batch.create([entry('retry'), entry('success')]).progress(() => { progress++ }).dispatch()
  const failed = await Batch.create([entry('failure')]).dispatch()
  await startProcessor('default', { pollIntervalMs: 1 })

  assert.deepEqual(calls, ['retry', 'retry', 'success', 'failure', 'failure'])
  assert.deepEqual(released, ['2:1', '4:1'])
  assert.deepEqual(deleted, ['1:1', '2:2', '3:1', '4:2'])
  assert.equal(await cancelled.pendingJobs(), 1)
  assert.equal(await completed.pendingJobs(), 0)
  assert.equal(await completed.failedJobs(), 0)
  assert.equal(await completed.finished(), true)
  assert.equal(progress, 2)
  assert.equal(await failed.pendingJobs(), 0)
  assert.deepEqual(await failed.failedJobIds(), ['4'])
  assert.equal(await failed.cancelled(), true)
  console.log('SQS batch worker OK')
}
finally {
  server.stop(true)
}

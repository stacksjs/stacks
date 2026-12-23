import assert from 'node:assert/strict'
import { db } from '@stacksjs/database/runtime'
import { startProcessor, stopProcessor } from '../../src'
import { messageHolds } from '../../src/message-holds'

assert.equal(process.env.DB_CONNECTION, 'sqlite')
await db.unsafe('CREATE TABLE failed_jobs (id INTEGER PRIMARY KEY, uuid TEXT, connection TEXT, queue TEXT, payload TEXT, exception TEXT, attempts INTEGER, max_attempts INTEGER, duration_ms INTEGER, failed_at TEXT)').execute()

// `received` starts where a queue would be after that many receives: a worker
// that died mid-run leaves nothing else behind.
const messages: Array<{ id: string, job: string, received: number }> = []
const deleted: string[] = []
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request) {
    const body = await request.json() as { ReceiptHandle: string }
    const current = messages[0]
    switch (request.headers.get('x-amz-target')) {
      case 'AmazonSQS.ReceiveMessage': {
        if (!current) {
          await stopProcessor()
          return Response.json({})
        }
        current.received++
        return Response.json({ Messages: [{
          MessageId: current.id,
          Body: JSON.stringify({ envelopeVersion: 1, jobName: current.job, payload: {}, options: { queue: 'default', tries: 1 } }),
          ReceiptHandle: `${current.id}:${current.received}`,
          Attributes: { ApproximateReceiveCount: String(current.received) },
        }] })
      }
      case 'AmazonSQS.ChangeMessageVisibility':
        return Response.json({})
      case 'AmazonSQS.DeleteMessage':
        deleted.push(body.ReceiptHandle.split(':')[0]!)
        messages.shift()
        return Response.json({})
      default:
        return new Response('unexpected request', { status: 400 })
    }
  },
})
process.env.SQS_ENDPOINT = server.url.href

const runs: string[] = []
Object.assign(globalThis, { recordRun: (name: string) => runs.push(name) })

try {
  // One try and three crash recoveries are used up: it is recorded, not run.
  messages.push({ id: 'crasher', job: 'Crasher', received: 4 })
  // The last recovery is still allowed.
  messages.push({ id: 'recovering', job: 'Recovering', received: 3 })
  // Held back nine times without running, which is not nine crashes.
  messages.push({ id: 'held', job: 'HeldBack', received: 0 })
  await startProcessor('default', { pollIntervalMs: 5 })

  assert.deepEqual(runs, ['Recovering', 'HeldBack'])
  assert.deepEqual(deleted, ['crasher', 'recovering', 'held'])
  const failed = await db.selectFrom('failed_jobs' as 'jobs').selectAll().execute() as any[]
  assert.equal(failed.length, 1)
  assert.equal(failed[0].connection, 'sqs')
  assert.match(failed[0].payload, /Crasher/)
  assert.equal(await messageHolds('held'), 0, 'the count goes with the message')
  console.log('sqs crash loop OK')
}
finally {
  await stopProcessor({ graceMs: 0 })
  server.stop(true)
}
process.exit(0)

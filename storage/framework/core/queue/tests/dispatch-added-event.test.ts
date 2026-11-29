import { afterEach, beforeEach, expect, test } from 'bun:test'
import { Job } from '../src/action'
import { getQueueEvents, hasQueueEventListeners, onQueueEvent } from '../src/events'
import type { QueueEventPayload } from '../src/events'
import { restore } from '../src/testing'

let previousDriver: string | undefined
beforeEach(() => {
  previousDriver = process.env.QUEUE_DRIVER
  process.env.QUEUE_DRIVER = 'sync'
  restore()
})
afterEach(() => {
  getQueueEvents().removeAllListeners()
  if (previousDriver === undefined) delete process.env.QUEUE_DRIVER
  else process.env.QUEUE_DRIVER = previousDriver
})

test('a single dispatch emits job:added to a listener', async () => {
  const added: QueueEventPayload[] = []
  onQueueEvent('job:added', (payload: QueueEventPayload) => { added.push(payload) })
  const job = new Job({ name: 'ObservedDispatch', queue: 'emails', handle: () => {} })
  await job.dispatch({ to: 'someone' })
  expect(added).toHaveLength(1)
  expect(added[0]).toMatchObject({ jobName: 'ObservedDispatch', queueName: 'emails', data: { to: 'someone' } })
})

test('a wildcard listener hears it too, and a failed dispatch emits nothing', async () => {
  const seen: string[] = []
  onQueueEvent('*', (event: string) => { seen.push(event) })
  const failing = new Job({ name: 'FailingDispatch', handle: () => { throw new Error('refused') } })
  await expect(failing.dispatch()).rejects.toThrow('refused')
  expect(seen).not.toContain('job:added')
  await new Job({ name: 'WorkingDispatch', handle: () => {} }).dispatch()
  expect(seen).toContain('job:added')
})

test('nothing is emitted while nobody listens', async () => {
  expect(hasQueueEventListeners('job:added')).toBe(false)
  const events = getQueueEvents()
  const original = events.emit.bind(events)
  let emitted = 0
  events.emit = async (...args: Parameters<typeof original>) => { emitted++; return original(...args) }
  try {
    await new Job({ name: 'UnobservedDispatch', handle: () => {} }).dispatch()
    expect(emitted).toBe(0)
  }
  finally {
    events.emit = original
  }
})

import { expect, spyOn, test } from 'bun:test'
import { listen, off } from '@stacksjs/events'
import relay from '../../../defaults/app/Jobs/Database/RelayOutboxJob'

const topic = 'fixture:relay' as never
function outbox() {
  return {
    query: () => ({
      all: () => [{ id: '1', topic, payload: '{}', attempts: 0, max_attempts: 2 }],
    }),
    run: () => ({ changes: 1 }),
  }
}

test('a rejected asynchronous listener leaves the outbox message eligible for retry', async () => {
  const reject = async () => {
    await Promise.resolve()
    throw new Error('listener unavailable')
  }
  listen(topic, reject)
  try {
    const result = await relay.handle!({ db: outbox() })
    expect(result).toMatchObject({ published: 0, retried: 1, errors: [{ id: '1', error: 'listener unavailable' }] })
  }
  finally {
    off(topic, reject)
  }
})

test('a worker without a listener cannot acknowledge an undelivered outbox message', async () => {
  expect(await relay.handle!({ db: outbox() })).toMatchObject({ published: 0, retried: 1 })
})

test('a successful listener still publishes the message', async () => {
  const accept = async () => {}
  listen(topic, accept)
  try {
    expect(await relay.handle!({ db: outbox() })).toMatchObject({ published: 1, retried: 0 })
  }
  finally {
    off(topic, accept)
  }
})

test('custom outbox leases and retry jitter reach the relay', async () => {
  const { Outbox } = await import('@stacksjs/database/runtime')
  const run = spyOn(Outbox, 'relay').mockResolvedValue({ claimed: 0, failed: 0, retried: 0, published: 0, errors: [] })
  try {
    await relay.handle!({ db: outbox(), jitter: 0, leaseTimeoutMs: 15000 })
    expect(run.mock.calls[0]?.[0]).toMatchObject({ jitter: 0, leaseTimeoutMs: 15000 })
  }
  finally {
    run.mockRestore()
  }
})

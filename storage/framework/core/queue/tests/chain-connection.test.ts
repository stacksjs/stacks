import { afterEach, describe, expect, it } from 'bun:test'
import { Bus, fake, job, restore } from '../src'

describe('PendingJob.toChainStep & Bus.chain connection propagation', () => {
  afterEach(() => {
    restore()
  })

  it('preserves connection in PendingJob.toChainStep()', () => {
    const step = job('SendEmailJob' as never, { id: 1 } as never)
      .onQueue('emails')
      .onConnection('redis')
      .delay(15)
      .tries(5)
      .timeout(90)
      .encrypted()
      .toChainStep()

    expect(step.jobName).toBe('SendEmailJob')
    expect(step.payload).toEqual({ id: 1 })
    expect(step.options).toEqual({
      queue: 'emails',
      delay: 15,
      tries: 5,
      timeout: 90,
      backoff: undefined,
      encrypted: true,
      connection: 'redis',
    })
  })

  it('retains per-step connection when recorded in FakeQueue via Bus.chain()', async () => {
    const fakeQueue = fake()
    await Bus.chain([
      job('FirstJob' as never, { a: 1 } as never).onQueue('high').onConnection('redis'),
      job('SecondJob' as never, { b: 2 } as never).onConnection('database'),
    ])
      .onQueue('default')
      .onConnection('memory')
      .dispatch()

    const chains = fakeQueue.chained()
    expect(chains).toHaveLength(1)
    expect(chains[0]?.connection).toBe('memory')
    expect(chains[0]?.jobs[0]?.options?.connection).toBe('redis')
    expect(chains[0]?.jobs[1]?.options?.connection).toBe('database')
  })
})

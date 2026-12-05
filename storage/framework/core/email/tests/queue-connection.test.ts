import type { SendEmailPayload } from '../src'
import { afterEach, describe, expect, it } from 'bun:test'
import { fake, restore } from '@stacksjs/queue'
import { Mail, Mailable } from '../src'

class InvoiceMailable extends Mailable {
  override shouldQueue = true

  build() {
    return this
      .to('customer@example.com')
      .subject('Invoice #1042')
      .html('<p>Your invoice is ready.</p>')
  }
}

describe('Email queue connection propagation', () => {
  afterEach(() => {
    restore()
  })

  it('forwards connection in SendEmailPayload and PendingJob options via mail.queue()', async () => {
    const fakeQueue = fake()
    const mailer = new Mail({ defaultDriver: 'log' })

    await mailer.queue(
      { to: 'a@example.com', subject: 'Hi', html: '<p>Hello</p>' },
      { queue: 'transactional', connection: 'redis' },
    )

    const dispatched = fakeQueue.dispatched('SendEmailJob')
    expect(dispatched).toHaveLength(1)
    const payload = dispatched[0]?.data as SendEmailPayload
    expect(payload.connection).toBe('redis')
    expect(payload.driver).toBe('log')
    expect(dispatched[0]?.options?.queue).toBe('transactional')
    expect(dispatched[0]?.options?.connection).toBe('redis')
  })

  it('forwards connection via mail.later() and mail.queueOn()', async () => {
    const fakeQueue = fake()
    const mailer = new Mail({ defaultDriver: 'log' })

    await mailer.later(
      45,
      { to: 'b@example.com', subject: 'Delayed', html: '<p>Later</p>' },
      { queue: 'digest', connection: 'sqs' },
    )
    await mailer.queueOn(
      'alerts',
      { to: 'c@example.com', subject: 'Alert', html: '<p>Now</p>' },
      { connection: 'database' },
    )

    const dispatched = fakeQueue.dispatched('SendEmailJob')
    expect(dispatched).toHaveLength(2)
    expect((dispatched[0]?.data as SendEmailPayload).connection).toBe('sqs')
    expect(dispatched[0]?.options?.connection).toBe('sqs')
    expect(dispatched[0]?.options?.delay).toBe(45)
    expect((dispatched[1]?.data as SendEmailPayload).connection).toBe('database')
    expect(dispatched[1]?.options?.connection).toBe('database')
    expect(dispatched[1]?.options?.queue).toBe('alerts')
  })

  it('honors Mailable.onConnection() and send/queue option overrides', async () => {
    const fakeQueue = fake()

    await new InvoiceMailable().onConnection('redis').onQueue('billing').send()
    await new InvoiceMailable().onConnection('redis').queue('billing', { connection: 'sqs' })

    const dispatched = fakeQueue.dispatched('SendEmailJob')
    expect(dispatched).toHaveLength(2)
    expect((dispatched[0]?.data as SendEmailPayload).connection).toBe('redis')
    expect(dispatched[0]?.options?.connection).toBe('redis')
    expect((dispatched[1]?.data as SendEmailPayload).connection).toBe('sqs')
    expect(dispatched[1]?.options?.connection).toBe('sqs')
  })
})

import { describe, expect, it } from 'bun:test'
import { retryDelivery } from './NotificationDeliveryRetryAction'
import { parseDeliveryMetadata } from './notification-delivery'

describe('dashboard notification delivery metadata', () => {
  it('parses persisted metadata objects', () => {
    expect(parseDeliveryMetadata('{"provider":"log"}')).toEqual({ provider: 'log' })
    expect(parseDeliveryMetadata({ provider: 'ses' })).toEqual({ provider: 'ses' })
    expect(parseDeliveryMetadata(null)).toEqual({})
  })

  it('reports corrupt or non-object metadata', () => {
    expect(() => parseDeliveryMetadata('{', 'delivery 4 metadata'))
      .toThrow('Could not parse delivery 4 metadata')
    expect(() => parseDeliveryMetadata('[]', 'delivery 4 metadata'))
      .toThrow('delivery 4 metadata must be a JSON object')
  })
})

function delivery(overrides: Record<string, unknown>) {
  const values: Record<string, unknown> = { status: 'failed', recipient: 'a@example.test', channel: 'email', body: 'Hello', ...overrides }
  return { get: (key: string) => values[key] }
}

it('never dispatches an empty message when body tracking is disabled', async () => {
  let attempts = 0
  const result = await retryDelivery(7, delivery({ body: '' }), true, async () => {
    attempts++
    return []
  })
  expect(result.status).toBe(422)
  expect(attempts).toBe(0)
})

it('requires a known failed state before resending without explicit force', async () => {
  for (const status of [null, 'sent ', 'unknown', ' PENDING']) {
    const result = await retryDelivery(7, delivery({ status }), false, async () => [{ channel: 'email', success: true }])
    expect(result.status).toBe(409)
  }
  const forced = await retryDelivery(7, delivery({ status: 'sent' }), true, async () => [{ channel: 'email', success: true }])
  expect(forced.status).toBe(200)
})

it('refuses incomplete stored metadata instead of silently dropping it on retry', async () => {
  const result = await retryDelivery(7, delivery({ metadata: '{' }), false, async () => [{ channel: 'email', success: true }])
  expect(result.status).toBe(422)
  const valid = await retryDelivery(7, delivery({ metadata: '{"category":"alerts"}' }), false, async (recipient, payload) => {
    expect(recipient.email).toBe('a@example.test')
    expect(payload.data).toEqual({ category: 'alerts' })
    expect(payload.body).toBe('Hello')
    return [{ channel: 'email', success: true }]
  })
  expect(valid.status).toBe(200)
})

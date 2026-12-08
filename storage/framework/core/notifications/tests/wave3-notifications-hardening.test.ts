import { afterEach, describe, expect, it } from 'bun:test'
import { BroadcastNotificationDriver, notifyLater, renderNotificationTemplate, setNotificationQueueDispatcher } from '../src'
import { memoryWebhookStore } from '../src/webhooks'

describe('Wave 3 notifications hardening', () => {
  afterEach(() => {
    setNotificationQueueDispatcher(null)
  })

  it('reclaims stale delivering webhook rows and prunes abandoned delivering rows (#99)', async () => {
    const store = memoryWebhookStore()
    await store.insertDelivery({
      id: 'del-stale',
      endpointId: 'ep-1',
      event: 'order.paid',
      messageId: 'msg-1',
      payload: '{}',
      payloadHash: 'hash',
      attempt: 1,
      status: 'delivering',
      statusCode: null,
      durationMs: null,
      responseExcerpt: null,
      scheduledAt: 1000,
      completedAt: null,
      createdAt: 1000,
    })

    // Fresh lease cannot be reclaimed
    expect(await store.claimPendingDelivery!('del-stale', { nowMs: 2000, staleBeforeMs: 500 })).toBe(false)
    // Expired lease CAN be reclaimed
    expect(await store.claimPendingDelivery!('del-stale', { nowMs: 100_000, staleBeforeMs: 40_000 })).toBe(true)
    expect((await store.getDelivery('del-stale'))?.scheduledAt).toBe(100_000)

    // Pruning also deletes abandoned delivering rows older than cutoff
    expect(await store.pruneDeliveries(200_000)).toBe(1)
    expect(await store.getDelivery('del-stale')).toBeNull()
  })

  it('encodes path variables and rejects open redirects in renderNotificationTemplate (#100)', () => {
    const rendered = renderNotificationTemplate(
      {
        copy: { en: { subject: 'Order', body: 'Check order' } },
        action: { label: { en: 'View' }, path: '/orders/{{ id }}' },
      },
      { id: '../../admin?x=1' },
      { baseUrl: 'https://app.example.com' },
    )
    expect(rendered.action?.url).toBe('https://app.example.com/orders/..%2F..%2Fadmin%3Fx%3D1')

    expect(() => renderNotificationTemplate(
      {
        copy: { en: { subject: 'Bad', body: 'Bad' } },
        action: { label: { en: 'Go' }, path: '//evil.example/phish' },
      },
      {},
      { baseUrl: 'https://app.example.com' },
    )).toThrow(/protocol-relative/)

    expect(() => renderNotificationTemplate(
      {
        copy: { en: { subject: 'Bad', body: 'Bad' } },
        action: { label: { en: 'Go' }, path: 'javascript:alert(1)' },
      },
      {},
      { baseUrl: 'https://app.example.com' },
    )).toThrow(/http/)
  })

  it('refuses to leak broadcasts to public default channel when userId and channel are omitted (#101)', async () => {
    const res = await BroadcastNotificationDriver.send({ data: { secret: 'token-123' } })
    expect(res.delivered).toBe(false)
    expect(res.channel).toBe('')
  })

  it('does not send notifyLater() immediately when delayed queue dispatch fails (#102)', async () => {
    setNotificationQueueDispatcher(async () => {
      throw new Error('Redis broker down')
    })

    const results = await notifyLater(
      300,
      { email: 'alice@example.com' },
      { subject: 'Reminder', body: 'Due in 5 minutes' },
      ['email'],
    )
    expect(results).toHaveLength(1)
    expect(results[0]!.success).toBe(false)
    expect(results[0]!.error?.message).toContain('Redis broker down')
  })
})

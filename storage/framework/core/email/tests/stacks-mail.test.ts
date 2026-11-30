import { describe, expect, test } from 'bun:test'
import { StacksMailDriver } from '../src/drivers/stacks-mail'

describe('StacksMailDriver', () => {
  test('posts transactional messages to the Stacks Mail Server HTTP API with bearer auth and idempotency', async () => {
    let capturedUrl = ''
    let capturedHeaders: Record<string, string> = {}
    let capturedBody: Record<string, unknown> = {}

    const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(url)
      capturedHeaders = Object.fromEntries(new Headers(init?.headers).entries())
      capturedBody = JSON.parse(String(init?.body ?? '{}'))
      return new Response(JSON.stringify({ id: 'msg_12345', accepted: true }), {
        status: 202,
        headers: { 'content-type': 'application/json' },
      })
    }) as unknown as typeof fetch

    const driver = new StacksMailDriver({
      apiUrl: 'https://mail.stacksjs.com/',
      apiKey: 'sm_test_key',
      tenant: 'tipami',
      fetch: fetcher,
      fallbackToSmtp: false,
    })

    const result = await driver.send({
      from: { name: 'Tipami', address: 'orders@tipami.org' },
      to: 'buyer@example.com',
      subject: 'Your order is on the way',
      html: '<p>Arriving in 10 minutes.</p>',
      text: 'Arriving in 10 minutes.',
      idempotencyKey: 'order-42-out-for-delivery',
    })

    expect(result.success).toBe(true)
    expect(result.messageId).toBe('msg_12345')
    expect(capturedUrl).toBe('https://mail.stacksjs.com/api/v1/send')
    expect(capturedHeaders.authorization).toBe('Bearer sm_test_key')
    expect(capturedHeaders['idempotency-key']).toBe('order-42-out-for-delivery')
    expect(capturedBody.tenant).toBe('tipami')
    expect(capturedBody.to).toEqual(['buyer@example.com'])
  })

  test('returns a clean failure result when the server rejects a message', async () => {
    const fetcher = (async () => new Response(JSON.stringify({ error: 'Invalid API key' }), {
      status: 401,
      headers: { 'content-type': 'application/json' },
    })) as unknown as typeof fetch

    const driver = new StacksMailDriver({
      apiUrl: 'https://mail.stacksjs.com',
      apiKey: 'bad',
      fetch: fetcher,
      fallbackToSmtp: false,
    })

    const result = await driver.send({
      from: { address: 'orders@tipami.org' },
      to: 'buyer@example.com',
      subject: 'Test',
      text: 'Hello',
    })

    expect(result.success).toBe(false)
    expect(result.message).toContain('Invalid API key')
  })
})

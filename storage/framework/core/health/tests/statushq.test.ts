import { describe, expect, test } from 'bun:test'
import { pingStatusHqHeartbeat, STATUSHQ_DEFAULT_URL, statusHqHeartbeatUrl } from '../src/drivers/statushq'

describe('StatusHQ health driver', () => {
  test('builds heartbeat URLs for ok, start, and fail pings', () => {
    expect(statusHqHeartbeatUrl('tok_123', 'ok', 'https://statushq.org/')).toBe('https://statushq.org/ping/tok_123')
    expect(statusHqHeartbeatUrl('tok_123', 'start', 'https://statushq.org')).toBe('https://statushq.org/ping/tok_123/start')
    expect(statusHqHeartbeatUrl('tok_123', 'fail', 'https://statushq.org')).toBe('https://statushq.org/ping/tok_123/fail')
    expect(statusHqHeartbeatUrl('a b', 'ok', STATUSHQ_DEFAULT_URL)).toBe('https://statushq.org/ping/a%20b')
  })

  test('pings StatusHQ with GET by default and POST when a message is provided', async () => {
    const calls: Array<{ url: string, init?: RequestInit }> = []
    const fakeFetch = async (url: string, init?: RequestInit): Promise<Response> => {
      calls.push({ url, init })
      return new Response('ok', { status: 200 })
    }

    const okResult = await pingStatusHqHeartbeat('hb_1', { baseUrl: 'https://statushq.test', fetch: fakeFetch })
    expect(okResult).toEqual({ ok: true, url: 'https://statushq.test/ping/hb_1', status: 200 })
    expect(calls[0]!.init?.method).toBe('GET')

    const failResult = await pingStatusHqHeartbeat('hb_1', {
      kind: 'fail',
      baseUrl: 'https://statushq.test',
      message: 'database unreachable',
      fetch: fakeFetch,
    })
    expect(failResult).toEqual({ ok: true, url: 'https://statushq.test/ping/hb_1/fail', status: 200 })
    expect(calls[1]!.init?.method).toBe('POST')
    expect(calls[1]!.init?.body).toBe('database unreachable')
  })

  test('never throws on blank token, non-2xx, or network error', async () => {
    expect(await pingStatusHqHeartbeat('')).toMatchObject({ ok: false })
    expect(await pingStatusHqHeartbeat('hb_1', {
      baseUrl: 'https://statushq.test',
      fetch: async () => new Response('down', { status: 503 }),
    })).toMatchObject({ ok: false, status: 503 })
    expect(await pingStatusHqHeartbeat('hb_1', {
      baseUrl: 'https://statushq.test',
      fetch: async () => { throw new Error('network down') },
    })).toMatchObject({ ok: false, error: 'network down' })
  })
})

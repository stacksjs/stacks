import { describe, expect, it } from 'bun:test'
import { log, registerTransport } from '../src/index'
import { createSlackTransport, createWebhookTransport } from '../src/transports'

describe('Logging hardening: log.error / log.time scrubbing and transport timeouts', () => {
  it('scrubs sensitive fields in log.error objects and log.time metadata before emitting', async () => {
    const captured: string[] = []
    const unregister = registerTransport({
      name: 'audit-capture',
      log(rec: { message: string }) {
        captured.push(rec.message)
      },
    })
    try {
      await log.error('auth failed', { password: 'super-secret-password', user: 'alice' })
      const done = log.time('db-op')
      await done({ apiKey: 'sk_live_secret_1234', rows: 5 })
      await log.flush()
    }
    finally {
      unregister()
    }

    const joined = captured.join('\n')
    expect(joined).not.toContain('super-secret-password')
    expect(joined).not.toContain('sk_live_secret_1234')
    expect(joined).toContain('alice')
  })

  it('passes AbortSignal timeout and drains/cancels response bodies in alert transports', async () => {
    let sawSignal = false
    let bodyCancelled = false
    const fakeFetch = async (_url: string, init?: RequestInit) => {
      sawSignal = init?.signal instanceof AbortSignal
      return {
        ok: true,
        body: {
          cancel: async () => { bodyCancelled = true },
        },
      } as unknown as Response
    }

    const slack = createSlackTransport({ webhookUrl: 'https://hooks.slack.test/services/1', fetch: fakeFetch, timeoutMs: 250 })
    slack.log({ level: 'error', message: 'boom', timestamp: new Date().toISOString(), args: [] })
    await slack.flush!()
    expect(sawSignal).toBe(true)
    expect(bodyCancelled).toBe(true)

    sawSignal = false
    bodyCancelled = false
    const wh = createWebhookTransport({ url: 'https://hooks.example.test/log', fetch: fakeFetch, timeoutMs: 250 })
    wh.log({ level: 'error', message: 'boom2', timestamp: new Date().toISOString(), args: [] })
    await wh.flush!()
    expect(sawSignal).toBe(true)
    expect(bodyCancelled).toBe(true)
  })
})

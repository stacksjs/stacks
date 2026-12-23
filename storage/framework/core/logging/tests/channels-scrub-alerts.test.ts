import type { LogRecord, LogTransport } from '@stacksjs/types'
import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import {
  clearChannels,
  clearProcessors,
  clearSharedContext,
  createDiscordTransport,
  createSlackTransport,
  createWebhookTransport,
  isSensitiveKey,
  log,
  registerTransport,
  resetScrubKeys,
  scrubValue,
  setScrubbing,
  withLogContext,
} from '../src'

let detachers: Array<() => void> = []

function attachSink(name = 'test-sink'): LogRecord[] {
  const records: LogRecord[] = []
  detachers.push(registerTransport({
    name,
    log: (record) => {
      records.push(record)
    },
  }))
  return records
}

afterEach(() => {
  for (const detach of detachers) detach()
  detachers = []
  clearChannels()
  clearProcessors()
  clearSharedContext()
  resetScrubKeys()
  setScrubbing(true)
})

it('drains later transports even when a flush throws synchronously', async () => {
  const drained: string[] = []
  const broken: LogTransport = {
    name: 'broken',
    log: () => {},
    flush: () => { throw new Error('offline') },
  }
  function healthy(name: string): LogTransport {
    return { name, log: () => {}, flush: async () => { drained.push(name) } }
  }
  detachers.push(registerTransport(broken), registerTransport(healthy('main')))
  log.registerChannel('orders', { transports: [broken, healthy('channel')] })

  await log.flush()
  await log.channel('orders').flush()
  expect(drained).toEqual(['main', 'channel', 'channel'])
})

describe('sensitive-key scrubbing', () => {
  it('deeply scrubs all default sensitive keys including nested objects, arrays, and camelCase', () => {
    const input = {
      username: 'ada',
      password: 'p1',
      password_confirmation: 'p1',
      current_password: 'old',
      secret: 's1',
      token: 't1',
      access_token: 'at1',
      refresh_token: 'rt1',
      api_key: 'ak1',
      apikey: 'ak2',
      authorization: 'Bearer xyz',
      cookie: 'sid=123',
      'set-cookie': 'sid=456',
      private_key: '-----BEGIN KEY-----',
      credit_card: '4111-1111',
      cvv: '999',
      ssn: '123-45-6789',
      nested: {
        clientSecret: 'cs_123',
        items: [{ authToken: 'tok_abc', label: 'visible' }],
      },
    }

    const scrubbed = scrubValue(input)
    expect(scrubbed.username).toBe('ada')
    expect(scrubbed.password).toBe('[REDACTED]')
    expect(scrubbed.password_confirmation).toBe('[REDACTED]')
    expect(scrubbed.current_password).toBe('[REDACTED]')
    expect(scrubbed.secret).toBe('[REDACTED]')
    expect(scrubbed.token).toBe('[REDACTED]')
    expect(scrubbed.access_token).toBe('[REDACTED]')
    expect(scrubbed.refresh_token).toBe('[REDACTED]')
    expect(scrubbed.api_key).toBe('[REDACTED]')
    expect(scrubbed.apikey).toBe('[REDACTED]')
    expect(scrubbed.authorization).toBe('[REDACTED]')
    expect(scrubbed.cookie).toBe('[REDACTED]')
    expect(scrubbed['set-cookie']).toBe('[REDACTED]')
    expect(scrubbed.private_key).toBe('[REDACTED]')
    expect(scrubbed.credit_card).toBe('[REDACTED]')
    expect(scrubbed.cvv).toBe('[REDACTED]')
    expect(scrubbed.ssn).toBe('[REDACTED]')
    expect(scrubbed.nested.clientSecret).toBe('[REDACTED]')
    expect(scrubbed.nested.items[0]!.authToken).toBe('[REDACTED]')
    expect(scrubbed.nested.items[0]!.label).toBe('visible')

    // Original input is never mutated
    expect(input.password).toBe('p1')
  })

  it('handles circular references and Error objects safely', () => {
    const circular: Record<string, unknown> = { ok: true, secret: 'top-secret' }
    circular.self = circular

    const scrubbed = scrubValue(circular)
    expect(scrubbed.ok).toBe(true)
    expect(scrubbed.secret).toBe('[REDACTED]')
    expect(scrubbed.self).toBe('[Circular]')

    const plainErr = new Error('boom')
    expect(scrubValue(plainErr)).toBe(plainErr)

    const dirtyErr = Object.assign(new Error('auth fail'), { api_key: 'sk_live_123', code: 'E_AUTH' })
    const scrubbedErr = scrubValue(dirtyErr) as Error & { api_key?: string, code?: string }
    expect(scrubbedErr).toBeInstanceOf(Error)
    expect(scrubbedErr.message).toBe('auth fail')
    expect(scrubbedErr.api_key).toBe('[REDACTED]')
    expect(scrubbedErr.code).toBe('E_AUTH')
    expect(dirtyErr.api_key).toBe('sk_live_123')
  })

  it('supports custom scrub keys via log.addScrubKeys and toggling via log.setScrubbing', async () => {
    log.addScrubKeys('tax_id', /^x_internal_/i)
    expect(isSensitiveKey('tax_id')).toBe(true)
    expect(isSensitiveKey('x_internal_hash')).toBe(true)

    const records = attachSink('scrub-sink')
    await log.withContext({ tax_id: '99-999', x_internal_hash: 'abc', public_id: 'pub_1' }).info('audit')
    const audit = records.find(record => record.message === 'audit')
    expect(audit).toBeDefined()
    expect(audit?.context?.tax_id).toBe('[REDACTED]')
    expect(audit?.context?.x_internal_hash).toBe('[REDACTED]')
    expect(audit?.context?.public_id).toBe('pub_1')

    log.setScrubbing(false)
    await log.withContext({ password: 'raw-password' }).info('unscrubbed')
    const unscrubbed = records.find(record => record.message === 'unscrubbed')
    expect(unscrubbed).toBeDefined()
    expect(unscrubbed?.context?.password).toBe('raw-password')
  })
})

describe('log processors pipeline', () => {
  it('transforms records before delivery and supports clearProcessors()', async () => {
    const records = attachSink('proc-sink')

    log.addProcessor(record => ({
      ...record,
      context: { ...(record.context ?? {}), service: 'checkout-api' },
    }))
    log.addProcessor((record) => {
      if (record.message.includes('DROP_ME')) return null
      return record
    })

    await log.info('order placed')
    await log.info('please DROP_ME')

    expect(records).toHaveLength(1)
    expect(records[0]!.context?.service).toBe('checkout-api')

    log.clearProcessors()
    await log.info('after clear')
    expect(records).toHaveLength(2)
    expect(records[1]!.context?.service).toBeUndefined()
  })
})

describe('named channels, stacks, and context scoping', () => {
  it('routes channel logs exclusively to the registered channel with its own min level & processors', async () => {
    const defaultRecords = attachSink('default-sink')
    const securityRecords: LogRecord[] = []
    const securityTransport: LogTransport = {
      name: 'security-mem',
      log: record => securityRecords.push(record),
    }

    log.registerChannel('security', {
      level: 'warning',
      transport: securityTransport,
      processors: [
        record => ({ ...record, context: { ...(record.context ?? {}), channel: 'security' } }),
      ],
    })

    const sec = log.channel('security')
    await sec.debug('ignored debug')
    await sec.info('ignored info')
    await sec.warn('suspicious login', { ip: '1.2.3.4', password: 'secret' })
    await sec.error('brute force detected')
    await sec.fatal('key compromise')

    expect(defaultRecords).toHaveLength(0)
    expect(securityRecords).toHaveLength(3)
    expect(securityRecords.map(r => r.level)).toEqual(['warning', 'error', 'error'])
    expect(securityRecords[0]!.context).toEqual({ ip: '1.2.3.4', password: '[REDACTED]', channel: 'security' })
    expect(securityRecords[2]!.context?.fatal).toBe(true)

    expect(() => log.channel('nonexistent')).toThrow(/Unknown log channel/)
  })

  it('fans out log.stack() calls to all named channels', async () => {
    const auditRecords: LogRecord[] = []
    const pagerRecords: LogRecord[] = []

    log.registerChannel('audit', {
      level: 'info',
      transport: { name: 'audit-t', log: r => auditRecords.push(r) },
    })
    log.registerChannel('pager', {
      level: 'error',
      transport: { name: 'pager-t', log: r => pagerRecords.push(r) },
    })

    const composite = log.stack(['audit', 'pager']).withContext({ component: 'billing' })
    await composite.info('invoice created')
    await composite.error('charge failed')

    expect(auditRecords).toHaveLength(2)
    expect(pagerRecords).toHaveLength(1)
    expect(auditRecords[0]!.context?.component).toBe('billing')
    expect(pagerRecords[0]!.context?.component).toBe('billing')
    expect(pagerRecords[0]!.message).toContain('charge failed')
  })

  it('supports shareContext, withContext, and withoutContext (all or specific keys)', async () => {
    const records: LogRecord[] = []
    log.registerChannel('ctx-chan', {
      transport: { name: 'ctx-t', log: r => records.push(r) },
    })

    log.shareContext({ app: 'stacks', version: '1.0', region: 'us-east' })

    const ch = log.channel('ctx-chan')
    await withLogContext({ requestId: 'req_1' }, async () => {
      await ch.withContext({ actor: 'ada' }).info('with extra')
      await ch.withoutContext(['region', 'requestId']).info('without subset')
      await ch.withoutContext().info('without all')
      await ch.withoutContext().withContext({ only: 'this' }).info('clean slate + one')
    })

    expect(records[0]!.context).toEqual({
      app: 'stacks',
      version: '1.0',
      region: 'us-east',
      requestId: 'req_1',
      actor: 'ada',
    })
    expect(records[1]!.context).toEqual({
      app: 'stacks',
      version: '1.0',
    })
    expect(records[2]!.context).toBeUndefined()
    expect(records[3]!.context).toEqual({ only: 'this' })

    // Also verify top-level log.withContext / log.withoutContext
    const defaultRecords = attachSink('ctx-default')
    await log.withContext({ tenant: 'acme' }).info('scoped default')
    await log.withoutContext(['version']).info('stripped default')
    expect(defaultRecords[0]!.context?.tenant).toBe('acme')
    expect(defaultRecords[0]!.context?.app).toBe('stacks')
    expect(defaultRecords[1]!.context?.version).toBeUndefined()
    expect(defaultRecords[1]!.context?.app).toBe('stacks')
  })
})

describe('built-in alert transports (Slack, Discord, Webhook)', () => {
  it('createSlackTransport gates on level, scrubs context, and sends Slack webhook JSON', async () => {
    const calls: Array<{ url: string, init?: RequestInit }> = []
    const mockFetch = async (url: string, init?: RequestInit) => {
      calls.push({ url, init })
      return new Response('ok', { status: 200 })
    }

    const slack = createSlackTransport({
      webhookUrl: 'https://hooks.slack.test/services/T/B/X',
      channel: '#alerts',
      username: 'StacksBot',
      fetch: mockFetch,
    })

    log.registerChannel('alerts', { transport: slack })
    const ch = log.channel('alerts')

    await ch.info('routine info')
    await ch.warn('minor warning')
    await ch.withContext({ user: 'ada', api_key: 'sk_secret_999' }).error('database down')
    await ch.flush()

    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe('https://hooks.slack.test/services/T/B/X')
    expect(calls[0]!.init?.method).toBe('POST')
    const body = JSON.parse(calls[0]!.init!.body as string) as Record<string, any>
    expect(body.channel).toBe('#alerts')
    expect(body.username).toBe('StacksBot')
    expect(body.text).toContain('database down')
    expect(JSON.stringify(body)).not.toContain('sk_secret_999')
    expect(JSON.stringify(body)).toContain('[REDACTED]')
  })

  it('createDiscordTransport gates on level, scrubs context, and sends Discord embed JSON', async () => {
    const calls: Array<{ url: string, init?: RequestInit }> = []
    const mockFetch = async (url: string, init?: RequestInit) => {
      calls.push({ url, init })
      return new Response('', { status: 204 })
    }

    const discord = createDiscordTransport({
      webhookUrl: 'https://discord.test/api/webhooks/1/abc',
      username: 'StacksMonitor',
      level: 'warning',
      fetch: mockFetch,
    })

    log.registerChannel('discord-alerts', { transport: discord })
    const ch = log.channel('discord-alerts')

    await ch.info('skip me')
    await ch.warn('high latency', { password: 'secret', p99: 1200 })
    await ch.flush()

    expect(calls).toHaveLength(1)
    const body = JSON.parse(calls[0]!.init!.body as string) as Record<string, any>
    expect(body.username).toBe('StacksMonitor')
    expect(body.embeds).toHaveLength(1)
    expect(body.embeds[0].description).toContain('high latency')
    expect(JSON.stringify(body)).not.toContain('secret')
    expect(JSON.stringify(body)).toContain('[REDACTED]')

    // Discord answers 400 for an empty field name or value, losing the alert.
    await ch.warn('blank context', { note: '', '': 'x', spaces: '   ' })
    await ch.flush()
    const blank = JSON.parse(calls[1]!.init!.body as string) as Record<string, any>
    for (const field of blank.embeds[0].fields)
      expect(field.name.trim() && field.value.trim()).toBeTruthy()
  })

  it('says on stderr, once and without the URL, that alerts are not arriving', async () => {
    const write = spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      const url = 'https://hooks.slack.test/services/T/B/SECRET'
      const slack = createSlackTransport({ webhookUrl: url, fetch: async () => new Response('no_service', { status: 404 }) })
      const webhook = createWebhookTransport({ url, fetch: async () => { throw new TypeError(`cannot reach ${url}`) } })
      for (const [name, transport] of [['revoked', slack], ['unreachable', webhook]] as const) {
        log.registerChannel(name, { transport })
        for (let i = 0; i < 3; i++) await log.channel(name).error('database down')
        await log.channel(name).flush()
      }
      const lines = write.mock.calls.map(call => String(call[0])).filter(line => line.startsWith('[logging]'))
      expect(lines).toHaveLength(2)
      expect(lines[0]).toContain('slack alert could not be delivered: it answered 404')
      expect(lines[1]).toContain('webhook alert could not be delivered: TypeError')
      expect(lines.join('')).not.toContain('SECRET')
    }
    finally {
      write.mockRestore()
    }
  })

  it('keeps a Discord embed inside the 6000 characters Discord accepts', async () => {
    let body: any
    const discord = createDiscordTransport({ webhookUrl: 'https://discord.test/x', fetch: async (_, init) => { body = JSON.parse(String(init?.body)); return new Response(null, { status: 204 }) } })
    log.registerChannel('big', { transport: discord })
    await log.channel('big').error('m'.repeat(5000), Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`field${i}`, 'v'.repeat(900)])))
    await log.channel('big').flush()
    const [embed] = body.embeds
    const size = [embed.title, embed.description, ...(embed.fields ?? []).flatMap((field: any) => [field.name, field.value])].join('').length
    expect(size).toBeLessThanOrEqual(6000)
    for (const field of embed.fields ?? []) expect(field.value.length).toBeGreaterThan(0)
  })

  it('createWebhookTransport sends custom method & headers, scrubs context, and survives fetch rejection', async () => {
    const calls: Array<{ url: string, init?: RequestInit }> = []
    const mockFetch = async (url: string, init?: RequestInit) => {
      calls.push({ url, init })
      return new Response('accepted', { status: 202 })
    }

    const webhook = createWebhookTransport({
      url: 'https://pager.test/ingest',
      method: 'PUT',
      headers: { 'X-Service-Key': 'svc-1' },
      fetch: mockFetch,
    })

    log.registerChannel('webhook-alerts', { transport: webhook })
    const ch = log.channel('webhook-alerts')
    await ch.withContext({ token: 'tok_secret', region: 'eu-west' }).error('worker crashed')
    await ch.flush()

    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe('https://pager.test/ingest')
    expect(calls[0]!.init?.method).toBe('PUT')
    expect((calls[0]!.init?.headers as Record<string, string>)['X-Service-Key']).toBe('svc-1')
    const body = JSON.parse(calls[0]!.init!.body as string) as Record<string, any>
    expect(body.level).toBe('error')
    expect(body.context.region).toBe('eu-west')
    expect(body.context.token).toBe('[REDACTED]')

    // Network failure must be swallowed cleanly
    const failingWebhook = createWebhookTransport({
      url: 'https://down.test/ingest',
      fetch: async () => { throw new Error('ECONNREFUSED') },
    })
    failingWebhook.log({
      level: 'error',
      message: 'test',
      args: ['test'],
      timestamp: new Date().toISOString(),
    })
    await expect(failingWebhook.flush!()).resolves.toBeUndefined()
  })
})

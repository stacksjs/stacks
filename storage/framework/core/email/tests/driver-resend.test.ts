import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createServer, type Socket } from 'node:net'
import { config } from '@stacksjs/config'
import { MailgunDriver } from '../src/drivers/mailgun'
import { MailtrapDriver } from '../src/drivers/mailtrap'
import { SendGridDriver } from '../src/drivers/sendgrid'
import { SMTPDriver } from '../src/drivers/smtp'

const message = { from: { address: 'sender@example.test' }, to: 'to@example.test', subject: 'Receipt', text: 'body' }
const realFetch = globalThis.fetch
const realServices = config.services

beforeEach(() => {
  const retry = { maxRetries: 3, retryTimeout: 0 }
  ;(config as any).services = {
    ...realServices,
    sendgrid: { apiKey: 'SG.test', ...retry },
    mailgun: { apiKey: 'key-test', domain: 'example.test', endpoint: 'api.mailgun.net', ...retry },
    mailtrap: { token: 'token-test', host: 'https://send.api.mailtrap.io/api/send', ...retry },
  }
})
afterEach(() => {
  globalThis.fetch = realFetch
  ;(config as any).services = realServices
})

describe.each([['sendgrid', SendGridDriver], ['mailgun', MailgunDriver], ['mailtrap', MailtrapDriver]] as const)('%s', (_name, Driver) => {
  const failures: Array<[string, () => Response, number]> = [
    ['a rate limit', () => new Response('slow down', { status: 429 }), 3],
    ['a refused connection', () => { throw Object.assign(new Error('Unable to connect'), { code: 'ConnectionRefused' }) }, 3],
    // The provider may have the message already.
    ['a timeout', () => { throw new DOMException('The operation timed out.', 'TimeoutError') }, 1],
    ['a dropped connection', () => { throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) }, 1],
    ['a server error', () => new Response('oops', { status: 502 }), 1],
    ['a refused request', () => new Response('no', { status: 400 }), 1],
  ]

  test.each(failures)('after %s', async (_reason, answer, expected) => {
    let calls = 0
    globalThis.fetch = (async () => {
      calls++
      return answer()
    }) as unknown as typeof fetch
    expect((await new Driver().send(message as never)).success).toBe(false)
    expect(calls).toBe(expected)
  })
})

describe('smtp time limits', () => {
  const limits = SMTPDriver as unknown as { IDLE_TIMEOUT: number, ACCEPT_TIMEOUT: number, SESSION_TIMEOUT: number }
  const saved = { IDLE_TIMEOUT: limits.IDLE_TIMEOUT, ACCEPT_TIMEOUT: limits.ACCEPT_TIMEOUT, SESSION_TIMEOUT: limits.SESSION_TIMEOUT }
  afterEach(() => Object.assign(limits, saved))

  /** A server that answers every command after `delay`, and the message after `acceptDelay`. */
  async function withServer(delay: number, acceptDelay: number | null, run: (driver: SMTPDriver) => Promise<void>): Promise<void> {
    const sockets: Socket[] = []
    const server = createServer((socket) => {
      sockets.push(socket)
      socket.on('error', () => {})
      const say = (text: string, after = delay) => setTimeout(() => socket.writable && socket.write(`${text}\r\n`), after)
      say('220 local.test ESMTP')
      let buffer = ''
      let inData = false
      socket.on('data', (data) => {
        buffer += data.toString()
        let end: number
        while ((end = buffer.indexOf('\r\n')) !== -1) {
          const line = buffer.slice(0, end)
          buffer = buffer.slice(end + 2)
          if (inData) {
            if (line === '.') {
              inData = false
              if (acceptDelay !== null) say('250 queued', acceptDelay)
            }
          }
          else if (line === 'DATA') {
            inData = true
            say('354 go')
          }
          else if (line !== 'QUIT') { say('250 ok') }
        }
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    ;(config as any).services = { ...realServices, smtp: { host: '127.0.0.1', port: (server.address() as { port: number }).port, encryption: null, username: '', password: '' } }
    try {
      await run(new SMTPDriver())
    }
    finally {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  }

  test('a session that keeps moving outlasts the silence limit', async () => {
    // Five answers 200ms apart, then 800ms for the message: well past 600ms in
    // all, never that long in one go. The gap is wide because a busy CI machine
    // can hold a 200ms timer back by a few hundred.
    Object.assign(limits, { IDLE_TIMEOUT: 600, ACCEPT_TIMEOUT: 4000 })
    await withServer(200, 800, async (driver) => {
      const started = Date.now()
      const result = await driver.send({ ...message, text: 'x\n'.repeat(300_000) } as never)
      expect(result).toMatchObject({ success: true })
      expect(Date.now() - started).toBeGreaterThan(1200)
    })
  })

  test('a silent server and an endless session are both given up on', async () => {
    Object.assign(limits, { IDLE_TIMEOUT: 100 })
    await withServer(400, 400, async (driver) => {
      expect(await driver.send(message as never)).toMatchObject({ success: false, message: expect.stringContaining('did not respond for 100ms') })
    })
    Object.assign(limits, { IDLE_TIMEOUT: 1000, SESSION_TIMEOUT: 200 })
    await withServer(90, null, async (driver) => {
      expect(await driver.send(message as never)).toMatchObject({ success: false, message: expect.stringContaining('longer than 200ms') })
    })
  })
})

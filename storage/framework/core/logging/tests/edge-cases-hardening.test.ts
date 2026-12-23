import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { LogRecord } from '@stacksjs/types'
import {
  addProcessor,
  addScrubKeys,
  channel,
  clearChannels,
  clearProcessors,
  clearSharedContext,
  createDiscordTransport,
  createSlackTransport,
  createWebhookTransport,
  REDACTED_VALUE,
  registerChannel,
  resetScrubKeys,
  scrubValue,
  setScrubbing,
  stack,
  withLogContext,
} from '../src'
import { pruneDailyLogs, resolveRetentionDays } from '../src/retention'

describe('@stacksjs/logging hardening edge cases', () => {
  const tempDirs: string[] = []

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterEach(() => {
    clearProcessors()
    resetScrubKeys()
    setScrubbing(true)
    clearChannels()
    clearSharedContext()
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  test('stateful /g and /y RegExp scrub patterns never alternate or leak secrets across repeated keys', () => {
    addScrubKeys(/pin_?code/gi)
    const input = {
      pinCode: '1111',
      pin_code: '2222',
      nested: {
        pinCode: '3333',
        PIN_CODE: '4444',
      },
      safe: 'visible',
    }
    const scrubbed = scrubValue(input)
    expect(scrubbed).toEqual({
      pinCode: REDACTED_VALUE,
      pin_code: REDACTED_VALUE,
      nested: {
        pinCode: REDACTED_VALUE,
        PIN_CODE: REDACTED_VALUE,
      },
      safe: 'visible',
    })
    // Input object was not mutated
    expect(input.pinCode).toBe('1111')
  })

  test('scrubValue redacts case-insensitive headers, Error.cause secrets, and circular refs without flagging shared DAGs', () => {
    const sharedLeaf = { safe: 'keep', xApiKey: 'sk-live-999' }
    const payload = {
      headers: {
        Authorization: 'Bearer jwt-abc',
        'Set-Cookie': 'sid=xyz',
        'X-Request-Id': 'req-1',
      },
      a: sharedLeaf,
      b: sharedLeaf,
    }
    const scrubbed = scrubValue(payload)
    expect(scrubbed.headers).toEqual({
      Authorization: REDACTED_VALUE,
      'Set-Cookie': REDACTED_VALUE,
      'X-Request-Id': 'req-1',
    })
    // Both DAG references are scrubbed properly, NOT falsely marked [Circular]
    expect(scrubbed.a).toEqual({ safe: 'keep', xApiKey: REDACTED_VALUE })
    expect(scrubbed.b).toEqual({ safe: 'keep', xApiKey: REDACTED_VALUE })

    // Error with NO own enumerable keys, only a sensitive `cause`
    const errWithCause = new Error('upstream failed', {
      cause: { authorization: 'Bearer secret-cause', status: 502 },
    })
    const scrubbedErr = scrubValue(errWithCause)
    expect(scrubbedErr).not.toBe(errWithCause)
    expect(scrubbedErr.cause).toEqual({ authorization: REDACTED_VALUE, status: 502 })
    // Original error cause untouched
    expect((errWithCause.cause as { authorization: string }).authorization).toBe('Bearer secret-cause')

    // Circular Error cause terminates cleanly
    const cycErr: Error & { cause?: unknown } = new Error('loop')
    cycErr.cause = cycErr
    const scrubbedCyc = scrubValue(cycErr)
    expect(scrubbedCyc.cause).toBe('[Circular]')
  })

  test('alert transports (Slack, Discord, Webhook) enforce level gating, force-scrub, cap fields, and swallow fetch errors', async () => {
    setScrubbing(false) // Even with global scrubbing off, alert transports force-scrub!

    const slackCalls: Array<{ url: string, body: Record<string, unknown> }> = []
    const slack = createSlackTransport({
      webhookUrl: 'https://hooks.slack.test/123',
      level: 'warning',
      fetch: async (url, init) => {
        slackCalls.push({ url, body: JSON.parse(String(init?.body)) })
        return new Response('ok')
      },
    })

    const baseRec: LogRecord = {
      level: 'info',
      message: 'ignored info',
      args: [],
      context: { password: 'leak', user: 'ada' },
      timestamp: '2026-05-01T00:00:00.000Z',
    }
    slack.log(baseRec) // below warning -> dropped
    slack.log({ ...baseRec, level: 'error', message: 'db down' })
    await slack.flush!()

    expect(slackCalls).toHaveLength(1)
    const slackAttachments = slackCalls[0]!.body.attachments as Array<{ fields: Array<{ title: string, value: string }> }>
    expect(slackAttachments[0]!.fields).toEqual([
      { title: 'password', value: REDACTED_VALUE, short: true },
      { title: 'user', value: 'ada', short: true },
    ])

    // Discord caps fields at 25 and description at 4096 chars
    const discordCalls: Array<Record<string, unknown>> = []
    const discord = createDiscordTransport({
      webhookUrl: 'https://discord.test/hook',
      level: 'error',
      fetch: async (_url, init) => {
        discordCalls.push(JSON.parse(String(init?.body)))
        return new Response('ok')
      },
    })
    const bigCtx: Record<string, string> = {}
    for (let i = 0; i < 40; i++) bigCtx[`k${i}`] = 'v'.repeat(2000)
    discord.log({
      level: 'error',
      message: 'M'.repeat(5000),
      args: [],
      context: bigCtx,
      timestamp: '2026-05-01T00:00:00.000Z',
    })
    await discord.flush!()

    expect(discordCalls).toHaveLength(1)
    const embed = (discordCalls[0]!.embeds as Array<{ description: string, fields: Array<{ value: string }> }>)[0]!
    expect(embed.description.length).toBe(4096)
    expect(embed.fields.length).toBe(25)
    // Every field is there, cut so the whole embed stays inside Discord's 6000.
    expect(embed.fields.every(field => field.value.length > 50)).toBe(true)
    expect(JSON.stringify(embed.fields.map(field => field.value)).length + embed.description.length).toBeLessThanOrEqual(6000)

    // Webhook swallows fetch rejection and handles empty URL safely
    const failingWebhook = createWebhookTransport({
      url: 'https://webhook.test/fail',
      fetch: async () => { throw new Error('network down') },
    })
    failingWebhook.log({ ...baseRec, level: 'error' })
    await expect(failingWebhook.flush!()).resolves.toBeUndefined()

    const emptyUrlWebhook = createWebhookTransport({
      url: '',
      fetch: async () => { throw new Error('must not be called') },
    })
    emptyUrlWebhook.log({ ...baseRec, level: 'error' })
    await expect(emptyUrlWebhook.flush!()).resolves.toBeUndefined()
  })

  test('channels, stack, context scoping, failing processors, and failing transports stay isolated', async () => {
    expect(() => registerChannel('', {})).toThrow(/non-empty/)
    expect(() => channel('missing-channel')).toThrow(/Unknown log channel/)

    const seenA: LogRecord[] = []
    const seenB: LogRecord[] = []

    registerChannel('ch-a', {
      level: 'info',
      transports: [
        { name: 'broken', log: () => { throw new Error('sink boom') } },
        { name: 'good-a', log: rec => seenA.push(rec) },
      ],
    })
    registerChannel('ch-b', {
      level: 'warning',
      transport: { name: 'good-b', log: rec => seenB.push(rec) },
    })

    // Throwing processor must not prevent subsequent processors or delivery
    addProcessor(() => { throw new Error('proc boom') })
    addProcessor(rec => (rec.message.includes('DROP_ME') ? null : { ...rec, message: `[ok] ${rec.message}` }))

    const composite = stack(['ch-a', 'ch-b'])
    await withLogContext({ requestId: 'r1', tenant: 't1' }, async () => {
      await composite.withContext({ extra: 'e1' }).withoutContext('tenant').info('hello')
      await composite.withoutContext().warn('heads up')
      await composite.error('DROP_ME please')
    })

    // 'info' goes to ch-a (level info), NOT ch-b (level warning); 'DROP_ME' dropped by processor
    expect(seenA.map(r => r.message)).toEqual(['[ok] hello', '[ok] heads up'])
    expect(seenA[0]!.context).toEqual({ requestId: 'r1', extra: 'e1' })
    expect(seenA[1]!.context).toBeUndefined()

    expect(seenB.map(r => r.message)).toEqual(['[ok] heads up'])
  })

  test('log retention resolves precedence cleanly and prunes only expired stacks-YYYY-MM-DD.log files', async () => {
    expect(resolveRetentionDays({ env: '7', cfg: 30 })).toBe(7)
    expect(resolveRetentionDays({ env: '0', cfg: 30 })).toBe(0)
    expect(resolveRetentionDays({ env: '-5', cfg: 20 })).toBe(20)
    expect(resolveRetentionDays({ env: '3.5', cfg: 'bad' })).toBe(14)
    expect(resolveRetentionDays({ env: 'abc', cfg: -1 })).toBe(14)

    const dir = makeTempDir('stacks-log-retention-')
    writeFileSync(join(dir, 'stacks-2026-04-01.log'), 'old', 'utf8')
    writeFileSync(join(dir, 'stacks-2026-04-25.log'), 'boundary-keep', 'utf8')
    writeFileSync(join(dir, 'stacks-2026-05-01.log'), 'today', 'utf8')
    writeFileSync(join(dir, 'stacks.log'), 'rolling-keep', 'utf8')
    writeFileSync(join(dir, 'other-2020-01-01.log'), 'unrelated-keep', 'utf8')

    // retentionDays <= 0 deletes nothing
    expect(await pruneDailyLogs(dir, 0, new Date('2026-05-01T12:00:00Z'))).toEqual([])
    expect(await pruneDailyLogs(dir, -3, new Date('2026-05-01T12:00:00Z'))).toEqual([])

    // 7 days before 2026-05-01 is 2026-04-24 -> 2026-04-01 deleted, 2026-04-25 kept
    const deleted = await pruneDailyLogs(dir, 7, new Date('2026-05-01T12:00:00Z'))
    expect(deleted).toEqual(['stacks-2026-04-01.log'])
    expect(existsSync(join(dir, 'stacks-2026-04-01.log'))).toBe(false)
    expect(existsSync(join(dir, 'stacks-2026-04-25.log'))).toBe(true)
    expect(existsSync(join(dir, 'stacks.log'))).toBe(true)
    expect(existsSync(join(dir, 'other-2020-01-01.log'))).toBe(true)

    // Missing directory returns [] safely
    expect(await pruneDailyLogs(join(dir, 'nope'), 7)).toEqual([])
  })
})

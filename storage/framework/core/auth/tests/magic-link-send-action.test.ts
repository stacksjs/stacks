import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { config } from '@stacksjs/config'
import { fake, restore } from '@stacksjs/queue/testing'
import action from '../../../defaults/app/Actions/Auth/MagicLinkSendAction'

const previous = config.auth.magicLink
beforeEach(() => {
  config.auth.magicLink = { ...previous, enabled: true }
})
afterEach(() => {
  restore()
  config.auth.magicLink = previous
})

function send(input: Record<string, string>): Promise<Response> {
  return Promise.resolve(action.handle({ get: (key: string) => input[key] } as never)) as Promise<Response>
}

describe('MagicLinkSendAction', () => {
  // No database is configured here: the request must not look the address up.
  test('queues every address alike, without looking for its account', async () => {
    const queue = fake()
    const response = await send({ email: 'Ada@example.test', redirect_to: '/home' })
    expect(response.status).toBe(202)
    const [queued, ...rest] = queue.dispatched()
    expect(rest).toHaveLength(0)
    expect(queued!.name).toContain('SendMagicLink')
    expect(queued!.queue).toBe('emails')
    expect(queued!.data).toEqual({ email: 'Ada@example.test', redirectTo: '/home' })
  })

  test('is not there when magic links are off', async () => {
    const queue = fake()
    config.auth.magicLink = { ...previous, enabled: false }
    expect((await send({ email: 'ada@example.test' })).status).toBe(404)
    expect(queue.dispatched()).toHaveLength(0)
  })
})

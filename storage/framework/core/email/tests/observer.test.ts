import { describe, expect, it } from 'bun:test'
import type { MailSent } from '../src'
import { Mail, onMailSent } from '../src'
import { mailSentChannel } from '../src/observer'

describe('mail sent observer', () => {
  it('has no subscribers until one is attached', async () => {
    expect(mailSentChannel.hasSubscribers).toBe(false)
    const result = await new Mail({ defaultDriver: 'capture' }).send({ to: 'quiet@example.com', subject: 'Quiet', html: '<p>hi</p>' })
    expect(result.success).toBe(true)
  })

  it('reports the message, the driver and the result of every send', async () => {
    const seen: MailSent[] = []
    const stop = onMailSent(sent => seen.push(sent))
    try {
      await new Mail({ defaultDriver: 'capture' }).send({ to: 'someone@example.com', subject: 'Observed', html: '<p>hi</p>' })
    }
    finally {
      stop()
    }
    expect(seen).toHaveLength(1)
    expect(seen[0]!.driver).toBe('capture')
    expect(seen[0]!.message.subject).toBe('Observed')
    expect(seen[0]!.message.from).toBeDefined()
    expect(seen[0]!.result.success).toBe(true)
    expect(typeof seen[0]!.durationMs).toBe('number')
    expect(mailSentChannel.hasSubscribers).toBe(false)
  })
})

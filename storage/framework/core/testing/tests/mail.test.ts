import { afterEach, describe, expect, it } from 'bun:test'
// From the barrel, not `@stacksjs/email/drivers/capture`: the subpath resolves
// to `dist`, which does not exist on a runner that only ran `bun install`, and
// in a built checkout it is a different module graph with its own store.
import { CaptureEmailDriver } from '@stacksjs/email'
import {
  assertMailNotSent,
  assertMailQueued,
  assertMailSent,
  assertMailSentCount,
  assertNothingSent,
  emailsTo,
  lastEmail,
  mailFake,
  mailIsFaked,
  queuedEmails,
  restoreMail,
  sentEmails,
} from '../src/mail'

afterEach(() => {
  restoreMail()
  CaptureEmailDriver.clear()
})

describe('mailFake', () => {
  it('captures a send instead of transporting it', async () => {
    mailFake()
    const { mail } = await import('@stacksjs/email')
    await mail.send({ to: 'a@b.com', subject: 'Welcome', text: 'hi' })

    expect(sentEmails()).toHaveLength(1)
    expect(lastEmail()?.subject).toBe('Welcome')
  })

  it('starts each fake from an empty store', async () => {
    mailFake()
    const { mail } = await import('@stacksjs/email')
    await mail.send({ to: 'a@b.com', subject: 'One', text: 'hi' })
    restoreMail()

    mailFake()
    // Otherwise the previous test's mail reads as this test's.
    expect(sentEmails()).toHaveLength(0)
  })

  it('matches a recipient across to, cc and bcc', async () => {
    mailFake()
    const { mail } = await import('@stacksjs/email')
    await mail.send({ to: 'a@b.com', subject: 'To', text: 'hi' })
    await mail.send({ to: 'x@y.com', cc: ['a@b.com'], subject: 'Cc', text: 'hi' })
    await mail.send({ to: 'x@y.com', bcc: ['a@b.com'], subject: 'Bcc', text: 'hi' })
    await mail.send({ to: 'x@y.com', subject: 'Neither', text: 'hi' })

    expect(emailsTo('a@b.com').map(m => m.subject)).toEqual(['To', 'Cc', 'Bcc'])
  })

  it('throws rather than returning [] when nothing is capturing', () => {
    // An empty array here reads as "no email was sent", which is exactly the
    // wrong conclusion.
    expect(() => sentEmails()).toThrow(/without mailFake\(\)/)
  })

  it('is idempotent, so a second call does not lose the driver to restore', () => {
    mailFake()
    mailFake()
    restoreMail()
    expect(mailIsFaked()).toBe(false)
  })

  it('starts every fake empty, even one installed again without a restore', async () => {
    mailFake()
    const { mail } = await import('@stacksjs/email')
    await mail.send({ to: 'a@b.com', subject: 'Earlier test', text: 'hi' })
    // A suite that fakes in beforeEach and restores only in afterAll.
    mailFake()
    expect(sentEmails()).toEqual([])
  })

  it('restores quietly when no fake is active', () => {
    expect(() => restoreMail()).not.toThrow()
  })

  it('supports assertMailSent, assertMailNotSent, assertNothingSent, and assertMailSentCount', async () => {
    mailFake()
    assertNothingSent()
    assertMailSentCount(0)

    const { mail } = await import('@stacksjs/email')
    await mail.send({ to: 'ada@example.com', subject: 'Welcome Ada', text: 'Hello!' })
    await mail.send({ to: 'grace@example.com', subject: 'Invoice #42', text: 'Total: $10', tag: 'billing' })

    assertMailSentCount(2)
    assertMailSent('ada@example.com')
    assertMailSent('ada@example.com', 1)
    assertMailSent(/^Invoice #\d+$/)
    assertMailSent({ to: 'grace@example.com', tag: 'billing', text: '$10' })
    assertMailSent(m => m.subject === 'Welcome Ada')

    assertMailNotSent('nobody@example.com')
    assertMailNotSent({ subject: 'Password Reset' })
    assertMailNotSent(m => m.tag === 'marketing')

    expect(() => assertNothingSent()).toThrow(/Expected no emails to be sent/)
    expect(() => assertMailSentCount(1)).toThrow(/Expected 1 email/)
    expect(() => assertMailSent('ada@example.com', 2)).toThrow(/Expected 2 email/)
    expect(() => assertMailSent('ghost@example.com')).toThrow()
    expect(() => assertMailNotSent('ada@example.com')).toThrow()
  })

  it('captures queued emails and supports assertMailQueued', async () => {
    mailFake()
    const { mail } = await import('@stacksjs/email')

    await mail.queue({ to: 'a@b.com', subject: 'Digest', text: 'weekly' })
    await mail.later(60, { to: 'c@d.com', subject: 'Reminder', text: 'soon' }, { queue: 'reminders' })
    await mail.queueOn('priority', { to: 'e@f.com', subject: 'Alert', text: 'now' })

    expect(queuedEmails()).toHaveLength(3)
    assertMailQueued()
    assertMailQueued('a@b.com')
    assertMailQueued({ to: 'c@d.com', queue: 'reminders' }, 1)
    assertMailQueued(m => m.queue === 'priority' && m.subject === 'Alert')
    assertMailQueued(m => m.delay === 60)

    expect(() => assertMailQueued('missing@b.com')).toThrow()
    expect(() => assertMailQueued('a@b.com', 2)).toThrow()
  })
})

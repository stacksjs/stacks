import type { EmailDriver, EmailMessage, EmailResult } from '@stacksjs/types'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { config } from '@stacksjs/config'
import { unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildMimeMessage,
  CaptureEmailDriver,
  FailoverEmailDriver,
  mail,
  Mail,
  Mailable,
  renderMarkdownEmail,
  RoundRobinEmailDriver,
} from '../src'

function createMockDriver(
  name: string,
  handler: (msg: EmailMessage) => Promise<EmailResult> | EmailResult,
): EmailDriver & { calls: EmailMessage[] } {
  const calls: EmailMessage[] = []
  return {
    name,
    calls,
    configure: () => {},
    async send(msg: EmailMessage): Promise<EmailResult> {
      calls.push(msg)
      return await handler(msg)
    },
  }
}

describe('Email: Failover & Round-Robin Drivers', () => {
  const sampleMessage: EmailMessage = {
    to: 'user@example.com',
    from: { name: 'Stacks', address: 'no-reply@example.com' },
    subject: 'Test Subject',
    text: 'Hello world',
  }

  it('does not deliver twice when a callback fails after acceptance', async () => {
    const backup = createMockDriver('backup', () => ({ success: true, provider: 'backup', message: 'ok' }))
    const pool = new FailoverEmailDriver([new CaptureEmailDriver(), backup])
    const result = await pool.send({
      ...sampleMessage,
      onSuccess: async () => { throw new Error('audit log unavailable') },
    })

    expect(backup.calls).toHaveLength(0)
    expect(result.success).toBe(true)
    expect(result.messageId).toBe(CaptureEmailDriver.last()?.messageId)
  })

  for (const Pool of [FailoverEmailDriver, RoundRobinEmailDriver]) {
    it(`${Pool.name} honors a provider suppression instead of retrying through a backup`, async () => {
      const suppressed = [{ address: 'user@example.com' }]
      const primary = createMockDriver('primary', () => ({ success: false, provider: 'primary', message: 'suppressed', suppressed }))
      const backup = createMockDriver('backup', () => ({ success: true, provider: 'backup', message: 'ok' }))
      const pool = new Pool([primary, backup])

      const result = await pool.send(sampleMessage)

      expect(backup.calls).toHaveLength(0)
      expect(result).toMatchObject({ success: false, provider: 'primary', suppressed })
      expect(pool.getLastErrors()).toEqual([{ driver: 'primary', message: 'suppressed' }])
    })
  }

  it('FailoverEmailDriver succeeds on the first healthy driver without calling backups', async () => {
    const primary = createMockDriver('primary', () => ({ success: true, provider: 'primary', message: 'ok', messageId: 'p-1' }))
    const backup = createMockDriver('backup', () => ({ success: true, provider: 'backup', message: 'ok', messageId: 'b-1' }))

    const failover = new FailoverEmailDriver([primary, backup])
    const result = await failover.send(sampleMessage)

    expect(result.success).toBe(true)
    expect(result.provider).toBe('primary')
    expect(primary.calls).toHaveLength(1)
    expect(backup.calls).toHaveLength(0)
    expect(failover.getLastErrors()).toHaveLength(0)
  })

  it('FailoverEmailDriver fails over on both unsuccessful results and thrown errors', async () => {
    const d1 = createMockDriver('d1', () => ({ success: false, provider: 'd1', message: 'rate limited' }))
    const d2 = createMockDriver('d2', () => { throw new Error('connection refused') })
    const d3 = createMockDriver('d3', () => ({ success: true, provider: 'd3', message: 'delivered', messageId: 'd3-1' }))

    const failover = new FailoverEmailDriver([d1, d2, d3])
    const result = await failover.send(sampleMessage)

    expect(result.success).toBe(true)
    expect(result.provider).toBe('d3')
    expect(d1.calls).toHaveLength(1)
    expect(d2.calls).toHaveLength(1)
    expect(d3.calls).toHaveLength(1)
    expect(failover.getLastErrors()).toEqual([
      { driver: 'd1', message: 'rate limited' },
      { driver: 'd2', message: 'connection refused' },
    ])
  })

  it('FailoverEmailDriver returns aggregated failure when all drivers fail', async () => {
    const d1 = createMockDriver('d1', () => ({ success: false, provider: 'd1', message: 'timeout' }))
    const d2 = createMockDriver('d2', () => { throw new Error('auth failed') })

    const failover = new FailoverEmailDriver([d1, d2])
    const result = await failover.send(sampleMessage)

    expect(result.success).toBe(false)
    expect(result.provider).toBe('failover')
    expect(result.message).toContain('d1: timeout')
    expect(result.message).toContain('d2: auth failed')
  })

  it('RoundRobinEmailDriver rotates evenly across configured drivers', async () => {
    const d1 = createMockDriver('d1', () => ({ success: true, provider: 'd1', message: 'ok' }))
    const d2 = createMockDriver('d2', () => ({ success: true, provider: 'd2', message: 'ok' }))
    const d3 = createMockDriver('d3', () => ({ success: true, provider: 'd3', message: 'ok' }))

    const rr = new RoundRobinEmailDriver([d1, d2, d3])
    const r1 = await rr.send(sampleMessage)
    const r2 = await rr.send(sampleMessage)
    const r3 = await rr.send(sampleMessage)
    const r4 = await rr.send(sampleMessage)

    expect([r1.provider, r2.provider, r3.provider, r4.provider]).toEqual(['d1', 'd2', 'd3', 'd1'])
    expect(d1.calls).toHaveLength(2)
    expect(d2.calls).toHaveLength(1)
    expect(d3.calls).toHaveLength(1)
  })

  it('RoundRobinEmailDriver falls back to next driver when selected driver fails', async () => {
    const d1 = createMockDriver('d1', () => ({ success: false, provider: 'd1', message: 'down' }))
    const d2 = createMockDriver('d2', () => ({ success: true, provider: 'd2', message: 'ok' }))
    const d3 = createMockDriver('d3', () => ({ success: true, provider: 'd3', message: 'ok' }))

    const rr = new RoundRobinEmailDriver([d1, d2, d3])
    // Send 1: starts at d1 (fails), falls back to d2
    const r1 = await rr.send(sampleMessage)
    expect(r1.success).toBe(true)
    expect(r1.provider).toBe('d2')
    expect(rr.getLastErrors()).toEqual([{ driver: 'd1', message: 'down' }])

    // Send 2: next rotation starts at d2
    const r2 = await rr.send(sampleMessage)
    expect(r2.provider).toBe('d2')

    // Send 3: next rotation starts at d3
    const r3 = await rr.send(sampleMessage)
    expect(r3.provider).toBe('d3')
  })

  it('wires failover and round-robin drivers into Mail via env and registerDriver', async () => {
    const prevFailover = process.env.MAIL_FAILOVER_DRIVERS
    const prevRR = process.env.MAIL_ROUND_ROBIN_DRIVERS
    try {
      process.env.MAIL_FAILOVER_DRIVERS = 'capture,log'
      process.env.MAIL_ROUND_ROBIN_DRIVERS = 'capture,log'

      const customMail = new Mail({ defaultDriver: 'failover' })
      expect(customMail.getDriver('failover')).toBeInstanceOf(FailoverEmailDriver)
      expect(customMail.getDriver('round-robin')).toBeInstanceOf(RoundRobinEmailDriver)

      const customDriver = createMockDriver('custom', () => ({ success: true, provider: 'custom', message: 'ok' }))
      customMail.registerDriver('custom-failover', new FailoverEmailDriver([customDriver]))
      const res = await customMail.use('custom-failover').send(sampleMessage)
      expect(res.success).toBe(true)
      expect(res.provider).toBe('custom')
    }
    finally {
      if (prevFailover === undefined) delete process.env.MAIL_FAILOVER_DRIVERS
      else process.env.MAIL_FAILOVER_DRIVERS = prevFailover
      if (prevRR === undefined) delete process.env.MAIL_ROUND_ROBIN_DRIVERS
      else process.env.MAIL_ROUND_ROBIN_DRIVERS = prevRR
    }
  })
})

describe('Email: Mail.alwaysTo / alwaysFrom / alwaysReplyTo', () => {
  beforeEach(() => {
    CaptureEmailDriver.clear()
  })

  it('redirects to, strips cc/bcc, and overrides from/replyTo', async () => {
    const m = new Mail({ defaultDriver: 'capture' })
    m.alwaysTo('staging-inbox@example.com', 'Staging Inbox')
    m.alwaysFrom('staging-from@example.com', 'Staging App')
    m.alwaysReplyTo('staging-reply@example.com', 'Staging Support')

    const res = await m.send({
      to: ['prod-user@customer.com'],
      cc: ['ceo@customer.com'],
      bcc: ['audit@customer.com'],
      from: { name: 'Prod', address: 'prod@example.com' },
      replyTo: 'prod-reply@example.com',
      subject: 'Invoice #100',
      text: 'Do not leak to production',
    })

    expect(res.success).toBe(true)
    const sent = CaptureEmailDriver.last()!
    expect(sent.to).toEqual([{ address: 'staging-inbox@example.com', name: 'Staging Inbox' }])
    expect(sent.cc).toBeUndefined()
    expect(sent.bcc).toBeUndefined()
    expect(sent.from).toEqual({ address: 'staging-from@example.com', name: 'Staging App' })
    expect(sent.replyTo).toEqual({ address: 'staging-reply@example.com', name: 'Staging Support' })

    // clearAlwaysTo preserves alwaysFrom & alwaysReplyTo
    m.clearAlwaysTo()
    await m.send({
      to: ['real@customer.com'],
      cc: ['cc@customer.com'],
      subject: 'After clearAlwaysTo',
      text: 'Body',
    })
    const second = CaptureEmailDriver.last()!
    expect(second.to).toEqual(['real@customer.com'])
    expect(second.cc).toEqual(['cc@customer.com'])
    expect(second.from).toEqual({ address: 'staging-from@example.com', name: 'Staging App' })
    expect(second.replyTo).toEqual({ address: 'staging-reply@example.com', name: 'Staging Support' })

    // clearGlobalOverrides resets everything
    m.clearGlobalOverrides()
    await m.send({
      to: ['real2@customer.com'],
      from: { name: 'Real', address: 'real-from@example.com' },
      replyTo: 'real-reply@example.com',
      subject: 'After clearGlobalOverrides',
      text: 'Body',
    })
    const third = CaptureEmailDriver.last()!
    expect(third.from).toEqual({ name: 'Real', address: 'real-from@example.com' })
    expect(third.replyTo).toBe('real-reply@example.com')
  })

  it('uses config.email.replyTo when a message names none (#3659)', async () => {
    const email = config.email as { replyTo?: { name?: string, address: string } }
    const previous = email.replyTo
    email.replyTo = { name: 'Support', address: 'support@example.com' }
    try {
      const m = new Mail({ defaultDriver: 'capture' })
      await m.send({ to: 'a@customer.com', subject: 'Default', text: 'Body' })
      expect(CaptureEmailDriver.last()!.replyTo).toEqual({ address: 'support@example.com', name: 'Support' })

      await m.send({ to: 'a@customer.com', replyTo: 'own@example.com', subject: 'Own', text: 'Body' })
      expect(CaptureEmailDriver.last()!.replyTo).toBe('own@example.com')

      await m.send({ to: 'a@customer.com', replyTo: [], subject: 'Empty list', text: 'Body' })
      expect(CaptureEmailDriver.last()!.replyTo).toEqual({ address: 'support@example.com', name: 'Support' })

      m.alwaysReplyTo('staging@example.com')
      await m.send({ to: 'a@customer.com', subject: 'Always', text: 'Body' })
      expect(CaptureEmailDriver.last()!.replyTo).toEqual({ address: 'staging@example.com' })
    }
    finally {
      email.replyTo = previous
    }
  })

  it('applies the configured reply-to when sending a Mailable', async () => {
    class Receipt extends Mailable {
      build() {
        return this.to('buyer@example.com').subject('Receipt').text('Paid')
      }
    }

    const previousReplyTo = config.email.replyTo
    const previousDriver = mail.fake()
    config.email.replyTo = { address: 'support@example.com' }
    try {
      expect((await new Receipt().send()).success).toBe(true)
      expect(CaptureEmailDriver.last()?.replyTo).toEqual({ address: 'support@example.com' })
    }
    finally {
      config.email.replyTo = previousReplyTo
      mail.restoreDriver(previousDriver)
    }
  })

  it('propagates global overrides through mail.use(driver)', async () => {
    const m = new Mail({ defaultDriver: 'log' })
    m.alwaysTo('qa@example.com')
    await m.use('capture').send({
      to: 'customer@example.com',
      cc: 'manager@example.com',
      subject: 'Via use()',
      text: 'Test',
    })
    const sent = CaptureEmailDriver.last()!
    expect(sent.to).toEqual([{ address: 'qa@example.com' }])
    expect(sent.cc).toBeUndefined()
  })
})

describe('Email: Inline CID Embeds (MIME & Mailable)', () => {
  beforeEach(() => {
    CaptureEmailDriver.clear()
  })

  it('emits multipart/related when only inline CID attachments are present', () => {
    const raw = buildMimeMessage({
      from: 'sender@example.com',
      to: 'recipient@example.com',
      subject: 'Inline logo',
      text: 'Hello',
      html: '<p>Hello <img src="cid:logo@example.com" /></p>',
      attachments: [
        {
          filename: 'logo.png',
          content: new Uint8Array([137, 80, 78, 71]),
          contentType: 'image/png',
          cid: 'logo@example.com',
          disposition: 'inline',
        },
      ],
    })

    expect(raw).toContain('Content-Type: multipart/related;')
    expect(raw).not.toContain('Content-Type: multipart/mixed;')
    expect(raw).toContain('Content-Type: multipart/alternative;')
    expect(raw).toContain('Content-ID: <logo@example.com>')
    expect(raw).toContain('Content-Disposition: inline; filename="logo.png"')
  })

  it('nests multipart/mixed -> multipart/related -> multipart/alternative when both regular and inline attachments exist', () => {
    const raw = buildMimeMessage({
      from: 'sender@example.com',
      to: 'recipient@example.com',
      subject: 'Both attachments',
      text: 'Plain text',
      html: '<p>HTML <img src="cid:banner-1" /></p>',
      attachments: [
        {
          filename: 'banner.png',
          content: new Uint8Array([1, 2, 3, 4]),
          contentType: 'image/png',
          cid: 'banner-1',
          disposition: 'inline',
        },
        {
          filename: 'invoice.pdf',
          content: '%PDF-1.4 fake',
          contentType: 'application/pdf',
        },
      ],
    })

    const mixedIdx = raw.indexOf('Content-Type: multipart/mixed;')
    const relatedIdx = raw.indexOf('Content-Type: multipart/related;')
    const altIdx = raw.indexOf('Content-Type: multipart/alternative;')
    const inlineIdx = raw.indexOf('Content-ID: <banner-1>')
    const regularIdx = raw.indexOf('Content-Disposition: attachment; filename="invoice.pdf"')

    expect(mixedIdx).toBeGreaterThan(-1)
    expect(relatedIdx).toBeGreaterThan(mixedIdx)
    expect(altIdx).toBeGreaterThan(relatedIdx)
    expect(inlineIdx).toBeGreaterThan(altIdx)
    expect(regularIdx).toBeGreaterThan(inlineIdx)
  })

  it('Mailable.embed() and Mailable.embedData() return cid: URIs and materialize inline attachments', async () => {
    const tmpFile = join(tmpdir(), `stacks-cid-test-${Date.now()}.png`)
    writeFileSync(tmpFile, new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]))

    try {
      class BrandedMail extends Mailable {
        build() {
          const fileCid = this.embed(tmpFile, 'brand-logo')
          const dataCid = this.embedData(new Uint8Array([1, 2, 3]), 'badge.png', 'image/png')
          return this
            .to('user@example.com')
            .subject('Branded Welcome')
            .html(`<img src="${fileCid}" /><img src="${dataCid}" />`)
        }
      }

      const prevDriver = mail.fake()
      try {
        const result = await new BrandedMail().send()
        expect(result.success).toBe(true)
        const captured = CaptureEmailDriver.last()!
        expect(captured.html).toContain('src="cid:brand-logo"')
        expect(captured.html).toMatch(/src="cid:badge\.png\.[^"]+@stacks\.cid"/)
        expect(captured.attachments).toHaveLength(2)

        const atts = captured.attachments as Array<{ filename: string, cid?: string, disposition?: string, content: Uint8Array }>
        expect(atts[0].cid).toBe('brand-logo')
        expect(atts[0].disposition).toBe('inline')
        expect(atts[0].content).toBeInstanceOf(Uint8Array)
        expect(atts[1].disposition).toBe('inline')
        expect(atts[1].cid).toMatch(/^badge\.png\..+@stacks\.cid$/)
      }
      finally {
        mail.restoreDriver(prevDriver)
      }
    }
    finally {
      unlinkSync(tmpFile)
    }
  })
})

describe('Email: Markdown Mailables', () => {
  beforeEach(() => {
    CaptureEmailDriver.clear()
  })

  it('renders headings, emphasis, lists, blockquotes, code blocks, tables, and Laravel components to HTML and text', () => {
    const md = [
      '# Welcome {{ name }}!',
      '',
      'Thanks for signing up for **Stacks** (*v1*) with `bun`.',
      '',
      '- Fast runtime',
      '- Built-in [docs](https://stacksjs.com/docs)',
      '',
      '1. Step one',
      '2. Step two',
      '',
      '> Shipping great emails is easy.',
      '',
      '```ts',
      'const ok = true',
      '```',
      '',
      '| Item | Price |',
      '| :--- | ---: |',
      '| Pro Plan | $29 |',
      '',
      '@component(\'mail::button\', [\'url\' => \'https://stacksjs.com/verify\', \'color\' => \'success\'])',
      'Verify Email',
      '@endcomponent',
      '',
      '@component(\'mail::panel\')',
      'Your verification code is **424242**.',
      '@endcomponent',
      '',
      '@component(\'mail::subcopy\')',
      'If you have trouble clicking the button, copy the link.',
      '@endcomponent',
    ].join('\n')

    const { html, text } = renderMarkdownEmail(md, { name: 'Ada' }, {
      appName: 'Stacks',
      subject: 'Welcome',
    })

    // HTML checks
    expect(html).toContain('<!DOCTYPE html>')
    expect(html).toContain('<h1')
    expect(html).toContain('Welcome Ada!')
    expect(html).toContain('<strong')
    expect(html).toContain('<em>v1</em>')
    expect(html).toContain('<code')
    expect(html).toContain('<ul')
    expect(html).toContain('<ol')
    expect(html).toContain('<blockquote')
    expect(html).toContain('<pre')
    expect(html).toContain('const ok = true')
    expect(html).toContain('<th align="right"')
    expect(html).toContain('$29')
    expect(html).toContain('href="https://stacksjs.com/verify"')
    expect(html).toContain('background-color: #16a34a')
    expect(html).toContain('Verify Email')
    expect(html).toContain('424242')

    // Plain-text fallback checks
    expect(text).toContain('Welcome Ada!')
    expect(text).toContain('docs (https://stacksjs.com/docs)')
    expect(text).toContain('- Fast runtime')
    expect(text).toContain('1. Step one')
    expect(text).toContain('> Shipping great emails is easy.')
    expect(text).toContain('Verify Email: https://stacksjs.com/verify')
    expect(text).toContain('| Your verification code is 424242.')
    expect(text).not.toContain('<table')
  })

  it('renderMarkdownEmail supports dark mode, preheader, auto-contrast buttons, callouts, badges, and details tables', () => {
    const md = [
      '@component(\'mail::badge\', [\'tone\' => \'error\'])',
      'Incident',
      '@endcomponent',
      '',
      '# Database timeout',
      '',
      '@component(\'mail::details\')',
      'Project: HQ.training API',
      'Where: map (native',
      'Environment: production',
      '@endcomponent',
      '',
      '@component(\'mail::callout\', [\'tone\' => \'warning\', \'title\' => \'Heads up\'])',
      'Retries are paused.',
      '@endcomponent',
      '',
      '@component(\'mail::button\', [\'url\' => \'https://example.test/issues/1\', \'color\' => \'#f59e0b\'])',
      'Inspect issue',
      '@endcomponent',
    ].join('\n')

    const { html, text } = renderMarkdownEmail(md, undefined, {
      appName: 'BugHQ',
      subject: 'Database timeout',
      preheader: 'A new issue was captured in production.',
      eyebrow: 'A new issue was just captured.',
      badge: 'Error',
      badgeTone: 'error',
    })

    expect(html).toContain('color-scheme" content="light dark"')
    expect(html).toContain('@media (prefers-color-scheme: dark)')
    expect(html).toContain('A new issue was captured in production.')
    expect(html).toContain('A new issue was just captured.')
    expect(html).toContain('email-kv-table')
    expect(html).toContain('map (native)')
    expect(html).toContain('email-callout-warning')
    expect(html).toContain('Heads up')
    // Bright amber button gets dark accessible text automatically
    expect(html).toContain('background-color: #f59e0b; color: #111827;')
    expect(text).toContain('Where: map (native)')
    expect(text).toContain('[Heads up] Retries are paused.')
  })

  it('Mailable.markdown() populates both html and text when sent', async () => {
    class WelcomeMarkdownMail extends Mailable {
      build() {
        return this
          .to('ada@example.com')
          .subject('Hello Markdown')
          .markdown('# Hello {{ user }}\n\nWelcome aboard!', { user: 'Ada' })
      }
    }

    const prevDriver = mail.fake()
    try {
      const res = await new WelcomeMarkdownMail().send()
      expect(res.success).toBe(true)
      const captured = CaptureEmailDriver.last()!
      expect(captured.html).toContain('Hello Ada')
      expect(captured.text).toContain('Hello Ada')
      expect(captured.text).toContain('Welcome aboard!')
    }
    finally {
      mail.restoreDriver(prevDriver)
    }
  })
})

describe('Email: Queued Mailables (queue, later, shouldQueue)', () => {
  let prevDriver: string

  beforeEach(() => {
    CaptureEmailDriver.clear()
    prevDriver = mail.fake()
  })

  afterEach(() => {
    mail.restoreDriver(prevDriver)
  })

  it('Mailable.queue() routes to mail.queue() or mail.queueOn() with onQueue/onConnection', async () => {
    const queueOnSpy = spyOn(Mail.prototype, 'queueOn').mockResolvedValue(undefined)
    const queueSpy = spyOn(Mail.prototype, 'queue').mockResolvedValue(undefined)

    try {
      class DefaultQueuedMail extends Mailable {
        build() {
          return this.to('a@example.com').subject('Queued').text('Hi')
        }
      }

      const r1 = await new DefaultQueuedMail().queue()
      expect(r1.success).toBe(true)
      expect(r1.provider).toBe('queue')
      expect(queueSpy).toHaveBeenCalledTimes(1)

      const r2 = await new DefaultQueuedMail().onConnection('redis').queue('transactional')
      expect(r2.success).toBe(true)
      expect(queueOnSpy).toHaveBeenCalledTimes(1)
      expect(queueOnSpy.mock.calls[0][0]).toBe('transactional')
      expect(queueOnSpy.mock.calls[0][2]).toEqual({ connection: 'redis' })
    }
    finally {
      queueOnSpy.mockRestore()
      queueSpy.mockRestore()
    }
  })

  it('Mailable.later() routes to mail.later() with delay, queue, and connection', async () => {
    const laterSpy = spyOn(Mail.prototype, 'later').mockResolvedValue(undefined)
    try {
      class DelayedMail extends Mailable {
        build() {
          return this
            .to('b@example.com')
            .subject('Later')
            .text('Wait for it')
            .onQueue('digest')
            .onConnection('sqs')
        }
      }

      const res = await new DelayedMail().later(120)
      expect(res.success).toBe(true)
      expect(laterSpy).toHaveBeenCalledTimes(1)
      expect(laterSpy.mock.calls[0][0]).toBe(120)
      expect(laterSpy.mock.calls[0][2]).toEqual({ queue: 'digest', connection: 'sqs' })
    }
    finally {
      laterSpy.mockRestore()
    }
  })

  it('shouldQueue = true causes Mailable.send() to queue automatically unless immediate: true', async () => {
    const queueOnSpy = spyOn(Mail.prototype, 'queueOn').mockResolvedValue(undefined)
    try {
      class AutoQueuedMail extends Mailable {
        public shouldQueue = true

        build() {
          return this
            .to('c@example.com')
            .subject('Auto Queued')
            .text('Queued by default')
            .onQueue('priority-mail')
        }
      }

      const queuedResult = await new AutoQueuedMail().send()
      expect(queuedResult.success).toBe(true)
      expect(queuedResult.provider).toBe('queue')
      expect(queueOnSpy).toHaveBeenCalledTimes(1)
      expect(CaptureEmailDriver.count()).toBe(0)

      // immediate: true bypasses shouldQueue and sends synchronously
      const syncResult = await new AutoQueuedMail().send({ immediate: true })
      expect(syncResult.success).toBe(true)
      expect(CaptureEmailDriver.count()).toBe(1)
    }
    finally {
      queueOnSpy.mockRestore()
    }
  })
})

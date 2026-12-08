import { afterEach, describe, expect, it } from 'bun:test'
import process from 'node:process'
import { inlineCss } from '../src/css-inliner'
import { generateDkimKeyPair, signDkim, verifyDkim } from '../src/dkim'
import { FailoverEmailDriver } from '../src/drivers/failover'
import { RoundRobinEmailDriver } from '../src/drivers/round-robin'
import { Email, Mail } from '../src/email'
import { renderMarkdownEmail } from '../src/markdown'
import { buildListUnsubscribeHeaders, buildUnsubscribeUrl, createUnsubscribeToken, verifyUnsubscribeToken } from '../src/unsubscribe'

describe('Wave 3 email hardening', () => {
  const prevAppKey = process.env.APP_KEY
  const prevPrevKeys = process.env.APP_PREVIOUS_KEYS

  afterEach(() => {
    if (prevAppKey === undefined) delete process.env.APP_KEY
    else process.env.APP_KEY = prevAppKey
    if (prevPrevKeys === undefined) delete process.env.APP_PREVIOUS_KEYS
    else process.env.APP_PREVIOUS_KEYS = prevPrevKeys
  })

  it('escapes and validates markdown email theme values and uses single quotes in default fontFamily (#85)', () => {
    const rendered = renderMarkdownEmail('# Hello\n\nWorld', undefined, {
      theme: {
        primaryColor: 'red" onclick="alert(1)',
        fontFamily: 'Arial; background: url(javascript:alert(1))"><script>',
      },
    })
    expect(rendered.html).not.toContain('"Segoe UI"')
    expect(rendered.html).toContain('&#39;Segoe UI&#39;')
    expect(rendered.html).not.toContain('onclick="alert(1)"')
    expect(rendered.html).not.toContain('<script>')
  })

  it('prevents CSS attribute breakout and forged passthrough markers in css-inliner (#86)', () => {
    const html = `
      <style data-inline="false">.keep { color: red; }</style>
      <style>.x { bad"onclick="alert(1): 1; color: red" onmouseover="x(); }</style>
      <p class="x" style="font-family: 'Segoe UI'">\0STX_PASSTHROUGH_0\0</p>
    `
    const out = inlineCss(html)
    expect(out).not.toContain('onclick="alert(1)"')
    expect(out).not.toContain('onmouseover="x()"')
    expect(out).toContain('font-family: \'Segoe UI\'')
    // Forged static marker in body must NOT be replaced with the passthrough <style> block
    expect(out.match(/<style data-inline="false">/g)?.length).toBe(1)
  })

  it('blocks path traversal and escapes plain-text fallback in Email.renderTemplate (#87)', async () => {
    const mailObj = new Email({
      name: 'test',
      subject: 'Test',
      to: 'a@example.com',
      template: '../../package.json&"quoted"',
    })
    const rendered = await (mailObj as unknown as { renderTemplate: () => Promise<string> }).renderTemplate()
    expect(rendered).toBe('<p>../../package.json&amp;&quot;quoted&quot;</p>')
  })

  it('oversigns singleton headers in DKIM so prepended spoofed From:/Subject: fails verification (#88)', () => {
    const keys = generateDkimKeyPair()
    const raw = [
      'From: real@example.com',
      'To: bob@example.com',
      'Subject: Legit',
      'Date: Mon, 1 Jan 2026 00:00:00 +0000',
      'Message-ID: <1@example.com>',
      '',
      'Hello world',
    ].join('\r\n')
    const signed = signDkim(raw, { domain: 'example.com', selector: 's1', privateKey: keys.privateKey })
    expect(verifyDkim(signed, keys.publicKey).ok).toBe(true)

    const spoofedFrom = `From: evil@attacker.com\r\n${signed}`
    expect(verifyDkim(spoofedFrom, keys.publicKey).ok).toBe(false)

    const spoofedSubject = `Subject: Urgent Wire\r\n${signed}`
    expect(verifyDkim(spoofedSubject, keys.publicKey).ok).toBe(false)
  })

  it('deduplicates concurrent Mail.send() calls sharing an idempotencyKey (#103)', async () => {
    let calls = 0
    const mailer = new Mail({ defaultDriver: 'slow' })
    mailer.registerDriver('slow', {
      name: 'slow',
      send: async () => {
        calls++
        await Bun.sleep(25)
        return { success: true, message: 'sent', provider: 'slow', messageId: 'msg-1' }
      },
    } as any)

    const msg = { to: 'a@example.com', subject: 'Hi', text: 'body', idempotencyKey: `idem-w3-${crypto.randomUUID()}` }
    const [r1, r2, r3] = await Promise.all([mailer.send(msg), mailer.send(msg), mailer.send(msg)])
    expect(calls).toBe(1)
    expect(r1.success).toBe(true)
    expect(r2.success).toBe(true)
    expect(r3.success).toBe(true)
  })

  it('supports APP_PREVIOUS_KEYS rotation and rejects CRLF header injection in unsubscribe URLs (#119)', () => {
    process.env.APP_KEY = 'old-secret-key-at-least-16-chars'
    const token = createUnsubscribeToken('user@example.com', 3600)

    process.env.APP_KEY = 'new-secret-key-at-least-16-chars'
    process.env.APP_PREVIOUS_KEYS = 'old-secret-key-at-least-16-chars'
    const verified = verifyUnsubscribeToken(token)
    expect(verified.valid).toBe(true)
    expect(verified.email).toBe('user@example.com')

    expect(() => buildUnsubscribeUrl('user@example.com', 3600, {
      baseUrl: 'https://example.com\r\nBcc: evil@attacker.com',
    })).toThrow(/unsafe header characters/)
    expect(() => buildListUnsubscribeHeaders('user@example.com', 3600, {
      baseUrl: 'javascript:alert(1)',
    })).toThrow(/http/)
  })

  it('isolates lastErrors across concurrent Failover and RoundRobin sends (#119)', async () => {
    const failing = {
      name: 'fail1',
      send: async () => {
        await Bun.sleep(15)
        return { success: false, message: 'err-a', provider: 'fail1' }
      },
    }
    const failing2 = {
      name: 'fail2',
      send: async () => {
        await Bun.sleep(5)
        return { success: false, message: 'err-b', provider: 'fail2' }
      },
    }
    const failover = new FailoverEmailDriver([failing as any, failing2 as any])
    const [res1, res2] = await Promise.all([
      failover.send({ to: 'a@example.com', subject: '1' }),
      failover.send({ to: 'b@example.com', subject: '2' }),
    ])
    expect(res1.message).toBe('All failover email drivers failed (fail1: err-a; fail2: err-b)')
    expect(res2.message).toBe('All failover email drivers failed (fail1: err-a; fail2: err-b)')

    const rr = new RoundRobinEmailDriver([failing as any, failing2 as any])
    const [rr1, rr2] = await Promise.all([
      rr.send({ to: 'a@example.com', subject: '1' }),
      rr.send({ to: 'b@example.com', subject: '2' }),
    ])
    expect(rr1.message).toContain('fail1: err-a')
    expect(rr1.message).toContain('fail2: err-b')
    expect(rr2.message).toContain('fail1: err-a')
    expect(rr2.message).toContain('fail2: err-b')
  })
})

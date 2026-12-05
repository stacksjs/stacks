import type { EmailDriver, EmailMessage, EmailResult } from '@stacksjs/types'
import { describe, expect, test } from 'bun:test'
import { FailoverEmailDriver } from '../src/drivers/failover'
import { RoundRobinEmailDriver } from '../src/drivers/round-robin'
import { renderMarkdownEmail } from '../src/markdown'
import {
  inboxAttachmentBlocked,
  inboxAttachmentContentDisposition,
  inboxAttachmentContentType,
  inboxAttachmentName,
  InboxAttachmentRefusedError,
  withAttachmentVerdicts,
} from '../src/sdk/inbox-attachments'
import {
  assertEnvelopeAddress,
  assertHeaderSafeSubject,
  assertHeaderValue,
  filterStringHeaders,
  isHeaderName,
} from '../src/validation'

function makeStubDriver(
  name: string,
  handler: (msg: EmailMessage) => Promise<EmailResult> | EmailResult,
): EmailDriver {
  return {
    name,
    send: async (msg: EmailMessage) => handler(msg),
  }
}

const SAMPLE_MSG: EmailMessage = {
  from: { address: 'sender@example.com' },
  to: 'user@example.com',
  subject: 'Hello',
  text: 'Hi',
}

describe('@stacksjs/email deep edge cases — Markdown email rendering', () => {
  test('escapes raw HTML/XSS vectors and blocks javascript:, data:, and vbscript: URLs in links, images, and buttons', () => {
    const md = [
      '# Welcome <script>alert("xss")</script>',
      '',
      'Click [evil](javascript:alert(1)) or [mixed](  JaVaScRiPt:void(0)  ) or [data](data:text/html,<script>1</script>) or [vb](vbscript:msgbox(1)).',
      '',
      'Safe [https](https://example.com/a?x=1&y=2) and [mail](mailto:hi@example.com) and [tel](tel:+14155551234).',
      '',
      '![<img onerror=alert(1)>](javascript:alert(2))',
      '',
      `@component('mail::button', ['url' => 'javascript:evil()'])`,
      '<b>Click</b>',
      '@endcomponent',
    ].join('\n')

    const { html } = renderMarkdownEmail(md, undefined, {
      appName: '<Acme & Co>',
      appUrl: 'javascript:alert(3)',
      subject: '<script>s</script>',
    })

    expect(html).not.toContain('<script>')
    expect(html).not.toContain('javascript:')
    expect(html).not.toContain('vbscript:')
    expect(html).not.toContain('data:text/html')
    expect(html).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;')
    expect(html).toContain('&lt;Acme &amp; Co&gt;')
    expect(html).toContain('href="#"')
    expect(html).toContain('href="https://example.com/a?x=1&amp;y=2"')
    expect(html).toContain('href="mailto:hi@example.com"')
    expect(html).toContain('href="tel:+14155551234"')
  })

  test('renders tables, nested blockquotes, code fences, unclosed fences, CRLF, empty input, and $-characters in components', () => {
    // Empty and whitespace-only inputs
    expect(renderMarkdownEmail('', undefined, { wrapLayout: false })).toEqual({ html: '', text: '' })
    expect(renderMarkdownEmail('   \r\n\r\n   ', undefined, { wrapLayout: false })).toEqual({ html: '', text: '' })

    // CRLF normalization, GFM table alignments, blockquotes, fenced code, and unclosed fence
    const crlfMd = [
      '| Item | Qty | Price |',
      '|:---|---:|:---:|',
      '| Widget | 2 | $10 |',
      '',
      '> Quoted **bold** text',
      '> Second line',
      '',
      '```ts',
      'const x = a < b && c > d',
      '```',
      '',
      '```',
      'unclosed <fence> line 1',
      'unclosed line 2',
    ].join('\r\n')

    const rendered = renderMarkdownEmail(crlfMd, undefined, { wrapLayout: false })
    expect(rendered.html).toContain('text-align: left')
    expect(rendered.html).toContain('text-align: right')
    expect(rendered.html).toContain('text-align: center')
    expect(rendered.html).toContain('<blockquote')
    expect(rendered.html).toContain('const x = a &lt; b &amp;&amp; c &gt; d')
    expect(rendered.html).toContain('unclosed &lt;fence&gt; line 1\nunclosed line 2')
    expect(rendered.text).toContain('Item | Qty | Price')
    expect(rendered.text).toContain('> Quoted bold text')

    // Regression: `$&` and `$$` inside `@component` must NOT trigger String.replace substitution bugs
    const dollarMd = [
      `@component('mail::panel')`,
      'Refund $& and credit $$50 on order {{ order.id }}',
      '@endcomponent',
    ].join('\n')
    const dollarRes = renderMarkdownEmail(dollarMd, { order: { id: 99 } }, { wrapLayout: false })
    expect(dollarRes.html).not.toContain('@@MAILCOMPONENT')
    expect(dollarRes.html).toContain('Refund $&amp; and credit $$50 on order 99')
    expect(dollarRes.text).not.toContain('@@MAILCOMPONENT')
    expect(dollarRes.text).toContain('Refund $& and credit $$50 on order 99')
  })
})

describe('@stacksjs/email deep edge cases — Failover & RoundRobin drivers', () => {
  test('FailoverEmailDriver handles 0 drivers, all-fail (throws & unsuccessful), partial recovery, and error reset', async () => {
    const empty = new FailoverEmailDriver([])
    const emptyRes = await empty.send(SAMPLE_MSG)
    expect(emptyRes.success).toBe(false)
    expect(emptyRes.message).toContain('no configured drivers')

    let failFirst = true
    const calls: string[] = []
    const d1 = makeStubDriver('primary', () => {
      calls.push('primary')
      if (failFirst)
        throw new Error('ECONNRESET')
      return { success: true, provider: 'primary', message: 'ok' }
    })
    const d2 = makeStubDriver('secondary', () => {
      calls.push('secondary')
      return { success: false, provider: 'secondary', message: 'rate limited' }
    })
    const d3 = makeStubDriver('tertiary', () => {
      calls.push('tertiary')
      return { success: true, provider: 'tertiary', message: 'sent' }
    })

    const failover = new FailoverEmailDriver([d1, d2, d3], { name: 'custom-failover' })
    expect(failover.getDrivers()).toHaveLength(3)

    // Primary throws, secondary returns false, tertiary succeeds
    const r1 = await failover.send(SAMPLE_MSG)
    expect(r1).toMatchObject({ success: true, provider: 'tertiary' })
    expect(calls).toEqual(['primary', 'secondary', 'tertiary'])
    expect(failover.getLastErrors()).toEqual([
      { driver: 'primary', message: 'ECONNRESET' },
      { driver: 'secondary', message: 'rate limited' },
    ])

    // Primary recovers -> stops at primary and clears previous lastErrors
    failFirst = false
    calls.length = 0
    const r2 = await failover.send(SAMPLE_MSG)
    expect(r2).toMatchObject({ success: true, provider: 'primary' })
    expect(calls).toEqual(['primary'])
    expect(failover.getLastErrors()).toEqual([])

    // All drivers fail -> aggregates all driver error messages
    const allFail = new FailoverEmailDriver([
      makeStubDriver('a', () => ({ success: false, provider: 'a', message: '' })),
      makeStubDriver('b', () => {
        throw 'raw string boom'
      }),
    ])
    const r3 = await allFail.send(SAMPLE_MSG)
    expect(r3.success).toBe(false)
    expect(r3.message).toContain('a: Driver returned unsuccessful result')
    expect(r3.message).toContain('b: raw string boom')
  })

  test('RoundRobinEmailDriver handles 0 drivers, negative/overflow startIndex, wrap-around rotation, and mid-rotation fallback', async () => {
    const empty = new RoundRobinEmailDriver([])
    expect((await empty.send(SAMPLE_MSG)).success).toBe(false)
    empty.resetIndex(5)
    expect(empty.getNextIndex()).toBe(0)

    const order: string[] = []
    let failB = false
    const drivers = [
      makeStubDriver('A', () => {
        order.push('A')
        return { success: true, provider: 'A', message: 'ok' }
      }),
      makeStubDriver('B', () => {
        order.push('B')
        if (failB)
          throw new Error('B down')
        return { success: true, provider: 'B', message: 'ok' }
      }),
      makeStubDriver('C', () => {
        order.push('C')
        return { success: true, provider: 'C', message: 'ok' }
      }),
    ]

    // Negative startIndex wraps safely: -1 mod 3 === 2 ('C')
    const rr = new RoundRobinEmailDriver(drivers, { startIndex: -1 })
    expect(rr.getNextIndex()).toBe(2)

    expect((await rr.send(SAMPLE_MSG)).provider).toBe('C') // index 2 -> next 0
    expect((await rr.send(SAMPLE_MSG)).provider).toBe('A') // index 0 -> next 1

    // B fails -> rotates to C for this send; next send starts at index 2 ('C')
    failB = true
    expect((await rr.send(SAMPLE_MSG)).provider).toBe('C')
    expect(rr.getLastErrors()).toEqual([{ driver: 'B', message: 'B down' }])
    expect(rr.getNextIndex()).toBe(2)

    // resetIndex with negative/large value wraps cleanly
    rr.resetIndex(-4) // (-4 % 3 + 3) % 3 = 2
    expect(rr.getNextIndex()).toBe(2)
    rr.resetIndex(7) // 7 % 3 = 1
    expect(rr.getNextIndex()).toBe(1)

    // All drivers fail
    const allDown = new RoundRobinEmailDriver([
      makeStubDriver('x', () => ({ success: false, provider: 'x', message: 'errX' })),
      makeStubDriver('y', () => ({ success: false, provider: 'y', message: 'errY' })),
    ])
    const failed = await allDown.send(SAMPLE_MSG)
    expect(failed.success).toBe(false)
    expect(failed.message).toContain('x: errX; y: errY')
  })
})

describe('@stacksjs/email deep edge cases — inbox-attachments & CRLF header guards', () => {
  test('inbox-attachments sanitizes traversal, control chars, invalid URI escapes, RFC5987 Content-Disposition, and refusal errors', () => {
    const prefix = 'mailboxes/example.com/a/msg-1/attachments/'

    // Path traversal (raw and URI-encoded), Windows backslashes, control chars, invalid %ZZ, length cap
    expect(inboxAttachmentName(`${prefix}%2e%2e%2f%2e%2e%2fetc%2fpasswd`, prefix)).toBe('.._.._etc_passwd')
    expect(inboxAttachmentName(`${prefix}..\\..\\secret.txt`, prefix)).toBe('.._.._secret.txt')
    expect(inboxAttachmentName(`${prefix}\x00\x07\x1F\x7F`, prefix)).toBe('attachment')
    expect(inboxAttachmentName(`${prefix}bad%ZZname.pdf`, prefix)).toBe('bad%ZZname.pdf')
    expect(inboxAttachmentName(`${prefix}${'a'.repeat(300)}.txt`, prefix).length).toBe(240)

    // RFC 5987 Content-Disposition blocks quotes, backslashes, CRLF, and encodes special chars ' ( )
    const cd = inboxAttachmentContentDisposition(`report "Q1" (final)'s\r\nX-Injected: 1.pdf`)
    expect(cd).not.toContain('\r')
    expect(cd).not.toContain('\n')
    expect(cd).toContain(`filename="report _Q1_ (final)'sX-Injected: 1.pdf"`)
    expect(cd).toContain('%28final%29%27s%0D%0A')

    // Non-ASCII only filename falls back to "attachment" for ASCII parameter
    const emojiCd = inboxAttachmentContentDisposition('🎉🚀')
    expect(emojiCd).toStartWith('attachment; filename="attachment"; filename*=UTF-8\'\'')

    // Content-Type validation rejects CRLF/invalid types
    expect(inboxAttachmentContentType('image/png; name="x"')).toBe('image/png')
    expect(inboxAttachmentContentType('invalid type')).toBe('application/octet-stream')
    expect(inboxAttachmentContentType(undefined)).toBe('application/octet-stream')

    // InboxAttachmentRefusedError default vs custom message
    const defErr = new InboxAttachmentRefusedError()
    expect(defErr).toBeInstanceOf(Error)
    expect(defErr.name).toBe('InboxAttachmentRefusedError')
    expect(defErr.code).toBe('ATTACHMENT_REFUSED')
    expect(defErr.status).toBe(403)
    expect(defErr.message).toBe('This attachment was blocked by the malware scanner.')

    const customErr = new InboxAttachmentRefusedError('Blocked by custom AV policy')
    expect(customErr.message).toBe('Blocked by custom AV policy')
    expect(customErr.status).toBe(403)

    // Verdict helpers mark infected/suspicious/withheld and append withheld entries not stored
    expect(inboxAttachmentBlocked({ virusVerdict: 'fail' }, 'a.pdf')).toBe(true)
    expect(inboxAttachmentBlocked({ infected: true }, 'a.pdf')).toBe(true)
    expect(inboxAttachmentBlocked({ attachments: [{ name: 'b.exe', verdict: 'suspicious' }] }, 'b.exe')).toBe(true)
    expect(inboxAttachmentBlocked({ attachments: [{ name: 'b.exe', verdict: 'suspicious' }] }, 'a.pdf')).toBe(false)

    const annotated = withAttachmentVerdicts(
      [{ id: '1', name: 'ok.pdf', size: 10 }, { id: '2', name: 'bad.zip', size: 20 }],
      {
        attachments: [
          { name: 'bad.zip', verdict: 'infected' },
          { name: 'dropped.exe', withheld: true, size: -5 },
        ],
      },
    )
    expect(annotated).toEqual([
      { id: '1', name: 'ok.pdf', size: 10 },
      { id: '2', name: 'bad.zip', size: 20, blocked: true },
      { id: '', name: 'dropped.exe', size: 0, blocked: true },
    ])
  })

  test('CRLF and control-char header injection guards reject every injection vector', () => {
    // Envelope addresses
    expect(() => assertEnvelopeAddress('alice+tag@example.com', 'to')).not.toThrow()
    for (const bad of [
      'alice@example.com\r\nBcc: attacker@evil.com',
      'alice@example.com\nBcc: attacker@evil.com',
      'alice@example.com\0',
      'Alice <alice@example.com>',
      '"alice"@example.com',
      'a\\b@example.com',
      'no-at-sign',
      'two@@example.com',
      '',
      123,
    ]) {
      expect(() => assertEnvelopeAddress(bad, 'to')).toThrow(/Email to address/)
    }

    // Subject & header values
    expect(() => assertHeaderSafeSubject('Normal Subject — 2026')).not.toThrow()
    expect(() => assertHeaderSafeSubject('Hello\r\nBcc: evil@x.com')).toThrow()
    expect(() => assertHeaderSafeSubject('Hello\nInjected: 1')).toThrow()
    expect(() => assertHeaderSafeSubject('Hello\0World')).toThrow()
    expect(() => assertHeaderValue('safe-value', 'Reply-To')).not.toThrow()
    expect(() => assertHeaderValue('val\r\nX-Evil: 1', 'Reply-To')).toThrow()

    // Header names & filtering
    expect(isHeaderName('X-Custom-Header_1')).toBe(true)
    expect(isHeaderName('Bad:Name')).toBe(false)
    expect(isHeaderName('Bad Name')).toBe(false)
    expect(isHeaderName('Bad\r\nName')).toBe(false)
    expect(isHeaderName('')).toBe(false)

    expect(filterStringHeaders(undefined)).toBeUndefined()
    expect(filterStringHeaders({
      'X-Good': 'ok',
      'X-CRLF': 'a\r\nBcc: evil@x.com',
      'X-Nul': 'a\0b',
      'Bad Header': 'val',
      'Colon:Header': 'val',
    })).toEqual({ 'X-Good': 'ok' })
    expect(filterStringHeaders({ 'Bad:Name': 'val', 'X-LF': 'a\nb' })).toBeUndefined()
  })
})

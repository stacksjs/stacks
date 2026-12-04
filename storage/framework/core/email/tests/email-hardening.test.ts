import { Buffer } from 'node:buffer'
import { describe, expect, it } from 'bun:test'
import { StacksMailDriver } from '../src/drivers/stacks-mail'
import { buildMimeMessage } from '../src/mime'
import { templateByName, templateExists } from '../src/template'

describe('email hardening', () => {
  it('blocks path traversal in template names', async () => {
    expect(templateExists('../../package.json')).toBe(false)
    expect(templateExists('/etc/passwd')).toBe(false)
    expect(templateExists('foo\0bar')).toBe(false)
    const rendered = await templateByName('../../../package.json')
    expect(rendered).toEqual({ html: '', text: '' })
  })

  it('rejects protected MIME headers in customHeaders', () => {
    for (const name of ['From', 'To', 'Cc', 'Bcc', 'Subject', 'Content-Type', 'MIME-Version']) {
      expect(() => buildMimeMessage({
        from: 'sender@example.com',
        to: 'to@example.com',
        subject: 'Hello',
        text: 'Hi',
        customHeaders: { [name]: 'injected' },
      })).toThrow(/protected MIME header/i)
    }
  })

  it('encodes non-ASCII attachment filenames cleanly without escaping quotes before base64', () => {
    const raw = buildMimeMessage({
      from: 'sender@example.com',
      to: 'to@example.com',
      subject: 'File',
      text: 'See attached',
      attachments: [{ filename: 'résumé "2026".pdf', content: 'pdf-bytes', contentType: 'application/pdf' }],
    })
    const expectedEncoded = `=?UTF-8?B?${Buffer.from('résumé "2026".pdf', 'utf-8').toString('base64')}?=`
    expect(raw).toContain(`filename="${expectedEncoded}"`)
  })

  it('emits an empty header/body separator when neither html nor text is provided', () => {
    const raw = buildMimeMessage({
      from: 'sender@example.com',
      to: 'to@example.com',
      subject: 'Empty',
    })
    expect(raw).toContain('Content-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: 7bit\r\n')
  })

  it('filters unsafe headers and ignores non-positive STACKS_MAIL_TIMEOUT_MS in StacksMailDriver', () => {
    const prevTimeout = process.env.STACKS_MAIL_TIMEOUT_MS
    process.env.STACKS_MAIL_TIMEOUT_MS = 'not-a-number'
    try {
      const driver = new StacksMailDriver({ apiUrl: 'https://mail.example.com', fallbackToSmtp: false })
      const payload = driver.payload({
        from: { address: 'a@example.com' },
        to: 'b@example.com',
        subject: 'Hi',
        text: 'Hello',
        headers: {
          'X-Safe': 'ok',
          'X-Injected': 'bad\r\nBcc: evil@example.com',
        },
      }, '<p>Hello</p>', 'Hello from template')

      expect(payload.headers).toEqual({ 'X-Safe': 'ok' })
      expect(payload.text).toBe('Hello from template')
    }
    finally {
      if (prevTimeout === undefined) delete process.env.STACKS_MAIL_TIMEOUT_MS
      else process.env.STACKS_MAIL_TIMEOUT_MS = prevTimeout
    }
  })
})

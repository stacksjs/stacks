import { afterEach, describe, expect, it } from 'bun:test'
import { Buffer } from 'node:buffer'
import { config } from '@stacksjs/config'
import { MailgunDriver } from '../src/drivers/mailgun'
import { MailtrapDriver } from '../src/drivers/mailtrap'
import { SendGridDriver } from '../src/drivers/sendgrid'
import { SESDriver } from '../src/drivers/ses'
import { SMTPDriver } from '../src/drivers/smtp'
import { buildMimeMessage, encodeAddressHeader } from '../src/mime'

const decode = (words: string) => words.split(' ').map(word => Buffer.from(word.replace(/^=\?UTF-8\?B\?|\?=$/g, ''), 'base64').toString('utf-8')).join('')

describe('non-ASCII display names', () => {
  it('are encoded, and the address is not', () => {
    const encoded = encodeAddressHeader('José <jose@example.com>')
    expect(encoded).toMatch(/^=\?UTF-8\?B\?[^ ]+\?= <jose@example\.com>$/)
    expect(decode(encoded.replace(/ <.*/, ''))).toBe('José')
  })

  it('are unquoted first, because an encoded word is not allowed in quotes', () => {
    const encoded = encodeAddressHeader('"Müller, \\"Jo\\" José" <m@example.com>, "Smith, John" <s@example.com>, plain@example.com')
    const [first, ...rest] = encoded.split(', ')
    expect(decode(first!.replace(/ <.*/, ''))).toBe('Müller, "Jo" José')
    expect(rest.join(', ')).toBe('"Smith, John" <s@example.com>, plain@example.com')
  })

  it('leave an ASCII header exactly as it was', () => {
    const header = '"Smith, John" <s@example.com>,  Ada <a@example.com>'
    expect(encodeAddressHeader(header)).toBe(header)
  })

  it('never put a raw non-ASCII byte in the message headers', () => {
    const message = buildMimeMessage({ from: 'Zoë <z@example.com>', to: '你好 <n@example.com>', cc: `${'é'.repeat(80)} <c@example.com>`, replyTo: '"Ünal, A" <u@example.com>', subject: 'Olá', text: 'hi' })
    const headers = message.slice(0, message.indexOf('\r\n\r\n'))
    // eslint-disable-next-line no-control-regex
    expect(headers).toMatch(/^[\x00-\x7F]*$/)
    for (const word of headers.match(/=\?UTF-8\?B\?[^?]*\?=/g)!)
      expect(word.length).toBeLessThanOrEqual(75)
  })

  it('are encoded for SES, which refuses them otherwise', async () => {
    const driver = new SESDriver()
    let sent: any
    ;(driver as any).getClient = async () => ({ sendEmail: async (input: unknown) => { sent = input; return { MessageId: 'm' } } })
    const result = await driver.send({ from: { name: 'Zoë', address: 'z@example.com' }, to: [{ name: 'José', address: 'j@example.com' }], subject: 'Hi', text: 'hi' })
    expect(result.success).toBe(true)
    expect(sent.FromEmailAddress).toStartWith('=?UTF-8?B?')
    expect(sent.Destination.ToAddresses[0]).toEndWith('?= <j@example.com>')
  })
})

describe('an image embedded in the body', () => {
  const message = {
    from: { name: 'Ada', address: 'a@example.com' },
    to: ['b@example.com'],
    subject: 'Hi',
    html: '<img src="cid:logo">',
    attachments: [{ filename: 'logo.png', content: 'x', contentType: 'image/png', cid: '<logo>' }, { filename: 'terms.pdf', content: 'y' }],
  }

  it('is sent inline by SendGrid, Mailtrap and Mailgun, not as a loose attachment', async () => {
    for (const Driver of [SendGridDriver, MailtrapDriver]) {
      const driver = new Driver()
      let payload: any
      ;(driver as any).sendWithRetry = async (body: unknown) => { payload = body; return {} }
      expect((await driver.send(message)).success).toBe(true)
      expect(payload.attachments[0]).toMatchObject({ disposition: 'inline', content_id: 'logo' })
      expect(payload.attachments[1].content_id).toBeUndefined()
      expect(payload.attachments[1].disposition).not.toBe('inline')
    }

    const mailgun = new MailgunDriver()
    let form: FormData | undefined
    ;(mailgun as any).sendWithRetry = async (body: FormData) => { form = body; return { id: 'm' } }
    expect((await mailgun.send(message)).success).toBe(true)
    expect((form!.getAll('inline') as unknown as File[]).map(file => file.name)).toEqual(['logo'])
    expect((form!.getAll('attachment') as unknown as File[]).map(file => file.name)).toEqual(['terms.pdf'])
  })
})

describe('port 465', () => {
  const original = config.services?.smtp
  afterEach(() => { config.services.smtp = original })
  const encryption = (smtp: Record<string, unknown>) => {
    config.services.smtp = { host: 'smtp.example.com', username: 'u', password: 'p', ...smtp } as any
    return (new SMTPDriver() as any).getConfig().encryption
  }

  it('is TLS from the first byte when encryption is "tls"', () => {
    expect(encryption({ port: 465, encryption: 'tls' })).toBe('ssl')
    expect(encryption({ port: 587, encryption: 'tls' })).toBe('starttls')
    expect(encryption({ port: 465, encryption: 'starttls' })).toBe('starttls')
  })
})

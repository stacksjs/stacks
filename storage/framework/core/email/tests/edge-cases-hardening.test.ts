import type { EmailMessage, EmailResult } from '@stacksjs/types'
import { describe, expect, test } from 'bun:test'
import { inlineCss } from '../src/css-inliner'
import { generateDkimKeyPair, signDkim, verifyDkim } from '../src/dkim'
import { BaseEmailDriver } from '../src/drivers/base'
import { inboundAttachmentName, inboundMessageStorageId, sesMarkedInfected } from '../src/inbound-parser'
import { inboundMailboxRecipient, inboxMailboxPath, inboxMessagePath, InvalidInboxMailboxError, InvalidInboxPathError } from '../src/inbox-mailbox'
import { buildMimeMessage, encodeRfc2047IfNeeded } from '../src/mime'
import { extractEmailPreview } from '../src/mime-preview'

class InspectableDriver extends BaseEmailDriver {
  public name = 'inspectable'
  public async send(message: EmailMessage): Promise<EmailResult> {
    this.validateMessage(message)
    return { success: true, provider: this.name, message: 'ok' }
  }

  public testFormat(addresses: Parameters<BaseEmailDriver['formatAddressList']>[0]): string[] {
    return this.formatAddressList(addresses)
  }
}

describe('@stacksjs/email hardening — MIME builder, CRLF guards & encoding', () => {
  test('blocks CRLF injection, protected header overrides, malformed Message-ID domain, and inline CID injection', () => {
    const base = { from: 'a@example.com', to: 'b@example.com', subject: 'Hi', text: 'Body' }

    expect(() => buildMimeMessage({ ...base, subject: 'Hi\r\nBcc: evil@x.com' })).toThrow()
    expect(() => buildMimeMessage({ ...base, to: 'b@example.com\nCc: evil@x.com' })).toThrow()
    expect(() => buildMimeMessage({ ...base, replyTo: 'r@example.com\0' })).toThrow()
    expect(() => buildMimeMessage({ ...base, messageIdDomain: 'evil.com> <spoof@x.com' })).toThrow()
    expect(() => buildMimeMessage({ ...base, customHeaders: { Bcc: 'evil@x.com' } })).toThrow(/protected MIME header/)
    expect(() => buildMimeMessage({ ...base, customHeaders: { 'Content-Type': 'text/html' } })).toThrow(/protected MIME header/)
    expect(() => buildMimeMessage({ ...base, customHeaders: { 'X-Bad Name': 'val' } })).toThrow()
    expect(() => buildMimeMessage({ ...base, customHeaders: { 'X-Ok': 'v\r\nBcc: evil@x.com' } })).toThrow()
    expect(() => buildMimeMessage({
      ...base,
      attachments: [{ filename: 'logo.png', content: 'png', cid: 'logo><injected@x' }],
    })).toThrow(/content-id/)
  })

  test('normalizes bare LF in 7bit bodies, wraps quoted-printable/base64, encodes RFC 2047, and nests RFC 2387 parts', () => {
    // 7bit pure-ASCII with bare LF must emit CRLF (no bare LF anywhere in wire bytes)
    const plain = buildMimeMessage({
      from: 'a@example.com',
      to: 'b@example.com',
      subject: 'Plain ASCII',
      text: 'Line 1\nLine 2\rLine 3',
    })
    expect(plain).toContain('Content-Transfer-Encoding: 7bit\r\n\r\nLine 1\r\nLine 2\r\nLine 3')
    expect(plain.replace(/\r\n/g, '')).not.toContain('\n')

    // Non-ASCII subject uses RFC 2047 base64; non-ASCII & >998-char lines trigger quoted-printable
    const longAscii = 'a'.repeat(1005)
    const qp = buildMimeMessage({
      from: 'a@example.com',
      to: 'b@example.com',
      subject: 'Café résumé — 你好',
      text: `Trailing space \nEquals=Sign\n${longAscii}`,
    })
    expect(qp).toContain('Subject: =?UTF-8?B?')
    expect(qp).toContain('Content-Transfer-Encoding: quoted-printable')
    expect(qp).toContain('Trailing space=20\r\n')
    expect(qp).toContain('Equals=3DSign\r\n')
    expect(encodeRfc2047IfNeeded('Pure ASCII')).toBe('Pure ASCII')

    // Combined inline CID + regular attachment builds multipart/mixed -> multipart/related -> multipart/alternative
    const nested = buildMimeMessage({
      from: 'a@example.com',
      to: 'b@example.com',
      subject: 'Full MIME',
      text: 'Hello',
      html: '<p>Hello <img src="cid:logo@example.com"></p>',
      attachments: [
        { filename: 'logo.png', content: new Uint8Array(120).fill(65), contentType: 'image/png', cid: 'cid:logo@example.com' },
        { filename: 'report "Q1".pdf', content: 'PDF-DATA', contentType: 'application/pdf' },
      ],
    })
    expect(nested).toContain('Content-Type: multipart/mixed; boundary="')
    expect(nested).toContain('Content-Type: multipart/related; boundary="')
    expect(nested).toContain('Content-Type: multipart/alternative; boundary="')
    expect(nested).toContain('Content-ID: <logo@example.com>')
    expect(nested).toContain('filename="report \\"Q1\\".pdf"')
    // Boundaries are unique across consecutive calls
    const nested2 = buildMimeMessage({ from: 'a@example.com', to: 'b@example.com', subject: 'Full MIME', text: 'a', html: '<p>a</p>' })
    const b1 = nested.match(/boundary="([^"]+)"/)?.[1]
    const b2 = nested2.match(/boundary="([^"]+)"/)?.[1]
    expect(b1).toBeTruthy()
    expect(b1).not.toBe(b2)
  })
})

describe('@stacksjs/email hardening — MIME preview & double-decode / nesting safety', () => {
  test('extractEmailPreview does not double-decode QP, base64, or 7bit bodies and caps deep multipart nesting', () => {
    // Quoted-printable encoding a literal `=41` (`=3D41`) must stay `=41`, NOT decode twice into `A`
    const qpRaw = [
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: quoted-printable',
      '',
      'Token=3D41 and price=3D20',
    ].join('\r\n')
    expect(extractEmailPreview(qpRaw)).toBe('Token=41 and price=20')

    // Base64 body containing `=41` must NOT be passed through QP decoder
    const b64Raw = [
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from('Formula a=41 and b=3D20').toString('base64'),
    ].join('\r\n')
    expect(extractEmailPreview(b64Raw)).toBe('Formula a=41 and b=3D20')

    // 7bit URL query containing `=3D` must stay intact
    const sevenBitRaw = [
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: 7bit',
      '',
      'Visit https://example.com?x=3D&y=20',
    ].join('\r\n')
    expect(extractEmailPreview(sevenBitRaw)).toBe('Visit https://example.com?x=3D&y=20')

    // Deeply nested multipart (60 levels) terminates cleanly without stack overflow
    let deep = 'Content-Type: text/plain\r\n\r\nLeaf text'
    for (let i = 0; i < 60; i++) {
      deep = `Content-Type: multipart/mixed; boundary="b${i}"\r\n\r\n--b${i}\r\n${deep}\r\n--b${i}--`
    }
    expect(() => extractEmailPreview(deep)).not.toThrow()
  })
})

describe('@stacksjs/email hardening — DKIM, inbound safety, CSS inliner & RFC 5322 addresses', () => {
  test('DKIM rejects dot-only/double-dot DNS names, expired/tampered tags, and malformed public keys without throwing', () => {
    const keys = generateDkimKeyPair()
    const raw = 'From: a@example.com\r\nTo: b@example.com\r\nSubject: Test\r\n\r\nHello world\r\n'

    for (const badDomain of ['', '.', '..', 'a..b.com', '.example.com']) {
      expect(() => signDkim(raw, { domain: badDomain, selector: 's1', privateKey: keys.privateKey })).toThrow('plain DNS names')
    }
    for (const badSelector of ['', '.', '..', 'a..b', '.sel']) {
      expect(() => signDkim(raw, { domain: 'example.com', selector: badSelector, privateKey: keys.privateKey })).toThrow('plain DNS names')
    }

    const signed = signDkim(raw, { domain: 'example.com', selector: 's1', privateKey: keys.privateKey })
    expect(verifyDkim(signed, 'not-a-pem-key')).toMatchObject({ ok: false, reason: 'invalid public key' })
    expect(verifyDkim(raw, keys.publicKey)).toEqual({ ok: false, reason: 'no signature' })

    // Expired x= tag, wrong version, wrong algorithm, unsigned From
    const expired = signed.replace('v=1;', 'v=1; x=1000;')
    expect(verifyDkim(expired, keys.publicKey)).toMatchObject({ ok: false, reason: 'signature has expired' })
    expect(verifyDkim(signed.replace('v=1;', 'v=2;'), keys.publicKey)).toMatchObject({ ok: false, reason: 'unsupported DKIM version' })
    expect(verifyDkim(signed.replace('a=rsa-sha256;', 'a=rsa-sha1;'), keys.publicKey)).toMatchObject({ ok: false, reason: 'unsupported DKIM algorithm' })
    expect(verifyDkim(signed.replace('a=rsa-sha256;', 'a=ed25519-sha256;'), keys.publicKey)).toMatchObject({ ok: false, reason: 'the signature does not match' })
    expect(verifyDkim(signed.replace('c=relaxed/relaxed;', 'c=simple/simple;'), keys.publicKey)).toMatchObject({ ok: false, reason: 'unsupported DKIM canonicalization' })
    expect(verifyDkim(signed.replace(/h=[^;]+;/, 'h=subject;'), keys.publicKey)).toMatchObject({ ok: false, reason: 'From header is not signed' })
  })

  test('inbound attachment/message/mailbox path sanitizers reject traversal, dot names, and cross-domain spoofing', () => {
    expect(inboundAttachmentName('.', 0)).toBe('attachment-1')
    expect(inboundAttachmentName('..', 2)).toBe('attachment-3')
    expect(inboundAttachmentName('\u0000\u001F', 1)).toBe('attachment-2')
    expect(inboundAttachmentName('../../etc/passwd', 0)).toBe('.._.._etc_passwd')

    expect(() => inboundMessageStorageId('')).toThrow(TypeError)
    expect(() => inboundMessageStorageId('.')).toThrow(TypeError)
    expect(() => inboundMessageStorageId('..')).toThrow(TypeError)
    expect(inboundMessageStorageId('msg/123')).toBe('msg_123')
    expect(sesMarkedInfected({ virusVerdict: 'fail' })).toBe(true)
    expect(sesMarkedInfected({ virusVerdict: 'PASS' })).toBe(false)

    expect(inboundMailboxRecipient('alice..bob@example.com', 'example.com')).toBeNull()
    expect(inboundMailboxRecipient('alice@evil.com', 'example.com')).toBeNull()
    expect(() => inboxMailboxPath('bad..user@example.com', 'example.com')).toThrow(InvalidInboxMailboxError)

    const mb = inboxMailboxPath('alice', 'example.com')
    expect(inboxMessagePath(`${mb.prefix}/msg-1.eml`, mb)).toBe('mailboxes/example.com/alice/msg-1.eml')
    expect(() => inboxMessagePath(`${mb.prefix}/../bob/msg.eml`, mb)).toThrow(InvalidInboxPathError)
    expect(() => inboxMessagePath(`${mb.prefix}/msg\\1.eml`, mb)).toThrow(InvalidInboxPathError)
    expect(() => inboxMessagePath(`${mb.prefix}/msg\u0000.eml`, mb)).toThrow(InvalidInboxPathError)
    expect(() => inboxMessagePath('mailboxes/example.com/bob/msg.eml', mb)).toThrow(InvalidInboxPathError)
  })

  test('CSS inliner preserves unclosed rule values, keeps media queries, and protects data-inline="false"', () => {
    // Unclosed CSS block must not truncate the last char of `red` into `re`
    const unclosed = '<style>.btn { color: red</style><a class="btn">Go</a>'
    const out = inlineCss(unclosed)
    expect(out).toContain('color:red !important;')
    expect(out).not.toContain('color:re ')

    // data-inline="false" stays untouched, @media stays in <style>, inline style overrides
    const mixed = [
      '<head>',
      '<style data-inline="false">.keep { color: green; }</style>',
      '<style>.card { color: blue; } @media (max-width: 600px) { .card { width: 100%; } }</style>',
      '</head>',
      '<body><div class="card" style="color: black">Hi</div></body>',
    ].join('')
    const inlined = inlineCss(mixed)
    expect(inlined).toContain('<style data-inline="false">.keep { color: green; }</style>')
    expect(inlined).toContain('@media (max-width: 600px)')
    expect(inlined).toContain('style="color:blue !important;color: black;"')
  })

  test('BaseEmailDriver quotes RFC 5322 special display names and rejects CRLF in address names', async () => {
    const driver = new InspectableDriver()
    expect(driver.testFormat([
      { name: 'Smith, John', address: 'john@example.com' },
      { name: 'Ada "The First" \\ Lovelace', address: 'ada@example.com' },
      { name: 'Plain Name', address: 'plain@example.com' },
    ])).toEqual([
      '"Smith, John" <john@example.com>',
      '"Ada \\"The First\\" \\\\ Lovelace" <ada@example.com>',
      'Plain Name <plain@example.com>',
    ])

    await expect(driver.send({
      from: { name: 'Evil\r\nBcc: victim@x.com', address: 'a@example.com' },
      to: 'b@example.com',
      subject: 'Hi',
    })).rejects.toThrow()
  })
})

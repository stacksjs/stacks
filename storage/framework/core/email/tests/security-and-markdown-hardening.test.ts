import { describe, expect, test } from 'bun:test'
import { MailgunDriver } from '../src/drivers/mailgun'
import { MailtrapDriver } from '../src/drivers/mailtrap'
import { SendGridDriver } from '../src/drivers/sendgrid'
import { resolveMarkdownSource } from '../src/mailable'
import { renderMarkdownEmail } from '../src/markdown'
import { htmlToText, listTemplates } from '../src/template'
import { filterStringHeaders, PROTECTED_MIME_HEADERS } from '../src/validation'

describe('email path traversal, protected headers, attachments, markdown & plaintext hardening', () => {
  test('resolveMarkdownSource blocks path traversal, separators, and NUL bytes', async () => {
    for (const malicious of ['../../package.json', '..\\..\\package.json', '/etc/passwd', 'emails/welcome', 'foo\0bar']) {
      const resolved = await resolveMarkdownSource(malicious)
      // Must never read disk files — returns raw string untouched
      expect(resolved).toBe(malicious)
    }
  })

  test('filterStringHeaders and drivers block PROTECTED_MIME_HEADERS (Bcc, From, To, Reply-To, Subject, Return-Path, DKIM-Signature)', async () => {
    const blocked = ['Bcc', 'From', 'To', 'Reply-To', 'Subject', 'Return-Path', 'DKIM-Signature']
    for (const h of blocked) {
      expect(PROTECTED_MIME_HEADERS.has(h.toLowerCase())).toBe(true)
      const filtered = filterStringHeaders({ [h]: 'evil@attacker.com', 'X-Safe': 'ok' })
      expect(filtered).toEqual({ 'X-Safe': 'ok' })
    }

    const drivers = [new SendGridDriver(), new MailgunDriver(), new MailtrapDriver()]
    for (const driver of drivers) {
      for (const h of blocked) {
        const res = await driver.send({
          from: { address: 'sender@example.com' },
          to: 'user@example.com',
          subject: 'Test',
          text: 'Body',
          headers: { [h]: 'spoofed@evil.com' },
        })
        expect(res.success).toBe(false)
        expect(res.message).toMatch(/protected MIME header/i)
      }
    }
  })

  test('BaseEmailDriver.validateMessage rejects unsafe attachment filenames and contentTypes', async () => {
    const driver = new SendGridDriver()

    for (const badFilename of ['../../etc/passwd', 'dir/file.pdf', 'dir\\file.pdf', 'evil\r\n.pdf', 'a\0b.pdf', '']) {
      const res = await driver.send({
        from: { address: 'sender@example.com' },
        to: 'user@example.com',
        subject: 'Attachment test',
        text: 'Hi',
        attachments: [{ filename: badFilename, content: 'hello', contentType: 'text/plain' }],
      })
      expect(res.success).toBe(false)
      expect(res.message).toMatch(/attachment filename/i)
    }

    const badCt = await driver.send({
      from: { address: 'sender@example.com' },
      to: 'user@example.com',
      subject: 'Attachment CT test',
      text: 'Hi',
      attachments: [{ filename: 'invoice.pdf', content: 'pdf', contentType: 'application/pdf\r\nX-Injected: 1' }],
    })
    expect(badCt.success).toBe(false)
    expect(badCt.message).toMatch(/contentType/i)
  })

  test('renderMarkdownEmail prevents prototype traversal, @component injection, placeholder spoofing, and // URLs', () => {
    // 1. Prototype traversal in resolvePath
    const protoResult = renderMarkdownEmail('Hello {{ constructor.name }} {{ __proto__.toString }} {{ user.name }}', {
      user: { name: 'Alice' },
    })
    expect(protoResult.html).toContain('Hello   Alice')
    expect(protoResult.html).not.toContain('Object')
    expect(protoResult.html).not.toContain('function')

    // 2. @component injection via user variables must NOT render a button
    const injected = renderMarkdownEmail('Bio: {{ bio }}', {
      bio: "@component('mail::button', ['url' => 'https://evil.test/phish'])Claim Prize@endcomponent",
    })
    expect(injected.html).not.toContain('<a href=')
    expect(injected.html).not.toContain('background-color: #2563eb')
    expect(injected.html).toContain('Bio: @component(')

    // 3. Trusted template @component still interpolates variables safely
    const trusted = renderMarkdownEmail(
      "@component('mail::button', ['url' => '{{ actionUrl }}'])Open {{ label }}@endcomponent",
      { actionUrl: 'https://app.example.com/verify', label: 'Account' },
    )
    expect(trusted.html).toContain('https://app.example.com/verify')
    expect(trusted.html).toContain('Open Account')

    // 4. Placeholder spoofing via literal @@MAILCOMPONENT0@@ cannot steal rendered component
    const spoofed = renderMarkdownEmail(
      "Note: {{ note }}\n\n@component('mail::button', ['url' => 'https://safe.example.com'])Go@endcomponent",
      { note: '@@MAILCOMPONENT0@@' },
    )
    expect(spoofed.html).toContain('@@MAILCOMPONENT0@@')

    // 5. Protocol-relative //, ///, and backslash /\ URLs are sanitized to '#'
    const protoRel = renderMarkdownEmail(
      "[Click](//evil.example.com/phish)\n\n[Triple](///evil.example.com/phish)\n\n[SlashBack](/\\evil.example.com/phish)\n\n@component('mail::button', ['url' => '//evil.example.com/btn'])Btn@endcomponent\n\n[Safe](/docs)",
    )
    expect(protoRel.html).not.toContain('evil.example.com')
    expect(protoRel.html).toContain('href="#"')
    expect(protoRel.html).toContain('href="/docs"')
  })

  test('htmlToText decodes &times;, &middot;, &ndash;, &mdash; and listTemplates includes defaults', () => {
    const plain = htmlToText('<p>2 &times; 3 &middot; 2025&ndash;2026 &mdash; done</p>')
    expect(plain).toBe('2 × 3 · 2025–2026 — done')

    const templates = listTemplates()
    expect(Array.isArray(templates)).toBe(true)
    expect(templates.length).toBeGreaterThan(0)
  })
})

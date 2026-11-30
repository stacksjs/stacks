import { describe, expect, test } from 'bun:test'
import { buildMimeMessage } from '../src/mime'
import { ENVELOPE_ADDRESS, filterStringHeaders } from '../src/validation'

describe('@stacksjs/email security and MIME edge cases', () => {
  test('ENVELOPE_ADDRESS strictly rejects CRLF injection, display names, and control chars', () => {
    expect(ENVELOPE_ADDRESS.test('chris@stacksjs.com')).toBe(true)
    expect(ENVELOPE_ADDRESS.test('user+tag@sub.example.org')).toBe(true)

    const malicious = [
      'victim@example.com\r\nRCPT TO:<attacker@evil.com>',
      'victim@example.com\nBcc: evil@attacker.com',
      'Chris <chris@stacksjs.com>',
      'user\0@example.com',
      'user\x07@example.com',
      'a@b@example.com',
      'user @example.com',
      '',
      '@example.com',
      'user@',
    ]
    for (const bad of malicious)
      expect(ENVELOPE_ADDRESS.test(bad)).toBe(false)
  })

  test('filterStringHeaders strips or rejects CRLF injection in custom header names and values', () => {
    const filtered = filterStringHeaders({
      'X-Safe-Header': 'ok-value',
      'X-Injected': 'good\r\nBcc: attacker@evil.com',
      'Bad\r\nName': 'value',
      'X-Null': 'a\0b',
    })

    expect(filtered['X-Safe-Header']).toBe('ok-value')
    // No header key or value may ever retain raw CR, LF, or NUL
    for (const [key, value] of Object.entries(filtered)) {
      expect(/[\r\n\0]/.test(key)).toBe(false)
      expect(/[\r\n\0]/.test(value)).toBe(false)
    }
  })

  test('buildMimeMessage rejects CRLF-injected subjects and RFC-2047 encodes safe unicode subjects', () => {
    expect(() => buildMimeMessage({
      from: 'noreply@stacksjs.com',
      to: 'user@example.com',
      subject: 'Hello\r\nBcc: evil@attacker.com',
      text: 'Plain body',
    })).toThrow('forbidden header characters')

    const raw = buildMimeMessage({
      from: 'noreply@stacksjs.com',
      to: 'user@example.com',
      subject: 'Hello 🚀 Stäcks',
      text: 'Plain body\n.leading dot line',
      html: '<p>Hello <b>World</b></p>',
    })

    const headerSection = raw.split('\r\n\r\n')[0] ?? raw
    expect(headerSection).toContain('Subject:')
    expect(headerSection).toContain('=?UTF-8?')
    expect(raw).toContain('Plain body')
  })

  test('buildMimeMessage fails closed on CR/LF custom headers and accepts filtered safe headers', () => {
    const rawHeaders = {
      'X-Custom': 'safe\r\nX-Injected: evil',
      'X-Safe': 'ok',
    }

    expect(() => buildMimeMessage({
      from: 'noreply@stacksjs.com',
      to: 'user@example.com',
      subject: 'Boundary test',
      customHeaders: rawHeaders,
      text: 'Plain line 1\nPlain line 2',
    })).toThrow('forbidden header characters')

    const raw = buildMimeMessage({
      from: 'noreply@stacksjs.com',
      to: 'user@example.com',
      subject: 'Boundary test',
      customHeaders: filterStringHeaders(rawHeaders),
      text: 'Plain line 1\nPlain line 2',
      html: '<p>HTML body</p>',
    })

    const headerSection = raw.split('\r\n\r\n')[0] ?? raw
    expect(headerSection).not.toMatch(/^X-Injected:/im)
    expect(headerSection).toContain('X-Safe: ok')
    expect(raw).toContain('Plain line 1')
    expect(raw).toContain('<p>HTML body</p>')
  })
})

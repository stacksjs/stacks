import { describe, expect, test } from 'bun:test'
import { buildUnsubscribeHeaders } from '../src'

describe('@stacksjs/newsletter RFC 8058 header edge cases', () => {
  test('buildUnsubscribeHeaders builds valid RFC 8058 headers and rejects CRLF, NUL, angle brackets, and non-HTTP schemes', () => {
    const headers = buildUnsubscribeHeaders({
      url: 'https://example.com/unsubscribe?token=abc123',
      mailto: 'unsubscribe@example.com',
    })
    expect(headers['List-Unsubscribe']).toBe('<mailto:unsubscribe@example.com>, <https://example.com/unsubscribe?token=abc123>')
    expect(headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click')

    for (const badUrl of [
      '',
      '/relative/unsubscribe',
      'javascript:alert(1)',
      'ftp://example.com/unsub',
      'https://example.com/unsub\r\nBcc: evil@attacker.com',
      'https://example.com/unsub\u0000',
      'https://example.com/<injected>',
    ]) {
      expect(() => buildUnsubscribeHeaders({ url: badUrl })).toThrow()
    }

    for (const badMailto of [
      'unsub@example.com\r\nX-Evil: 1',
      'unsub@example.com>',
      'unsub @example.com',
    ]) {
      expect(() => buildUnsubscribeHeaders({
        url: 'https://example.com/unsub',
        mailto: badMailto,
      })).toThrow()
    }
  })
})

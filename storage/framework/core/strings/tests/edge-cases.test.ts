import { describe, expect, test } from 'bun:test'
import {
  csvCell,
  decodeHtmlEntities,
  isCreditCard,
  isDataURI,
  isEmail,
  isIBAN,
  isIP,
  isIPRange,
  isISIN,
  isISO8601,
  isJWT,
  isLatLong,
  isStrongPassword,
  isURL,
  isUUID,
  toCsv,
} from '../src'

describe('@stacksjs/strings security & validator edge cases', () => {
  test('csvCell and toCsv neutralize spreadsheet formula injection while keeping numeric negatives numeric', () => {
    for (const formula of ['=CMD()', '+1+1', '-1+1', '@SUM(A1:A2)', '  =1+1', '\t=1+1', '\u0000=1+1']) {
      expect(csvCell(formula)).toStartWith('\'')
    }
    expect(csvCell(-42)).toBe('-42')
    expect(csvCell(null)).toBe('')
    expect(csvCell(undefined)).toBe('')
    expect(csvCell('a,"b"\nc')).toBe('"a,""b""\nc"')
    expect(toCsv(['Name', 'Note'], [['Alice', '=HYPERLINK("http://evil")']], { bom: true })).toStartWith('\uFEFFName,Note\r\nAlice,"\'=HYPERLINK(""http://evil"")"')
  })

  test('decodeHtmlEntities performs single-pass decoding without double-unescaping or crashing on out-of-range code points', () => {
    expect(decodeHtmlEntities('&amp;lt;script&amp;gt;')).toBe('&lt;script&gt;')
    expect(decodeHtmlEntities('&#x1F680; &times; 3')).toBe('🚀 × 3')
    expect(decodeHtmlEntities('&#0; &#x110000; &#99999999; &unknown; &constructor;')).toBe('&#0; &#x110000; &#99999999; &unknown; &constructor;')
  })

  test('isEmail rejects control characters, whitespace, consecutive dots, multiple @, and >254 length', () => {
    expect(isEmail('alice+tag@example.co.uk')).toBe(true)
    for (const bad of [
      '',
      'a@b',
      'a@@b.com',
      'a@b..com',
      'a@.b.com',
      'a@b.com.',
      'a@b.com\r\nBcc:evil@x.com',
      'a@b.com\u0000',
      'a b@example.com',
      `${'a'.repeat(245)}@example.com`,
    ]) {
      expect(isEmail(bad)).toBe(false)
    }
  })

  test('isJWT requires 3 base64url parts with JSON object header and payload (rejecting arrays and primitives)', () => {
    const valid = `${Buffer.from('{"alg":"HS256"}').toString('base64url')}.${Buffer.from('{"sub":"1"}').toString('base64url')}.sig`
    expect(isJWT(valid)).toBe(true)

    const arrayPayload = `${Buffer.from('{"alg":"HS256"}').toString('base64url')}.${Buffer.from('[1,2]').toString('base64url')}.sig`
    const primitivePayload = `${Buffer.from('{"alg":"HS256"}').toString('base64url')}.${Buffer.from('null').toString('base64url')}.sig`
    expect(isJWT(arrayPayload)).toBe(false)
    expect(isJWT(primitivePayload)).toBe(false)
    expect(isJWT('a.b')).toBe(false)
    expect(isJWT('a.b.c.d')).toBe(false)
  })

  test('isURL, isIP, isIPRange, isLatLong, isDataURI, isISO8601, isUUID, isStrongPassword, and financial checks enforce strict bounds', () => {
    expect(isURL('https://stacksjs.com/docs')).toBe(true)
    expect(isURL('javascript:alert(1)')).toBe(false)
    expect(isURL('file:///etc/passwd')).toBe(false)

    expect(isIP('127.0.0.1')).toBe(true)
    expect(isIP('256.0.0.1')).toBe(false)
    expect(isIP('::1')).toBe(true)
    expect(isIPRange('10.0.0.0/24')).toBe(true)
    expect(isIPRange('10.0.0.0/33')).toBe(false)
    expect(isIPRange('10.0.0.0/24abc')).toBe(false)
    expect(isIPRange('2001:db8::/128')).toBe(true)
    expect(isIPRange('2001:db8::/129')).toBe(false)

    expect(isLatLong('37.7749,-122.4194')).toBe(true)
    expect(isLatLong('90.1,0')).toBe(false)
    expect(isLatLong('0,180.1')).toBe(false)
    expect(isLatLong('45abc,10')).toBe(false)

    expect(isDataURI('data:text/plain,hello')).toBe(true)
    expect(isDataURI('data:image/png;base64,iVBORw0KGgo=')).toBe(true)
    expect(isDataURI('data:image/png;base64,not valid base64!')).toBe(false)

    expect(isISO8601('2024-02-29T12:00:00.123456Z')).toBe(true)
    expect(isISO8601('2025-02-29')).toBe(false)
    expect(isISO8601('2026-02-30')).toBe(false)

    expect(isUUID('0195a3d4-0000-7000-8000-000000000001')).toBe(true)
    expect(isUUID('00000000-0000-0000-0000-000000000000')).toBe(true)
    expect(isUUID('not-a-uuid')).toBe(false)

    expect(isStrongPassword('Éclair9~')).toBe(true)
    expect(isStrongPassword('weak')).toBe(false)

    expect(isISIN('US0378331005')).toBe(true)
    expect(isISIN('US0378331004')).toBe(false)
    expect(isIBAN('GB82 WEST 1234 5698 7654 32')).toBe(true)
    expect(isIBAN('GB82 WEST 1234 5698 7654 33')).toBe(false)
    expect(isCreditCard('4111 1111 1111 1111')).toBe(true)
    expect(isCreditCard('4111 1111 1111 1112')).toBe(false)
  })
})

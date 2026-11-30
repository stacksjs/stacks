import { describe, expect, test } from 'bun:test'
import { createHmac } from 'node:crypto'
import {
  classifySmsIntent,
  estimateSmsSegments,
  isWithinSmsQuietHours,
  smsComplianceReply,
  verifyTwilioWebhook,
} from '../src'

describe('@stacksjs/sms compliance, GSM-7/UCS-2, and HMAC edge cases', () => {
  test('classifySmsIntent handles multilingual STOP/START/HELP keywords and ignores blank bodies', () => {
    expect(classifySmsIntent('  stop  ').intent).toBe('opt-out')
    expect(classifySmsIntent('UNSUBSCRIBE please').intent).toBe('opt-out')
    expect(classifySmsIntent('start').intent).toBe('opt-in')
    expect(classifySmsIntent('HELP').intent).toBe('help')
    expect(classifySmsIntent('hello there').intent).toBe('message')
    expect(classifySmsIntent('', { optOut: ['  ', 'STOP'] }).intent).toBe('message')
    expect(classifySmsIntent('   ', { optOut: [''] }).intent).toBe('message')

    expect(smsComplianceReply('opt-out', { appName: 'Acme' })).toContain('Acme:')
    expect(smsComplianceReply('message')).toBeNull()
  })

  test('estimateSmsSegments accounts for GSM-7 extended 2-septet characters and UCS-2 surrogate pairs', () => {
    expect(estimateSmsSegments('a'.repeat(160))).toEqual({ encoding: 'gsm-7', characters: 160, segments: 1, perSegment: 160 })
    expect(estimateSmsSegments('a'.repeat(161))).toEqual({ encoding: 'gsm-7', characters: 161, segments: 2, perSegment: 153 })
    // Euro sign (€) is in GSM-7 extended table and costs 2 septets: 81 * 2 = 162 septets => 2 segments!
    expect(estimateSmsSegments('€'.repeat(81))).toEqual({ encoding: 'gsm-7', characters: 81, segments: 2, perSegment: 153 })
    // Emoji forces UCS-2 and each emoji takes 2 UTF-16 code units: 36 * 2 = 72 => 2 segments (67 per segment)
    expect(estimateSmsSegments('🚀'.repeat(36))).toEqual({ encoding: 'ucs-2', characters: 72, segments: 2, perSegment: 67 })
    expect(estimateSmsSegments('')).toEqual({ encoding: 'gsm-7', characters: 0, segments: 1, perSegment: 160 })
  })

  test('verifyTwilioWebhook validates sorted-field HMAC-SHA1 and rejects tampered signatures or empty secrets', () => {
    const url = 'https://example.com/webhooks/twilio'
    const fields = { Body: 'STOP', From: '+15551234567', To: '+15557654321' }
    const token = 'test-auth-token-secret'
    const payload = `${url}BodySTOPFrom+15551234567To+15557654321`
    const sig = createHmac('sha1', token).update(payload).digest('base64')

    expect(verifyTwilioWebhook(url, fields, sig, token)).toBe(true)
    expect(verifyTwilioWebhook(url, { ...fields, Body: 'START' }, sig, token)).toBe(false)
    expect(verifyTwilioWebhook(url, fields, 'short', token)).toBe(false)
    expect(verifyTwilioWebhook('', fields, sig, token)).toBe(false)
    expect(verifyTwilioWebhook(url, fields, '', token)).toBe(false)
    expect(verifyTwilioWebhook(url, fields, sig, '')).toBe(false)
  })

  test('isWithinSmsQuietHours handles overnight windows (22:00-08:00) and same-hour windows', () => {
    expect(isWithinSmsQuietHours(new Date('2026-05-01T23:30:00Z'), { startHour: 22, endHour: 8, timezone: 'UTC' })).toBe(true)
    expect(isWithinSmsQuietHours(new Date('2026-05-01T07:59:00Z'), { startHour: 22, endHour: 8, timezone: 'UTC' })).toBe(true)
    expect(isWithinSmsQuietHours(new Date('2026-05-01T08:00:00Z'), { startHour: 22, endHour: 8, timezone: 'UTC' })).toBe(false)
    expect(isWithinSmsQuietHours(new Date('2026-05-01T14:00:00Z'), { startHour: 9, endHour: 9, timezone: 'UTC' })).toBe(true)
  })
})

import { Buffer } from 'node:buffer'
import { describe, expect, test } from 'bun:test'
import { outboundUrlProblem } from '../src/outbound'
import { InvalidWebhookSignature, signWebhook, verifyHmac, verifySignedWebhook } from '../src/webhook'

describe('security hardening', () => {
  test('strips multiple trailing dots before checking local/private hostnames', () => {
    expect(outboundUrlProblem('https://localhost..')?.reason).toBe('private')
    expect(outboundUrlProblem('https://service.local.../')?.reason).toBe('private')
  })

  test('signs and verifies non-UTF-8 binary Buffer webhook payloads without corrupting bytes', () => {
    const rawBytes = Buffer.from([0xFF, 0xFE, 0x00, 0x80, 0xC3, 0x28])
    const now = 1_750_000_000
    const signed = signWebhook('whsec_test_binary', rawBytes, { timestamp: now })
    expect(verifySignedWebhook('whsec_test_binary', signed.header, rawBytes, { now: now * 1000 })).toBe(true)

    const mutated = Buffer.from([0xFF, 0xFE, 0x00, 0x81, 0xC3, 0x28])
    expect(() => verifySignedWebhook('whsec_test_binary', signed.header, mutated, { now: now * 1000 }))
      .toThrow(InvalidWebhookSignature)
  })

  test('rejects empty hex signatures and trailing garbage on webhook timestamps', () => {
    expect(() => verifyHmac('secret', 'body', 'sha256=')).toThrow(InvalidWebhookSignature)
    expect(() => verifySignedWebhook('secret', 't=1750000000abc,v1=deadbeef', 'body', { now: 1_750_000_000_000 }))
      .toThrow(InvalidWebhookSignature)
  })
})

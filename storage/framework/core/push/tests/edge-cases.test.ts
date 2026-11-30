import { describe, expect, test } from 'bun:test'
import { generateVapidKeys, send } from '../src'

describe('@stacksjs/push WebPush VAPID & driver edge cases', () => {
  test('generateVapidKeys generates distinct P-256 base64url key pairs on every call', () => {
    const k1 = generateVapidKeys()
    const k2 = generateVapidKeys()
    expect(k1.publicKey).not.toBe(k2.publicKey)
    expect(k1.privateKey).not.toBe(k2.privateKey)
    expect(/^[A-Za-z0-9_-]+$/.test(k1.publicKey)).toBe(true)
    expect(/^[A-Za-z0-9_-]+$/.test(k1.privateKey)).toBe(true)
    // Uncompressed P-256 public key is 65 bytes (0x04 || X || Y)
    expect(Buffer.from(k1.publicKey, 'base64url').length).toBe(65)
    expect(Buffer.from(k1.privateKey, 'base64url').length).toBe(32)
  })

  test('send returns failure result rather than throwing for an unknown driver', async () => {
    const res = await send('token-1', { body: 'hello' }, { driver: 'unknown-driver' as 'expo' })
    expect(res.success).toBe(false)
    expect(res.message).toContain('Unknown push driver')
  })
})

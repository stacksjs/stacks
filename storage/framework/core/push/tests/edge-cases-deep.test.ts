import { afterEach, describe, expect, it } from 'bun:test'
import {
  configureWebPush,
  isDeadPushToken,
  resetWebPushConfiguration,
  send,
} from '../src/index'

describe('push dead-token classification & dispatch edge cases', () => {
  afterEach(() => {
    resetWebPushConfiguration()
  })

  it('classifies dead vs alive tokens accurately across APNs, FCM, Expo, and Web Push', () => {
    expect(isDeadPushToken(null)).toBe(false)
    expect(isDeadPushToken('BadDeviceToken')).toBe(false)
    expect(isDeadPushToken({ success: true, reason: 'BadDeviceToken' })).toBe(false)
    expect(isDeadPushToken({ status: 'ok', error: 'UNREGISTERED' })).toBe(false)

    // Web Push 404/410/expired
    expect(isDeadPushToken({ success: false, expired: true })).toBe(true)
    expect(isDeadPushToken({ success: false, status: 404 })).toBe(true)
    expect(isDeadPushToken({ success: false, status: 410 })).toBe(true)
    expect(isDeadPushToken({ success: false, status: 500 })).toBe(false)

    // APNs reasons
    expect(isDeadPushToken({ success: false, reason: 'BadDeviceToken' })).toBe(true)
    expect(isDeadPushToken({ success: false, reason: 'Unregistered' })).toBe(true)
    expect(isDeadPushToken({ success: false, reason: 'ExpiredToken' })).toBe(true)
    expect(isDeadPushToken({ success: false, reason: 'TooManyRequests' })).toBe(false)

    // Expo details.error
    expect(isDeadPushToken({ status: 'error', details: { error: 'DeviceNotRegistered' } })).toBe(true)
    expect(isDeadPushToken({ status: 'error', details: { error: 'MessageRateExceeded' } })).toBe(false)

    // FCM / wrapped single-item results
    expect(isDeadPushToken({ success: false, errorCode: 'UNREGISTERED' })).toBe(true)
    expect(isDeadPushToken({ success: false, message: 'Token InvalidRegistration error' })).toBe(true)
    expect(isDeadPushToken({ success: false, data: { results: [{ success: false, reason: 'Unregistered' }] } })).toBe(true)
    // Multi-item wrapper does not collapse to a single boolean
    expect(isDeadPushToken({ success: false, data: { results: [{ success: false, reason: 'Unregistered' }, { success: true }] } })).toBe(false)
  })

  it('returns clean failure for unknown drivers, missing VAPID config, and invalid Web Push subscriptions', async () => {
    const unknown = await send('tok', { title: 'Hi' }, { driver: 'carrier-pigeon' as 'expo' })
    expect(unknown.success).toBe(false)
    expect(unknown.message).toContain('Unknown push driver')

    // Explicitly unset env vars for test isolation
    const saved = {
      VAPID_PUBLIC_KEY: process.env.VAPID_PUBLIC_KEY,
      VAPID_PRIVATE_KEY: process.env.VAPID_PRIVATE_KEY,
      VAPID_SUBJECT: process.env.VAPID_SUBJECT,
    }
    delete process.env.VAPID_PUBLIC_KEY
    delete process.env.VAPID_PRIVATE_KEY
    delete process.env.VAPID_SUBJECT
    try {
      const noVapid = await send('not-json', { title: 'Hi' }, { driver: 'web-push' })
      expect(noVapid.success).toBe(false)
      expect(noVapid.message).toContain('VAPID')

      configureWebPush({ publicKey: 'pub', privateKey: 'priv', subject: 'mailto:test@example.com' })
      const badSub = await send(['{bad-json', '{"noEndpoint":true}'], { title: 'Hi' }, { driver: 'web-push' })
      expect(badSub.success).toBe(false)
      expect((badSub.data as { results: unknown[] }).results).toHaveLength(2)
    }
    finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  })
})

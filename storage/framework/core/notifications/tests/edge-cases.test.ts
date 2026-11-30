import { describe, expect, test } from 'bun:test'
import {
  ensureSuccessfulNotificationResults,
  interpolateNotificationText,
  notificationSmsBody,
  smsSenderPrefix,
  useChat,
  useNotification,
  useSMS,
} from '../src'

describe('@stacksjs/notifications edge cases', () => {
  test('ensureSuccessfulNotificationResults throws on empty results, single failure, and AggregateError on multiple failures', () => {
    expect(() => ensureSuccessfulNotificationResults([])).toThrow(/No notification channels/)
    expect(() => ensureSuccessfulNotificationResults([{ channel: 'email', success: true }])).not.toThrow()

    expect(() => ensureSuccessfulNotificationResults([
      { channel: 'email', success: true },
      { channel: 'sms', success: false, error: new Error('sms down') },
    ])).toThrow('sms down')

    let caught: unknown
    try {
      ensureSuccessfulNotificationResults([
        { channel: 'email', success: false, error: new Error('smtp err') },
        { channel: 'push', success: false, error: new Error('fcm err') },
      ])
    }
    catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(AggregateError)
  })

  test('driver selectors reject unsupported drivers loudly instead of falling back silently', () => {
    expect(() => useChat('irc')).toThrow(/Unsupported chat driver/)
    expect(() => useSMS('carrier-pigeon')).toThrow(/Unsupported SMS driver/)
    expect(() => useNotification('fax')).toThrow(/not supported/)
  })

  test('smsSenderPrefix caps sender length and notificationSmsBody appends opt-out copy for marketing category', () => {
    const longSender = 'A'.repeat(100)
    const prefix = smsSenderPrefix(longSender)
    expect(prefix.length).toBeLessThanOrEqual(32) // 30 chars + ": "

    const marketing = notificationSmsBody({ body: 'Flash sale!', smsSender: 'Acme' }, 'marketing')
    expect(marketing).toContain('Acme:')
    expect(marketing).toContain('Flash sale!')
    expect(marketing).toMatch(/STOP/i)

    const suppressed = notificationSmsBody({ body: 'Code: 1234', smsOptOut: false }, 'marketing')
    expect(suppressed).toBe('Code: 1234')
  })

  test('interpolateNotificationText ignores prototype keys and preserves unknown placeholders', () => {
    const rendered = interpolateNotificationText('Hi {{name}}, {{toString}} {{missing}}', { name: 'Chris' })
    expect(rendered).toContain('Chris')
    expect(rendered).not.toContain('[native code]')
  })
})

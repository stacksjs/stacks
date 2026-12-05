import { afterEach, describe, expect, it } from 'bun:test'
import {
  emailParagraphs,
  interpolateNotificationText,
  listUnsubscribeHeaders,
  memoryWebhookStore,
  Notification,
  notificationEmailText,
  notificationFrameStrings,
  notificationLanguageTag,
  notificationSmsBody,
  notificationUnsubscribeToken,
  notify,
  parseNotificationUnsubscribeToken,
  resolveNotificationLocale,
  restoreNotifications,
  SMS_SENDER_MAX_LENGTH,
  smsSenderPrefix,
  unsubscribeTokenFromRequest,
  useChat,
} from '../src/index'

afterEach(() => {
  restoreNotifications()
})

describe('@stacksjs/notifications Round 2 hardening', () => {
  it('sanitizes unsafe action/unsubscribe URLs in plain-text emails and falls back cleanly in List-Unsubscribe headers', () => {
    // Plain-text email drops javascript:/CRLF action and unsubscribe URLs (matching HTML & header behavior)
    const unsafeText = notificationEmailText({
      body: 'Hello world',
      action: { label: 'Click', url: 'javascript:alert(1)' },
      unsubscribe: { url: 'https://example.com/unsub\r\nBcc: evil@attacker.test' },
    })
    expect(unsafeText).toBe('Hello world')

    // Valid URLs are included in plain-text email
    const safeText = notificationEmailText({
      body: 'Hello world',
      locale: 'de-AT',
      action: { label: '', url: 'https://example.com/open' },
      unsubscribe: { url: 'https://example.com/unsub' },
    })
    expect(safeText).toContain('Öffnen: https://example.com/open')
    expect(safeText).toContain('Abmelden: https://example.com/unsub')

    // Unsafe oneClickUrl falls back to safe url without emitting List-Unsubscribe-Post
    const headersFallback = listUnsubscribeHeaders({
      url: 'https://example.com/unsub',
      oneClickUrl: 'javascript:alert(1)',
    })
    expect(headersFallback).toEqual({
      'List-Unsubscribe': '<https://example.com/unsub>',
    })

    // Valid oneClickUrl emits RFC 8058 one-click header
    const headersOneClick = listUnsubscribeHeaders({
      url: 'https://example.com/unsub',
      oneClickUrl: 'https://example.com/api/unsub?token=abc',
    })
    expect(headersOneClick).toEqual({
      'List-Unsubscribe': '<https://example.com/api/unsub?token=abc>',
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    })

    // emailParagraphs splits paragraphs, preserves single newlines as br, and excludes trailing punctuation from URLs
    const paras = emailParagraphs('Visit https://example.com/docs.\r\nSecond line\n\nNew para')
    expect(paras).toHaveLength(2)
    expect(paras[0]).toEqual([
      { text: 'Visit ' },
      { url: 'https://example.com/docs' },
      { text: '.' },
      { br: true },
      { text: 'Second line' },
    ])
  })

  it('clamps SMS sender prefixes, deduplicates prefixes/opt-out lines, and localizes marketing opt-out', () => {
    expect(smsSenderPrefix('   Acme   Corp   ')).toBe('Acme Corp: ')
    const longPrefix = smsSenderPrefix('A'.repeat(50))
    expect(longPrefix).toBe(`${'A'.repeat(SMS_SENDER_MAX_LENGTH)}: `)

    // Does not double-prefix if body already starts with sender
    expect(notificationSmsBody({ body: 'Acme: Your code is 1234', smsSender: 'acme' })).toBe('Acme: Your code is 1234')

    // Marketing category appends localized opt-out line once, never twice
    const deMarketing = notificationSmsBody({ body: 'Neues Angebot!', locale: 'de' }, 'marketing')
    expect(deMarketing).toContain('Antworte STOP zum Abbestellen.')
    const alreadyHasOptOut = notificationSmsBody({ body: deMarketing, locale: 'de' }, 'marketing')
    expect(alreadyHasOptOut).toBe(deMarketing)

    // smsOptOut: false suppresses opt-out even on marketing category
    expect(notificationSmsBody({ body: 'Promo', smsOptOut: false }, 'marketing')).toBe('Promo')
  })

  it('enforces signed unsubscribe token validation, canonical base64url, and category/userId bounds', async () => {
    const token = notificationUnsubscribeToken(42, 'email', 'marketing')
    expect(parseNotificationUnsubscribeToken(token)).toEqual({
      userId: 42,
      channel: 'email',
      category: 'marketing',
    })

    // Tampered token or non-canonical padding rejected
    const flipped = `${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`
    expect(parseNotificationUnsubscribeToken(flipped)).toBeNull()
    expect(parseNotificationUnsubscribeToken(`${token}=`)).toBeNull()
    expect(parseNotificationUnsubscribeToken('')).toBeNull()

    // Rejects invalid userIds, unsupported channels, colons, blank or control-char categories
    expect(() => notificationUnsubscribeToken(0, 'email')).toThrow()
    expect(() => notificationUnsubscribeToken(-5, 'email')).toThrow()
    expect(() => notificationUnsubscribeToken(1.5, 'email')).toThrow()
    expect(() => notificationUnsubscribeToken(1, 'push' as 'email')).toThrow()
    expect(() => notificationUnsubscribeToken(1, 'email', 'bad:cat')).toThrow()
    expect(() => notificationUnsubscribeToken(1, 'email', '   ')).toThrow()
    expect(() => notificationUnsubscribeToken(1, 'email', 'mkt\r\n')).toThrow()

    // Request token extraction prefers query string, falls back to JSON body, handles invalid JSON cleanly
    expect(await unsubscribeTokenFromRequest({ url: 'https://example.com/unsub?token=q-tok' })).toBe('q-tok')
    expect(await unsubscribeTokenFromRequest({
      url: 'https://example.com/unsub',
      json: async () => ({ token: 'body-tok' }),
    })).toBe('body-tok')
    expect(await unsubscribeTokenFromRequest({
      url: 'https://example.com/unsub',
      json: async () => { throw new Error('bad json') },
    })).toBe('')
  })

  it('handles template prototype safety, BCP-47 case/underscore locale matching, and HTML lang tag sanitization', () => {
    expect(interpolateNotificationText('Hello {{name}} {{constructor}} {{toString}}', { name: 'Ada' }))
      .toBe('Hello Ada  ')

    expect(resolveNotificationLocale(['en', 'de-AT'], 'de_at')).toBe('de-AT')
    expect(resolveNotificationLocale(['en', 'de'], 'DE_CH')).toBe('de')
    expect(resolveNotificationLocale(['en', 'de'], 'ja-JP', 'en')).toBe('en')

    expect(notificationLanguageTag('de_AT')).toBe('de-AT')
    expect(notificationLanguageTag('en-US" onload="alert(1)')).toBe('en')
    expect(notificationLanguageTag(null)).toBe('en')

    const custom = notificationFrameStrings('de-DE', { unsubscribe: 'Abbrechen', action: '   ' })
    expect(custom.unsubscribe).toBe('Abbrechen')
    expect(custom.action).toBe('Öffnen') // whitespace-only override ignored
  })

  it('isolates multi-channel partial failures for anonymous notifiables and enforces webhook store atomic claims', async () => {
    // Anonymous notifiable missing channel contacts fails each channel independently without aborting others
    const results = await notify(
      {},
      { subject: 'Alert', body: 'Disk 90%' },
      ['email', 'sms', 'database', 'push', 'unknown-channel' as 'email'],
    )
    expect(results).toHaveLength(5)
    expect(results.every(r => !r.success && r.error instanceof Error)).toBe(true)
    expect(results[0]?.error?.message).toContain('recipient.email')
    expect(results[1]?.error?.message).toContain('recipient.phone')
    expect(results[2]?.error?.message).toContain('recipient.userId')
    expect(results[3]?.error?.message).toContain('recipient.pushTokens')
    expect(results[4]?.error?.message).toContain('Unsupported notification channel')

    expect(() => useChat('irc')).toThrow('Unsupported chat driver')

    // Anonymous on-demand fake assertion works
    Notification.fake()
    await notify({ email: 'anon@example.com' }, { body: 'On-demand' }, ['email'])
    Notification.assertSentOnDemand()

    // Memory webhook store atomic claims & pruning
    const store = memoryWebhookStore()
    const baseDelivery = {
      id: 'del-1',
      endpointId: 'ep-1',
      event: 'order.paid',
      messageId: 'msg-1',
      payload: '{}',
      payloadHash: 'hash',
      attempt: 1,
      status: 'pending' as const,
      statusCode: null,
      durationMs: null,
      responseExcerpt: null,
      scheduledAt: 1000,
      completedAt: null,
      createdAt: 1000,
    }
    expect(await store.claimDelivery(baseDelivery)).toBe(true)
    expect(await store.claimDelivery(baseDelivery)).toBe(false) // duplicate idempotency key rejected
    expect(await store.claimPendingDelivery!('del-1')).toBe(true)
    expect(await store.claimPendingDelivery!('del-1')).toBe(false) // already delivering
    await store.updateDelivery('del-1', { status: 'succeeded', completedAt: 2000 })
    expect(await store.pruneDeliveries(1500)).toBe(0)
    expect(await store.pruneDeliveries(2500)).toBe(1)
  })
})

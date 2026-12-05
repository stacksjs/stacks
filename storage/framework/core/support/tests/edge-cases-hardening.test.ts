import { describe, expect, it } from 'bun:test'
import type { SupportWidget } from '../src/browser'
import { createSupportBrowser, DEFAULT_ALLOWED_LOADER_ORIGINS, mountNativeSupport, validateSupportLoaderUrl } from '../src/browser'
import {
  createSupportClient,
  signSupportWebhookPayload,
  SupportError,
  verifySupportWebhookSignature,
} from '../src/server'

describe('support browser validateSupportLoaderUrl hardening', () => {
  it('accepts default HTTPS origins and explicit local HTTP origins including IPv6 loopback', () => {
    expect(DEFAULT_ALLOWED_LOADER_ORIGINS).toContain('https://hq.support')
    expect(DEFAULT_ALLOWED_LOADER_ORIGINS).toContain('https://cdn.hq.support')
    expect(validateSupportLoaderUrl('https://hq.support/loader.js')).toBe('https://hq.support/loader.js')
    expect(validateSupportLoaderUrl('https://cdn.hq.support/assets/v2/messenger.mjs')).toBe('https://cdn.hq.support/assets/v2/messenger.mjs')

    expect(validateSupportLoaderUrl('http://localhost:3000/loader.js', ['http://localhost:3000']))
      .toBe('http://localhost:3000/loader.js')
    expect(validateSupportLoaderUrl('http://127.0.0.1:4173/loader.js', ['http://127.0.0.1:4173']))
      .toBe('http://127.0.0.1:4173/loader.js')
    expect(validateSupportLoaderUrl('http://[::1]:4173/loader.js', ['http://[::1]:4173']))
      .toBe('http://[::1]:4173/loader.js')
  })

  it('rejects credentials, query/hash (including bare ? and #), non-HTTPS remote origins, and malformed allowlist entries', () => {
    const rejected = [
      '',
      '   ',
      'not a url',
      '/relative/loader.js',
      'javascript:alert(1)',
      'data:application/javascript,export default {}',
      'blob:https://hq.support/uuid',
      'file:///etc/passwd',
      'ftp://hq.support/loader.js',
      'http://hq.support/loader.js',
      'http://127.0.0.2:3000/loader.js',
      'https://user@hq.support/loader.js',
      'https://user:pass@hq.support/loader.js',
      'https://hq.support/loader.js?v=1',
      'https://hq.support/loader.js?',
      'https://hq.support/loader.js#section',
      'https://hq.support/loader.js#',
      'https://hq.support.evil.com/loader.js',
      'https://hq.support:8443/loader.js',
    ]

    for (const candidate of rejected) {
      expect(() => validateSupportLoaderUrl(candidate)).toThrow()
    }

    // Malformed or insecure allowlist entries are ignored rather than enabling unsafe loads
    expect(() => validateSupportLoaderUrl('http://remote.example/loader.js', [
      'http://remote.example',
      'https://user:pass@remote.example',
      'not-a-valid-origin',
      'javascript:alert(1)',
    ])).toThrow('Untrusted support loader protocol')

    expect(() => validateSupportLoaderUrl('https://remote.example/loader.js', [
      'https://user:pass@remote.example',
      'not-a-valid-origin',
    ])).toThrow('Untrusted support loader origin')

    // Localhost HTTP still requires matching port in origin allowlist
    expect(() => validateSupportLoaderUrl('http://localhost:3001/loader.js', ['http://localhost:3000']))
      .toThrow('Untrusted support loader origin')
  })
})

describe('support browser lifecycle & native mount hardening', () => {
  it('enforces boot state machine, concurrent boot guard, in-flight shutdown cancellation, and event validation', async () => {
    let shutdownCalls = 0
    let resolveBoot: (() => void) | undefined
    const tracked: Array<{ event: string, attributes?: Record<string, string | number | boolean | null> }> = []

    const widget: SupportWidget = {
      boot: () => new Promise<void>((resolve) => { resolveBoot = resolve }),
      open: () => {},
      close: () => {},
      update: () => {},
      track: async (input) => { tracked.push(input) },
      shutdown: () => { shutdownCalls++ },
    }

    const browser = createSupportBrowser(widget)

    // Pre-boot calls throw
    expect(() => browser.open()).toThrow('not booted')
    expect(() => browser.close()).toThrow('not booted')
    await expect(browser.update({ locale: 'fr' })).rejects.toThrow('not booted')
    await expect(browser.track('click')).rejects.toThrow('not booted')

    // Empty project throws
    await expect(browser.boot({ project: '   ' })).rejects.toThrow('project is required')

    // Start boot, reject concurrent boot, then cancel via shutdown while in-flight
    const firstBoot = browser.boot({ project: 'proj-1' })
    await expect(browser.boot({ project: 'proj-2' })).rejects.toThrow('already booting')
    browser.shutdown()
    expect(shutdownCalls).toBe(1)

    // Resolving the stale boot must NOT leave browser booted and must shut down cleanly
    resolveBoot?.()
    await firstBoot
    expect(shutdownCalls).toBe(2)
    expect(() => browser.open()).toThrow('not booted')

    // Fresh boot succeeds, empty track event throws, re-boot shuts down prior instance
    const instantWidget: SupportWidget = {
      boot: async () => {},
      open: () => {},
      close: () => {},
      update: () => {},
      track: async (input) => { tracked.push(input) },
      shutdown: () => { shutdownCalls++ },
    }
    const browser2 = createSupportBrowser(instantWidget)
    await browser2.boot({ project: 'proj-1' })
    await expect(browser2.track('   ')).rejects.toThrow('event is required')
    await browser2.track('checkout', { plan: 'pro', seats: 3 })
    expect(tracked).toHaveLength(1)

    const beforeReboot = shutdownCalls
    await browser2.boot({ project: 'proj-2' })
    expect(shutdownCalls).toBe(beforeReboot + 1)
    browser2.shutdown()
    // Repeated shutdown when already idle is a no-op
    const afterShutdown = shutdownCalls
    browser2.shutdown()
    expect(shutdownCalls).toBe(afterShutdown)
  })

  it('mountNativeSupport aborts on unauthorized session (401/403) without error callback and cleans up listeners on shutdown', async () => {
    const listeners = new Map<string, Set<EventListenerOrEventListenerObject>>()
    const events: Pick<EventTarget, 'addEventListener' | 'removeEventListener'> = {
      addEventListener(type, listener) {
        if (!listener) return
        const set = listeners.get(type) ?? new Set()
        set.add(listener)
        listeners.set(type, set)
      },
      removeEventListener(type, listener) {
        if (!listener) return
        listeners.get(type)?.delete(listener)
      },
    }

    const errors: string[] = []
    let loadCalled = false

    const mount = mountNativeSupport({} as HTMLElement, {
      events,
      getCsrfToken: () => 'csrf-tok',
      onError: code => errors.push(code),
      fetch: async (input) => {
        if (input === '/api/support/config') {
          return Response.json({
            enabled: true,
            project: 'proj',
            endpoint: 'https://hq.support',
            loaderUrl: 'https://hq.support/loader.js',
            sessionEndpoint: '/api/support/session',
          })
        }
        return new Response('unauthorized', { status: 401 })
      },
      load: async () => {
        loadCalled = true
        throw new Error('should not load on 401')
      },
    })

    await mount.refresh()
    expect(loadCalled).toBe(false)
    expect(errors).toEqual([])

    mount.shutdown()
    for (const set of listeners.values()) {
      expect(set.size).toBe(0)
    }
  })
})

describe('support server SSRF & webhook signature edge-case hardening', () => {
  it('blocks SSRF bypass variants: trailing FQDN dots, full IPv6 link-local fe80::/10, ULA, and multicast', () => {
    const blockedUrls = [
      'https://metadata.google.internal.',
      'https://metadata.goog.',
      'https://db.internal.',
      'https://printer.local.',
      'https://[fe81::1]',
      'https://[fe8f::1234]',
      'https://[febf::1]',
      'https://[fd12:3456:789a::1]',
      'https://[ff02::1]',
      'https://[::]',
      'https://[::ffff:127.0.0.1]',
      'https://[::ffff:10.0.0.1]',
    ]

    for (const url of blockedUrls) {
      expect(() => createSupportClient({ url, key: 'k', project: 'p' })).toThrow(SupportError)
    }
  })

  it('rejects negative, NaN, and Infinity toleranceSeconds and oversized timestamps in webhook verification', async () => {
    const secret = 'whsec_hardening_test'
    const payload = '{"event":"message.created"}'
    const nowMs = Date.parse('2026-07-01T00:00:00Z')
    const ts = Math.floor(nowMs / 1000)
    const sig = await signSupportWebhookPayload(payload, secret, ts)

    expect(await verifySupportWebhookSignature({ payload, signature: sig, secret, nowMs, toleranceSeconds: -1 })).toBe(false)
    expect(await verifySupportWebhookSignature({ payload, signature: sig, secret, nowMs, toleranceSeconds: Number.NaN })).toBe(false)
    expect(await verifySupportWebhookSignature({ payload, signature: sig, secret, nowMs, toleranceSeconds: Number.POSITIVE_INFINITY })).toBe(false)

    // toleranceSeconds: 0 explicitly disables timestamp age check while still verifying HMAC
    expect(await verifySupportWebhookSignature({ payload, signature: sig, secret, nowMs: nowMs + 999_999_000, toleranceSeconds: 0 })).toBe(true)

    // Non-safe-integer timestamp in header is rejected
    const hugeTsSig = `t=999999999999999999999999,v1=${'a'.repeat(64)}`
    expect(await verifySupportWebhookSignature({ payload, signature: hugeTsSig, secret, nowMs })).toBe(false)

    // Signing rejects invalid secrets or negative/non-integer timestamps
    await expect(signSupportWebhookPayload(payload, '', ts)).rejects.toThrow(SupportError)
    await expect(signSupportWebhookPayload(payload, secret, -5)).rejects.toThrow(SupportError)
    await expect(signSupportWebhookPayload(payload, secret, 1.5)).rejects.toThrow(SupportError)
  })
})

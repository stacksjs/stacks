import type { AnalyticsConfig } from '@stacksjs/types'
import { describe, expect, test } from 'bun:test'
import { FATHOM_DEFAULT_SCRIPT_URL, generateFathomScript, getFathomAnalyticsHead } from '../src/drivers/fathom'
import { generateGoogleAnalyticsScript, getGoogleAnalyticsHead } from '../src/drivers/google-analytics'
import { generatePlausibleScript, getPlausibleAnalyticsHead, plausibleScriptUrl } from '../src/drivers/plausible'
import { ANALYTICSHQ_DEFAULT_SCRIPT, generateAnalyticsHqScript, getAnalyticsHqHead, trackAnalyticsHqEvent } from '../src/drivers/analyticshq'
import { ANALYTICS_DRIVERS, generateAnalyticsScript, getAnalyticsHead, isAnalyticsDriver } from '../src/registry'

describe('Fathom driver', () => {
  test('returns no tags when siteId is missing', () => {
    expect(getFathomAnalyticsHead({ siteId: '' })).toEqual([])
    expect(generateFathomScript({ siteId: '' })).toBe('')
  })

  test('emits a deferred script tag with the site ID', () => {
    const script = generateFathomScript({ siteId: 'WOLZMJDL' })
    expect(script).toContain(`src="${FATHOM_DEFAULT_SCRIPT_URL}"`)
    expect(script).toContain('data-site="WOLZMJDL"')
    expect(script).toContain(' defer>')
    expect(script).toContain('</script>')
  })

  test('honorDnt maps to data-honor-dnt', () => {
    expect(generateFathomScript({ siteId: 'ABC' })).not.toContain('data-honor-dnt')
    expect(generateFathomScript({ siteId: 'ABC', honorDnt: true })).toContain('data-honor-dnt="true"')
  })

  test('spa maps to data-spa="auto"', () => {
    expect(generateFathomScript({ siteId: 'ABC' })).not.toContain('data-spa')
    expect(generateFathomScript({ siteId: 'ABC', spa: true })).toContain('data-spa="auto"')
  })

  test('scriptUrl overrides the CDN so the script can be served first-party', () => {
    const script = generateFathomScript({ siteId: 'ABC', scriptUrl: 'https://example.com/s.js' })
    expect(script).toContain('src="https://example.com/s.js"')
    expect(script).not.toContain(FATHOM_DEFAULT_SCRIPT_URL)
  })

  test('escapes attribute values', () => {
    const script = generateFathomScript({ siteId: 'a"><script>alert(1)</script>' })
    expect(script).not.toContain('<script>alert(1)')
    expect(script).toContain('&quot;')
  })
})

describe('Plausible driver', () => {
  test('returns no tags when domain is missing', () => {
    expect(getPlausibleAnalyticsHead({ domain: '' })).toEqual([])
    expect(generatePlausibleScript({ domain: '' })).toBe('')
  })

  test('emits a deferred script tag with the domain', () => {
    const script = generatePlausibleScript({ domain: 'example.com' })
    expect(script).toContain('data-domain="example.com"')
    expect(script).toContain('src="https://plausible.io/js/script.js"')
    expect(script).toContain(' defer>')
  })

  test('hashMode and trackLocalhost select script variants', () => {
    expect(plausibleScriptUrl({ domain: 'a.com', hashMode: true })).toBe('https://plausible.io/js/script.hash.js')
    expect(plausibleScriptUrl({ domain: 'a.com', trackLocalhost: true })).toBe('https://plausible.io/js/script.local.js')
    expect(plausibleScriptUrl({ domain: 'a.com', hashMode: true, trackLocalhost: true }))
      .toBe('https://plausible.io/js/script.hash.local.js')
  })

  test('scriptUrl overrides the computed variant', () => {
    expect(plausibleScriptUrl({ domain: 'a.com', hashMode: true, scriptUrl: 'https://a.com/p.js' }))
      .toBe('https://a.com/p.js')
  })
})

describe('Google Analytics driver', () => {
  test('returns no tags when trackingId is missing', () => {
    expect(getGoogleAnalyticsHead({ trackingId: '' })).toEqual([])
    expect(generateGoogleAnalyticsScript({ trackingId: '' })).toBe('')
  })

  test('emits the gtag loader and the inline bootstrap', () => {
    const script = generateGoogleAnalyticsScript({ trackingId: 'G-ABC123' })
    expect(script).toContain('src="https://www.googletagmanager.com/gtag/js?id=G-ABC123"')
    expect(script).toContain(' async>')
    expect(script).toContain(`gtag('config',"G-ABC123")`)
  })

  test('debug enables debug_mode', () => {
    expect(generateGoogleAnalyticsScript({ trackingId: 'G-ABC' })).not.toContain('debug_mode')
    expect(generateGoogleAnalyticsScript({ trackingId: 'G-ABC', debug: true })).toContain('debug_mode:true')
  })

  test('a tracking ID cannot break out of the inline script', () => {
    const script = generateGoogleAnalyticsScript({ trackingId: '</script><script>alert(1)' })
    expect(script).not.toContain('</script><script>alert(1)')
    expect(script).toContain('\\u003C')
  })
})

describe('AnalyticsHQ driver', () => {
  test('emits the tag the AnalyticsHQ dashboard hands out', () => {
    expect(generateAnalyticsHqScript({ siteId: 'd61994a9bf380d24c81029c3' }))
      .toContain(`<script src="${ANALYTICSHQ_DEFAULT_SCRIPT}" data-site="d61994a9bf380d24c81029c3" defer`)
  })

  test('writes only the non-default switches', () => {
    const [, attributes] = getAnalyticsHqHead({ siteId: 's', respectDnt: false, vitals: false })[0]!
    expect(attributes['data-respect-dnt']).toBe('false')
    expect(attributes['data-vitals']).toBe('false')

    const [, defaults] = getAnalyticsHqHead({ siteId: 's', respectDnt: true, vitals: true })[0]!
    expect('data-respect-dnt' in defaults).toBe(false)
    expect('data-vitals' in defaults).toBe(false)
  })

  test('a self-hosted instance or custom domain replaces the script URL', () => {
    expect(generateAnalyticsHqScript({ siteId: 's', scriptUrl: 'https://stats.example.com/script.js' }))
      .toContain('src="https://stats.example.com/script.js"')
  })

  test('no site id, no tag', () => {
    expect(getAnalyticsHqHead({ siteId: '' })).toEqual([])
  })
})

describe('Analytics driver registry', () => {
  test('every documented driver value is implemented', () => {
    expect([...ANALYTICS_DRIVERS].sort()).toEqual(['analyticshq', 'fathom', 'google-analytics', 'plausible', 'self-hosted'])
    for (const driver of ANALYTICS_DRIVERS)
      expect(isAnalyticsDriver(driver)).toBe(true)
  })

  test('dispatches on the configured driver', () => {
    const config: AnalyticsConfig = {
      driver: 'fathom',
      drivers: { fathom: { siteId: 'WOLZMJDL' } },
    }
    expect(generateAnalyticsScript(config)).toContain('data-site="WOLZMJDL"')
  })

  test('each driver is reachable through the registry', () => {
    expect(generateAnalyticsScript({
      driver: 'plausible',
      drivers: { plausible: { domain: 'example.com' } },
    })).toContain('data-domain="example.com"')

    expect(generateAnalyticsScript({
      driver: 'google-analytics',
      drivers: { googleAnalytics: { trackingId: 'G-1' } },
    })).toContain('gtag')

    expect(generateAnalyticsScript({
      driver: 'analyticshq',
      drivers: { analyticshq: { siteId: 'abc123' } },
    })).toContain('data-site="abc123"')

    expect(generateAnalyticsScript({
      driver: 'self-hosted',
      drivers: { selfHosted: { siteId: 's', apiEndpoint: 'https://api.example.com' } },
    })).toContain('data-api="https://api.example.com"')
  })

  test('an unknown driver throws instead of emitting nothing', () => {
    expect(() => getAnalyticsHead({ driver: 'matomo' as never }))
      .toThrow(/Unknown analytics driver "matomo"/)
  })

  test('a selected but unconfigured third-party driver throws and names the config key', () => {
    expect(() => getAnalyticsHead({ driver: 'fathom' })).toThrow(/drivers\.fathom\.siteId/)
    expect(() => getAnalyticsHead({ driver: 'plausible', drivers: {} })).toThrow(/drivers\.plausible\.domain/)
    expect(() => getAnalyticsHead({ driver: 'google-analytics', drivers: {} }))
      .toThrow(/drivers\.googleAnalytics\.trackingId/)
    expect(() => getAnalyticsHead({ driver: 'self-hosted', drivers: { selfHosted: { siteId: 's', apiEndpoint: '' } } }))
      .toThrow(/drivers\.selfHosted\.apiEndpoint/)
  })

  test('defaults to AnalyticsHQ when its site id is present', () => {
    const config: AnalyticsConfig = {
      drivers: { analyticshq: { siteId: 'first-party-site' } },
    }

    expect(generateAnalyticsScript(config)).toContain('data-site="first-party-site"')
  })

  test('the AnalyticsHQ default is a no-op until a site id is present', () => {
    expect(getAnalyticsHead({})).toEqual([])
    expect(generateAnalyticsScript({})).toBe('')
    expect(getAnalyticsHead({ driver: 'analyticshq', drivers: {} })).toEqual([])
  })
})

describe('the shipped config resolves', () => {
  test('config/analytics.ts selects AnalyticsHQ only in allowed environments', async () => {
    const analytics = (await import('../../../../../config/analytics')).default
    const previous = process.env.APP_ENV

    try {
      process.env.APP_ENV = 'test'
      expect(generateAnalyticsScript(analytics)).toBe('')

      process.env.APP_ENV = 'production'
      expect(generateAnalyticsScript(analytics)).toContain('data-site="69c8bfbf9ceec19f6f41c06d"')
      expect(analytics.injectHead).toBe(true)
    }
    finally {
      if (previous === undefined)
        delete process.env.APP_ENV
      else process.env.APP_ENV = previous
    }
  })
})

describe('trackAnalyticsHqEvent()', () => {
  test('posts a server-side event beacon to /collect and respects the environment gate', async () => {
    const calls: Array<{ url: string, init?: RequestInit }> = []
    const fakeFetch = async (url: string, init?: RequestInit): Promise<Response> => {
      calls.push({ url, init })
      return new Response(null, { status: 204 })
    }

    const skipped = await trackAnalyticsHqEvent(
      { siteId: 'site_1', event: 'Signup', url: 'https://stacksjs.com/signup', environment: 'local' },
      { baseUrl: 'https://analyticshq.test', environments: ['production', 'staging'], fetch: fakeFetch },
    )
    expect(skipped).toEqual({ sent: false, reason: 'environment_excluded' })
    expect(calls).toHaveLength(0)

    const sent = await trackAnalyticsHqEvent(
      {
        siteId: 'site_1',
        event: 'Purchase',
        url: 'https://stacksjs.com/checkout',
        properties: { value: 49, currency: 'USD' },
        environment: 'production',
      },
      { baseUrl: 'https://analyticshq.test/', environments: ['production', 'staging'], readKey: 'the-site-key', fetch: fakeFetch },
    )
    expect(sent).toEqual({ sent: true, status: 204 })
    expect(calls[0]!.url).toBe('https://analyticshq.test/collect')
    expect(new Headers(calls[0]!.init?.headers).get('authorization')).toBe('Bearer the-site-key')
    expect(String(calls[0]!.init?.body)).not.toContain('the-site-key')
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({
      s: 'site_1',
      e: 'Purchase',
      u: 'https://stacksjs.com/checkout',
      p: { value: 49, currency: 'USD' },
      environment: 'production',
    })
  })

  test('never throws when siteId is missing or fetch fails', async () => {
    expect(await trackAnalyticsHqEvent({ siteId: '', event: 'Signup' })).toEqual({ sent: false, reason: 'missing_site_id' })
    expect(await trackAnalyticsHqEvent(
      { siteId: 'site_1', event: 'Signup' },
      { readKey: 'the-site-key', fetch: async () => { throw new Error('offline') } },
    )).toEqual({ sent: false, reason: 'offline' })
  })

  test('a server without the read key is told so instead of sending an event that is dropped', async () => {
    const previous = process.env.ANALYTICSHQ_READ_KEY
    const authorizations: Array<string | null> = []
    const fetch = async (_url: string, init?: RequestInit): Promise<Response> => {
      authorizations.push(new Headers(init?.headers).get('authorization'))
      return new Response(null, { status: 204 })
    }
    try {
      delete process.env.ANALYTICSHQ_READ_KEY
      expect(await trackAnalyticsHqEvent({ siteId: 'site_1', event: 'Signup' }, { fetch })).toEqual({ sent: false, reason: 'missing_read_key' })
      expect(authorizations).toEqual([])
      process.env.ANALYTICSHQ_READ_KEY = 'from-the-environment'
      expect(await trackAnalyticsHqEvent({ siteId: 'site_1', event: 'Signup' }, { fetch })).toEqual({ sent: true, status: 204 })
      expect(authorizations).toEqual(['Bearer from-the-environment'])
    }
    finally {
      if (previous === undefined)
        delete process.env.ANALYTICSHQ_READ_KEY
      else process.env.ANALYTICSHQ_READ_KEY = previous
    }
  })

  test('an app names its install and version the way app mode reads them, and never sends the key', async () => {
    const calls: Array<RequestInit | undefined> = []
    const installId = '3f2b8c1e-9a4d-4e7b-b1c2-0d9e8f7a6b5c'
    expect(await trackAnalyticsHqEvent(
      { siteId: 'site_1', event: 'Export', environment: 'production', app: { installId, version: '1.4.2', platform: 'darwin' } },
      { readKey: 'the-site-key', fetch: async (_url, init) => { calls.push(init); return new Response(null, { status: 204 }) } },
    )).toEqual({ sent: true, status: 204 })
    expect(JSON.parse(String(calls[0]?.body)).app).toEqual({ id: installId, version: '1.4.2', os: 'darwin' })
    expect(new Headers(calls[0]?.headers).get('authorization')).toBeNull()
  })
})

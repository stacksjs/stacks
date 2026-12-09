/**
 * stacksjs/stacks#3578: with `injectHead: true`, the stx servers put the
 * configured driver's tag in each page's head. Off, excluded paths, other
 * environments and pages that already carry the tag are left exactly as they
 * were.
 */

import type { AnalyticsConfig } from '@stacksjs/types'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { gunzipSync, gzipSync } from 'node:zlib'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { allowCspSources, applyViewSecurityHeaders, resolveViewSecurityRules } from '../../server/src/security-headers'
import { analyticsCspSources } from '../src/csp'
import { injectAnalyticsHead, injectsAnalyticsHead, insertAnalyticsHead, matchesPathPattern, resetAnalyticsHeadWarnings } from '../src/inject'

const PAGE = '<!doctype html><html><head><title>Home</title></head><body><h1>Hi</h1></body></html>'
const SCRIPT = 'https://analyticshq.org/script.js'

const on: AnalyticsConfig = { driver: 'analyticshq', injectHead: true, drivers: { analyticshq: { siteId: 'site-1' } } }

let savedAppEnv: string | undefined
beforeEach(() => {
  savedAppEnv = process.env.APP_ENV
  resetAnalyticsHeadWarnings()
})
afterEach(() => {
  if (savedAppEnv === undefined)
    delete process.env.APP_ENV
  else process.env.APP_ENV = savedAppEnv
})

function page(path = '/', body = PAGE, headers: Record<string, string> = {}): [Request, Response] {
  return [new Request(`http://app.test${path}`), new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8', ...headers } })]
}

const count = (html: string) => html.split(SCRIPT).length - 1

describe('injectAnalyticsHead()', () => {
  test('puts exactly one tag before </head>', async () => {
    const injected = await injectAnalyticsHead(...page(), on)
    const html = await injected!.text()
    expect(count(html)).toBe(1)
    expect(html.indexOf(SCRIPT)).toBeLessThan(html.indexOf('</head>'))
    expect(html).toContain('data-site="site-1"')
    expect(injected!.headers.get('content-length')).toBeNull()
  })

  test('off, the page is untouched', async () => {
    expect(await injectAnalyticsHead(...page(), { ...on, injectHead: false })).toBeUndefined()
    expect(await injectAnalyticsHead(...page(), { ...on, injectHead: undefined })).toBeUndefined()
  })

  test('excluded paths get no tag: the dashboard by default, or the app\'s own list', async () => {
    expect(await injectAnalyticsHead(...page('/dashboard'), on)).toBeUndefined()
    expect(await injectAnalyticsHead(...page('/dashboard/users/1'), on)).toBeUndefined()
    const custom = { ...on, injectHeadExcept: ['/admin/**', '/preview/*'] }
    expect(await injectAnalyticsHead(...page('/admin/settings'), custom)).toBeUndefined()
    expect(await injectAnalyticsHead(...page('/preview/draft'), custom)).toBeUndefined()
    expect(await injectAnalyticsHead(...page('/dashboard'), custom)).toBeDefined()
  })

  test('only in the configured environments', async () => {
    const gated = { ...on, environments: ['production'] }
    process.env.APP_ENV = 'local'
    expect(await injectAnalyticsHead(...page(), gated)).toBeUndefined()
    process.env.APP_ENV = 'production'
    expect(count(await (await injectAnalyticsHead(...page(), gated))!.text())).toBe(1)
  })

  test('a page that already loads the script keeps its one tag, with a warning once', async () => {
    const warnings: string[] = []
    const carried = PAGE.replace('</head>', `<script src="${SCRIPT}" data-site="site-1" defer></script></head>`)
    expect(await injectAnalyticsHead(...page('/', carried), on, { onWarning: m => warnings.push(m) })).toBeUndefined()
    expect(await injectAnalyticsHead(...page('/', carried), on, { onWarning: m => warnings.push(m) })).toBeUndefined()
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('already loads the analytics script')
  })

  test('leaves fragments, non-HTML, errors and writes alone', async () => {
    expect(await injectAnalyticsHead(...page('/', PAGE, { 'x-stx-fragment': 'true' }), on)).toBeUndefined()
    expect(await injectAnalyticsHead(new Request('http://app.test/'), new Response('{}', { headers: { 'content-type': 'application/json' } }), on)).toBeUndefined()
    expect(await injectAnalyticsHead(new Request('http://app.test/'), new Response(PAGE, { status: 404, headers: { 'content-type': 'text/html' } }), on)).toBeUndefined()
    expect(await injectAnalyticsHead(new Request('http://app.test/', { method: 'POST' }), new Response(PAGE, { headers: { 'content-type': 'text/html' } }), on)).toBeUndefined()
  })

  test('a compressed page is injected and re-compressed the same way', async () => {
    const [request, response] = page('/', gzipSync(new TextEncoder().encode(PAGE)) as unknown as string, { 'content-encoding': 'gzip' })
    const injected = await injectAnalyticsHead(request, response, on)
    expect(injected!.headers.get('content-encoding')).toBe('gzip')
    expect(count(new TextDecoder().decode(gunzipSync(new Uint8Array(await injected!.arrayBuffer()))))).toBe(1)
  })

  test('a misconfigured driver warns and serves the page as it was', async () => {
    const warnings: string[] = []
    const broken: AnalyticsConfig = { driver: 'fathom', injectHead: true, drivers: {} }
    expect(await injectAnalyticsHead(...page(), broken, { onWarning: m => warnings.push(m) })).toBeUndefined()
    expect(warnings[0]).toContain('not configured')
  })
})

describe('helpers', () => {
  test('insertAnalyticsHead leaves a page with no </head> alone', () => {
    expect(insertAnalyticsHead('<p>partial</p>', [['script', { src: SCRIPT }]]).outcome).toBe('no-head')
  })

  test('path patterns', () => {
    expect(matchesPathPattern('/dashboard/**', '/dashboard')).toBe(true)
    expect(matchesPathPattern('/dashboard/**', '/dashboards')).toBe(false)
    expect(matchesPathPattern('/a/*/c', '/a/b/c')).toBe(true)
    expect(matchesPathPattern('/a/*/c', '/a/b/x/c')).toBe(false)
  })
})

// The stx servers write the tag and, with `server.security.csp` on, the page
// policy. The policy's defaults refused the tag's script and its beacon, so
// an app that turned both on had analytics that silently recorded nothing.
describe('the page Content-Security-Policy allows the tag the framework injects', () => {
  test('each driver names where its script loads from and where it reports', () => {
    expect(analyticsCspSources(on)).toEqual({ 'script-src': ['https://analyticshq.org'], 'connect-src': ['https://analyticshq.org'] })
    expect(analyticsCspSources({ ...on, drivers: { analyticshq: { siteId: 'site-1', scriptUrl: 'https://stats.example.com/script.js' } } }))
      .toEqual({ 'script-src': ['https://stats.example.com'], 'connect-src': ['https://stats.example.com'] })
    expect(analyticsCspSources({ driver: 'fathom', injectHead: true, drivers: { fathom: { siteId: 'ABCDEFGH' } } }))
      .toEqual({ 'script-src': ['https://cdn.usefathom.com'], 'connect-src': ['https://cdn.usefathom.com'] })
    expect(analyticsCspSources({ driver: 'plausible', injectHead: true, drivers: { plausible: { domain: 'example.com' } } }))
      .toEqual({ 'script-src': ['https://plausible.io'], 'connect-src': ['https://plausible.io'] })

    const google = analyticsCspSources({ driver: 'google-analytics', injectHead: true, drivers: { googleAnalytics: { trackingId: 'G-FIXTURE123' } } })
    expect(google['script-src']![0]).toBe('https://www.googletagmanager.com')
    expect(google['script-src']![1]).toMatch(/^'sha256-[A-Za-z0-9+/]{43}='$/)
    expect(google['connect-src']).toEqual(['https://www.googletagmanager.com', 'https://*.google-analytics.com', 'https://*.analytics.google.com', 'https://*.googletagmanager.com'])
  })

  test('a script on the app\'s own origin needs nothing', () => {
    expect(analyticsCspSources({ ...on, drivers: { analyticshq: { siteId: 'site-1', scriptUrl: '/js/script.js' } } })).toEqual({})
  })

  test('no tag, no sources: injection off, analytics off, another environment, a driver not configured', () => {
    expect(analyticsCspSources(undefined)).toEqual({})
    expect(analyticsCspSources({ ...on, injectHead: false })).toEqual({})
    expect(analyticsCspSources({ ...on, enabled: false })).toEqual({})
    expect(analyticsCspSources({ ...on, drivers: { analyticshq: { siteId: '' } } })).toEqual({})
    expect(analyticsCspSources({ driver: 'fathom', injectHead: true, drivers: {} })).toEqual({})
    process.env.APP_ENV = 'local'
    expect(analyticsCspSources({ ...on, environments: ['production'] })).toEqual({})
    process.env.APP_ENV = 'production'
    expect(analyticsCspSources({ ...on, environments: ['production'] })).toEqual({ 'script-src': ['https://analyticshq.org'], 'connect-src': ['https://analyticshq.org'] })
  })

  // Both stx servers resolve the page policy once at boot, and both inject.
  // One that widened the policy and one that did not would differ only in a
  // browser console.
  for (const [name, file] of Object.entries({ 'buddy dev': '../../actions/src/dev/views.ts', 'buddy serve': '../../buddy/src/production-server.ts' })) {
    test(`${name} adds the sources to the policy it resolves at boot, on the paths that get the tag`, () => {
      const source = readFileSync(join(import.meta.dir, file), 'utf8')
      const resolved = source.indexOf('resolveViewSecurityRules(config.server?.security')
      const wiring = source.slice(resolved, source.indexOf('applyViewSecurityHeaders(req', resolved))
      expect(resolved).toBeGreaterThan(-1)
      expect(wiring).toContain('embeddableRules = allowCspSources(embeddableRules, analyticsCspSources(analyticsConfig)')
      expect(wiring).toContain('applies: pathname => injectsAnalyticsHead(analyticsConfig, pathname)')
    })
  }

  // The two steps as `buddy dev` and `buddy serve` run them: the tag goes in,
  // then the headers are stamped on the page the browser gets.
  async function servedPage(config: AnalyticsConfig, path = '/'): Promise<{ html: string, policy: string, cacheControl: string | null }> {
    const rules = allowCspSources(resolveViewSecurityRules({ csp: true }, undefined, false), analyticsCspSources(config), { applies: pathname => injectsAnalyticsHead(config, pathname) })
    const [request, response] = page(path)
    const injected = await injectAnalyticsHead(request, response, config) ?? response
    const secured = applyViewSecurityHeaders(request, injected, rules) ?? injected
    return { html: await secured.text(), policy: secured.headers.get('Content-Security-Policy') ?? '', cacheControl: secured.headers.get('Cache-Control') }
  }
  const sourcesOf = (policy: string, name: string): string[] => policy.split('; ').find(part => part.startsWith(`${name} `))?.split(' ').slice(1) ?? []

  test('the injected script and its beacon pass the policy sent with the page', async () => {
    const { html, policy, cacheControl } = await servedPage(on)
    expect(count(html)).toBe(1)
    const scriptOrigin = new URL(SCRIPT).origin
    expect(sourcesOf(policy, 'script-src')).toEqual(['\'self\'', scriptOrigin])
    expect(sourcesOf(policy, 'connect-src')).toEqual(['\'self\'', scriptOrigin])
    // An origin in the policy rather than a nonce on the tag: the page is the
    // same for every visitor and is not marked private.
    expect(html).not.toContain('nonce=')
    expect(cacheControl).toBeNull()
  })

  test('a page that gets no tag gets no wider policy', async () => {
    const { html, policy } = await servedPage(on, '/dashboard/orders')
    expect(count(html)).toBe(0)
    expect(policy).toContain('script-src \'self\';')
    expect(policy).not.toContain('analyticshq.org')
  })

  test('an inline tag is allowed by the hash of the body the page carries', async () => {
    const config: AnalyticsConfig = { driver: 'self-hosted', injectHead: true, drivers: { selfHosted: { siteId: 'site-1', apiEndpoint: 'https://stats.example.com/api' } } }
    const { html, policy } = await servedPage(config)
    const body = /<script data-stacks-analytics="self-hosted"[^>]*>([\s\S]*?)<\/script>/.exec(html)?.[1]
    expect(body).toBeDefined()
    // Hashed from the served bytes here, not from the config, so a renderer
    // that changed the body would fail this rather than the browser.
    expect(sourcesOf(policy, 'script-src')).toContain(`'sha256-${createHash('sha256').update(body!).digest('base64')}'`)
    expect(sourcesOf(policy, 'script-src')).not.toContain('\'unsafe-inline\'')
    expect(sourcesOf(policy, 'connect-src')).toEqual(['\'self\'', 'https://stats.example.com'])
  })

  test('both of Google Analytics\' tags pass: the loader by origin, the bootstrap by hash', async () => {
    const config: AnalyticsConfig = { driver: 'google-analytics', injectHead: true, drivers: { googleAnalytics: { trackingId: 'G-FIXTURE123' } } }
    const { html, policy } = await servedPage(config)
    const bootstrap = /<script>(window\.dataLayer[\s\S]*?)<\/script>/.exec(html)?.[1]
    expect(bootstrap).toBeDefined()
    expect(sourcesOf(policy, 'script-src')).toEqual(['\'self\'', 'https://www.googletagmanager.com', `'sha256-${createHash('sha256').update(bootstrap!).digest('base64')}'`])
    expect(sourcesOf(policy, 'connect-src')).toContain('https://*.google-analytics.com')
  })
})

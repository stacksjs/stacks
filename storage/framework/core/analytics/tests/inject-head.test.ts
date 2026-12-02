/**
 * stacksjs/stacks#3578: with `injectHead: true`, the stx servers put the
 * configured driver's tag in each page's head. Off, excluded paths, other
 * environments and pages that already carry the tag are left exactly as they
 * were.
 */

import type { AnalyticsConfig } from '@stacksjs/types'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { gunzipSync, gzipSync } from 'node:zlib'
import { injectAnalyticsHead, insertAnalyticsHead, matchesPathPattern, resetAnalyticsHeadWarnings } from '../src/inject'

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

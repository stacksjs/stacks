/**
 * Declarative redirects for the views server.
 *
 * A Stacks app replacing an older site had nowhere to say "this URL moved".
 * `config/server.ts` could forward a path to the API, and a page could redirect
 * from `definePageMeta`, but that needs a real page to exist at the old URL —
 * which means committing a stub `.stx` per legacy path purely to throw the
 * request away again.
 *
 * These cover the rules the resolver has to get right: the normalising that
 * makes a table readable, the two footguns it refuses (redirecting `/api/**`,
 * and a rule that points at itself), and the query-string handling that decides
 * whether an inbound campaign keeps its attribution across the hop.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'bun:test'
import {
  DEFAULT_REDIRECT_STATUS,
  describeRedirectRules,
  loadRouteRedirects,
  redirectLocalePrefix,
  resolveRedirect,
  resolveRedirectRules,
} from '../src/redirects'

const at = (path: string) => new URL(`http://localhost${path}`)

describe('resolveRedirectRules', () => {
  test('accepts the shorthand string form', () => {
    const rules = resolveRedirectRules({ '/old': '/new' })

    expect(rules.get('/old')).toEqual({
      from: '/old',
      to: '/new',
      status: DEFAULT_REDIRECT_STATUS,
      preserveQuery: true,
      subtree: false,
    })
  })

  test('defaults to a permanent redirect', () => {
    expect(DEFAULT_REDIRECT_STATUS).toBe(301)
    expect(resolveRedirectRules({ '/old': '/new' }).get('/old')?.status).toBe(301)
  })

  test('honours an explicit status and preserveQuery', () => {
    const rules = resolveRedirectRules({
      '/sale': { to: '/specials', status: 302, preserveQuery: false },
    })

    expect(rules.get('/sale')).toMatchObject({ status: 302, preserveQuery: false })
  })

  test('treats a trailing slash as insignificant', () => {
    const rules = resolveRedirectRules({ '/our-story/': '/story' })

    expect(rules.has('/our-story')).toBe(true)
    expect(resolveRedirect(at('/our-story/'), rules)?.status).toBe(301)
    expect(resolveRedirect(at('/our-story'), rules)?.status).toBe(301)
  })

  test('drops a rule that would loop', () => {
    // `/a` -> `/a` and `/a` -> `/a/` are the same destination once normalised,
    // and the browser is what finds out otherwise.
    expect(resolveRedirectRules({ '/a': '/a' }).size).toBe(0)
    expect(resolveRedirectRules({ '/a': '/a/' }).size).toBe(0)
    expect(resolveRedirectRules({ '/a/': '/a' }).size).toBe(0)
  })

  test('leaves an absolute target alone even when the path matches', () => {
    // Not a loop: a different host that happens to share the path.
    const rules = resolveRedirectRules({ '/docs': 'https://docs.example.com/docs' })

    expect(rules.get('/docs')?.to).toBe('https://docs.example.com/docs')
  })

  test('refuses to redirect the API', () => {
    const rules = resolveRedirectRules({
      '/api/old': '/api/new',
      '/api': '/',
      '/page': '/other',
    })

    expect(rules.has('/api/old')).toBe(false)
    expect(rules.has('/api')).toBe(false)
    expect(rules.has('/page')).toBe(true)
  })

  test('drops malformed entries rather than throwing', () => {
    const rules = resolveRedirectRules({
      'no-leading-slash': '/somewhere',
      '/empty-target': '',
      '/good': '/fine',
    })

    expect(rules.size).toBe(1)
    expect(rules.has('/good')).toBe(true)
  })

  test('is empty for no configuration', () => {
    expect(resolveRedirectRules().size).toBe(0)
    expect(resolveRedirectRules({}).size).toBe(0)
  })
})

describe('resolveRedirect', () => {
  const rules = resolveRedirectRules({
    '/old': '/new',
    '/temp': { to: '/new', status: 302 },
    '/bare': { to: '/new', preserveQuery: false },
    '/tagged': '/new?ref=legacy',
  })

  test('answers a matched path with a Location header', () => {
    const res = resolveRedirect(at('/old'), rules)

    expect(res?.status).toBe(301)
    expect(res?.headers.get('Location')).toBe('/new')
  })

  test('carries the query string over by default', () => {
    // A redirect that drops `?utm_source=…` loses the attribution for the very
    // visit it just forwarded.
    expect(resolveRedirect(at('/old?utm_source=news'), rules)?.headers.get('Location'))
      .toBe('/new?utm_source=news')
  })

  test('merges with a query string the target already carries', () => {
    expect(resolveRedirect(at('/tagged?utm_source=news'), rules)?.headers.get('Location'))
      .toBe('/new?ref=legacy&utm_source=news')
  })

  test('drops the query string when told to', () => {
    expect(resolveRedirect(at('/bare?utm_source=news'), rules)?.headers.get('Location'))
      .toBe('/new')
  })

  test('caches a permanent redirect and not a temporary one', () => {
    expect(resolveRedirect(at('/old'), rules)?.headers.get('Cache-Control')).toBe('public, max-age=3600')
    expect(resolveRedirect(at('/temp'), rules)?.headers.get('Cache-Control')).toBe('no-store')
  })

  test('sends a fragment request to an external destination through the browser', () => {
    const destination = 'https://policies.example.test/privacy?version=current'
    const external = resolveRedirectRules({ '/policy': { to: destination, preserveQuery: false } })
    const url = at('/policy?source=registration')
    const fragment = resolveRedirect(url, external, new Headers({ 'X-STX-Router': 'true' }))

    expect(fragment?.status).toBe(200)
    expect(fragment?.headers.get('X-STX-Location')).toBe(destination)
    expect(fragment?.headers.get('Location')).toBeNull()
    expect(fragment?.headers.get('Cache-Control')).toBe('no-store')
    expect(fragment?.headers.get('Vary')).toBe('X-STX-Router')

    const document = resolveRedirect(url, external)
    expect(document?.status).toBe(301)
    expect(document?.headers.get('Location')).toBe(destination)
    expect(document?.headers.get('Vary')).toBe('X-STX-Router')
    expect(document?.headers.get('Cache-Control')).toBe('public, max-age=3600')
  })

  test('preserves a same-origin redirect for an stx fragment', () => {
    const local = resolveRedirectRules({ '/old': 'http://localhost/new' })
    const response = resolveRedirect(at('/old?ref=news'), local, new Headers({ 'X-STX-Router': 'true' }))

    expect(response?.status).toBe(301)
    expect(response?.headers.get('Location')).toBe('http://localhost/new?ref=news')
    expect(response?.headers.get('X-STX-Location')).toBeNull()
  })

  test('carries on routing for an unmatched path', () => {
    expect(resolveRedirect(at('/menu'), rules)).toBeUndefined()
    expect(resolveRedirect(at('/'), rules)).toBeUndefined()
  })

  test('carries on routing when nothing is configured', () => {
    expect(resolveRedirect(at('/old'))).toBeUndefined()
    expect(resolveRedirect(at('/old'), resolveRedirectRules({}))).toBeUndefined()
  })
})

describe('describeRedirectRules', () => {
  test('says so when there are none', () => {
    expect(describeRedirectRules(resolveRedirectRules({}))).toBe('none')
  })

  test('lists a short table in full', () => {
    expect(describeRedirectRules(resolveRedirectRules({ '/a': '/b', '/c': '/d' })))
      .toBe('/a → /b, /c → /d')
  })

  test('truncates a long one, because boot output nobody reads is noise', () => {
    const many = Object.fromEntries(
      Array.from({ length: 6 }, (_, i) => [`/old-${i}`, `/new-${i}`]),
    )

    expect(describeRedirectRules(resolveRedirectRules(many)))
      .toBe('/old-0 → /new-0, /old-1 → /new-1, /old-2 → /new-2 (+3 more)')
  })
})

/**
 * Moving a whole section to another host.
 *
 * Exact rules cannot express this: `/dashboard/events/[id]` is a real page, so
 * there is no finite list of paths to enumerate. That is the case `/section/*`
 * exists for, and the reason the original "no wildcards" rule needed exactly
 * one exception rather than none.
 */
describe('subtree redirects', () => {
  const rules = resolveRedirectRules({
    '/dashboard/*': 'https://dashboard.example.com',
  })

  test('moves the section root', () => {
    expect(resolveRedirect(at('/dashboard'), rules)?.headers.get('location'))
      .toBe('https://dashboard.example.com')
  })

  test('carries the rest of the path onto the new host', () => {
    expect(resolveRedirect(at('/dashboard/messages'), rules)?.headers.get('location'))
      .toBe('https://dashboard.example.com/messages')
  })

  test('covers a dynamic page, which is the whole point', () => {
    expect(resolveRedirect(at('/dashboard/events/42'), rules)?.headers.get('location'))
      .toBe('https://dashboard.example.com/events/42')
  })

  test('stops at a path boundary rather than a string prefix', () => {
    // `/dashboards` is a different section and must not be swallowed.
    expect(resolveRedirect(at('/dashboards'), rules)).toBeUndefined()
    expect(resolveRedirect(at('/dashboard-archive'), rules)).toBeUndefined()
  })

  test('leaves everything else alone', () => {
    expect(resolveRedirect(at('/events'), rules)).toBeUndefined()
  })

  test('keeps the query string', () => {
    expect(resolveRedirect(at('/dashboard/messages?tab=sent'), rules)?.headers.get('location'))
      .toBe('https://dashboard.example.com/messages?tab=sent')
  })

  test('an exact rule beats a subtree rule for the same URL', () => {
    const mixed = resolveRedirectRules({
      '/dashboard/*': 'https://dashboard.example.com',
      '/dashboard/legacy': '/archive',
    })

    expect(resolveRedirect(at('/dashboard/legacy'), mixed)?.headers.get('location')).toBe('/archive')
    expect(resolveRedirect(at('/dashboard/other'), mixed)?.headers.get('location'))
      .toBe('https://dashboard.example.com/other')
  })

  test('the longest matching prefix wins, whatever the declaration order', () => {
    // So a section can be carved out of a broader rule without the table
    // depending on the order someone happened to write it in.
    const nested = resolveRedirectRules({
      '/dashboard/*': 'https://dashboard.example.com',
      '/dashboard/reports/*': 'https://reports.example.com',
    })

    expect(resolveRedirect(at('/dashboard/reports/q4'), nested)?.headers.get('location'))
      .toBe('https://reports.example.com/q4')
  })

  test('still refuses to touch the API', () => {
    const api = resolveRedirectRules({ '/api/*': 'https://elsewhere.example.com' })
    expect(resolveRedirect(at('/api/campushq/messages'), api)).toBeUndefined()
  })

  test('does not double the slash when the target has a trailing one', () => {
    const trailing = resolveRedirectRules({ '/dashboard/*': 'https://dashboard.example.com/' })
    expect(resolveRedirect(at('/dashboard/messages'), trailing)?.headers.get('location'))
      .toBe('https://dashboard.example.com/messages')
  })
})

describe('loadRouteRedirects', () => {
  function generated(source: string): { file: string, done: () => void } {
    const directory = mkdtempSync(join(tmpdir(), 'route-redirects-'))
    const file = join(directory, 'routes.ts')
    writeFileSync(file, source)
    return { file, done: () => rmSync(directory, { recursive: true, force: true }) }
  }

  test('reads the redirects routes/ declared, as rules the views server answers', async () => {
    const { file, done } = generated(`export const routeNames = {} as const
export const routeRedirects = {
  '/before': { to: '/', status: 301 },
  '/posts/{id}': { to: '/blog', status: 302 },
} as const
`)
    try {
      const redirects = await loadRouteRedirects(file)
      // A {parameter} path is left to the API: rules here match exact paths.
      expect(redirects).toEqual({ '/before': { to: '/', status: 301 } })

      const response = resolveRedirect(at('/before?locale=de'), resolveRedirectRules(redirects))
      expect(response?.status).toBe(301)
      expect(response?.headers.get('location')).toBe('/?locale=de')

      // config/server.ts is spread last, so a rule written there wins a clash.
      const merged = resolveRedirectRules({ ...redirects, '/before': '/pricing' })
      expect(resolveRedirect(at('/before'), merged)?.headers.get('location')).toBe('/pricing')
    }
    finally {
      done()
    }
  })

  test('is empty when nothing was generated, or the map predates redirects', async () => {
    expect(await loadRouteRedirects(join(tmpdir(), 'no-such-route-map.ts'))).toEqual({})

    const { file, done } = generated('export const routeNames = {} as const\n')
    try {
      expect(await loadRouteRedirects(file)).toEqual({})
    }
    finally {
      done()
    }
  })

  test('subtree redirects never emit protocol-relative or backslash open redirects', () => {
    const rules = resolveRedirectRules({ '/old/*': '/' })
    const res1 = resolveRedirect(at('/old///evil.com/phish'), rules)
    expect(res1?.headers.get('Location')).toBe('/evil.com/phish')

    const res2 = resolveRedirect(at('/old/\\evil.com/phish'), rules)
    expect(res2?.headers.get('Location')).not.toStartWith('//')
    expect(res2?.headers.get('Location')).not.toStartWith('/\\')
  })
})

test('a site-wide redirect leaves the API to its own router', () => {
  const rules = resolveRedirectRules({ '/*': 'https://new.example.org' })
  expect(resolveRedirect(at('/api'), rules)).toBeUndefined()
  expect(resolveRedirect(at('/api/orders'), rules)).toBeUndefined()
  expect(resolveRedirect(at('/api-guide'), rules)?.status).toBe(301)
})

test('a local subtree move stops once the request reaches the destination', () => {
  const rules = resolveRedirectRules({ '/*': '/en', '/en/old': '/en/new' })
  expect(resolveRedirect(at('/help'), rules)?.headers.get('location')).toBe('/en/help')
  expect(resolveRedirect(at('/en/help'), rules)).toBeUndefined()
  expect(resolveRedirect(at('/en'), rules)).toBeUndefined()
  expect(resolveRedirect(at('/english'), rules)?.headers.get('location')).toBe('/en/english')
  expect(resolveRedirect(at('/en/old'), rules)?.headers.get('location')).toBe('/en/new')
  const nested = resolveRedirectRules({ '/docs/*': 'http://localhost/docs/v2' })
  expect(resolveRedirect(at('/docs/v2/intro'), nested)).toBeUndefined()
})

test('same-origin self redirects stop even with a query, fragment or absolute URL', () => {
  const rules = resolveRedirectRules({
    '/here': '/here?x=1',
    '/docs': '/docs#intro',
    '/posts/*': 'http://localhost/posts',
  })
  expect(resolveRedirect(at('/here?x=1'), rules)).toBeUndefined()
  expect(resolveRedirect(at('/docs'), rules)).toBeUndefined()
  expect(resolveRedirect(at('/posts/42'), rules)).toBeUndefined()
  expect(resolveRedirect(new URL('https://old.example.org/posts/42'), rules)?.status).toBe(301)
})

test('inserts subtree paths and merged queries before the target fragment', () => {
  const rules = resolveRedirectRules({
    '/docs/*': '/guide#intro',
    '/old': '/guide?version=2#intro',
  })
  expect(resolveRedirect(at('/docs/api?lang=de'), rules)?.headers.get('location'))
    .toBe('/guide/api?lang=de#intro')
  expect(resolveRedirect(at('/old?lang=de'), rules)?.headers.get('location'))
    .toBe('/guide?version=2&lang=de#intro')
})

describe('redirects under a language prefix', () => {
  // stx's server takes `/de` off the path and records it in `x-stx-locale`
  // before the app's onRequest hook runs, so `/de/attribution` arrives here as
  // `/attribution`. It used to redirect a German visitor to the English page.
  const stripped = (path: string, locale: string) => ({
    url: at(path),
    headers: new Headers({ 'x-stx-locale': locale }),
  })
  const location = (path: string, locale: string, rules: ReturnType<typeof resolveRedirectRules>) => {
    const request = stripped(path, locale)
    return resolveRedirect(request.url, rules, request.headers, {
      localePrefix: redirectLocalePrefix(request.headers, 'en'),
    })?.headers.get('Location')
  }

  test('a rule written for the prefixed path matches it', () => {
    const rules = resolveRedirectRules({
      '/attribution': '/data-sources',
      '/de/attribution': '/de/datenquellen',
    })
    expect(location('/attribution', 'de', rules)).toBe('/de/datenquellen')
    expect(location('/attribution', 'en', rules)).toBe('/data-sources')
  })

  test('a page rule keeps the visitor in their language', () => {
    const rules = resolveRedirectRules({
      '/attribution': '/data-sources',
      '/old-section/*': '/section',
      '/home': '/',
    })
    expect(location('/attribution', 'de', rules)).toBe('/de/data-sources')
    expect(location('/attribution?ref=nl', 'nl', rules)).toBe('/nl/data-sources?ref=nl')
    expect(location('/old-section/a/b', 'de', rules)).toBe('/de/section/a/b')
    expect(location('/home', 'de', rules)).toBe('/de')
  })

  test('an off-site target is not given a prefix', () => {
    const rules = resolveRedirectRules({ '/dashboard/*': 'https://dash.example.com' })
    expect(location('/dashboard/events/42', 'de', rules)).toBe('https://dash.example.com/events/42')
  })

  test('the default language, a missing header and a malformed one add no prefix', () => {
    expect(redirectLocalePrefix(new Headers({ 'x-stx-locale': 'de' }), 'en')).toBe('/de')
    expect(redirectLocalePrefix(new Headers({ 'x-stx-locale': 'en' }), 'en')).toBe('')
    expect(redirectLocalePrefix(new Headers(), 'en')).toBe('')
    expect(redirectLocalePrefix(new Headers({ 'x-stx-locale': '../evil' }), 'en')).toBe('')
    expect(redirectLocalePrefix(new Headers({ 'x-stx-locale': 'de' }), undefined)).toBe('')
  })
})

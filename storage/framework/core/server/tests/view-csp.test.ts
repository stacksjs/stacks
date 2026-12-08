import { describe, expect, test } from 'bun:test'
import { applyViewSecurityHeaders, pageContentSecurityPolicy, resolveViewSecurityRules } from '../src/security-headers'

// stacksjs/stacks#3358. A page CSP, opt-in: every <script> the page carries
// gets a per-response nonce, and the policy allows exactly those. Report-only
// first, so an app sees what would break before it enforces.

const html = '<!doctype html><html><head><script>window.a=1</script><script type="module" src="/app.js"></script><style>b{}</style></head><body><p>x</p></body></html>'
const page = (body = html, type = 'text/html; charset=utf-8'): Response => new Response(body, { headers: { 'Content-Type': type } })
const at = (path = '/login'): Request => new Request(`https://app.example.com${path}`)

async function served(rules: ReturnType<typeof resolveViewSecurityRules>, response = page(), path = '/login'): Promise<{ res: Response, body: string }> {
  const res = applyViewSecurityHeaders(at(path), response, rules) ?? response
  return { res, body: await res.text() }
}

describe('the page CSP', () => {
  test('a compliance profile sends it report-only when the app sets none (stacksjs/stacks#3616)', () => {
    for (const profile of ['soc2', 'hipaa'] as const) {
      expect(resolveViewSecurityRules(undefined, undefined, profile).csp).toEqual({ reportOnly: true, directives: {}, stampHtmlNonces: false })
      // The app's own setting wins: off, enforced, or a policy of its own.
      expect(resolveViewSecurityRules({ csp: false }, undefined, profile).csp).toBeNull()
      expect(resolveViewSecurityRules({ csp: true }, undefined, profile).csp?.reportOnly).toBe(false)
      expect(resolveViewSecurityRules({ csp: { directives: { 'img-src': ["'self'"] } } }, undefined, profile).csp?.directives).toEqual({ 'img-src': ["'self'"] })
    }
    expect(resolveViewSecurityRules(undefined, undefined, false).csp).toBeNull()
  })

  test('is off unless the app turns it on', async () => {
    const { res } = await served(resolveViewSecurityRules(undefined, undefined))
    expect(res.headers.get('Content-Security-Policy')).toBeNull()
    expect(res.headers.get('Content-Security-Policy-Report-Only')).toBeNull()
  })

  test('names no nonce it did not stamp by default, takes the page\'s own, and stamps a fresh one when stampHtmlNonces is true', async () => {
    const defaultRules = resolveViewSecurityRules({ csp: true }, undefined)
    const safeFirst = await served(defaultRules)
    // A nonce no script carries would allow nothing, so none is named.
    expect(safeFirst.res.headers.get('Content-Security-Policy')).toContain("script-src 'self';")
    expect(safeFirst.res.headers.get('Content-Security-Policy')).not.toContain('nonce-')
    expect(safeFirst.body).not.toContain('nonce=')

    // A page that stamped its own scripts says which nonce it used.
    const stamped = page()
    stamped.headers.set('X-CSP-Nonce', 'cGFnZS1ub25jZQ')
    const own = await served(defaultRules, stamped)
    expect(own.res.headers.get('Content-Security-Policy')).toContain("'nonce-cGFnZS1ub25jZQ'")
    expect(own.res.headers.get('Cache-Control')).toBe('private, no-store')
    expect(own.body).not.toContain('nonce=')

    const rules = resolveViewSecurityRules({ csp: { stampHtmlNonces: true } }, undefined)
    const first = await served(rules)
    const policy = first.res.headers.get('Content-Security-Policy')!
    const nonce = /'nonce-([^']+)'/.exec(policy)?.[1]
    expect(nonce).toBeDefined()
    expect(first.body.split(`nonce="${nonce}"`).length - 1).toBe(2)
    expect(first.body.match(/<script\b/g)?.length).toBe(2)
    expect(first.body).toContain('<style>b{}</style>')
    const second = await served(rules)
    expect(/'nonce-([^']+)'/.exec(second.res.headers.get('Content-Security-Policy')!)?.[1]).not.toBe(nonce)
  })

  test('the default policy', () => {
    const policy = pageContentSecurityPolicy({}, 'abc', false)
    for (const part of ["default-src 'self'", "script-src 'self' 'nonce-abc'", "style-src 'self' 'unsafe-inline'", "object-src 'none'", "base-uri 'self'", "form-action 'self'", "frame-ancestors 'self'"])
      expect(policy).toContain(part)
  })

  test('an embeddable path drops frame-ancestors; directives can be added, replaced or removed', () => {
    expect(pageContentSecurityPolicy({}, 'abc', true)).not.toContain('frame-ancestors')
    const policy = pageContentSecurityPolicy({ 'connect-src': ["'self'", 'https://api.example.com'], 'frame-src': ['https://js.stripe.com'], 'form-action': false }, 'abc', false)
    expect(policy).toContain("connect-src 'self' https://api.example.com")
    expect(policy).toContain('frame-src https://js.stripe.com')
    expect(policy).not.toContain('form-action')
    expect(pageContentSecurityPolicy({ 'script-src': ["'self'", 'https://cdn.example.com'] }, 'abc', false)).toContain("script-src 'self' https://cdn.example.com 'nonce-abc'")
  })

  test('report-only sends the report-only header, with a report URI when given', async () => {
    const response = page()
    response.headers.set('Cache-Control', 'public, max-age=60')
    const { res } = await served(resolveViewSecurityRules({ csp: { reportOnly: true, reportUri: '/csp-report' } }, undefined), response)
    expect(res.headers.get('Content-Security-Policy')).toBeNull()
    expect(res.headers.get('Content-Security-Policy-Report-Only')).toContain('report-uri /csp-report')
    // No nonce in the policy, so the page is the same for everyone and stays cacheable.
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=60')
  })

  test('leaves non-HTML responses and a page that set its own policy alone', async () => {
    const rules = resolveViewSecurityRules({ csp: true }, undefined)
    const json = await served(rules, page('{"a":1}', 'application/json'))
    expect(json.res.headers.get('Content-Security-Policy')).toBeNull()
    expect(json.body).toBe('{"a":1}')
    const own = new Response(html, { headers: { 'Content-Type': 'text/html', 'Content-Security-Policy': "default-src 'none'" } })
    const kept = await served(rules, own)
    expect(kept.res.headers.get('Content-Security-Policy')).toBe("default-src 'none'")
    expect(kept.body).not.toContain('nonce=')
  })

  test('keeps the status and the other headers', async () => {
    const rules = resolveViewSecurityRules({ csp: true }, 'https://app.example.com')
    const { res } = await served(rules, new Response(html, { status: 404, headers: { 'Content-Type': 'text/html', 'X-Extra': '1' } }))
    expect(res.status).toBe(404)
    expect(res.headers.get('X-Extra')).toBe('1')
    expect(res.headers.get('X-Frame-Options')).toBe('SAMEORIGIN')
    expect(res.headers.get('Strict-Transport-Security')).not.toBeNull()
  })
})

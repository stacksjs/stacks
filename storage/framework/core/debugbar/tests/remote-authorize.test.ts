import { describe, expect, test } from 'bun:test'
import { createApiDebugbarMiddleware } from '../src/middleware'
import { createViewsDebugbar } from '../src/views'

describe('debugbar remote authorize enforcement', () => {
  test('views debugbar does not inject token or collect for unauthorized remote visitors when allowRemote + authorize is set', async () => {
    const bar = createViewsDebugbar({
      env: 'development',
      config: {
        enabled: true,
        allowRemote: true,
        authorize: req => req.headers.get('x-admin') === 'yes',
      },
      clientAddress: () => '203.0.113.55',
    })
    expect(bar).toBeDefined()

    // Unauthorized remote visitor
    const unauthReq = new Request('https://app.example.com/pricing')
    expect(bar!.onRequest(unauthReq)).toBeUndefined()
    const unauthHtml = new Response('<html><body>Hello</body></html>', {
      headers: { 'content-type': 'text/html; charset=utf-8' },
    })
    const unauthRes = await bar!.onResponse(unauthReq, unauthHtml)
    const unauthBody = await unauthRes!.text()
    expect(unauthBody).not.toContain('data-token=')
    expect(unauthRes!.headers.get('X-Debugbar-Id')).toBeNull()

    // Authorized remote visitor
    const authReq = new Request('https://app.example.com/pricing', {
      headers: { 'x-admin': 'yes' },
    })
    expect(bar!.onRequest(authReq)).toBeUndefined()
    const authHtml = new Response('<html><body>Hello</body></html>', {
      headers: { 'content-type': 'text/html; charset=utf-8' },
    })
    const authRes = await bar!.onResponse(authReq, authHtml)
    const authBody = await authRes!.text()
    expect(authBody).toContain('data-token=')
    expect(authBody).toContain('&quot;signInAs&quot;:false')
    expect(authRes!.headers.get('X-Debugbar-Id')).toBeTruthy()
  })

  test('API debugbar middleware requires authorize() to pass for remote requests', async () => {
    const bar = createViewsDebugbar({
      env: 'development',
      config: {
        enabled: true,
        allowRemote: true,
        authorize: req => req.headers.get('x-admin') === 'yes',
      },
    })
    const mw = createApiDebugbarMiddleware(bar!.runtime)

    const unauthRes = await mw(new Request('https://api.example.com/users'), () => Response.json({ ok: true }))
    expect(unauthRes.headers.get('X-Debugbar-Id')).toBeNull()

    const authRes = await mw(
      new Request('https://api.example.com/users', { headers: { 'x-admin': 'yes' } }),
      () => Response.json({ ok: true }),
    )
    expect(authRes.headers.get('X-Debugbar-Id')).toBeTruthy()
  })
})

import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect, launch, navigate, waitFor } from '../../testing/src/browser'

test.skipIf(process.env.STACKS_BROWSER_TESTS !== '1')('real browser transports use HttpOnly auth and clear both tabs after logout', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'stacks-browser-auth-'))
  const root = join(import.meta.dir, '..')
  const entry = join(directory, 'auth.ts')
  let server: ReturnType<typeof Bun.serve> | undefined
  let chrome: Awaited<ReturnType<typeof launch>> | undefined
  let second: Awaited<ReturnType<typeof connect>> | undefined
  try {
    await Bun.write(entry, `
      import { useAuth } from ${JSON.stringify(join(root, 'src/composables/useAuth.ts'))}
      import { useAuth as useDashboardAuth } from ${JSON.stringify(join(root, '../../defaults/functions/auth.ts'))}
      globalThis.authFixture = { core: useAuth(), dashboard: useDashboardAuth() }
    `)
    const build = await Bun.build({ entrypoints: [entry], target: 'browser' })
    expect(build.success, build.logs.map(String).join('\n')).toBe(true)
    const script = await build.outputs[0]!.text()
    const account = { id: 1, email: 'fixture@example.test' }
    const access = 'fixture-access'
    const refresh = 'fixture-refresh'
    let live = false
    server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname
        if (path === '/bundle.js') return new Response(script, { headers: { 'Content-Type': 'text/javascript' } })
        if (path === '/') return new Response('<script type="module" src="/bundle.js"></script>', { headers: { 'Content-Type': 'text/html' } })
        if (request.headers.has('Authorization')) return new Response('Browser sent a bearer token', { status: 400 })
        if (path === '/login' && request.method === 'POST') {
          live = true
          return Response.json({ user: account, token: access, refresh_token: refresh }, {
            headers: { 'Set-Cookie': `auth-token=${access}; Path=/; HttpOnly; SameSite=Lax` },
          })
        }
        if (!live || !request.headers.get('Cookie')?.includes(`auth-token=${access}`)) return Response.json({}, { status: 401 })
        if (path === '/logout' && request.method === 'POST') {
          live = false
          return Response.json({}, { headers: { 'Set-Cookie': 'auth-token=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax' } })
        }
        return Response.json(account)
      },
    })
    const origin = String(server.url)
    chrome = await launch({ shared: false })
    const { targetId } = await chrome.cdp.send('Target.createTarget', { url: 'about:blank' })
    second = await connect(`ws://127.0.0.1:${chrome.port}/devtools/page/${targetId}`)
    await navigate(chrome.cdp, origin)
    await waitFor(() => chrome!.cdp.evaluate('Boolean(globalThis.authFixture)'), 6_000)
    await chrome.cdp.evaluate(`authFixture.core.login({ email: 'fixture@example.test', password: 'fixture' })`)
    expect(await chrome.cdp.evaluate(`authFixture.core.authFetch('/api/private').then(response => response.status)`)).toBe(200)
    expect(await chrome.cdp.evaluate(`({ local: {...localStorage}, session: {...sessionStorage}, cookie: document.cookie })`))
      .toEqual({ local: {}, session: {}, cookie: '' })
    expect(await chrome.cdp.evaluate('authFixture.core.getToken()')).toBe('')

    await navigate(second, origin)
    const otherTab = second
    await waitFor(() => otherTab.evaluate('Boolean(globalThis.authFixture)'), 6_000)
    expect(await second.evaluate('Promise.all([authFixture.core.fetchAuthUser(), authFixture.dashboard.fetchAuthUser()]).then(users => users.map(user => ({ id: user?.id, email: user?.email })))'))
      .toEqual([account, account])
    await chrome.cdp.evaluate('authFixture.core.logout()')
    await waitFor(() => otherTab.evaluate('!authFixture.core.isAuthenticated.value && !authFixture.dashboard.isAuthenticated.value'), 6_000)
    expect(await second.evaluate(`authFixture.core.authFetch('/api/private').then(response => response.status)`)).toBe(401)
    expect(await second.evaluate('Object.keys(localStorage)')).toEqual(['stacks:browser-logout'])
  }
  finally {
    second?.disconnect()
    await chrome?.close()
    await server?.stop(true)
    rmSync(directory, { recursive: true, force: true })
  }
}, 45_000)

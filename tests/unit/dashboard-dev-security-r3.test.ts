import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { registerProject } from '@stacksjs/path'
import { validateDevCsrfRequest } from '../../storage/framework/core/actions/src/dev/csrf'
import { projectSwitcherRoutes } from '../../storage/framework/core/actions/src/dev/dashboard-projects'
import {
  isAllowedDashboardHost,
  resolveAllowedDashboardOrigins,
  shouldDelegateDashboardRequest,
} from '../../storage/framework/core/actions/src/dev/dashboard-request-routing'
import { dashboardSoftwareUpdateRoutes } from '../../storage/framework/core/actions/src/dev/dashboard-software-updates'

let sandbox: string
let previousHome: string | undefined

function makeProject(name: string): string {
  const root = join(sandbox, name)
  mkdirSync(join(root, 'config'), { recursive: true })
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name }))
  writeFileSync(join(root, 'config/app.ts'), 'export default {}')
  return realpathSync(root)
}

beforeEach(() => {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'stacks-r3-sec-')))
  previousHome = process.env.STACKS_HOME
  process.env.STACKS_HOME = join(sandbox, '.stacks')
})

afterEach(() => {
  if (previousHome === undefined)
    delete process.env.STACKS_HOME
  else
    process.env.STACKS_HOME = previousHome
  rmSync(sandbox, { recursive: true, force: true })
})

describe('Phase 1b: dev dashboard DNS rebinding, CSRF, origin trust, and routing', () => {
  it('rejects unverified Authorization Bearer headers on validateDevCsrfRequest', async () => {
    await expect(validateDevCsrfRequest(new Request('http://localhost:3002/__buddy/projects/open', {
      method: 'POST',
      headers: {
        authorization: 'Bearer forged-token',
      },
    }))).rejects.toThrow('CSRF token mismatch')
  })

  it('rejects DNS-rebinding Host headers and keeps both originUrl and https domain allowed', () => {
    const origins = resolveAllowedDashboardOrigins({
      port: 3002,
      listenerPort: 41234,
      originUrl: 'http://dashboard.myapp.localhost:3002',
      browserUrl: 'https://dashboard.myapp.localhost',
      domain: 'dashboard.myapp.localhost',
    })

    expect(isAllowedDashboardHost(new Request('http://127.0.0.1:3002/api/dashboard/environment'), origins)).toBe(true)
    expect(isAllowedDashboardHost(new Request('http://dashboard.myapp.localhost:3002/'), origins)).toBe(true)
    expect(isAllowedDashboardHost(new Request('https://dashboard.myapp.localhost/__buddy/projects'), origins)).toBe(true)
    expect(isAllowedDashboardHost(new Request('http://127.0.0.1:41234/__stacks/dashboard/ready'), origins)).toBe(true)
    expect(isAllowedDashboardHost(new Request('http://rebind.evil:3002/api/dashboard/environment', {
      headers: { host: 'rebind.evil:3002' },
    }), origins)).toBe(false)
  })

  it('delegates GET /payments/* to the Stacks router', () => {
    expect(shouldDelegateDashboardRequest('/payments/products', 'GET')).toBe(true)
    expect(shouldDelegateDashboardRequest('/payments/subscriptions', 'GET')).toBe(true)
    expect(shouldDelegateDashboardRequest('/commerce/payments', 'GET')).toBe(false)
  })

  it('enforces Host, Origin, Content-Type, NO_STORE_HEADERS on CSRF 403, and 500 redaction in dashboard-projects', async () => {
    const shop = makeProject('shop')
    registerProject(makeProject('blog'))
    const handlers = projectSwitcherRoutes({
      root: shop,
      url: 'http://localhost:3900',
      idleExitMs: 0,
      validateWrite: async () => {
        throw new Error('CSRF token mismatch')
      },
      openDashboard: async () => {
        throw new Error('secret internal stack path /private/var/foo')
      },
    })

    const badHost = await handlers['/__buddy/projects']!(new Request('http://rebind.evil:3900/__buddy/projects', {
      headers: { host: 'rebind.evil:3900' },
    }))
    expect(badHost.status).toBe(403)

    const badOrigin = await handlers['/__buddy/projects/open']!(new Request('http://localhost:3900/__buddy/projects/open', {
      method: 'POST',
      headers: {
        origin: 'https://evil.example',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ id: 'blog' }),
    }))
    expect(badOrigin.status).toBe(403)

    const badContentType = await handlers['/__buddy/projects/open']!(new Request('http://localhost:3900/__buddy/projects/open', {
      method: 'POST',
      headers: {
        'content-type': 'text/plain',
      },
      body: JSON.stringify({ id: 'blog' }),
    }))
    expect(badContentType.status).toBe(403)

    const csrf403 = await handlers['/__buddy/projects/open']!(new Request('http://localhost:3900/__buddy/projects/open', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
      },
      body: JSON.stringify({ id: 'blog' }),
    }))
    expect(csrf403.status).toBe(403)
    expect(csrf403.headers.get('cache-control')).toBe('private, no-store')
    expect(csrf403.headers.get('x-content-type-options')).toBe('nosniff')

    const redacted500Handlers = projectSwitcherRoutes({
      root: shop,
      url: 'http://localhost:3900',
      idleExitMs: 0,
      validateWrite: async () => {},
      openDashboard: async () => {
        throw new Error('secret internal stack path /private/var/foo')
      },
    })
    const err500 = await redacted500Handlers['/__buddy/projects/open']!(new Request('http://localhost:3900/__buddy/projects/open', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'blog' }),
    }))
    expect(err500.status).toBe(500)
    expect(await err500.json()).toEqual({ ok: false, error: 'That did not work.' })
  })

  it('rejects cross-site Sec-Fetch-Site and returns CORP/nosniff on software-update routes', async () => {
    const shop = makeProject('shop')
    const handlers = dashboardSoftwareUpdateRoutes({
      root: shop,
      port: 3900,
      url: () => 'http://localhost:3900',
      validateWrite: async () => {},
      resolveRelease: async () => '1.2.3',
    })

    const crossSite = await handlers['/__buddy/software-update']!(new Request('http://localhost:3900/__buddy/software-update', {
      headers: { 'sec-fetch-site': 'cross-site' },
    }))
    expect(crossSite.status).toBe(403)
    expect(crossSite.headers.get('cross-origin-resource-policy')).toBe('same-origin')
    expect(crossSite.headers.get('x-content-type-options')).toBe('nosniff')
  })
})

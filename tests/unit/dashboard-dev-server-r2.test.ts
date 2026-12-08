import { describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { dashboardAssetRoutes } from '../../storage/framework/core/actions/src/dashboard-assets'
import { applyDashboardDevOptions } from '../../storage/framework/core/buddy/src/commands/dev'
import { parseEnvAppName } from '../../storage/framework/defaults/resources/functions/dashboard/project-switcher'
import { parseDiscoveredManifest } from '../../storage/framework/defaults/resources/functions/dashboard/sidebar'

const ROOT = resolve(import.meta.dir, '../..')

describe('Phase 3a dev server, assets, HMR & CLI', () => {
  it('parseEnvAppName supports export prefix, inline comments, and quoted # characters', () => {
    expect(parseEnvAppName('APP_NAME=Acme # dev app')).toBe('Acme')
    expect(parseEnvAppName('export APP_NAME="My #1 Store" # trailing')).toBe('My #1 Store')
    expect(parseEnvAppName('export APP_NAME=\'Single Quoted\'')).toBe('Single Quoted')
    expect(parseEnvAppName('APP_NAME=enc:abc123')).toBeNull()
    expect(parseEnvAppName('APP_NAME=${OTHER_NAME}')).toBeNull()
  })

  it('dashboardAssetRoutes serves project theme CSS override and returns 304 on matching ETag', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'stacks-dash-assets-'))
    try {
      const defaultsRoot = join(tmp, 'defaults')
      const projectRoot = join(tmp, 'project')
      mkdirSync(join(defaultsRoot, 'styles'), { recursive: true })
      mkdirSync(join(projectRoot, 'resources/styles'), { recursive: true })
      writeFileSync(join(defaultsRoot, 'styles/dashboard-theme.css'), '/* default */')
      writeFileSync(join(projectRoot, 'resources/styles/dashboard-theme.css'), '/* project override */')

      const routes = dashboardAssetRoutes(defaultsRoot, projectRoot)
      const first = await routes['/__deps/dashboard-theme.css']!(new Request('http://127.0.0.1/__deps/dashboard-theme.css'))
      expect(first.status).toBe(200)
      expect(await first.text()).toBe('/* project override */')
      const etag = first.headers.get('etag')
      expect(etag).toBeTruthy()

      const cached = await routes['/__deps/dashboard-theme.css']!(new Request('http://127.0.0.1/__deps/dashboard-theme.css', {
        headers: { 'if-none-match': etag! },
      }))
      expect(cached.status).toBe(304)
    }
    finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('applyDashboardDevOptions validates --port strictly and respects --no-native', () => {
    const env: Record<string, string | undefined> = {}
    applyDashboardDevOptions({ port: '4100', native: false } as never, env)
    expect(env.PORT_DASHBOARD).toBe('4100')
    expect(env.PORT_ADMIN).toBe('4100')
    expect(env.STACKS_NO_NATIVE).toBe('1')

    expect(() => applyDashboardDevOptions({ port: 'abc' } as never, {})).toThrow(/Invalid --port/)
    expect(() => applyDashboardDevOptions({ port: '70000' } as never, {})).toThrow(/Invalid --port/)
    expect(() => applyDashboardDevOptions({ port: '-1' } as never, {})).toThrow(/Invalid --port/)
    expect(() => applyDashboardDevOptions({ port: '3002.5' } as never, {})).toThrow(/Invalid --port/)
  })

  it('parseDiscoveredManifest distinguishes explicit empty nav from missing nav', () => {
    const withNav = parseDiscoveredManifest(JSON.stringify({ models: [], sections: {}, nav: [] }))
    expect(withNav.hasNav).toBe(true)
    expect(withNav.nav).toEqual([])

    const withoutNav = parseDiscoveredManifest(JSON.stringify({ models: [], sections: {} }))
    expect(withoutNav.hasNav).toBe(false)
    expect(withoutNav.nav).toEqual([])
  })

  it('dashboard supervisor and dev server include crash backoff, SIGHUP, grace termination, and post-guard locale resolution', () => {
    const supervisor = readFileSync(join(ROOT, 'storage/framework/core/actions/src/dev/dashboard-supervisor.ts'), 'utf8')
    expect(supervisor).toContain('CRASH_BACKOFF_MS')
    expect(supervisor).toContain('terminateProcessWithGrace')
    expect(supervisor).toContain('SIGHUP')
    expect(supervisor).toContain('SIGKILL')

    const server = readFileSync(join(ROOT, 'storage/framework/core/actions/src/dev/dashboard.ts'), 'utf8')
    const hook = server.slice(
      server.indexOf('onRequest: async (req: Request, server) => {'),
      server.indexOf('onResponse: async (req, response) => {'),
    )
    expect(hook.length).toBeGreaterThan(0)

    // The locale is negotiated once, and only for a request this server is
    // going to render: after the loopback and Host refusals, and after the
    // requests handed to the Stacks router have left.
    const hostGuardIndex = hook.indexOf('isAllowedDashboardHost(req, allowedDashboardOrigins())')
    const delegateIndex = hook.indexOf('shouldDelegateDashboardRequest(pathname, req.method)')
    const localeCalls = [...hook.matchAll(/dashboardLocale\?\.\(req\)/g)]
    expect(localeCalls).toHaveLength(1)
    const localeIndex = localeCalls[0]!.index
    expect(hostGuardIndex).toBeGreaterThan(0)
    expect(delegateIndex).toBeGreaterThan(hostGuardIndex)
    expect(localeIndex).toBeGreaterThan(delegateIndex)

    // And still before the hook's first `await`, in a scope entered there: a
    // scope entered after one reaches no server script, so the page would
    // render in the default locale (core/actions/tests/dashboard-locale.test.ts).
    const scopeIndex = hook.indexOf('enterRequestScope(req)')
    const firstAwait = hook.search(/\bawait\s/)
    expect(scopeIndex).toBeGreaterThan(delegateIndex)
    expect(localeIndex).toBeGreaterThan(scopeIndex)
    expect(firstAwait).toBeGreaterThan(localeIndex)
  })
})

import { describe, expect, it } from 'bun:test'
import { withDashboardSites } from '../src/deploy-dashboard'
import { apiDeploymentProblem, applyAutomaticMigrations, applyScheduledWork } from '../src/commands/deploy'
import { protectSites } from '../src/deploy-protection'

const deploy = { domain: 'admin.example.com', port: 3489, apiPort: 3490 }
const cloud = (edge: Record<string, unknown> = { documentEdgeTtl: 0 }) => ({
  infrastructure: { compute: { proxy: { cdn: { frontedHosts: ['www.example.com', 'example.com'], cloudflare: { cache: edge } } } } },
  sites: {
    main: {
      root: '.',
      path: '/',
      domain: 'www.example.com',
      start: 'bun serve-entry.js',
      port: 3480,
      scheduler: true,
      preStart: ['bun install --frozen-lockfile', 'mkdir -p /var/lib/app', 'bun cli.js migrate'],
      env: { APP_URL: 'www.example.com', DB_DATABASE_PATH: '/var/lib/app/db.sqlite', STACKS_DEFAULT_ROUTES: 'email', PORT_API: '3488', API_URL: 'http://127.0.0.1:3488' },
    },
    api: { root: '.', start: 'bun node_modules/@stacksjs/actions/dist/serve/api.js', port: 3488, env: {} },
  } as Record<string, any>,
})

describe('dashboard.deploy', () => {
  it('changes nothing for an app that does not publish its panel', () => {
    const config = cloud()
    expect(withDashboardSites(config, undefined)).toBe(config)
    expect(withDashboardSites(config, { enabled: true })).toBe(config)
    expect(withDashboardSites(config, { enabled: false, deploy })).toBe(config)
  })

  it('adds the panel and an API of its own on the main site\'s database', () => {
    const { admin, 'admin-api': api, main } = withDashboardSites(cloud(), { deploy }).sites as Record<string, any>
    expect(admin).toMatchObject({ domain: 'admin.example.com', port: 3489, root: '.', preStart: ['bun install --frozen-lockfile'] })
    expect(admin.start).toContain('serve/dashboard.js')
    expect(admin.env).toMatchObject({
      APP_URL: 'https://admin.example.com',
      FRONTEND_APP_URL: 'https://www.example.com',
      API_URL: 'http://127.0.0.1:3490',
      PORT_API: '3490',
      STACKS_DEFAULT_ROUTES: 'auth,dashboard',
      DB_DATABASE_PATH: '/var/lib/app/db.sqlite',
    })
    expect(api.domain).toBeUndefined()
    expect(api.port).toBe(3490)
    expect(api.env.API_URL).toBe('http://127.0.0.1:3490')
    expect(main.env.STACKS_DEFAULT_ROUTES).toBe('email')
  })

  it('leaves migrations and the scheduler with the main site', () => {
    const { sites } = withDashboardSites(cloud(), { deploy })
    expect(sites!.admin!.scheduler).toBeUndefined()
    expect(sites!['admin-api']!.scheduler).toBeUndefined()
    const plain = cloud()
    delete plain.sites.main.scheduler
    plain.sites.main.preStart = ['bun install']
    const migrated = applyAutomaticMigrations(withDashboardSites(plain, { deploy }).sites as never) as Record<string, any>
    expect(migrated.main.preStart.join()).toContain('migrate')
    expect(migrated.admin.preStart.join()).not.toContain('migrate')
    const scheduled = applyScheduledWork(migrated, '/nowhere.ts', true) as Record<string, any>
    expect(Object.keys(scheduled).filter(name => scheduled[name].scheduler)).toEqual(['main'])
  })

  it('passes the deploy\'s API check and asks for its own sign-in, not the site password', () => {
    const { sites } = withDashboardSites(cloud(), { deploy })
    expect(apiDeploymentProblem(sites as never, true)).toBeUndefined()
    const protection = protectSites(sites as never, { environment: 'production', settings: { password: 'open sesame' }, resolveSiteKind: () => 'server-app' })
    expect(protection.problems).toEqual([])
    expect(protection.protected).toEqual(['main'])
    expect(protection.open).toEqual(['admin'])
    expect((protection.sites.admin as any).env.APP_ACCESS_PASSWORD).toBe('')
    expect((protection.sites['admin-api'] as any).env.APP_ACCESS_PASSWORD).toBe('')
  })

  it('goes behind the CDN with the site only when no page is kept there', () => {
    const fronted = (config: any): string[] => config.infrastructure.compute.proxy.cdn.frontedHosts
    expect(fronted(withDashboardSites(cloud(), { deploy }))).toContain('admin.example.com')
    expect(fronted(withDashboardSites(cloud({ documentEdgeTtl: 60 }), { deploy }))).not.toContain('admin.example.com')
    expect(fronted(withDashboardSites(cloud({}), { deploy }))).not.toContain('admin.example.com')
    expect(fronted(withDashboardSites(cloud(), { deploy: { ...deploy, domain: 'admin.other.com' } }))).not.toContain('admin.other.com')
  })

  it('refuses settings that would take another site\'s place', () => {
    for (const [change, problem] of [
      [{ domain: 'https://admin.example.com' }, 'hostname'],
      [{ domain: 'www.example.com' }, 'already the domain'],
      [{ port: 3480 }, 'already the port'],
      [{ apiPort: 3489 }, 'must differ'],
      [{ port: 0 }, 'port must be'],
    ] as const)
      expect(() => withDashboardSites(cloud(), { deploy: { ...deploy, ...change } })).toThrow(problem)
    const taken = cloud()
    taken.sites.admin = { root: '.' }
    expect(() => withDashboardSites(taken, { deploy })).toThrow('already declares')
  })
})

import { afterEach, describe, expect, it } from 'bun:test'
import process from 'node:process'
import { buildStaticSiteCacheRules, resolveSiteKind } from '@stacksjs/ts-cloud'
import { createDeploymentPreview } from '../src/commands/deploy-preview'
import { findOpenAddresses, healthCheckHeaders, protectedAddresses, protectSites, serverlessProtectionProblem, uncachedEdge } from '../src/deploy-protection'

const STACKS_START = 'bun storage/framework/runtime/production/serve.js'
const password = 'correct-horse'

function protect(sites: Record<string, any>, settings?: Parameters<typeof protectSites>[1]['settings']) {
  return protectSites(sites, { environment: 'staging', settings, resolveSiteKind: resolveSiteKind as any })
}

describe('the edge in front of an environment with a password', () => {
  it('is told to keep nothing, whatever the config caches', () => {
    for (const cache of [undefined, { assetEdgeTtl: 2592000, documentEdgeTtl: 3600, bypassPaths: ['/api/'] }]) {
      const rules = buildStaticSiteCacheRules(['app.test'], uncachedEdge(cache))
      expect(rules.length).toBeGreaterThan(0)
      expect(rules.every(rule => rule.action_parameters?.cache === false)).toBe(true)
    }
  })
})

describe('a deploy to an environment with a password', () => {
  const env = { APP_ACCESS_PASSWORD: password }

  it('leaves the Stacks server to ask, and puts the password on the gateway for the rest', () => {
    const result = protect({
      main: { domain: 'app.test', path: '/', start: STACKS_START, port: 3000, env },
      docs: { domain: 'app.test', path: '/docs', root: 'dist', deploy: 'server', env },
      www: { domain: 'www.app.test', redirect: 'https://app.test' },
      api: { start: 'bun storage/framework/runtime/production/api.js', port: 3008, env },
    })

    expect(result.problems).toEqual([])
    expect(result.protected).toEqual(['main', 'docs'])
    expect(result.sites.docs.auth).toEqual({ password })
    expect(result.sites.main.auth).toBeUndefined()
    expect(result.sites.www).toEqual({ domain: 'www.app.test', redirect: 'https://app.test' })
    expect(protectedAddresses(result)).toEqual(['https://app.test/', 'https://app.test/docs'])
    expect(protectedAddresses(result, 'docs')).toEqual(['https://app.test/docs'])
  })

  it('refuses to publish a bucket, which has no way to ask', () => {
    const result = protect({ landing: { domain: 'app.test', root: 'dist', env } })
    expect(result.problems).toHaveLength(1)
    expect(result.problems[0]).toContain('\'landing\'')
  })

  it('keeps a site public when its config says so', () => {
    const result = protect({
      status: { domain: 'status.app.test', root: 'dist', auth: { enabled: false }, env },
      open: { domain: 'open.app.test', start: STACKS_START, auth: { enabled: false }, env },
    })
    expect(result.problems).toEqual([])
    expect(result.protected).toEqual([])
    expect(result.open).toEqual(['status', 'open'])
    expect(result.sites.open.env.APP_ACCESS_PASSWORD).toBe('')
  })

  it('keeps a site\'s own gateway password and username', () => {
    const result = protect({
      docs: { domain: 'a.test', root: 'dist', deploy: 'server', auth: { username: 'docs', password: 'its-own' }, env },
      old: { domain: 'b.test', root: 'dist', deploy: 'server', env: { ...env, APP_ACCESS_USERNAME: 'team' } },
    })
    expect(result.sites.docs.auth).toEqual({ username: 'docs', password: 'its-own' })
    expect(result.sites.old.auth).toEqual({ username: 'team', password })
  })

  it('keeps the health check the deploy itself makes answering', () => {
    const result = protect({
      ready: { domain: 'a.test', start: STACKS_START, healthCheck: { path: '/healthz?full=1' }, env: { ...env, APP_ACCESS_ALLOW: '/open' } },
      root: { domain: 'b.test', start: STACKS_START, healthCheck: { path: '/', interval: 5 }, env },
    })
    expect(result.sites.ready.env.APP_ACCESS_ALLOW).toBe('/open,/healthz')
    // Never by opening the home page.
    expect(result.sites.root.env.APP_ACCESS_ALLOW).toBeUndefined()
    expect(result.sites.root.healthCheck).toEqual({ path: '/up', interval: 5 })
  })

  it('changes nothing for an environment without one', () => {
    const sites = { main: { domain: 'app.test', start: STACKS_START, env: {} }, landing: { domain: 'x.test', root: 'dist', env: {} } }
    const result = protect(sites)
    expect(result.sites).toEqual(sites)
    expect(result.problems).toEqual([])
  })
})

describe('an environment that must have a password', () => {
  const sites = { main: { domain: 'app.test', start: STACKS_START, env: {} } }

  it('is refused without one, under any spelling of its name', () => {
    expect(protect(sites, { required: ['stage'] }).problems[0]).toContain('buddy protect staging')
    expect(protect(sites, { required: true }).problems).toHaveLength(1)
    expect(protect(sites, { required: ['production'] }).problems).toEqual([])
  })

  it('cannot be opened up by one site', () => {
    const result = protect({ main: { ...sites.main, auth: { enabled: false } } }, { required: true })
    expect(result.problems).toHaveLength(1)
  })
})

describe('serverless', () => {
  it('is refused with a password, and when a required one is missing', () => {
    expect(serverlessProtectionProblem('staging', password, undefined)).toContain('S3 and CloudFront')
    expect(serverlessProtectionProblem('staging', '', ['staging'])).toContain('buddy protect staging')
    expect(serverlessProtectionProblem('production', '', ['staging'])).toBeUndefined()
  })
})

describe('checking the result', () => {
  const before = process.env.APP_ACCESS_PASSWORD
  afterEach(() => {
    if (before === undefined)
      delete process.env.APP_ACCESS_PASSWORD
    else
      process.env.APP_ACCESS_PASSWORD = before
  })

  it('names an address that answered without the password', async () => {
    const answers: Record<string, number> = { 'https://a.test/': 401, 'https://b.test/': 200, 'https://c.test/': 302 }
    const fetcher = (async (url: string) => {
      if (!(url in answers))
        throw new Error('unreachable')
      return new Response('x', { status: answers[url] })
    }) as unknown as typeof fetch
    expect(await findOpenAddresses([...Object.keys(answers), 'https://down.test/'], { fetcher })).toEqual(['https://b.test/'])
  })

  it('signs the deploy\'s own health check, and never sends the password', () => {
    delete process.env.APP_ACCESS_PASSWORD
    expect(healthCheckHeaders()).toEqual({})
    process.env.APP_ACCESS_PASSWORD = password
    const value = healthCheckHeaders()['x-stacks-access']
    expect(value).toMatch(/^\d+\./)
    expect(value).not.toContain(password)
  })

  it('shows in the dry run', () => {
    const plan = createDeploymentPreview({
      config: { sites: { main: { domain: 'app.test', path: '/', start: STACKS_START, port: 3000 } }, mode: 'server', cloud: { provider: 'hetzner' } } as any,
      environment: 'staging',
      passwordProtected: ['main'],
      resolveSiteKind: resolveSiteKind as any,
      applyEnvironmentToSites: sites => sites,
    })
    expect(plan.operations.find(op => op.kind === 'gateway' || (op as any).id === 'gateway' || /public routes/.test(JSON.stringify(op)))).toMatchObject({ detail: expect.stringContaining('staging password for: main') })
  })
})

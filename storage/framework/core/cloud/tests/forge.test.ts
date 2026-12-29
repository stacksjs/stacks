import { describe, expect, test } from 'bun:test'
import {
  createForgeClient,
  ForgeApiError,
  toSshDeployTarget,
} from '../src/drivers/forge'

describe('Laravel Forge cloud driver (#303)', () => {
  test('manages servers, sites, deploy scripts, env, SSL, and daemons over Forge v1 API', async () => {
    const requests: Array<{ method: string, url: string, auth?: string, body?: unknown }> = []
    const client = createForgeClient({
      apiToken: 'forge-test-token',
      fetch: async (url, init) => {
        const headers = init?.headers as Record<string, string>
        requests.push({
          method: init?.method ?? 'GET',
          url,
          auth: headers.Authorization,
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        })

        if (url.endsWith('/servers') && init?.method === 'GET') {
          return Response.json({
            servers: [{ id: 42, name: 'stacks-prod', ip_address: '203.0.113.10', ssh_port: 2222, provider: 'hetzner', is_ready: true }],
          })
        }

        if (url.endsWith('/servers/42/sites') && init?.method === 'POST') {
          return Response.json({
            site: { id: 7, server_id: 42, name: 'app.stacksjs.com', directory: '/public', quick_deploy: false },
          })
        }

        if (url.endsWith('/servers/42/sites/7/deployment/log')) {
          return new Response('Deployed commit abc123\n', { status: 200 })
        }

        if (url.endsWith('/servers/42/sites/7/certificates/letsencrypt')) {
          return Response.json({
            certificate: { id: 99, domain: 'app.stacksjs.com', type: 'letsencrypt', status: 'installing', active: false },
          })
        }

        if (url.endsWith('/servers/42/daemons') && init?.method === 'POST') {
          return Response.json({
            daemon: { id: 12, server_id: 42, command: 'bun ./buddy serve', user: 'forge', processes: 1, status: 'installed' },
          })
        }

        return Response.json({})
      },
    })

    const servers = await client.listServers()
    expect(servers).toHaveLength(1)
    expect(servers[0]).toMatchObject({ id: 42, name: 'stacks-prod', ipAddress: '203.0.113.10', sshPort: 2222 })

    const site = await client.createSite(42, { domain: 'app.stacksjs.com', directory: '/public' })
    expect(site).toMatchObject({ id: 7, serverId: 42, name: 'app.stacksjs.com' })

    await client.updateDeployScript(42, 7, 'cd /home/forge/app.stacksjs.com && bun install && ./buddy build')
    await client.triggerDeploy(42, 7)
    const log = await client.getDeployLog(42, 7)
    expect(log).toContain('Deployed commit abc123')

    await client.updateEnv(42, 7, 'APP_ENV=production\n')
    const cert = await client.obtainLetsEncryptCertificate(42, 7, ['app.stacksjs.com'])
    expect(cert).toMatchObject({ id: 99, domain: 'app.stacksjs.com', type: 'letsencrypt' })

    const daemon = await client.createDaemon(42, { command: 'bun ./buddy serve', directory: '/home/forge/app.stacksjs.com' })
    expect(daemon).toMatchObject({ id: 12, command: 'bun ./buddy serve', user: 'forge' })

    expect(requests.every(r => r.auth === 'Bearer forge-test-token')).toBe(true)

    const sshTarget = toSshDeployTarget(servers[0], site)
    expect(sshTarget).toEqual({
      provider: 'ssh',
      host: '203.0.113.10',
      user: 'forge',
      port: 2222,
      appDir: '/home/forge/app.stacksjs.com',
      domain: 'app.stacksjs.com',
      forgeServerId: 42,
      forgeSiteId: 7,
    })
  })

  test('raises ForgeApiError with status code on API errors and validates missing IP for SSH bridge', async () => {
    const client = createForgeClient({
      apiToken: 'forge-test-token',
      fetch: async () => new Response(JSON.stringify({ message: 'Unauthenticated.' }), { status: 401 }),
    })

    await expect(client.listServers()).rejects.toBeInstanceOf(ForgeApiError)
    expect(() => toSshDeployTarget({ id: 1, name: 'pending', ipAddress: '' })).toThrow('does not have an IP address yet')
  })
})

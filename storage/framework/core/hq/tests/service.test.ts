import type { SqlClient } from '../src/meter'
import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { confirmationCode, connectCodesMigrationSql, createHqService, createMemoryConnectCodeStore, ensureConnectCodesTable, isLicenseGrant, sqlConnectCodeStore } from '../src/service'
import { createMemoryHqAdapter, hqServiceContract } from '../src/testing'

function sqlite(): SqlClient {
  const db = new Database(':memory:')
  return {
    unsafe: async (sql, params = []) => {
      const statement = db.query(sql)
      return /^\s*SELECT/i.test(sql) ? statement.all(...params as never[]) : (statement.run(...params as never[]), [])
    },
  }
}

// The reference adapter, over both code stores the package ships.
hqServiceContract('memory adapter', () => ({ adapter: createMemoryHqAdapter(), user: { id: 'user_1' } }))

hqServiceContract('memory adapter over the SQL code store', async () => {
  const client = sqlite()
  await ensureConnectCodesTable(client)
  return { adapter: { ...createMemoryHqAdapter(), codes: sqlConnectCodeStore(client) }, user: { id: 'user_1' } }
})

// The same contract, for a service that hands over a licence and meters nothing.
hqServiceContract('licence-only adapter', () => {
  const licences = new Map<string, string>()
  return {
    user: { id: 'user_1' },
    adapter: {
      service: 'licensed',
      approveUrl: (code: string) => `https://licensed.test/cli/connect?code=${encodeURIComponent(code)}`,
      upgradeUrl: 'https://licensed.test/pricing',
      codes: createMemoryConnectCodeStore(),
      async provision(user: { id: string }, { app }: { app: string }) {
        const id = `${user.id}/${app}`
        if (!licences.has(id))
          licences.set(id, `lic_${crypto.randomUUID()}`)
        return { project: { id, name: app }, licenseKey: licences.get(id)!, dashboardUrl: 'https://licensed.test/account' }
      },
    },
  }
})

describe('usage endpoint', () => {
  test('derives each meter\'s state from its own policy', async () => {
    const adapter = createMemoryHqAdapter({
      service: 'commshq',
      meters: [
        { meter: 'emails', used: 130, limit: 100, policy: 'hard-send' },
        { meter: 'events', used: 130, limit: 100 },
        { meter: 'contacts', used: 80, limit: 100, policy: 'hard-send', period: '2026-01' },
        { meter: 'sms', used: 5, limit: null },
      ],
    })
    const service = createHqService(adapter, { now: () => new Date('2026-06-02T00:00:00.000Z') })
    const { code } = await (await service.startConnect(new Request('http://x/api/cli/connect', { method: 'POST' }))).json() as { code: string }
    await service.approveConnect(code, { id: 'u' }, await confirmationCode(code))
    const grant = await (await service.pollConnect(new Request(`http://x/api/cli/connect/${code}`))).json() as { readKey: string }

    const response = await service.usage(new Request('http://x/api/v1/usage', { headers: { authorization: `Bearer ${grant.readKey}` } }))
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toEqual([
      { meter: 'emails', used: 130, limit: 100, period: '2026-06', state: 'over', upgradeUrl: 'https://commshq.test/pricing' },
      { meter: 'events', used: 130, limit: 100, period: '2026-06', state: 'sampled', upgradeUrl: 'https://commshq.test/pricing' },
      { meter: 'contacts', used: 80, limit: 100, period: '2026-01', state: 'warn', upgradeUrl: 'https://commshq.test/pricing' },
      { meter: 'sms', used: 5, limit: null, period: '2026-06', state: 'ok', upgradeUrl: 'https://commshq.test/pricing' },
    ])
  })

  test('preserves daily and anchored billing periods on usage reports', async () => {
    const adapter = createMemoryHqAdapter({
      service: 'mapshq',
      meters: [
        { meter: 'daily_requests', used: 50, limit: 100, period: '2026-06-15' },
        { meter: 'cycle_geocodes', used: 80, limit: 100, period: '2026-06@15' },
        { meter: 'bad_period', used: 1, limit: 100, period: 'not-valid' },
      ],
    })
    const service = createHqService(adapter, { now: () => new Date('2026-06-15T12:00:00.000Z') })
    const { code } = await (await service.startConnect(new Request('http://x/api/cli/connect', { method: 'POST' }))).json() as { code: string }
    await service.approveConnect(code, { id: 'u' }, await confirmationCode(code))
    const grant = await (await service.pollConnect(new Request(`http://x/api/cli/connect/${code}`))).json() as { readKey: string }

    const response = await service.usage(new Request('http://x/api/v1/usage', { headers: { authorization: `Bearer ${grant.readKey}` } }))
    const body = await response.json() as Array<{ meter: string, period: string }>
    expect(body.map(r => [r.meter, r.period])).toEqual([
      ['daily_requests', '2026-06-15'],
      ['cycle_geocodes', '2026-06@15'],
      ['bad_period', '2026-06'],
    ])
  })
})

describe('connect security: brute-force lockout & atomic claim before provision', () => {
  test('locks out a connect code after repeated wrong 6-char confirmation guesses', async () => {
    const service = createHqService(createMemoryHqAdapter(), { maxConfirmationAttempts: 5 })
    const { code } = await (await service.startConnect(new Request('http://x/api/cli/connect', { method: 'POST' }))).json() as { code: string }
    const realConfirm = await confirmationCode(code)

    for (let i = 0; i < 4; i++)
      expect(await service.approveConnect(code, { id: 'u' }, 'ZZZ-ZZZ')).toEqual({ ok: false, reason: 'confirmation_mismatch' })

    // 5th failed attempt triggers lockout
    expect(await service.approveConnect(code, { id: 'u' }, 'ZZZ-ZZZ')).toEqual({ ok: false, reason: 'too_many_attempts' })
    // Even the real confirmation code is now refused and describeConnect returns null
    expect(await service.approveConnect(code, { id: 'u' }, realConfirm)).toEqual({ ok: false, reason: 'too_many_attempts' })
    expect(await service.describeConnect(code)).toBeNull()
  })

  test('atomically claims connect code before provisioning so concurrent approvals never double-provision', async () => {
    for (const kind of ['memory', 'sql'] as const) {
      const base = createMemoryHqAdapter()
      const client = kind === 'sql' ? sqlite() : null
      if (client)
        await ensureConnectCodesTable(client)
      let provisionCalls = 0
      const adapter = {
        ...base,
        codes: client ? sqlConnectCodeStore(client) : createMemoryConnectCodeStore(),
        async provision(user: { id: string }, req: { app: string }) {
          provisionCalls++
          await Bun.sleep(15)
          return base.provision(user, req)
        },
      }
      const service = createHqService(adapter)
      const { code } = await (await service.startConnect(new Request('http://x/api/cli/connect', { method: 'POST' }))).json() as { code: string }
      const confirm = await confirmationCode(code)

      const results = await Promise.all([
        service.approveConnect(code, { id: 'u' }, confirm),
        service.approveConnect(code, { id: 'u' }, confirm),
        service.approveConnect(code, { id: 'u' }, confirm),
      ])

      expect(provisionCalls).toBe(1)
      expect(results.filter(r => r.ok)).toHaveLength(1)
      expect(results.filter(r => !r.ok && r.reason === 'already_approved')).toHaveLength(2)
    }
  })

  test('releases atomic claim if adapter.provision throws so the user can retry', async () => {
    const base = createMemoryHqAdapter()
    let shouldFail = true
    const adapter = {
      ...base,
      async provision(user: { id: string }, req: { app: string }) {
        if (shouldFail) {
          shouldFail = false
          throw new Error('transient db outage')
        }
        return base.provision(user, req)
      },
    }
    const service = createHqService(adapter)
    const { code } = await (await service.startConnect(new Request('http://x/api/cli/connect', { method: 'POST' }))).json() as { code: string }
    const confirm = await confirmationCode(code)

    await expect(service.approveConnect(code, { id: 'u' }, confirm)).rejects.toThrow('transient db outage')
    expect((await service.approveConnect(code, { id: 'u' }, confirm)).ok).toBe(true)
  })
})

describe('connect', () => {
  test('reads the code from router params and names the three routes', async () => {
    const service = createHqService(createMemoryHqAdapter())
    expect(service.routes.map(route => `${route.method} ${route.path}`)).toEqual([
      'POST /api/cli/connect',
      'GET /api/cli/connect/{code}',
      'GET /api/v1/usage',
    ])
    const started = await service.routes[0]!.handler({ url: '/api/cli/connect', headers: new Headers(), json: async () => ({ app: 'Cursio <script>' }) })
    const { code } = await started.json() as { code: string }
    expect(await service.describeConnect(code)).toMatchObject({ app: 'Cursio script' })
    const polled = await service.routes[1]!.handler({ url: '/ignored', headers: new Headers(), params: { code } })
    expect(await polled.json()).toEqual({ status: 'pending' })
  })

  test('ships the code table schema', () => {
    expect(connectCodesMigrationSql()[0]).toContain('CREATE TABLE IF NOT EXISTS hq_connect_codes')
  })
})

describe('a licence-only service', () => {
  // A service whose product runs inside the app takes no data and has no keys:
  // an approved connect hands over a licence, and there is no usage to read.
  function licensing() {
    return createHqService<{ id: string }>({
      service: 'reportshq',
      approveUrl: code => `https://reportshq.test/cli/connect?code=${code}`,
      upgradeUrl: 'https://reportshq.test/pricing',
      codes: createMemoryConnectCodeStore(),
      provision: async (user, { app }) => ({
        project: { id: `${user.id}-${app}`, name: app },
        licenseKey: `rhq_lic_${'ab'.repeat(16)}`,
        dashboardUrl: 'https://reportshq.test/account',
      }),
    })
  }
  const request = (url: string, method = 'GET', body?: unknown): Request =>
    new Request(`http://hq.test${url}`, { method, body: body === undefined ? undefined : JSON.stringify(body) })

  test('an approved connect answers the licence, exactly once', async () => {
    const service = licensing()
    const started = await service.handle(request('/api/cli/connect', 'POST', { app: 'my-app' }))
    const { code } = await started!.json() as { code: string }

    expect(await service.approveConnect(code, { id: 'user_1' }, await confirmationCode(code))).toEqual({ ok: true, project: { id: 'user_1-my-app', name: 'my-app' } })

    const approved = await (await service.handle(request(`/api/cli/connect/${code}`)))!.json() as Record<string, unknown>
    expect(approved).toEqual({
      status: 'approved',
      project: { id: 'user_1-my-app', name: 'my-app' },
      licenseKey: `rhq_lic_${'ab'.repeat(16)}`,
      dashboardUrl: 'https://reportshq.test/account',
    })
    expect(isLicenseGrant(approved as never)).toBe(true)
    expect((await service.handle(request(`/api/cli/connect/${code}`)))!.status).toBe(404)
  })

  test('it has no usage route to mount, and the handler answers 404', async () => {
    const service = licensing()
    expect(service.routes.map(route => `${route.method} ${route.path}`)).toEqual(['POST /api/cli/connect', 'GET /api/cli/connect/{code}'])
    // Left to the service's own router, like any path outside the contract.
    expect(await service.handle(request('/api/v1/usage'))).toBeNull()
    expect((await service.usage(request('/api/v1/usage'))).status).toBe(404)
  })

  test('a keyed grant is not mistaken for a licence', () => {
    expect(isLicenseGrant({ project: { id: '1', name: 'a' }, ingestKey: 'i', readKey: 'r', dashboardUrl: 'https://x.test' })).toBe(false)
  })
})

describe('EnhancedRequest compatibility (jsonBody + getParam)', () => {
  test('reads pre-parsed jsonBody when the request stream is spent and resolves code via getParam', async () => {
    const service = createHqService(createMemoryHqAdapter())
    const enhancedStart = {
      url: 'http://hq.test/api/cli/connect',
      method: 'POST',
      headers: new Headers({ 'content-type': 'application/json' }),
      jsonBody: { app: 'my-stacks-app' },
      json: async () => {
        throw new Error('Body already used')
      },
    }

    const started = await service.startConnect(enhancedStart)
    expect(started.status).toBe(201)
    const { code } = await started.json() as { code: string }
    const described = await service.describeConnect(code)
    expect(described?.app).toBe('my-stacks-app')

    const enhancedPoll = {
      url: 'http://hq.test/api/cli/connect/placeholder',
      method: 'GET',
      headers: new Headers(),
      getParam: (name: string) => name === 'code' ? code : undefined,
    }
    const polled = await service.pollConnect(enhancedPoll)
    expect(polled.status).toBe(200)
    expect(await polled.json()).toEqual({ status: 'pending' })
  })
})

import { describe, expect, it } from 'bun:test'
import { createHqLocalDiscoveryAgent } from '../src/local-discovery'

describe('createHqLocalDiscoveryAgent() security', () => {
  const handler = createHqLocalDiscoveryAgent({
    service: 'openfarming',
    defaultUrl: 'https://openfarm.ing',
    defaultName: 'Open Farming',
    urlKeys: ['OPENFARM_URL'],
    readKeyKeys: ['OPENFARM_API_TOKEN'],
    agentToken: 'secret-launch-token',
    redactReadKeys: true,
  })

  it('rejects foreign origins, null origin, cross-site fetch metadata, and invalid bearer tokens', async () => {
    const cases: Array<[string, Record<string, string>]> = [
      ['foreign origin', { host: '127.0.0.1:47911', origin: 'https://evil.example', authorization: 'Bearer secret-launch-token' }],
      ['null origin', { host: '127.0.0.1:47911', origin: 'null', authorization: 'Bearer secret-launch-token' }],
      ['cross-site fetch metadata', { host: '127.0.0.1:47911', 'sec-fetch-site': 'cross-site', authorization: 'Bearer secret-launch-token' }],
      ['wrong agent token', { host: '127.0.0.1:47911', authorization: 'Bearer wrong-token' }],
      ['missing agent token', { host: '127.0.0.1:47911' }],
      ['DNS rebinding host', { host: 'evil.example:47911', authorization: 'Bearer secret-launch-token' }],
    ]

    for (const [, headers] of cases) {
      const res = await handler(new Request('http://127.0.0.1:47911/__desktop/local-projects', { headers }))
      expect(res.status).toBe(403)
    }
  })

  it('rejects scanRoots outside the user home directory', async () => {
    const res = await handler(new Request('http://127.0.0.1:47911/__desktop/settings', {
      method: 'POST',
      headers: {
        'host': '127.0.0.1:47911',
        'content-type': 'application/json',
        'authorization': 'Bearer secret-launch-token',
      },
      body: JSON.stringify({ scanRoots: ['/etc', '/var/lib'] }),
    }))
    expect(res.status).toBe(400)
  })

  it('rejects cleartext http:// remote URLs on save', async () => {
    const res = await handler(new Request('http://127.0.0.1:47911/__desktop/local-projects/save', {
      method: 'POST',
      headers: {
        'host': '127.0.0.1:47911',
        'content-type': 'application/json',
        'authorization': 'Bearer secret-launch-token',
      },
      body: JSON.stringify({ url: 'http://evil.example', readKey: 'tok-123' }),
    }))
    expect(res.status).toBe(400)
  })
})

import { afterEach, describe, expect, it } from 'bun:test'
import { startWebviewAgent, type WebviewAgent } from '../src/webview-agent'

describe('startWebviewAgent loopback WebSocket support', () => {
  const agents: WebviewAgent[] = []

  afterEach(() => {
    while (agents.length > 0)
      agents.pop()?.stop()
  })

  async function obtainCookie(agent: WebviewAgent): Promise<string> {
    const res = await fetch(agent.launchUrl('/'), { redirect: 'manual' })
    expect(res.status).toBe(302)
    const setCookie = res.headers.get('set-cookie') ?? ''
    return setCookie.split(';')[0]
  }

  it('upgrades authenticated window requests and exchanges WebSocket messages', async () => {
    const agent = await startWebviewAgent({
      appName: 'Remote Desk',
      views: { kind: 'none' },
      websocket: {
        upgrade(request) {
          const url = new URL(request.url)
          if (url.pathname !== '/api/stream') return false
          return { data: { channel: 'frames' } }
        },
        open(ws) {
          ws.send(JSON.stringify({ type: 'hello', channel: ws.data.channel }))
        },
        message(ws, message) {
          ws.send(`echo:${String(message)}`)
        },
      },
    })
    agents.push(agent)

    const cookie = await obtainCookie(agent)
    const received: string[] = []
    const ws = new WebSocket(`ws://127.0.0.1:${agent.port}/api/stream`, {
      headers: { Cookie: cookie },
    })

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WS timeout')), 3000)
      ws.addEventListener('message', (event) => {
        received.push(String(event.data))
        if (received.length === 1) {
          ws.send('ping')
        }
        else if (received.length === 2) {
          clearTimeout(timer)
          resolve()
        }
      })
      ws.addEventListener('error', () => {
        clearTimeout(timer)
        reject(new Error('WS error'))
      })
    })

    expect(JSON.parse(received[0])).toEqual({ type: 'hello', channel: 'frames' })
    expect(received[1]).toBe('echo:ping')
    ws.close()
  })

  it('rejects unauthenticated upgrades (401), invalid Host headers (403), and declined paths (404)', async () => {
    const agent = await startWebviewAgent({
      appName: 'Remote Desk',
      views: { kind: 'none' },
      websocket: {
        upgrade: request => new URL(request.url).pathname === '/api/stream',
      },
    })
    agents.push(agent)

    const unauth = await fetch(`http://127.0.0.1:${agent.port}/api/stream`, {
      headers: { Upgrade: 'websocket', Connection: 'Upgrade' },
    })
    expect(unauth.status).toBe(401)

    const cookie = await obtainCookie(agent)
    const wrongHost = await fetch(`http://127.0.0.1:${agent.port}/api/stream`, {
      headers: {
        Host: 'evil.example.com',
        Cookie: cookie,
        Upgrade: 'websocket',
        Connection: 'Upgrade',
      },
    })
    expect(wrongHost.status).toBe(403)

    const declined = await fetch(`http://127.0.0.1:${agent.port}/api/unknown`, {
      headers: {
        Cookie: cookie,
        Upgrade: 'websocket',
        Connection: 'Upgrade',
      },
    })
    expect(declined.status).toBe(404)
  })
})

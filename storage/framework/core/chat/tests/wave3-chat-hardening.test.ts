import { describe, expect, it } from 'bun:test'
import { DiscordInboxDriver } from '../src/inbox/discord'
import { DiscordGateway } from '../src/inbox/discord-gateway'
import { parseBplist } from '../src/inbox/formats/bplist'
import { SlackInboxDriver } from '../src/inbox/slack'

function buildDagBplist(levels: number): Uint8Array {
  // Construct a valid bplist00 where node i is a 2-element array [i+1, i+1] -> 2^levels nodes.
  const objects: Uint8Array[] = []
  for (let i = 0; i < levels; i++) {
    objects.push(new Uint8Array([0xA2, i + 1, i + 1]))
  }
  objects.push(new Uint8Array([0x08])) // leaf false

  const header = new TextEncoder().encode('bplist00')
  const offsets: number[] = []
  let cursor = header.length
  for (const obj of objects) {
    offsets.push(cursor)
    cursor += obj.length
  }
  const tableOffset = cursor
  const trailer = new Uint8Array(32)
  const tv = new DataView(trailer.buffer)
  trailer[6] = 2 // offsetSize
  trailer[7] = 1 // refSize
  tv.setBigUint64(8, BigInt(objects.length))
  tv.setBigUint64(16, 0n)
  tv.setBigUint64(24, BigInt(tableOffset))

  const total = tableOffset + objects.length * 2 + 32
  const buf = new Uint8Array(total)
  buf.set(header, 0)
  let pos = header.length
  for (const obj of objects) {
    buf.set(obj, pos)
    pos += obj.length
  }
  const ov = new DataView(buf.buffer)
  for (let i = 0; i < offsets.length; i++) {
    ov.setUint16(tableOffset + i * 2, offsets[i]!)
  }
  buf.set(trailer, tableOffset + objects.length * 2)
  return buf
}

describe('Wave 3 chat hardening', () => {
  it('sanitizes Discord and Slack avatar proxy responses and narrows Slack host allowlist (#90)', async () => {
    const discord = new DiscordInboxDriver({
      token: 'tok',
      fetch: (async () => new Response('<svg onload="alert(1)"/>', {
        status: 200,
        headers: {
          'content-type': 'image/svg+xml',
          'set-cookie': 'evil=1',
        },
      })) as typeof fetch,
    })
    const svgRes = await discord.avatar('https://cdn.discordapp.com/avatars/1/a.svg')
    expect(svgRes.status).toBe(415)

    const discordPng = new DiscordInboxDriver({
      token: 'tok',
      fetch: (async () => new Response(new Uint8Array([137, 80, 78, 71]), {
        status: 200,
        headers: {
          'content-type': 'image/png',
          'set-cookie': 'evil=1',
        },
      })) as typeof fetch,
    })
    const okRes = await discordPng.avatar('https://cdn.discordapp.com/avatars/1/a.png')
    expect(okRes.status).toBe(200)
    expect(okRes.headers.get('set-cookie')).toBeNull()
    expect(okRes.headers.get('x-content-type-options')).toBe('nosniff')
    expect(okRes.headers.get('content-security-policy')).toBe('default-src \'none\'')

    const slack = new SlackInboxDriver({
      token: 'xoxp-test',
      fetch: (async () => new Response(new Uint8Array([137, 80, 78, 71]), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      })) as typeof fetch,
    })
    // Broad slack.com is no longer allowed for avatar proxying
    const rejectedSlack = await slack.avatar('https://files.slack.com/avatar.png')
    expect(rejectedSlack.status).toBe(404)
    const allowedSlack = await slack.avatar('https://avatars.slack-edge.com/avatar.png')
    expect(allowedSlack.status).toBe(200)
    expect(allowedSlack.headers.get('x-content-type-options')).toBe('nosniff')
  })

  it('blocks exponential DAG Billion Laughs DoS in parseBplist (#105)', () => {
    const dag = buildDagBplist(25) // 2^25 = 33M nodes
    expect(() => parseBplist(dag)).toThrow(/node budget/)
  })

  it('rejects resume_gateway_url with non-443 port or userinfo and guards socket.send errors (#106)', () => {
    const sockets: any[] = []
    class FakeSocket {
      readyState = 3 // CLOSED
      onmessage: ((e: any) => void) | null = null
      onerror: ((e: any) => void) | null = null
      onclose: ((e: any) => void) | null = null
      closed = false
      constructor(public url: string) {
        sockets.push(this)
      }
      send() {
        throw new Error('socket closed')
      }
      close() {
        this.closed = true
      }
    }

    const gw = new DiscordGateway(
      { token: 'tok', properties: {} },
      {
        WebSocket: FakeSocket as unknown as new (url: string) => WebSocket,
        onDispatch: () => {},
      },
    )
    gw.connect()
    const sock = sockets[0]!
    // HELLO with CLOSED socket must not throw
    expect(() => sock.onmessage?.({ data: JSON.stringify({ op: 10, d: { heartbeat_interval: 10000 } }) })).not.toThrow()
    // READY with port/userinfo resume_gateway_url must be ignored
    sock.onmessage?.({
      data: JSON.stringify({
        op: 0,
        t: 'READY',
        d: {
          session_id: 's1',
          resume_gateway_url: 'wss://user:pass@gateway.discord.gg:8443',
        },
      }),
    })
    expect((gw as unknown as { resumeUrl: string | null }).resumeUrl).toBeNull()
    gw.stop()
  })
})

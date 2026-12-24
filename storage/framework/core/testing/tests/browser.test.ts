import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type Socket } from 'node:net'
import process from 'node:process'
import type { PageAuditEvent } from '../src/browser'
import { auditPage, Cdp, click, connect, duplicateRequests, findChrome, formatPageAudit, installBasicAuth, isReportable, launch, loadDuplicates, matchesUrlPattern, navigate, pageAuditClean, pausedRequestMatches, quietLiveReload, reportable, splitPageLoads, waitFor } from '../src/browser'

test('only explicitly marked errors can be included in public browser reports', () => {
  const error = new TypeError('no matching button')
  for (const value of [null, undefined, 'page text', { message: 'page text' }, error])
    expect(isReportable(value)).toBe(false)

  expect(reportable(error)).toBe(error)
  expect(isReportable(error)).toBe(true)
  expect(isReportable(new Error(error.message))).toBe(false)
})

/** A socket double: records what the session sends and lets the test speak for Chrome. */
class FakeSocket extends EventTarget {
  extensions = ''
  sent: any[] = []
  send(data: string) { this.sent.push(JSON.parse(data)) }
  close() { this.dispatchEvent(new Event('close')) }
  emit(message: unknown) {
    const event = new Event('message') as Event & { data: string }
    event.data = JSON.stringify(message)
    this.dispatchEvent(event)
  }
}

const session = (options = {}, extensions = '') => {
  const socket = new FakeSocket()
  socket.extensions = extensions
  return { socket, cdp: new Cdp(socket as unknown as WebSocket, options) }
}

describe('Cdp', () => {
  test('calls every listener for a method, and each can be removed', () => {
    const { socket, cdp } = session()
    const seen: string[] = []
    const offFirst = cdp.on('Page.loadEventFired', () => seen.push('first'))
    cdp.on('Page.loadEventFired', () => seen.push('second'))
    socket.emit({ method: 'Page.loadEventFired', params: {} })
    expect(seen).toEqual(['first', 'second'])
    offFirst()
    socket.emit({ method: 'Page.loadEventFired', params: {} })
    expect(seen).toEqual(['first', 'second', 'second'])
  })

  test('a throwing listener is recorded and does not stop the others', () => {
    const { socket, cdp } = session()
    let reached = false
    cdp.on('Page.frameNavigated', () => { throw new Error('bad listener') })
    cdp.on('Page.frameNavigated', () => { reached = true })
    socket.emit({ method: 'Page.frameNavigated', params: {} })
    expect(reached).toBe(true)
    expect(cdp.errors[0]).toContain('bad listener')
  })

  test('resolves and rejects commands by id', async () => {
    const { socket, cdp } = session()
    const ok = cdp.send('Runtime.evaluate', { expression: '1' })
    const bad = cdp.send('Page.navigate', { url: 'x' })
    expect(socket.sent.map(message => message.method)).toEqual(['Runtime.evaluate', 'Page.navigate'])
    socket.emit({ id: socket.sent[0].id, result: { result: { value: 1 } } })
    socket.emit({ id: socket.sent[1].id, error: { message: 'Invalid URL' } })
    expect(await ok).toEqual({ result: { value: 1 } })
    await expect(bad).rejects.toThrow('Invalid URL')
  })

  test('times out a command that never answers', async () => {
    const { cdp } = session({ commandTimeoutMs: 50 })
    await expect(cdp.send('Page.navigate')).rejects.toThrow(/timed out: Page.navigate/)
  })

  test('fails everything pending when Chrome goes away', async () => {
    const { socket, cdp } = session()
    const pending = cdp.send('Page.navigate')
    const waiting = cdp.once('Page.loadEventFired')
    socket.close()
    await expect(pending).rejects.toThrow(/closed/)
    await expect(waiting).rejects.toThrow(/closed/)
    expect(cdp.closed).toBe(true)
    await expect(cdp.send('Page.enable')).rejects.toThrow(/closed/)
  })

  test('a remote close retains its protocol cause for pending and later operations', async () => {
    const { socket, cdp } = session()
    const pending = cdp.send('Page.navigate').catch(error => error as Error)
    const waiting = cdp.once('Page.loadEventFired').catch(error => error as Error)
    socket.dispatchEvent(Object.assign(new Event('close'), { code: 1006, reason: 'renderer ended', wasClean: false }))
    const error = await pending
    expect(error.message).toBe('Chrome closed the connection: {"origin":"remote","code":1006,"reason":"renderer ended","wasClean":false}')
    expect(error.cause).toEqual({ origin: 'remote', code: 1006, reason: 'renderer ended', wasClean: false })
    expect((await waiting).cause).toBe(error.cause)
    const later = await cdp.send('Page.enable').catch(error => error as Error)
    expect(later.cause).toBe(error.cause)
  })

  test('a caller disconnect retains the initiating stack after the socket closes', async () => {
    const { cdp } = session()
    const pending = cdp.send('Page.navigate').catch(error => error as Error)
    const waiting = cdp.once('Page.loadEventFired').catch(error => error as Error)
    cdp.disconnect()
    const error = await pending
    expect(error.message).toBe('Chrome closed the connection: CDP session disconnected by caller')
    expect(error.cause).toBeInstanceOf(Error)
    expect((error.cause as Error).message).toBe('CDP session disconnected by caller')
    expect((error.cause as Error).stack).toContain('disconnect')
    const later = await cdp.send('Page.enable').catch(error => error as Error)
    expect(later.cause).toBe(error.cause)
    expect((await waiting).cause).toBe(error.cause)
    const laterWait = await cdp.once('Page.loadEventFired').catch(error => error as Error)
    expect(laterWait.cause).toBe(error.cause)
  })

  test('a failed transport retains the underlying error and negotiated extensions', async () => {
    const { socket, cdp } = session({}, 'permessage-deflate')
    const pending = cdp.send('Page.navigate').catch(error => error as Error)
    const failure = Object.assign(new Error('Invalid compressed data'), { code: 'Z_DATA_ERROR' })
    socket.extensions = ''
    socket.dispatchEvent(Object.assign(new Event('error'), { message: failure.message, error: failure }))
    socket.dispatchEvent(Object.assign(new Event('close'), { code: 1006, reason: '', wasClean: false }))
    const error = await pending
    expect(error.message).toContain('Invalid compressed data')
    expect(error.message).toBe('Chrome closed the connection: {"origin":"remote","code":1006,"reason":"","wasClean":false,"transportError":{"message":"Invalid compressed data","extensions":"permessage-deflate"}}')
    expect(error.cause).toEqual({ origin: 'remote', code: 1006, reason: '', wasClean: false, transportError: { message: failure.message, extensions: 'permessage-deflate', error: failure } })
    expect((error.cause as { transportError: { error: unknown } }).transportError.error).toBe(failure)
    const later = await cdp.send('Page.enable').catch(error => error as Error)
    expect(later.cause).toBe(error.cause)
  })

  for (const kind of ['circular', 'bigint', 'toJSON'] as const) {
    test(`a ${kind} transport error settles every pending operation without serialization`, async () => {
      const { socket, cdp } = session()
      const circular: { context?: unknown } = {}
      circular.context = circular
      const failure = kind === 'circular' ? circular : kind === 'bigint' ? 1n : {
        toJSON() { throw new Error('Transport diagnostics must not invoke toJSON') },
      }
      const pending = [cdp.send('Page.navigate'), cdp.send('Page.enable'), cdp.once('Page.loadEventFired')]
        .map(operation => operation.catch(error => error as Error))
      socket.dispatchEvent(Object.assign(new Event('error'), { message: 'transport failed', error: failure }))
      socket.dispatchEvent(Object.assign(new Event('error'), { message: 'later error', error: new Error('later') }))
      socket.dispatchEvent(Object.assign(new Event('close'), { code: 1006, reason: 'renderer ended', wasClean: false }))
      const errors = await Promise.all(pending)
      const cause = errors[0]!.cause
      for (const error of errors) {
        expect(error.message).toContain('transport failed')
        expect(error.message).toContain('"extensions":""')
        expect(error.cause).toBe(cause)
      }
      expect((cause as { transportError: { error: unknown } }).transportError.error).toBe(failure)
      cdp.disconnect()
      cdp.disconnect()
      socket.dispatchEvent(Object.assign(new Event('close'), { code: 1000, reason: 'later close', wasClean: true }))
      const later = await cdp.send('Page.enable').catch(error => error as Error)
      const waiting = await cdp.once('Page.loadEventFired').catch(error => error as Error)
      expect(later.cause).toBe(cause)
      expect(waiting.cause).toBe(cause)
    })
  }

  test('once waits for a matching event', async () => {
    const { socket, cdp } = session()
    const next = cdp.once<{ frameId: string }>('Page.frameStoppedLoading', params => params.frameId === 'b')
    socket.emit({ method: 'Page.frameStoppedLoading', params: { frameId: 'a' } })
    socket.emit({ method: 'Page.frameStoppedLoading', params: { frameId: 'b' } })
    expect((await next).frameId).toBe('b')
  })

  test('tracks requests in flight, and lets event streams go', () => {
    const { socket, cdp } = session()
    socket.emit({ method: 'Network.requestWillBeSent', params: { requestId: '1', request: { method: 'GET', url: 'http://x/api/me' } } })
    socket.emit({ method: 'Network.requestWillBeSent', params: { requestId: '2', request: { method: 'GET', url: 'http://x/api/events' } } })
    expect([...cdp.inFlight.values()]).toEqual(['GET http://x/api/me', 'GET http://x/api/events'])
    socket.emit({ method: 'Network.responseReceived', params: { requestId: '2', response: { mimeType: 'text/event-stream' } } })
    socket.emit({ method: 'Network.loadingFinished', params: { requestId: '1' } })
    expect(cdp.inFlight.size).toBe(0)
  })

  test('does not wait on what is read from memory', () => {
    // A map's tile workers start from blob: URLs. Chrome announces each and
    // never says it finished, so counting them meant the page never settled.
    const { socket, cdp } = session()
    socket.emit({ method: 'Network.requestWillBeSent', params: { requestId: 'worker', request: { method: 'GET', url: 'blob:http://x/10aa1a46-a722-4eb5-bc57-f7198b10c01b' } } })
    socket.emit({ method: 'Network.requestWillBeSent', params: { requestId: 'inline', request: { method: 'GET', url: 'data:text/plain,hello' } } })
    socket.emit({ method: 'Network.requestWillBeSent', params: { requestId: 'real', request: { method: 'GET', url: 'http://x/api/me' } } })
    expect([...cdp.inFlight.values()]).toEqual(['GET http://x/api/me'])
    socket.emit({ method: 'Network.loadingFinished', params: { requestId: 'real' } })
    expect(cdp.inFlight.size).toBe(0)
  })

  test('a committed frame navigation retires its old loader without hiding other work', () => {
    const { socket, cdp } = session()
    const request = (requestId: string, frameId: string, loaderId: string, url = requestId) => socket.emit({
      method: 'Network.requestWillBeSent',
      params: { requestId, frameId, loaderId, request: { method: 'GET', url: `https://hq.training/${url}` } },
    })
    socket.emit({ method: 'Page.frameNavigated', params: { frame: { id: 'main', loaderId: 'old' } } })
    // The live trace left old /m/* prefetches without either terminal event.
    request('old-prefetch', 'main', 'old', 'm/calendar')
    request('iframe', 'child', 'child-loader')
    request('worker', 'main', '')
    // The incoming document starts before its frame navigation commits.
    request('document', 'main', 'new')
    request('competing', 'main', 'another-provisional')
    expect(cdp.inFlight.size).toBe(5)
    socket.emit({ method: 'Page.frameStartedLoading', params: { frameId: 'main' } })
    expect(cdp.inFlight.has('old-prefetch')).toBe(true)
    socket.emit({ method: 'Page.frameNavigated', params: { frame: { id: 'main', loaderId: 'new' } } })
    expect([...cdp.inFlight.keys()]).toEqual(['iframe', 'worker', 'document', 'competing'])
    // Conservatively track late events until their own terminal event.
    request('late-old', 'main', 'old')
    request('current', 'main', 'new')
    expect([...cdp.inFlight.keys()]).toEqual(['iframe', 'worker', 'document', 'competing', 'late-old', 'current'])
    socket.emit({ method: 'Network.loadingFailed', params: { requestId: 'old-prefetch', canceled: true } })
    socket.emit({ method: 'Network.loadingFinished', params: { requestId: 'document' } })
    socket.emit({ method: 'Network.loadingFinished', params: { requestId: 'late-old' } })
    socket.emit({ method: 'Network.loadingFailed', params: { requestId: 'competing', canceled: true } })
    expect([...cdp.inFlight.keys()]).toEqual(['iframe', 'worker', 'current'])
    // A history restore can make a formerly retired loader current again.
    socket.emit({ method: 'Page.frameNavigated', params: { frame: { id: 'main', loaderId: 'old' } } })
    request('restored', 'main', 'old')
    expect([...cdp.inFlight.keys()]).toEqual(['iframe', 'worker', 'restored'])
    expect(cdp.errors).toEqual([])
  })

  test('a failed provisional or same-document navigation keeps the live document busy', () => {
    const { socket, cdp } = session()
    socket.emit({ method: 'Page.frameNavigated', params: { frame: { id: 'main', loaderId: 'live' } } })
    socket.emit({ method: 'Network.requestWillBeSent', params: { requestId: 'live', frameId: 'main', loaderId: 'live', request: { method: 'GET', url: 'https://hq.training/slow' } } })
    socket.emit({ method: 'Network.requestWillBeSent', params: { requestId: 'provisional', frameId: 'main', loaderId: 'incoming', request: { method: 'GET', url: 'https://hq.training/next' } } })
    socket.emit({ method: 'Network.loadingFailed', params: { requestId: 'provisional', canceled: true } })
    socket.emit({ method: 'Page.navigatedWithinDocument', params: { frameId: 'main', url: 'https://hq.training/#features' } })
    socket.emit({ method: 'Page.frameNavigated', params: { frame: { id: 'main' } } })
    expect([...cdp.inFlight.keys()]).toEqual(['live'])
    expect(cdp.errors).toEqual([])
  })

  test('redirect request reuse follows the incoming loader and a removed frame retires only its work', () => {
    const { socket, cdp } = session()
    const request = (requestId: string, frameId: string, loaderId: string) => socket.emit({
      method: 'Network.requestWillBeSent',
      params: { requestId, frameId, loaderId, request: { method: 'GET', url: 'https://hq.training/' } },
    })
    socket.emit({ method: 'Page.frameNavigated', params: { frame: { id: 'child', loaderId: 'first' } } })
    request('redirect', 'child', 'first')
    request('redirect', 'child', 'second')
    request('main', 'main', 'main-loader')
    socket.emit({ method: 'Page.frameNavigated', params: { frame: { id: 'child', parentId: 'main', loaderId: 'second' } } })
    expect([...cdp.inFlight.keys()]).toEqual(['redirect', 'main'])
    socket.emit({ method: 'Page.frameDetached', params: { frameId: 'child', reason: 'swap' } })
    expect(cdp.inFlight.has('redirect')).toBe(true)
    socket.emit({ method: 'Page.frameDetached', params: { frameId: 'child', reason: 'remove' } })
    expect([...cdp.inFlight.keys()]).toEqual(['main'])
    request('late-child', 'child', 'second')
    expect([...cdp.inFlight.keys()]).toEqual(['main', 'late-child'])
    socket.emit({ method: 'Network.loadingFailed', params: { requestId: 'late-child', canceled: true } })
    expect([...cdp.inFlight.keys()]).toEqual(['main'])
    socket.emit({ method: 'Network.loadingFailed', params: { requestId: 'main', errorText: 'net::ERR_CONNECTION_REFUSED' } })
    expect(cdp.inFlight.size).toBe(0)
    expect(cdp.errors).toEqual(['Network: net::ERR_CONNECTION_REFUSED'])
  })

  test('collects page errors', () => {
    const { socket, cdp } = session()
    socket.emit({ method: 'Runtime.exceptionThrown', params: { exceptionDetails: { exception: { description: 'TypeError: x is undefined' } } } })
    socket.emit({ method: 'Runtime.consoleAPICalled', params: { type: 'error', args: [{ value: 'Failed' }, { value: 'to load' }] } })
    socket.emit({ method: 'Runtime.consoleAPICalled', params: { type: 'log', args: [{ value: 'fine' }] } })
    socket.emit({ method: 'Log.entryAdded', params: { entry: { level: 'error', text: 'favicon.ico 404' } } })
    socket.emit({ method: 'Network.loadingFailed', params: { requestId: '9', errorText: 'net::ERR_ABORTED', canceled: true } })
    socket.emit({ method: 'Network.loadingFailed', params: { requestId: '9', errorText: 'net::ERR_CONNECTION_REFUSED' } })
    expect(cdp.errors).toEqual(['TypeError: x is undefined', 'Failed to load', 'Network: net::ERR_CONNECTION_REFUSED'])
  })

  test('defers real WebSocket frames past handle_data_loop so split frames survive rejects matchers', async () => {
    const encodeTextFrame = (text: string): Buffer => {
      const payload = Buffer.from(text, 'utf8')
      if (payload.length < 126) return Buffer.concat([Buffer.from([0x81, payload.length]), payload])
      const header = Buffer.alloc(4)
      header[0] = 0x81
      header[1] = 126
      header.writeUInt16BE(payload.length, 2)
      return Buffer.concat([header, payload])
    }
    const frame1 = encodeTextFrame(JSON.stringify({ id: 1, result: { ready: true, padding: '0123456789abcdef'.repeat(20) } }))
    const frameEvent = encodeTextFrame(JSON.stringify({ method: 'Runtime.bindingCalled', params: { name: 'receipt', payload: '{"clicked":true}' } }))
    const frame2 = encodeTextFrame(JSON.stringify({ id: 2, result: { value: '0123456789abcdef'.repeat(20) } }))
    const frame3 = encodeTextFrame(JSON.stringify({ id: 3, result: { ok: true } }))

    const peers = new Set<Socket>()
    const server = createServer((peer) => {
      peers.add(peer)
      peer.on('close', () => peers.delete(peer))
      peer.on('error', () => {})
      peer.setNoDelay(true)
      let request = ''
      let responses = 0
      const handshake = (data: Buffer) => {
        request += data.toString('latin1')
        if (!request.includes('\r\n\r\n')) return
        peer.off('data', handshake)
        const key = request.match(/Sec-WebSocket-Key: (.+)\r\n/i)![1]
        const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
        const header = Buffer.from(
          `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
        )
        peer.write(Buffer.concat([header, frame1.subarray(0, 5)]))
        peer.on('data', () => {
          responses++
          if (responses === 1)
            peer.write(Buffer.concat([frame1.subarray(5), frameEvent, frame2.subarray(0, 6)]))
          else if (responses === 2)
            peer.write(frame2.subarray(6))
          else if (responses === 3)
            peer.write(frame3)
        })
      }
      peer.on('data', handshake)
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const port = (server.address() as { port: number }).port
    const cdp = await connect(`ws://127.0.0.1:${port}/`)
    try {
      const events: unknown[] = []
      cdp.on('Runtime.bindingCalled', params => events.push(params))
      expect(await cdp.send('Runtime.evaluate', { expression: '1' })).toHaveProperty('ready', true)
      await expect(
        cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed' }).then(() => {
          throw new Error('lost press acknowledgement')
        }),
      ).rejects.toThrow('lost press acknowledgement')
      expect(await cdp.send('Runtime.evaluate', { expression: '2' })).toEqual({ ok: true })
      expect(events).toEqual([{ name: 'receipt', payload: '{"clicked":true}' }])
      expect(cdp.closed).toBe(false)
    }
    finally {
      cdp.disconnect()
      for (const peer of peers) peer.destroy()
      server.close()
    }
  }, 5_000)

  test('preserves wire order when a real WebSocket closes right after delivering a message', async () => {
    const encodeTextFrame = (text: string): Buffer => {
      const payload = Buffer.from(text, 'utf8')
      return Buffer.concat([Buffer.from([0x81, payload.length]), payload])
    }
    const frame1 = encodeTextFrame(JSON.stringify({ id: 1, result: { answer: 42 } }))
    const closeFrame = Buffer.from([0x88, 0x02, 0x03, 0xE8])

    const peers = new Set<Socket>()
    const server = createServer((peer) => {
      peers.add(peer)
      peer.on('close', () => peers.delete(peer))
      peer.on('error', () => {})
      peer.setNoDelay(true)
      let request = ''
      const handshake = (data: Buffer) => {
        request += data.toString('latin1')
        if (!request.includes('\r\n\r\n')) return
        peer.off('data', handshake)
        const key = request.match(/Sec-WebSocket-Key: (.+)\r\n/i)![1]
        const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
        peer.write(
          `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
        )
        peer.once('data', () => {
          peer.write(Buffer.concat([frame1, closeFrame]))
          peer.end()
        })
      }
      peer.on('data', handshake)
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const port = (server.address() as { port: number }).port
    const cdp = await connect(`ws://127.0.0.1:${port}/`)
    try {
      expect(await cdp.send('Runtime.evaluate', { expression: '42' })).toEqual({ answer: 42 })
      await waitFor(() => cdp.closed, 2_000)
      await expect(cdp.send('Page.enable')).rejects.toThrow(/Chrome closed the connection/)
    }
    finally {
      cdp.disconnect()
      for (const peer of peers) peer.destroy()
      server.close()
    }
  }, 5_000)
})

/** Answer every command the session sends with `{}`, so awaited sends resolve. */
function answerAll(socket: FakeSocket): void {
  const send = socket.send.bind(socket)
  socket.send = (data: string) => {
    send(data)
    const message = JSON.parse(data)
    queueMicrotask(() => socket.emit({ id: message.id, result: {} }))
  }
}

const paused = (requestId: string, url: string, extra: Record<string, unknown> = {}) =>
  ({ method: 'Fetch.requestPaused', params: { requestId, request: { url, method: 'GET', headers: {} }, resourceType: 'Fetch', ...extra } })

const sentFor = (socket: FakeSocket, method: string) => socket.sent.filter(message => message.method === method)

describe('Fetch interception', () => {
  test('answers Basic auth only for the selected server and tries credentials once', async () => {
    const { socket, cdp } = session()
    answerAll(socket)
    const origin = 'https://preview.test'
    await installBasicAuth(cdp, origin, 'audit', 'fixture')
    const challenge = { origin, scheme: 'basic', source: 'Server' }
    const request = { url: origin + '/page' }
    socket.emit({ method: 'Fetch.authRequired', params: { requestId: 'page', authChallenge: challenge, request } })
    socket.emit({ method: 'Fetch.authRequired', params: { requestId: 'page', authChallenge: challenge, request } })
    socket.emit({ method: 'Fetch.authRequired', params: { requestId: 'proxy', authChallenge: { ...challenge, source: 'Proxy' }, request } })
    socket.emit({ method: 'Fetch.authRequired', params: { requestId: 'other', authChallenge: challenge, request: { url: 'https://other.test' } } })
    expect(sentFor(socket, 'Fetch.continueWithAuth').map(command => command.params.authChallengeResponse)).toEqual([
      { response: 'ProvideCredentials', username: 'audit', password: 'fixture' },
      { response: 'CancelAuth' },
      { response: 'CancelAuth' },
      { response: 'CancelAuth' },
    ])
  })

  test('matches URL patterns the way Chrome does', () => {
    expect(matchesUrlPattern('*/_stx/hmr*', 'http://localhost:3000/_stx/hmr?v=1')).toBe(true)
    expect(matchesUrlPattern('*/_stx/hmr*', 'http://localhost:3000/api/health/metrics')).toBe(false)
    expect(matchesUrlPattern('*api/*', 'http://x/api/me')).toBe(true)
    expect(matchesUrlPattern('http://x/a?c', 'http://x/abc')).toBe(true)
    expect(matchesUrlPattern('http://x/a?c', 'http://x/ac')).toBe(false)
    expect(matchesUrlPattern('*metrics\\?days=7*', 'http://x/health/metrics?days=7')).toBe(true)
    expect(matchesUrlPattern('*metrics\\?days=7*', 'http://x/health/metricsXdays=7')).toBe(false)
    expect(matchesUrlPattern('*', '')).toBe(true)
    expect(matchesUrlPattern('http://x/(a)+[b].js', 'http://x/(a)+[b].js')).toBe(true)
  })

  test('a pattern matches the stage and resource type it names', () => {
    const request = { request: { url: 'http://x/api/me', method: 'GET', headers: {} }, resourceType: 'XHR' }
    expect(pausedRequestMatches({ urlPattern: '*api*' }, request)).toBe(true)
    expect(pausedRequestMatches({ urlPattern: '*api*', requestStage: 'Response' }, request)).toBe(false)
    expect(pausedRequestMatches({ urlPattern: '*api*', requestStage: 'Response' }, { ...request, responseStatusCode: 200 })).toBe(true)
    expect(pausedRequestMatches({ urlPattern: '*api*', resourceType: 'Document' }, request)).toBe(false)
  })

  test('enables the union of every handler and the caller\'s own Fetch.enable', async () => {
    const { socket, cdp } = session()
    answerAll(socket)
    const stopQuiet = await quietLiveReload(cdp)
    expect(sentFor(socket, 'Fetch.enable').at(-1).params.patterns).toEqual([{ urlPattern: '*/_stx/hmr*' }])
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*api/*', requestStage: 'Request' }], handleAuthRequests: false })
    expect(sentFor(socket, 'Fetch.enable').at(-1).params).toEqual({ handleAuthRequests: false, patterns: [{ urlPattern: '*/_stx/hmr*' }, { urlPattern: '*api/*', requestStage: 'Request' }] })
    // The caller's Fetch.disable drops only its own layer.
    await cdp.send('Fetch.disable')
    expect(sentFor(socket, 'Fetch.disable')).toHaveLength(0)
    expect(sentFor(socket, 'Fetch.enable').at(-1).params.patterns).toEqual([{ urlPattern: '*/_stx/hmr*' }])
    await stopQuiet()
    expect(sentFor(socket, 'Fetch.disable')).toHaveLength(1)
  })

  test('live reload answers its own stream and leaves a journey\'s held request alone', async () => {
    const { socket, cdp } = session()
    answerAll(socket)
    await quietLiveReload(cdp)
    const seen: string[] = []
    cdp.on('Fetch.requestPaused', params => seen.push(params.request.url))
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*/health/metrics*' }] })
    socket.emit(paused('hmr-1', 'http://x/_stx/hmr', { resourceType: 'EventSource' }))
    socket.emit(paused('held-1', 'http://x/health/metrics?days=7'))
    await Bun.sleep(0)
    // The journey's listener never saw the stream, and the stream was the only one answered.
    expect(seen).toEqual(['http://x/health/metrics?days=7'])
    const answers = socket.sent.filter(message => message.method?.startsWith('Fetch.') && message.params?.requestId)
    expect(answers.map(message => [message.method, message.params.requestId])).toEqual([['Fetch.fulfillRequest', 'hmr-1']])
    expect(Buffer.from(answers[0].params.body, 'base64').toString()).toContain('retry: 86400000')
    // Released by the journey when it chooses.
    await cdp.send('Fetch.continueRequest', { requestId: 'held-1' })
    expect(sentFor(socket, 'Fetch.continueRequest').map(message => message.params.requestId)).toEqual(['held-1'])
  })

  test('the first answer to a paused request wins until it pauses again', async () => {
    const { socket, cdp } = session()
    answerAll(socket)
    await quietLiveReload(cdp)
    // A journey that continues everything it sees, the stream included.
    cdp.on('Fetch.requestPaused', params => void cdp.send('Fetch.continueRequest', { requestId: params.requestId }))
    await cdp.send('Fetch.enable')
    socket.emit(paused('hmr-2', 'http://x/_stx/hmr'))
    await Bun.sleep(0)
    expect(socket.sent.filter(message => message.params?.requestId === 'hmr-2').map(message => message.method)).toEqual(['Fetch.fulfillRequest'])
    // The same id pausing at its response stage takes an answer again.
    socket.emit(paused('api-1', 'http://x/api/me'))
    socket.emit(paused('api-1', 'http://x/api/me', { responseStatusCode: 200, responseHeaders: [] }))
    await Bun.sleep(0)
    expect(sentFor(socket, 'Fetch.continueRequest').filter(message => message.params.requestId === 'api-1')).toHaveLength(2)
  })

  test('intercept handlers see only their own requests, and nobody\'s request is let go', async () => {
    const { socket, cdp } = session()
    answerAll(socket)
    const slow: string[] = []
    const stop = await cdp.intercept([{ urlPattern: '*/api/slow*' }], (request) => { slow.push(request.requestId) })
    await quietLiveReload(cdp)
    socket.emit(paused('s-1', 'http://x/api/slow'))
    socket.emit(paused('h-1', 'http://x/_stx/hmr'))
    // Paused under a pattern since removed: nothing would ever answer it.
    socket.emit(paused('o-1', 'http://x/other'))
    await Bun.sleep(0)
    expect(slow).toEqual(['s-1'])
    expect(sentFor(socket, 'Fetch.continueRequest').map(message => message.params.requestId)).toEqual(['o-1'])
    await stop()
    expect(sentFor(socket, 'Fetch.enable').at(-1).params.patterns).toEqual([{ urlPattern: '*/_stx/hmr*' }])
  })

  test('a request the caller holds on purpose, with no listener, stays held', async () => {
    const { socket, cdp } = session()
    answerAll(socket)
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/hang*' }] })
    socket.emit(paused('hang-1', 'http://x/api/hang'))
    await Bun.sleep(0)
    expect(sentFor(socket, 'Fetch.continueRequest')).toHaveLength(0)
  })

  test('a throwing or rejecting handler is recorded', async () => {
    const { socket, cdp } = session()
    answerAll(socket)
    await cdp.intercept([{ urlPattern: '*a*' }], () => { throw new Error('sync boom') })
    await cdp.intercept([{ urlPattern: '*a*' }], async () => { throw new Error('async boom') })
    socket.emit(paused('a-1', 'http://x/a'))
    await Bun.sleep(0)
    expect(cdp.errors).toEqual(['Fetch handler threw: sync boom', 'Fetch handler threw: async boom'])
    await expect(cdp.intercept([], () => {})).rejects.toThrow(TypeError)
  })

  test('inFlight is a typed map', () => {
    const { cdp } = session()
    const inFlight: Map<string, string> = cdp.inFlight
    expect(inFlight).toBeInstanceOf(Map)
  })
})

/**
 * A page for auditPage without Chrome: answers the commands it sends, and on
 * Page.navigate plays `script`, keeping `location.href` where the page went.
 */
function scriptedPage(script: (url: string) => any[]) {
  const socket = new FakeSocket()
  let href = 'about:blank'
  const send = socket.send.bind(socket)
  socket.send = (data: string) => {
    send(data)
    const message = JSON.parse(data)
    queueMicrotask(() => {
      let result: any = {}
      if (message.method === 'Page.getFrameTree') result = { frameTree: { frame: { id: 'main', url: href } } }
      if (message.method === 'Runtime.evaluate') {
        const value = message.params.expression === 'location.href' ? href : false
        result = { result: { value } }
      }
      socket.emit({ id: message.id, result })
      if (message.method === 'Page.navigate') {
        for (const event of script(message.params.url)) {
          if (event.method === 'Page.frameNavigated') href = event.params.frame.url
          if (event.method === 'Page.navigatedWithinDocument' && event.params.frameId === 'main') href = event.params.url
          socket.emit(event)
        }
      }
    })
  }
  return { socket, cdp: new Cdp(socket as unknown as WebSocket) }
}

const api = (requestId: string, url: string) => [
  { method: 'Network.requestWillBeSent', params: { requestId, request: { method: 'GET', url } } },
  { method: 'Network.loadingFinished', params: { requestId } },
]

describe('page loads', () => {
  const events: PageAuditEvent[] = [
    { type: 'navigated', url: 'http://x/today', sameDocument: false },
    { type: 'request', request: 'GET /api/me' },
    { type: 'request', request: 'GET /api/today' },
    { type: 'navigated', url: 'http://x/today?tab=2', sameDocument: true },
    { type: 'request', request: 'GET /api/today' },
    { type: 'navigated', url: 'http://x/home', sameDocument: true },
    { type: 'request', request: 'GET /api/me' },
    { type: 'request', request: 'GET /api/home' },
    { type: 'request', request: 'GET /api/home' },
  ]

  test('a client-side move to another path starts a load; a query change does not', () => {
    const loads = splitPageLoads('http://x/today', events)
    expect(loads.map(load => load.url)).toEqual(['http://x/today?tab=2', 'http://x/home'])
    expect(loads[0]!.apiRequests).toEqual(['GET /api/me', 'GET /api/today', 'GET /api/today'])
    expect(loads[0]!.duplicates).toEqual({ 'GET /api/today': 2 })
    expect(loads[1]!.duplicates).toEqual({ 'GET /api/home': 2 })
    expect(loadDuplicates(loads)).toEqual({ 'GET /api/today': 2, 'GET /api/home': 2 })
  })

  test('each new document after the first is a load, and visit mode counts it all as one', () => {
    const reload: PageAuditEvent[] = [
      { type: 'navigated', url: 'http://x/a', sameDocument: false },
      { type: 'request', request: 'GET /api/me' },
      { type: 'navigated', url: 'http://x/a', sameDocument: false },
      { type: 'request', request: 'GET /api/me' },
    ]
    expect(splitPageLoads('http://x/a', reload).map(load => load.duplicates)).toEqual([{}, {}])
    const visit = splitPageLoads('http://x/today', events, 'visit')
    expect(visit).toHaveLength(1)
    expect(visit[0]!.url).toBe('http://x/home')
    expect(visit[0]!.duplicates).toEqual({ 'GET /api/me': 2, 'GET /api/today': 2, 'GET /api/home': 2 })
  })

  test('auditPage counts duplicates per load and reports where the page landed', async () => {
    const { cdp } = scriptedPage(url => [
      { method: 'Page.frameNavigated', params: { frame: { id: 'main', url } } },
      ...api('1', 'http://x/api/me'),
      ...api('2', 'http://x/api/workspace'),
      { method: 'Page.navigatedWithinDocument', params: { frameId: 'main', url: 'http://x/home' } },
      ...api('3', 'http://x/api/me'),
      ...api('4', 'http://x/api/feed'),
      ...api('5', 'http://x/api/feed'),
      // A frame's navigation is not the page's.
      { method: 'Page.navigatedWithinDocument', params: { frameId: 'ad', url: 'http://x/elsewhere' } },
    ])
    const report = await auditPage('http://x/today', { cdp, quietMs: 0 })
    expect(report.settled).toBe(true)
    expect(report.finalUrl).toBe('http://x/home')
    expect(report.loads!.map(load => load.url)).toEqual(['http://x/today', 'http://x/home'])
    expect(report.apiRequests).toHaveLength(5)
    expect(report.duplicates).toEqual({ 'GET /api/feed': 2 })
    expect(formatPageAudit(report)).toBe('/today -> /home: 5 api | dup 2x GET /api/feed')

    const visit = await auditPage('http://x/today', { cdp, quietMs: 0, pageLoads: 'visit' })
    expect(visit.loads).toHaveLength(1)
    expect(visit.duplicates).toEqual({ 'GET /api/me': 2, 'GET /api/feed': 2 })
  })

  test('JSON events count as API calls while actual event streams do not', async () => {
    const { cdp } = scriptedPage(url => [
      { method: 'Page.frameNavigated', params: { frame: { id: 'main', url } } },
      ...api('1', 'http://x/api/events'),
      ...api('2', 'http://x/api/events'),
      { method: 'Network.requestWillBeSent', params: { requestId: 'stream', request: { method: 'GET', url: 'http://x/api/notifications' } } },
      { method: 'Network.responseReceived', params: { requestId: 'stream', response: { url: 'http://x/api/notifications', mimeType: 'text/event-stream', status: 200 } } },
    ])
    const report = await auditPage('http://x/races', { cdp, quietMs: 0 })
    expect(report.apiRequests).toEqual(['GET /api/events', 'GET /api/events'])
    expect(report.duplicates).toEqual({ 'GET /api/events': 2 })
    expect(report.settled).toBe(true)
  })

  test('a page that never settles names the requests it was waiting on', async () => {
    const { cdp } = scriptedPage(url => [
      { method: 'Page.frameNavigated', params: { frame: { id: 'main', url } } },
      ...api('1', 'http://x/api/me'),
      // Started, never answered.
      { method: 'Network.requestWillBeSent', params: { requestId: '2', request: { method: 'GET', url: 'http://x/api/mail?range=year' } } },
    ])
    const report = await auditPage('http://x/inbox', { cdp, quietMs: 0, timeoutMs: 300 })
    expect(report.settled).toBe(false)
    expect(report.stalled).toEqual(['GET http://x/api/mail?range=year'])
    expect(pageAuditClean(report)).toBe(false)
    expect(formatPageAudit(report)).toBe('/inbox: 2 api | never settled, waiting on GET /api/mail?range=year')

    const quiet = scriptedPage(url => [{ method: 'Page.frameNavigated', params: { frame: { id: 'main', url } } }, ...api('3', 'http://x/api/me')])
    const settled = await auditPage('http://x/today', { cdp: quiet.cdp, quietMs: 0, timeoutMs: 300 })
    expect(settled.settled).toBe(true)
    expect(settled.stalled).toEqual([])
  })
})

describe('helpers', () => {
  test('waitFor returns the first truthy value, or times out with a label', async () => {
    let n = 0
    expect(await waitFor(() => ++n >= 3 && n, 1000, { intervalMs: 5 })).toBe(3)
    await expect(waitFor(() => false, 30, { label: 'nothing' })).rejects.toThrow(/waiting for nothing/)
  })

  test('duplicateRequests and the report line', () => {
    expect(duplicateRequests(['GET /api/a', 'GET /api/b', 'GET /api/a', 'GET /api/a'])).toEqual({ 'GET /api/a': 3 })
    const report = { url: 'http://x/home?tab=1', apiRequests: ['GET /api/a', 'GET /api/a'], duplicates: { 'GET /api/a': 2 }, failed: ['404 /api/b'], errors: ['boom'], settled: true, durationMs: 5 }
    expect(formatPageAudit(report)).toBe('/home?tab=1: 2 api | dup 2x GET /api/a | failed 404 /api/b | errors boom')
    expect(pageAuditClean(report)).toBe(false)
    expect(pageAuditClean({ ...report, duplicates: {}, failed: [], errors: [] })).toBe(true)
  })
})

// A real Chrome, where one is installed. On macOS the first run clones and
// re-signs it into the temp directory (a few seconds); later runs reuse it.
// CI runs it only when asked (STACKS_BROWSER_TESTS=1): a runner's Chrome, if it
// has one, is not something this package controls.
const realChrome = Boolean(findChrome()) && (process.env.CI ? process.env.STACKS_BROWSER_TESTS === '1' : process.env.STACKS_BROWSER_TESTS !== '0')
describe.skipIf(!realChrome)('a real Chrome', () => {
  let server: ReturnType<typeof Bun.serve>
  const hits: Record<string, number> = {}
  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      fetch(request) {
        const { pathname } = new URL(request.url)
        hits[pathname] = (hits[pathname] ?? 0) + 1
        if (pathname === '/api/me') return Response.json({ id: 1 })
        if (pathname === '/api/held') return Response.json({ ok: true })
        if (pathname === '/_stx/hmr') return new Response('data: reload\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
        // Asks for /api/me, then moves itself on to /home the way a client router does, and asks again.
        if (pathname === '/today') return new Response(`<title>Today</title><script>
          fetch('/api/me').then(() => { history.replaceState(null, '', '/home'); return fetch('/api/me') })
        </script>`, { headers: { 'Content-Type': 'text/html' } })
        if (pathname === '/hold') return new Response(`<title>Hold</title><script>
          new EventSource('/_stx/hmr')
          fetch('/api/held').then(response => response.json()).then(value => { window.__held = value.ok })
        </script>`, { headers: { 'Content-Type': 'text/html' } })
        if (pathname === '/api/missing') return new Response('nope', { status: 404 })
        if (pathname === '/clean') return new Response('<title>Clean</title><script>fetch("/api/me")</script>', { headers: { 'Content-Type': 'text/html' } })
        if (pathname === '/dialog') return new Response('<script>confirm("Leave?")</script>', { headers: { 'Content-Type': 'text/html' } })
        if (pathname === '/click') return new Response(`<div style="height:2400px"></div>
          <button disabled onclick="document.body.dataset.clicked='yes'"><span>Record feedback</span></button>
          <div id="cover" style="position:fixed;inset:0;background:white"></div>
          <script>setTimeout(() => { document.querySelector('button').disabled=false; document.querySelector('#cover').remove() }, 250)</script>`, { headers: { 'Content-Type': 'text/html' } })
        if (pathname === '/click-moving') return new Response(`<button style="margin:100px;transition:transform 400ms linear"
          onclick="document.body.dataset.clicked = document.body.dataset.moving === 'yes' ? 'moving' : 'settled'">Save</button>
          <script>
            const button = document.querySelector('button');
            button.addEventListener('transitionend', () => { document.body.dataset.moving = 'no' });
            requestAnimationFrame(() => requestAnimationFrame(() => {
              document.body.dataset.moving = 'yes';
              button.style.transform = 'translateY(120px)';
            }));
          </script>`, { headers: { 'Content-Type': 'text/html' } })
        if (pathname === '/click-shift-before-input') return new Response(`<input id="other" style="position:absolute;left:100px;top:100px;width:160px;height:40px;box-sizing:border-box">
          <button id="save" style="position:absolute;left:100px;top:100px;width:160px;height:40px">Save</button>
          <script>
            document.body.dataset.saved = '0';
            document.body.dataset.wrongDown = '0';
            document.body.dataset.wrongFocus = 'no';
            document.body.dataset.trusted = 'no';
            document.querySelector('#other').addEventListener('pointerdown', () => { document.body.dataset.wrongDown = String(Number(document.body.dataset.wrongDown) + 1) });
            document.querySelector('#other').addEventListener('focus', () => { document.body.dataset.wrongFocus = 'yes' });
            document.querySelector('#save').addEventListener('click', event => {
              document.body.dataset.saved = String(Number(document.body.dataset.saved) + 1);
              document.body.dataset.trusted = event.isTrusted ? 'yes' : 'no';
            });
            document.body.dataset.ready = 'yes';
          </script>`, { headers: { 'Content-Type': 'text/html' } })
        return new Response(`<title>Busy</title><script>
          fetch('/api/me'); fetch('/api/me'); fetch('/api/missing');
          console.error('something broke')
        </script>`, { headers: { 'Content-Type': 'text/html' } })
      },
    })
  })
  afterAll(() => server?.stop(true))

  test('the DevTools socket is not compressed', async () => {
    // Loopback gains nothing from compression, so it is not offered. Inbound
    // frames are also deferred onto a macrotask to avoid oven-sh/bun#48524 (#3344).
    const { cdp, close } = await launch()
    try {
      expect((cdp as unknown as { socket: WebSocket }).socket.extensions).toBe('')
      expect(await cdp.evaluate('1 + 1')).toBe(2)
    }
    finally { await close() }
  }, 90_000)

  test('click waits for scrolling, an enabled control and an unobscured hit target', async () => {
    const { cdp, close } = await launch()
    try {
      await cdp.send('Page.navigate', { url: `http://127.0.0.1:${server.port}/click` })
      await click(cdp, { selector: 'button', text: 'Record feedback' })
      expect(await cdp.evaluate('document.body.dataset.clicked')).toBe('yes')
      await expect(click(cdp, '#missing', { timeoutMs: 100 })).rejects.toThrow(/unobscured #missing/)
      await cdp.evaluate(`document.body.insertAdjacentHTML('beforeend', '<button>Record feedback</button>')`)
      await expect(click(cdp, { selector: 'button', text: 'Record feedback' })).rejects.toThrow(/Ambiguous click target/)
    }
    finally { await close() }
  }, 90_000)

  test('click waits for a moving control to settle before dispatching input', async () => {
    const { cdp, close } = await launch()
    try {
      await cdp.send('Page.navigate', { url: `http://127.0.0.1:${server.port}/click-moving` })
      await waitFor(() => cdp.evaluate('document.body?.dataset.moving === "yes"'))
      await click(cdp, 'button')
      expect(await cdp.evaluate('document.body.dataset.clicked')).toBe('settled')
    }
    finally { await close() }
  }, 90_000)

  test('click keeps its intended target when layout changes after measurement', async () => {
    const { cdp, close } = await launch()
    const send = cdp.send.bind(cdp)
    let shifted = false
    // A real layout change in the protocol gap, followed by real trusted input.
    // This does not depend on racing an arbitrary sleep against the browser.
    cdp.send = async <T = any>(method: string, params: any = {}): Promise<T> => {
      if (!shifted && method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') {
        shifted = true
        await send('Runtime.evaluate', { expression: `document.querySelector('#save').style.top = '260px'`, returnByValue: true })
      }
      return send<T>(method, params)
    }
    try {
      await cdp.send('Page.navigate', { url: `http://127.0.0.1:${server.port}/click-shift-before-input` })
      await waitFor(() => cdp.evaluate('document.body?.dataset.ready === "yes"'))
      await click(cdp, '#save')
      expect(await cdp.evaluate(`({ saved: Number(document.body.dataset.saved), wrongDown: Number(document.body.dataset.wrongDown), wrongFocus: document.body.dataset.wrongFocus, trusted: document.body.dataset.trusted })`))
        .toEqual({ saved: 1, wrongDown: 0, wrongFocus: 'no', trusted: 'yes' })
      expect(cdp.errors).toEqual([])
    }
    finally { await close() }
  }, 90_000)

  test('click resolves a replacement before delivering any application input', async () => {
    const { cdp, close } = await launch()
    const send = cdp.send.bind(cdp)
    let replaced = false
    cdp.send = async <T = any>(method: string, params: any = {}): Promise<T> => {
      if (!replaced && method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') {
        replaced = true
        await cdp.evaluate(`(() => {
          const old = document.querySelector('#save');
          const next = old.cloneNode(true);
          next.onclick = event => {
            document.body.dataset.saved = String(Number(document.body.dataset.saved) + 1);
            document.body.dataset.trusted = event.isTrusted ? 'yes' : 'no';
          };
          old.replaceWith(next);
        })()`)
      }
      return send<T>(method, params)
    }
    try {
      await cdp.send('Page.navigate', { url: `http://127.0.0.1:${server.port}/click-shift-before-input` })
      await waitFor(() => cdp.evaluate('document.body?.dataset.ready === "yes"'))
      await click(cdp, '#save')
      expect(await cdp.evaluate(`({ saved: document.body.dataset.saved, trusted: document.body.dataset.trusted, wrongDown: document.body.dataset.wrongDown })`))
        .toEqual({ saved: '1', trusted: 'yes', wrongDown: '0' })
      expect(cdp.errors).toEqual([])
    }
    finally { await close() }
  }, 90_000)

  test('click never replays a gesture once application input has been accepted', async () => {
    const { cdp, close } = await launch()
    const send = cdp.send.bind(cdp)
    let presses = 0
    cdp.send = async <T = any>(method: string, params: any = {}): Promise<T> => {
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') presses++
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased')
        await cdp.evaluate(`document.querySelector('#save').style.top = '260px'`)
      return send<T>(method, params)
    }
    try {
      await cdp.send('Page.navigate', { url: `http://127.0.0.1:${server.port}/click-shift-before-input` })
      await waitFor(() => cdp.evaluate('document.body?.dataset.ready === "yes"'))
      await cdp.evaluate(`document.querySelector('#other').onmouseup = () => { document.body.dataset.wrongUp = 'yes' }`)
      // Await the protocol action itself before entering a synchronous matcher
      // or disposing its context. Extra promise observers must not be needed
      // to keep a partially delivered gesture alive through its cleanup.
      let rejection: unknown
      try { await click(cdp, '#save') }
      catch (error) { rejection = error }
      expect(rejection).toBeInstanceOf(Error)
      expect((rejection as Error).message).toMatch(/changed after input delivery began/)
      expect(presses).toBe(1)
      expect(await cdp.evaluate(`({ saved: document.body.dataset.saved, wrongUp: document.body.dataset.wrongUp ?? 'no' })`))
        .toEqual({ saved: '0', wrongUp: 'no' })
      // The failed action leaves neither a pressed mouse nor an interceptor.
      cdp.send = send
      await click(cdp, '#save')
      expect(await cdp.evaluate('document.body.dataset.saved')).toBe('1')
      expect(cdp.errors).toEqual([])
    }
    finally { await close() }
  }, 90_000)

  test('click suppresses release after a transport failure without repeating the action', async () => {
    const { cdp, close } = await launch()
    const send = cdp.send.bind(cdp)
    let presses = 0
    cdp.send = async <T = any>(method: string, params: any = {}): Promise<T> => {
      const result = await send<T>(method, params)
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') {
        presses++
        throw new Error('lost press acknowledgement')
      }
      return result
    }
    try {
      await cdp.send('Page.navigate', { url: `http://127.0.0.1:${server.port}/click-shift-before-input` })
      await waitFor(() => cdp.evaluate('document.body?.dataset.ready === "yes"'))
      await expect(click(cdp, '#save')).rejects.toThrow('lost press acknowledgement')
      expect(presses).toBe(1)
      expect(await cdp.evaluate('document.body.dataset.saved')).toBe('0')
      cdp.send = send
      await click(cdp, '#save')
      expect(await cdp.evaluate('document.body.dataset.saved')).toBe('1')
      expect(cdp.errors).toEqual([])
    }
    finally { await close() }
  }, 90_000)

  test('click bounds repeated suppressed gestures by the original action deadline', async () => {
    const { cdp, close } = await launch()
    const send = cdp.send.bind(cdp)
    cdp.send = async <T = any>(method: string, params: any = {}): Promise<T> => {
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed')
        await cdp.evaluate(`(() => { const node = document.querySelector('#save'); node.style.top = node.style.top === '260px' ? '100px' : '260px' })()`)
      return send<T>(method, params)
    }
    try {
      await cdp.send('Page.navigate', { url: `http://127.0.0.1:${server.port}/click-shift-before-input` })
      await waitFor(() => cdp.evaluate('document.body?.dataset.ready === "yes"'))
      const started = Date.now()
      await expect(click(cdp, '#save', { timeoutMs: 500 })).rejects.toThrow(/Timed out after 500ms/)
      expect(Date.now() - started).toBeLessThan(2_000)
      expect(await cdp.evaluate(`({ saved: document.body.dataset.saved, wrongDown: document.body.dataset.wrongDown, wrongFocus: document.body.dataset.wrongFocus })`))
        .toEqual({ saved: '0', wrongDown: '0', wrongFocus: 'no' })
      expect(cdp.errors).toEqual([])
    }
    finally { await close() }
  }, 90_000)

  test('click preserves descendant targeting, label defaults and navigation', async () => {
    const { cdp, close } = await launch()
    try {
      await navigate(cdp, `http://127.0.0.1:${server.port}/clean`, { quietMs: 0 })
      await cdp.evaluate(`document.body.innerHTML = '<label for="choice"><span id="caption">Choice</span></label><input id="choice" type="checkbox"><a href="/clean">Continue</a>'`)
      await click(cdp, '#caption')
      expect(await cdp.evaluate('document.querySelector("#choice").checked')).toBe(true)
      await click(cdp, 'label')
      expect(await cdp.evaluate('document.querySelector("#choice").checked')).toBe(false)
      await click(cdp, 'a')
      await waitFor(() => cdp.evaluate('document.title === "Clean" && !document.querySelector("a")'))
      expect(cdp.errors).toEqual([])
    }
    finally { await close() }
  }, 90_000)

  test('audits a page: duplicates, failures and console errors', async () => {
    const report = await auditPage(`http://127.0.0.1:${server.port}/busy`, { quietMs: 300 })
    expect(report.settled).toBe(true)
    expect(report.duplicates).toEqual({ 'GET /api/me': 2 })
    expect(report.failed).toEqual(['404 /api/missing'])
    expect(report.errors.some(error => error.includes('something broke'))).toBe(true)
  }, 90_000)

  test('a page that moves itself on is two loads, and the report says where it landed', async () => {
    const report = await auditPage(`http://127.0.0.1:${server.port}/today`, { quietMs: 300 })
    expect(report.settled).toBe(true)
    expect(report.apiRequests).toEqual(['GET /api/me', 'GET /api/me'])
    expect(report.duplicates).toEqual({})
    expect(report.loads!.map(load => new URL(load.url).pathname)).toEqual(['/today', '/home'])
    expect(report.finalUrl).toBe(`http://127.0.0.1:${server.port}/home`)
    expect(formatPageAudit(report)).toStartWith('/today -> /home: 2 api')
  }, 90_000)

  test('quiet live reload leaves a journey\'s own held request to the journey', async () => {
    const { cdp, close } = await launch()
    try {
      let held: any = null
      const off = cdp.on('Fetch.requestPaused', (params) => { held = params })
      await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/held*' }] })
      hits['/_stx/hmr'] = 0
      hits['/api/held'] = 0
      await cdp.send('Page.navigate', { url: `http://127.0.0.1:${server.port}/hold` })
      await waitFor(() => held, 15_000, { label: 'the held request' })
      expect(held.request.url).toContain('/api/held')
      await Bun.sleep(300)
      // Still held: not answered with an event stream, and the server has not seen it.
      expect(await cdp.evaluate('window.__held === undefined')).toBe(true)
      expect(hits['/api/held']).toBe(0)
      await cdp.send('Fetch.continueRequest', { requestId: held.requestId })
      expect(await waitFor(() => cdp.evaluate('window.__held'), 10_000)).toBe(true)
      // The live-reload stream was answered by the kit, never by the server,
      // and stays quiet after the journey turns its own interception off.
      off()
      await cdp.send('Fetch.disable')
      await navigate(cdp, `http://127.0.0.1:${server.port}/hold`, { quietMs: 300 })
      expect(await cdp.evaluate('window.__held')).toBe(true)
      expect(hits['/_stx/hmr']).toBe(0)
    }
    finally {
      await close()
    }
  }, 90_000)

  test('a clean page is clean, and a dialog is answered and reported', async () => {
    const { cdp, close } = await launch()
    try {
      const clean = await auditPage(`http://127.0.0.1:${server.port}/clean`, { cdp, quietMs: 300 })
      expect(pageAuditClean(clean)).toBe(true)
      expect(await cdp.evaluate('document.title')).toBe('Clean')
      expect(await cdp.evaluate('navigator.userAgent')).not.toContain('HeadlessChrome')
      await navigate(cdp, `http://127.0.0.1:${server.port}/dialog`, { quietMs: 300 })
      expect(cdp.errors.some(error => error.startsWith('Dialog (confirm)'))).toBe(true)
    }
    finally {
      await close()
    }
  }, 90_000)
})

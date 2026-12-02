import { afterEach, expect, test } from 'bun:test'
import { once } from 'node:events'
import { createConnection } from 'node:net'
import { createServeRelay } from '../src/serve-relay'

/**
 * `buddy serve` opens its public port before the first worker can answer, so
 * that a port already in use fails at once. A connection that arrived in that
 * window used to be destroyed, and its request reset (stacksjs/stacks#3542).
 * It now waits, paused, for the first worker.
 */

const cleanup: Array<() => unknown> = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse())
    await step()
})

/** A relay on a free port, and an app behind it that answers `ok`. */
async function relayWithApp() {
  const app = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('ok') })
  cleanup.push(() => app.stop(true))
  const relay = createServeRelay('127.0.0.1', 0)
  cleanup.push(() => relay.stop())
  const port = await relay.listening
  // The worker's half of the handshake: it knows the peer and accepts it.
  const target = relay.createTarget(app.port!, (message) => {
    const id = (message as { id?: number }).id
    if ((message as { type?: string }).type === 'stacks:serve-peer')
      queueMicrotask(() => target.onMessage({ type: 'stacks:serve-peer-ready', id }))
    return true
  })
  cleanup.push(() => target.close())
  return { relay, port, target }
}

/** One raw HTTP request; resolves with everything the server sent, or the error that ended it. */
function request(port: number) {
  const socket = createConnection({ host: '127.0.0.1', port })
  socket.setEncoding('utf8')
  const answer = new Promise<string>((resolve) => {
    let body = ''
    socket.on('data', chunk => { body += chunk })
    socket.once('error', error => resolve(`error: ${(error as NodeJS.ErrnoException).code ?? error.message}`))
    socket.once('close', () => resolve(body))
  })
  const connected = once(socket, 'connect').then(() => {
    socket.write('GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n')
  })
  return { socket, answer, connected }
}

test('a request that arrives before the first worker is ready is answered once it is', async () => {
  const { relay, port, target } = await relayWithApp()
  const early = request(port)
  await early.connected
  // The worker takes a while to start. The connection is held meanwhile.
  await Bun.sleep(300)
  relay.promote(target)
  const answer = await early.answer
  expect(answer).toStartWith('HTTP/1.1 200')
  expect(answer).toEndWith('ok')
})

test('several early requests are each answered, in turn', async () => {
  const { relay, port, target } = await relayWithApp()
  const early = [request(port), request(port), request(port)]
  await Promise.all(early.map(each => each.connected))
  await Bun.sleep(100)
  relay.promote(target)
  for (const answer of await Promise.all(early.map(each => each.answer)))
    expect(answer).toStartWith('HTTP/1.1 200')
})

test('a client that gives up while it waits is forgotten, and the next one is served', async () => {
  const { relay, port, target } = await relayWithApp()
  const leaving = request(port)
  await leaving.connected
  leaving.socket.destroy()
  await Bun.sleep(50)
  const staying = request(port)
  await staying.connected
  await Bun.sleep(100)
  relay.promote(target)
  expect(await staying.answer).toStartWith('HTTP/1.1 200')
})

test('stopping before any worker is ready closes the waiting connections', async () => {
  const { relay, port } = await relayWithApp()
  const early = request(port)
  await early.connected
  relay.stop()
  // Closed, not left hanging until the client's own timeout.
  const answer = await Promise.race([early.answer, Bun.sleep(2000).then(() => 'still waiting')])
  expect(answer).not.toBe('still waiting')
  expect(answer).not.toContain('HTTP/1.1')
})

import type { Socket } from 'bun'
import type { TerminalEvent } from '../src/terminal-bridge'
import { Buffer } from 'node:buffer'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'bun:test'
import { createDenTerminalBridge } from '../src/terminal-bridge'

// A stand-in for `dend`: these cover how bytes cross the socket, which a
// healthy local daemon with small messages never shows.
const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

function listen(onLine: (socket: Socket<undefined>, message: any) => void, onOpen?: (socket: Socket<undefined>) => void) {
  const directory = mkdtempSync(join(tmpdir(), 'stacks-bridge-'))
  const socketPath = join(directory, 'd.sock')
  let buffer = Buffer.alloc(0)
  const server = Bun.listen({
    unix: socketPath,
    socket: {
      open: socket => onOpen?.(socket),
      data: (socket, chunk) => {
        buffer = Buffer.concat([buffer, chunk])
        for (let nl = buffer.indexOf(10); nl !== -1; nl = buffer.indexOf(10)) {
          const line = buffer.subarray(0, nl).toString()
          buffer = buffer.subarray(nl + 1)
          onLine(socket, JSON.parse(line))
        }
      },
    },
  })
  cleanups.push(() => {
    server.stop(true)
    rmSync(directory, { recursive: true, force: true })
  })
  return createDenTerminalBridge({ socketPath, timeoutMs: 10_000 })
}

async function writeInHalves(socket: Socket<undefined>, message: unknown, splitInside: string): Promise<void> {
  const bytes = Buffer.from(`${JSON.stringify(message)}\n`)
  const at = bytes.indexOf(Buffer.from(splitInside)) + 1
  socket.write(bytes.subarray(0, at))
  await Bun.sleep(30)
  socket.write(bytes.subarray(at))
}

test('a reply that arrives split inside a character keeps the character', async () => {
  const bridge = listen((socket, message) => {
    void writeInHalves(socket, { type: 'sessions', req_id: message.req_id, sessions: [{ id: '1', name: 'café 日本' }] }, '日')
  })
  expect((await bridge.listSessions())[0]!.name).toBe('café 日本')
  bridge.close()
})

test('events and live output keep a character split between two chunks', async () => {
  const emoji = Buffer.from('ok 🚀')
  const bridge = listen((socket, message) => {
    if (message.op === 'subscribe_events') {
      void writeInHalves(socket, { type: 'notification', id: '1', title: 'é', body: '日' }, '日')
      return
    }
    for (const part of [emoji.subarray(0, 5), emoji.subarray(5)])
      socket.write(`${JSON.stringify({ type: 'output', id: '1', seq: 1, data: part.toString('base64') })}\n`)
  })

  const events: TerminalEvent[] = []
  const subscription = await bridge.subscribeEvents({ onEvent: event => events.push(event) })
  const output: string[] = []
  const attachment = await bridge.attach('1', { onEvent: event => event.type === 'output' && output.push(event.data) })
  for (let i = 0; i < 100 && (events.length < 1 || output.length < 2); i++) await Bun.sleep(10)

  expect(events[0]).toMatchObject({ title: 'é', body: '日' })
  expect(output.join('')).toBe('ok 🚀')
  subscription.close()
  attachment.detach()
})

test('input larger than the socket buffer arrives whole and in order', async () => {
  const received: any[] = []
  let ended: () => void
  const detached = new Promise<void>((resolve) => { ended = resolve })
  const bridge = listen((_socket, message) => {
    received.push(message)
    if (message.op === 'detach') ended()
  }, (socket) => {
    // A daemon that is busy: nothing is read until the writer has filled up.
    socket.pause()
    setTimeout(() => socket.resume(), 100)
  })
  const paste = 'line of text\n'.repeat(400_000)
  const attachment = await bridge.attach('1', { onEvent: () => {} })
  attachment.sendInput(paste, { paste: true })
  attachment.sendKey('enter')
  attachment.detach()
  await detached

  expect(received.map(message => message.op)).toEqual(['attach', 'input', 'key', 'detach'])
  expect(Buffer.from(received[1].data, 'base64').toString() === paste).toBe(true)
}, 20_000)

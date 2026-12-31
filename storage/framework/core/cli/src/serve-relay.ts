import type { Socket } from 'node:net'
import type { OwnedProcess } from './owned-process'
import { createConnection, createServer } from 'node:net'

const MAX_WAITING_SOCKETS = 256
const WAITING_SOCKET_TIMEOUT_MS = 15_000

export interface ServeRelayTarget {
  connect: (client: Socket, id: number) => void
  onMessage: (message: unknown) => void
  close: () => void
  drain: (timeoutMs: number) => Promise<void>
}

export interface ServeRelay {
  listening: Promise<number>
  createTarget: (port: number, send: (message: unknown) => boolean) => ServeRelayTarget
  promote: (target: ServeRelayTarget) => void
  stop: () => void
}

export interface ServeRelayOptions {
  /**
   * Enable SO_REUSEPORT on Linux so a new release's relay can bind the public
   * port alongside the retiring release during blue/green deploys without
   * EADDRINUSE handoff gaps.
   */
  reusePort?: boolean
}

export function createServeRelay(host: string, port: number, onActivity?: () => void, options?: ServeRelayOptions): ServeRelay {
  let current: ServeRelayTarget | undefined
  let sequence = 0
  // The port opens before the first worker can answer, so a port that is
  // already taken fails at once. A connection that arrives in between waits
  // here, paused, until a worker is promoted. Destroying it reset a request
  // that would have been answered a moment later (stacksjs/stacks#3542).
  const waiting = new Map<Socket, { timer: ReturnType<typeof setTimeout>, forget: () => void }>()
  const server = createServer({ pauseOnConnect: true, allowHalfOpen: false }, (client) => {
    if (current) {
      current.connect(client, ++sequence)
      return
    }

    if (waiting.size >= MAX_WAITING_SOCKETS) {
      client.destroy()
      return
    }

    const forget = () => {
      const entry = waiting.get(client)
      if (entry)
        clearTimeout(entry.timer)
      waiting.delete(client)
    }

    const timer = setTimeout(() => {
      forget()
      client.destroy()
    }, WAITING_SOCKET_TIMEOUT_MS)

    timer.unref?.()
    waiting.set(client, { timer, forget })
    client.once('close', forget).once('error', forget)
  })
  const listening = new Promise<number>((resolve, reject) => {
    server.once('error', reject)
    const listenOptions = options?.reusePort && process.platform === 'linux'
      ? { host, port, reusePort: true }
      : { host, port, exclusive: true }
    server.listen(listenOptions as Parameters<typeof server.listen>[0], () => {
      server.off('error', reject)
      const address = server.address()
      if (address && typeof address !== 'string')
        resolve(address.port)
      else
        reject(new Error('Could not determine the relay port.'))
    })
  })

  function createTarget(port: number, send: (message: unknown) => boolean): ServeRelayTarget {
    const connections = new Map<number, { close: () => void, accept: () => void }>()
    let drained: (() => void) | undefined
    return {
      connect(client: Socket, id: number): void {
        const { remoteAddress: address, remotePort: portOfPeer } = client

        if (!address || !portOfPeer) {
          client.destroy()
          return
        }

        const upstream = createConnection({ host: '127.0.0.1', port, allowHalfOpen: false })
        upstream.pause()
        let source: number | undefined
        const close = () => {
          if (!connections.delete(id))
            return

          clearTimeout(timeout)
          if (source)
            send({ type: 'stacks:serve-peer-close', id, source })
          client.destroy()
          upstream.destroy()
          if (!connections.size)
            drained?.()
        }
        const timeout = setTimeout(close, 5000)
        let accepted = false
        connections.set(id, {
          close,
          accept() {
            if (accepted || !connections.has(id))
              return

            accepted = true
            clearTimeout(timeout)
            // These pipes preserve the original HTTP bytes and upgrades, with
            // Node stream backpressure in both directions.
            if (onActivity)
              client.on('data', onActivity)
            client.pipe(upstream)
            upstream.pipe(client)
          },
        })
        client.on('error', close).on('close', close)
        upstream.on('error', close).on('close', close)
        upstream.once('connect', () => {
          source = upstream.localPort
          if (!source || !send({ type: 'stacks:serve-peer', id, source, address, port: portOfPeer }))
            close()
        })
      },
      onMessage(message: unknown): void {
        if (message && typeof message === 'object' && 'type' in message && message.type === 'stacks:serve-peer-ready'
          && 'id' in message && typeof message.id === 'number')
          connections.get(message.id)?.accept()
      },
      close(): void {
        for (const connection of connections.values())
          connection.close()
      },
      async drain(timeoutMs: number): Promise<void> {
        if (!connections.size)
          return

        const { promise, resolve } = Promise.withResolvers<void>()
        drained = resolve
        const timer = setTimeout(resolve, timeoutMs)

        try {
          await promise
        }
        finally {
          clearTimeout(timer)
          drained = undefined
        }
      },
    }
  }

  return {
    listening,
    createTarget,
    promote(target: ServeRelayTarget): void {
      current = target

      for (const [client, entry] of waiting) {
        clearTimeout(entry.timer)
        client.off('close', entry.forget).off('error', entry.forget)
        waiting.delete(client)
        if (!client.destroyed)
          target.connect(client, ++sequence)
      }
    },
    stop(): void {
      current = undefined

      for (const [client, entry] of waiting) {
        clearTimeout(entry.timer)
        client.off('close', entry.forget).off('error', entry.forget)
        client.destroy()
      }

      waiting.clear()
      server.close()
    },
  }
}

export async function reserveRelayWorkerPort(): Promise<number> {
  const reservation = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() })
  const port = reservation.port!
  await reservation.stop(true)
  return port
}

export async function retireRelayWorker(
  child: OwnedProcess,
  target: ReturnType<ReturnType<typeof createServeRelay>['createTarget']>,
  grace: number,
): Promise<void> {
  const deadline = Date.now() + grace
  await target.drain(grace)
  child.send({ type: 'stacks:serve-drain' })
  let timer: ReturnType<typeof setTimeout> | undefined

  try {
    await Promise.race([
      child.exited,
      new Promise<void>(resolve => { timer = setTimeout(resolve, Math.max(deadline - Date.now(), 250)) }),
    ])
  }
  finally {
    clearTimeout(timer)
    target.close()
    await child.stop()
  }
}

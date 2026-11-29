/**
 * The socket peer of the request in flight, for a server that cannot be
 * asked.
 *
 * `server.requestIP(request)` answers for the Request object Bun created and
 * for no other. stx replaces that object when it resolves a locale (it adds
 * an `x-stx-locale` header by building a new Request), so on an app with
 * i18n every hook is handed a copy and `requestIP` answers null for it. The
 * debugbar decides who may talk to it from the peer, and null means nobody.
 *
 * So the peer is read where the original request still exists, in the
 * `fetch` handler itself, and carried to the hooks in an AsyncLocalStorage
 * slot. Reaching that handler means wrapping `Bun.serve` for the one call
 * that starts the page server, which is why this must run before the module
 * that makes that call is loaded: an `import { serve } from 'bun'` binds the
 * function as it is at that moment.
 *
 * Development only, and only where the debugbar is enabled.
 */
import { AsyncLocalStorage } from 'node:async_hooks'

export interface SocketPeer {
  address: string
  port: number
  family?: string
}

export interface PeerServer {
  // eslint-disable-next-line pickier/no-unused-vars
  requestIP: (request: Request) => SocketPeer | null
}

const STORAGE_KEY = Symbol.for('stacks.debugbar.socketPeer')
const storage = ((globalThis as Record<symbol, unknown>)[STORAGE_KEY]
  ??= new AsyncLocalStorage<SocketPeer | null>()) as AsyncLocalStorage<SocketPeer | null>

let capturing = false
let release: (() => void) | undefined

/** The socket peer of the request the caller is handling, when it was captured. */
export function capturedSocketPeer(): SocketPeer | null {
  return storage.getStore() ?? null
}

/**
 * Start capturing the socket peer of each request to the next server this
 * process starts. Idempotent, and it puts `Bun.serve` back as soon as that
 * server is listening.
 */
export function captureSocketPeers(): void {
  if (capturing || typeof Bun === 'undefined' || typeof Bun.serve !== 'function')
    return
  capturing = true
  const original = Bun.serve
  const restore = (): void => {
    if (Bun.serve === wrapped)
      (Bun as { serve: typeof Bun.serve }).serve = original
    capturing = false
    release = undefined
  }
  release = restore

  const wrapped = function serveCapturingPeers(options: Record<string, unknown>, ...rest: unknown[]): unknown {
    const fetch = options?.fetch
    if (typeof fetch !== 'function')
      return Reflect.apply(original, Bun, [options, ...rest])
    const server = Reflect.apply(original, Bun, [{
      ...options,
      fetch(this: unknown, request: Request, running: PeerServer, ...more: unknown[]) {
        let peer: SocketPeer | null = null
        try {
          peer = running?.requestIP?.(request) ?? null
        }
        catch { /* a peer that cannot be read is an unknown peer */ }
        return storage.run(peer, () => Reflect.apply(fetch, this, [request, running, ...more]))
      },
    }, ...rest])
    // A port that was taken throws above and leaves the wrapper in place for
    // the retry. The first server that starts is the one this was for.
    restore()
    return server
  } as unknown as typeof Bun.serve

  try {
    (Bun as { serve: typeof Bun.serve }).serve = wrapped
  }
  catch {
    capturing = false
  }
}

/** Put `Bun.serve` back without waiting for a server to start. */
export function releaseSocketPeerCapture(): void {
  release?.()
}

const peerAware = new WeakMap<object, PeerServer>()

/**
 * `server`, answering `requestIP` from the captured peer when it cannot
 * answer for the request it is given.
 */
export function peerAwareServer(server: unknown): PeerServer {
  const real = server as PeerServer | undefined
  const known = real && typeof real === 'object' ? peerAware.get(real) : undefined
  if (known)
    return known
  const wrapper: PeerServer = {
    requestIP(request) {
      let peer: SocketPeer | null = null
      try {
        peer = real?.requestIP?.(request) ?? null
      }
      catch { /* fall through to the captured peer */ }
      return peer ?? capturedSocketPeer()
    },
  }
  if (real && typeof real === 'object')
    peerAware.set(real, wrapper)
  return wrapper
}

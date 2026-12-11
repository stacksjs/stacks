/**
 * Zero-dependency store for the active HTTP server so `peerSocket(req)` can
 * report both the peer address and port without pulling the full
 * `@stacksjs/bun-router` barrel into `@stacksjs/router/runtime`.
 */

export interface SocketSource {
  requestIP: (req: Request) => { address: string, port?: number } | null
}

let source: SocketSource | undefined

/** Record the active server whose `requestIP()` reports request peer sockets. */
export function recordPeerSocketSource(server: SocketSource | undefined): void {
  if (server)
    source = server
}

/**
 * The address and port on the other end of the request's socket, or `null`
 * when there is no socket: a request built in-process (a test, a proxy calling
 * `handleRequest`) or one that arrived over a Unix socket.
 */
export function peerSocket(req: Request): { address: string, port: number } | null {
  try {
    const peer = source?.requestIP(req)
    return peer && peer.port ? { address: peer.address, port: peer.port } : null
  }
  catch {
    // A request this server did not accept: Bun refuses to name its peer.
    return null
  }
}

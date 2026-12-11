/**
 * The socket a request arrived on, port included.
 *
 * bun-router's `peerAddress` keeps only the address. The web application
 * firewall needs the port as well (zig-waf's REMOTE_PORT, which it refuses to
 * take as 0), and Bun's `server.requestIP()` has it. So this records the
 * server the same way bun-router does and asks it for the whole socket
 * address.
 */

import type { SocketSource } from './peer-socket-store'
import { registerPeerSource as registerRouterPeerSource } from '@stacksjs/bun-router'
import { peerSocket, recordPeerSocketSource } from './peer-socket-store'

export { peerSocket, recordPeerSocketSource }
export type { SocketSource }

/**
 * Record the server whose `requestIP()` names request peers, here and in
 * bun-router, so `peerAddress`/`clientAddress` and `peerSocket` agree.
 */
export function registerPeerSource(server: SocketSource | undefined): void {
  recordPeerSocketSource(server)
  registerRouterPeerSource(server)
}

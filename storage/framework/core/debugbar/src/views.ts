/**
 * The views process's half: collect each page render, put the bar on the
 * document, and serve `/__debugbar/`.
 *
 * Shaped as the two hooks `bun-plugin-stx/serve` offers, so both the dev
 * views server and `buddy serve` wire it the same way.
 */
import type { Collection } from './context'
import type { BootOptions, DebugbarRuntime } from './runtime'
import { clientBundle, clientVersion } from './assets'
import { enterCollection } from './context'
import { handleDebugbarRequest, isDebugbarPath } from './endpoints'
import { isLocalRequest } from './guard'
import { DEBUGBAR_ID_HEADER, injectDebugbarResponse, withRecordId } from './inject'
import { captureSocketPeers, peerAwareServer } from './peer'
import { beginCollection, bootDebugbar, debugbarToken, finishCollection, shouldCollect } from './runtime'


export interface ViewsDebugbarOptions extends BootOptions {
  /**
   * The address of the client that made a request, however this server
   * resolves it (behind a relay the socket peer is the relay). Defaults to
   * the socket peer. Return null when it cannot be told: the request is then
   * treated as remote.
   */
  // eslint-disable-next-line pickier/no-unused-vars
  clientAddress?: (request: Request, server: unknown) => string | null | undefined
}

export interface ViewsDebugbar {
  readonly runtime: DebugbarRuntime
  /**
   * Call first in the server's `onRequest`, before its first `await`.
   * Returns a response for a request under `/__debugbar/`, which the hook
   * returns as its own; otherwise undefined, having begun the collection.
   */
  // eslint-disable-next-line pickier/no-unused-vars
  onRequest: (request: Request, server?: unknown) => Promise<Response> | undefined
  /**
   * Call last in the server's `onResponse`, with the response the browser
   * will receive. Returns the response to send instead, or undefined.
   */
  // eslint-disable-next-line pickier/no-unused-vars
  onResponse: (request: Request, response: Response) => Response | Promise<Response> | undefined
}

/**
 * The debugbar for a server that renders pages, or undefined when it is not
 * enabled in this process. A caller that gets undefined mounts nothing.
 *
 * Create it before the page server's module is imported (see peer.ts): on
 * an app with i18n the client's address cannot be told otherwise, and every
 * request under `/__debugbar/` is then refused.
 */
export function createViewsDebugbar(options: ViewsDebugbarOptions = {}): ViewsDebugbar | undefined {
  const runtime = bootDebugbar('views', options)
  if (!runtime)
    return undefined

  const collections = new WeakMap<Request, Collection>()
  const client = {
    shortcut: runtime.config.shortcut ?? 'alt+shift+d',
    signInAs: runtime.config.signInAs?.enabled !== false,
    tokenStorageKey: runtime.config.signInAs?.tokenStorageKey,
    slowQueryMs: runtime.config.queries.slowThresholdMs,
  }
  // Start bundling now, so the first page already knows the script's version.
  void clientBundle().catch(() => {})

  // stx hands its hooks a copy of the request on an app with i18n, and a
  // server cannot name the peer of a copy. See peer.ts.
  captureSocketPeers()

  // The server's own resolution first: it knows about a relay in front of
  // it. When that has no answer, the socket peer. The Host and forwarding
  // header checks in `isLocalRequest` apply whichever one answered, and no
  // answer at all is refused.
  const peerOf = (request: Request, server: unknown): string | null => {
    const aware = peerAwareServer(server)
    let resolved: string | null | undefined
    try {
      resolved = options.clientAddress?.(request, aware)
    }
    catch { /* fall through to the socket */ }
    if (resolved)
      return resolved
    return aware.requestIP(request)?.address || null
  }

  return {
    runtime,

    onRequest(request, server) {
      let path: string
      try {
        path = new URL(request.url).pathname
      }
      catch {
        return undefined
      }
      if (isDebugbarPath(path))
        return handleDebugbarRequest(request, runtime, { peer: peerOf(request, server) })
      if (!shouldCollect(runtime, path))
        return undefined
      if (!isLocalRequest(request, { allowRemote: runtime.config.allowRemote, appUrl: runtime.appUrl, peer: peerOf(request, server) }))
        return undefined

      const collection = beginCollection(runtime, request)
      collections.set(request, collection)
      enterCollection(collection)
      return undefined
    },

    onResponse(request, response) {
      const collection = collections.get(request)
      if (!collection)
        return undefined
      collections.delete(request)

      // Answered by the API process through the proxy, which collected it
      // and stamped its own id. That record is the request's; this process
      // only carried it.
      if (response.headers.has(DEBUGBAR_ID_HEADER)) {
        collection.finished = true
        return undefined
      }

      const type = response.headers.get('content-type')?.toLowerCase() ?? ''
      const html = type.startsWith('text/html')
      const redirect = response.status >= 300 && response.status < 400 && response.headers.has('location')
      // A static file that slipped past the path filter.
      if (!html && !type.includes('json') && !redirect) {
        collection.finished = true
        return undefined
      }

      const fragment = response.headers.get('x-stx-fragment') === 'true'
      const kind = fragment ? 'fragment' : (html || redirect) ? 'page' : 'api'
      const finalize = (candidate: Response): Response => {
        const stamped = withRecordId(candidate, collection.id)
        void finishCollection(runtime, collection, stamped, kind)
        return stamped
      }

      if (kind === 'page' && html) {
        const injected = injectDebugbarResponse(response, {
          id: collection.id,
          token: debugbarToken(runtime),
          version: clientVersion(),
          client,
        })
        if (injected instanceof Promise)
          return injected.then(finalize)
        return finalize(injected ?? response)
      }
      return finalize(response)
    },
  }
}

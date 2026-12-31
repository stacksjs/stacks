/**
 * The views process's half: collect each page render, put the bar on the
 * document, and serve `/__debugbar/`, `/__telescope`, and `/__pulse`.
 *
 * Shaped as the two hooks `bun-plugin-stx/serve` offers, so both the dev
 * views server and `buddy serve` wire it the same way.
 */
import type { Collection } from './context'
import type { BootOptions, DebugbarRuntime } from './runtime'
import type { QueryEntry } from './types'
import { clientBundle, clientVersion } from './assets'
import { enterCollection } from './context'
import { handleDebugbarRequest, isDebugbarPath } from './endpoints'
import { authorizeDebugbarRequest, isLocalRequest } from './guard'
import { DEBUGBAR_ID_HEADER, injectDebugbarResponse, withRecordId } from './inject'
import { beginCollection, bootDebugbar, debugbarToken, finishCollection, shouldCollect } from './runtime'

interface PeerServer {
  // eslint-disable-next-line pickier/no-unused-vars
  requestIP?: (request: Request) => { address?: string } | null
}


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
 */
export function createViewsDebugbar(options: ViewsDebugbarOptions = {}): ViewsDebugbar | undefined {
  const runtime = bootDebugbar('views', options)
  if (!runtime)
    return undefined

  const collections = new WeakMap<Request, Collection>()
  const remoteAuthorizations = new WeakMap<Request, Promise<boolean>>()
  const client = {
    shortcut: runtime.config.shortcut ?? 'alt+shift+d',
    signInAs: runtime.config.allowRemote
      ? runtime.config.signInAs?.enabled === true
      : runtime.config.signInAs?.enabled !== false,
    tokenStorageKey: runtime.config.signInAs?.tokenStorageKey,
    slowQueryMs: runtime.config.queries.slowThresholdMs,
  }
  // Start bundling now, so the first page already knows the script's version.
  void clientBundle().catch(() => {})

  // The server's own resolution first: it knows about a relay in front of
  // it. When that has no answer, the socket peer from `server.requestIP`
  // (which bun-plugin-stx@0.2.983+ preserves across i18n Request rewriting).
  // The Host and forwarding header checks in `isLocalRequest` apply whichever
  // one answered, and no answer at all is refused.
  const peerOf = (request: Request, server: unknown): string | null => {
    let resolved: string | null | undefined

    try {
      resolved = options.clientAddress?.(request, server)
    }
    catch { /* fall through to the socket */ }
    if (resolved)
      return resolved

    try {
      return (server as PeerServer | undefined)?.requestIP?.(request)?.address || null
    }
    catch {
      return null
    }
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

      const peer = peerOf(request, server)

      if (!isLocalRequest(request, {
        allowRemote: runtime.config.allowRemote,
        allowedIps: runtime.config.allowedIps,
        hasAuthorize: typeof runtime.config.authorize === 'function',
        trustedProxies: runtime.config.trustedProxies,
        appUrl: runtime.appUrl,
        peer,
      }))
        return undefined

      if (runtime.config.allowRemote === true) {
        remoteAuthorizations.set(request, authorizeDebugbarRequest(request, {
          allowRemote: true,
          allowedIps: runtime.config.allowedIps,
          authorize: runtime.config.authorize,
          trustedProxies: runtime.config.trustedProxies,
          appUrl: runtime.appUrl,
          peer,
        }))
      }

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

      const authCheck = remoteAuthorizations.get(request)
      remoteAuthorizations.delete(request)

      const applyResponse = (): Response | Promise<Response> | undefined => {
        try {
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
            try {
              const queries = collection.list<QueryEntry>('queries')
              let sqlMs = 0
              for (const q of queries)
                sqlMs += q.duration
              const queryCount = queries.length + collection.dropped('queries')
              const stamped = withRecordId(candidate, collection.id, {
                totalMs: collection.elapsed(),
                sqlMs,
                queryCount,
              })
              void finishCollection(runtime, collection, stamped, kind)
              return stamped
            }
            catch {
              collection.finished = true
              return candidate
            }
          }

          if (kind === 'page' && html) {
            const injected = injectDebugbarResponse(response, {
              id: collection.id,
              token: debugbarToken(runtime),
              version: clientVersion(),
              client,
            })

            if (injected instanceof Promise) {
              return injected.then(finalize, () => {
                collection.finished = true
                return response
              })
            }

            return finalize(injected ?? response)
          }

          return finalize(response)
        }
        catch {
          collection.finished = true
          return undefined
        }
      }

      if (authCheck) {
        return authCheck.then((allowed) => {
          if (!allowed) {
            collection.finished = true
            return response
          }

          return applyResponse() ?? response
        }, () => {
          collection.finished = true
          return response
        })
      }

      return applyResponse()
    },
  }
}

/**
 * Which route answered a request.
 *
 * The router knows the route key, the handler and the middleware a request
 * matched, and nothing outside it could read them: the request carried no
 * such field. Diagnostics that want to say "GET /cars ran Actions/CarIndex"
 * subscribe here instead.
 *
 * Published on a `node:diagnostics_channel`, so a request pays one property
 * read while nothing is subscribed, and a subscriber needs no import from
 * this package (two copies of the router in one process share the channel).
 */
import { channel, subscribe, unsubscribe } from 'node:diagnostics_channel'

export const ROUTE_MATCHED_CHANNEL = 'stacks:router:route-matched'

export interface RouteMatch {
  /** The request the route is answering. */
  request: Request
  method: string
  /** The registered path pattern, `/cars/{id}`, not the requested URL. */
  path: string
  /** `Actions/CarIndexAction`, an action's name, or the function's name. */
  handler: string
  /** Middleware declared on the route, as written. */
  middleware: string[]
}

// eslint-disable-next-line pickier/no-unused-vars
type RouteMatchListener = (match: RouteMatch) => void

export const routeMatchedChannel: ReturnType<typeof channel> = channel(ROUTE_MATCHED_CHANNEL)

export function describeRouteHandler(handler: unknown): string {
  if (typeof handler === 'string')
    return handler
  if (typeof handler === 'function')
    return handler.name ? `${handler.name}()` : 'Closure'

  if (handler && typeof handler === 'object') {
    const named = handler as { name?: unknown, constructor?: { name?: string } }
    if (typeof named.name === 'string' && named.name)
      return named.name

    return named.constructor?.name && named.constructor.name !== 'Object' ? named.constructor.name : 'Action'
  }

  return 'unknown'
}

/** Called by the router only while {@link routeMatchedChannel} has subscribers. */
export function publishRouteMatch(request: unknown, routeKey: string, handler: unknown, middleware?: readonly string[]): void {
  const at = routeKey.indexOf(':')
  routeMatchedChannel.publish({
    request: request as Request,
    method: routeKey.slice(0, at).toUpperCase(),
    path: routeKey.slice(at + 1),
    handler: describeRouteHandler(handler),
    middleware: middleware ? [...middleware] : [],
  } satisfies RouteMatch)
}

/** Observe every matched route. Returns a function that stops observing. */
export function onRouteMatched(listener: RouteMatchListener): () => void {
  const handle = (message: unknown): void => listener(message as RouteMatch)
  subscribe(ROUTE_MATCHED_CHANNEL, handle)
  return () => { unsubscribe(ROUTE_MATCHED_CHANNEL, handle) }
}

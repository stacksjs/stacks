import type { Collector } from '../collectors'
import type { RouteSection } from '../types'
import { subscribe, unsubscribe } from 'node:diagnostics_channel'

// `ROUTE_MATCHED_CHANNEL` in @stacksjs/router. Named here instead of imported
// so the views process, which matches no routes, does not load the router's
// module graph to subscribe to a channel that will stay silent.
const ROUTE_MATCHED_CHANNEL = 'stacks:router:route-matched'

export const routeCollector: Collector = {
  name: 'route',
  label: 'Route',
  install({ current }) {
    const onMatch = (message: unknown): void => {
      const match = message as RouteSection
      current()?.set('route', {
        method: match.method,
        path: match.path,
        handler: match.handler,
        middleware: Array.isArray(match.middleware) ? match.middleware : [],
      } satisfies RouteSection)
    }
    subscribe(ROUTE_MATCHED_CHANNEL, onMatch)
    return () => { unsubscribe(ROUTE_MATCHED_CHANNEL, onMatch) }
  },
  collect(collection) {
    return collection.get<RouteSection>('route')
  },
}

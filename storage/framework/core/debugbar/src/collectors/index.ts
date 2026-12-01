import type { DebugbarCollectorName } from '@stacksjs/types'
import type { Collector } from '../collectors'
import type { ResolvedDebugbarConfig } from '../types'
import { authCollector } from './auth'
import { cacheCollector } from './cache'
import { environmentCollector } from './environment'
import { eventsCollector } from './events'
import { exceptionsCollector } from './exceptions'
import { jobsCollector } from './jobs'
import { logsCollector } from './logs'
import { mailCollector } from './mail'
import { messagesCollector } from './messages'
import { modelsCollector } from './models'
import { queriesCollector } from './queries'
import { requestCollector } from './request'
import { routeCollector } from './route'
import { timelineCollector } from './timeline'
import { viewsCollector } from './views'

// In the order their tabs are drawn.
const BUILT_IN: Record<DebugbarCollectorName, Collector> = {
  messages: messagesCollector,
  timeline: timelineCollector,
  queries: queriesCollector,
  models: modelsCollector,
  exceptions: exceptionsCollector,
  logs: logsCollector,
  views: viewsCollector,
  route: routeCollector,
  events: eventsCollector,
  cache: cacheCollector,
  mail: mailCollector,
  jobs: jobsCollector,
  auth: authCollector,
  request: requestCollector,
  environment: environmentCollector,
}

/** The built-in collectors this app has not switched off. */
export function builtInCollectors(config: ResolvedDebugbarConfig): Collector[] {
  return (Object.keys(BUILT_IN) as DebugbarCollectorName[])
    .filter(name => config.collectors?.[name] !== false)
    .map(name => BUILT_IN[name])
}

export const BUILT_IN_COLLECTOR_NAMES: readonly string[] = Object.keys(BUILT_IN)

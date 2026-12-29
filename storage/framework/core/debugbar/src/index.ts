/**
 * @stacksjs/debugbar
 *
 * A request inspector for development: every request's queries, timeline,
 * logs, exceptions, events, cache operations, mail and jobs, drawn in a bar
 * at the foot of the page.
 *
 * It exists only where it is enabled, and never in production. Application
 * code may call anything exported here unconditionally: outside a collected
 * request each call does nothing.
 *
 * @example
 * ```ts
 * import { debugbar } from '@stacksjs/debugbar'
 *
 * debugbar.info('cart recalculated', { items: cart.items.length })
 * const rates = await debugbar.measure('shipping rates', () => carrier.rates(cart))
 * ```
 */
import { addMeasure, addMessage, debug, error, info, measure, startMeasure, stopMeasure, warn } from './api'
import { registerCollector } from './collectors'
import { currentCollection } from './context'
import { debugbarEnabled } from './runtime'

export { addMeasure, addMessage, debug, error, info, measure, startMeasure, stopMeasure, warn } from './api'
export { clientBundle, resetClientBundle } from './assets'
export { collectors, registerCollector } from './collectors'
export type { Collector, CollectorContext, ResponseSnapshot } from './collectors'
export { BUILT_IN_COLLECTOR_NAMES } from './collectors/index'
export { Collection, createRecordId, currentCollection, isRecordId, runWithCollection, withoutCollection } from './context'
export { DASHBOARD_CSP, DEBUGBAR_PREFIX, handleDebugbarRequest, handlePulseRequest, isDebugbarPath, PULSE_PREFIX, signInAsUsers, TELESCOPE_PREFIX } from './endpoints'
export type { EndpointContext, HandlePulseRequestOptions, SignInAuth } from './endpoints'
export { authorizeDebugbarRequest, isIpAllowed, isLocalHostname, isLocalRequest, isLoopbackAddress, isSameOriginRequest } from './guard'
export type { AuthorizeRequestOptions, LocalRequestOptions, SameOriginOptions } from './guard'
export { DEBUGBAR_ASSET_PATH, DEBUGBAR_ID_HEADER, debugbarScriptTag, extractCspScriptNonce, injectDebugbar, injectDebugbarResponse, isInjectableDocument, MAX_COMPRESSED_HTML_BYTES, withRecordId } from './inject'
export type { InjectOptions, ServerTimingMetrics } from './inject'
export { createApiDebugbarMiddleware, installApiDebugbar } from './middleware'
export type { DebugbarMiddleware } from './middleware'
export { createPulseRecorder, Pulse, renderPulseDashboardHtml, sanitizePulsePath, sanitizePulseSql, sanitizePulseText, sanitizePulseUrl } from './pulse'
export type {
  PulseCacheInput,
  PulseCacheKeyStat,
  PulseCacheStats,
  PulseDashboardOptions,
  PulseExceptionInput,
  PulseExceptionRecord,
  PulseJobInput,
  PulseJobStatus,
  PulseOptions,
  PulseOutboundHttpInput,
  PulseQueryInput,
  PulseQueueStats,
  PulseRecorder,
  PulseRequestInput,
  PulseSlowJob,
  PulseSlowOutboundHttp,
  PulseSlowQuery,
  PulseSlowRequest,
  PulseSnapshot,
  PulseSystemVitals,
  PulseUserStat,
} from './pulse'
export { isLuhnValid, isSensitiveName, looksLikeSecret, redact, redactBindings, redactHeaders, redactQuery, redactString, redactUrl, REDACTED } from './redact'
export { bootDebugbar, debugbarEnabled, debugbarRuntime, shutdownDebugbar } from './runtime'
export type { BootOptions, DebugbarRuntime } from './runtime'
export { analyzeQueries, normalizeSql } from './sql'
export { isDebugbarEnabled, isProductionEnvironment, resolveDebugbarConfig } from './state'
export type { EnvironmentInputs } from './state'
export { createStore } from './storage'
export type { DebugbarStore } from './storage'
export {
  getDebugbarEntry,
  pruneDebugbarEntries,
  queryDebugbarEntries,
  recordCommandExecution,
  recordJobExecution,
  recordScheduledTask,
  renderTelescopeDashboardHtml,
  resolveEntryStatus,
  resolveEntryTags,
  resolveEntryType,
  withExecutionRecording,
} from './telescope'
export type {
  CommandExecutionInput,
  DebugbarPruneOptions,
  DebugbarPruneResult,
  DebugbarQueryOptions,
  DebugbarQueryResult,
  ExecutionLogInput,
  ExecutionMeta,
  ExecutionQueryInput,
  JobExecutionInput,
  ScheduledTaskInput,
  TelescopeDashboardFilters,
  TelescopeDashboardStatusFilter,
  TelescopeDashboardTypeFilter,
} from './telescope'
export type * from './types'
export { createViewsDebugbar } from './views'
export type { ViewsDebugbar, ViewsDebugbarOptions } from './views'

export interface Debugbar {
  /** Whether the debugbar is enabled in this process. */
  enabled: () => boolean
  /** Whether the caller is inside a request that is being collected. */
  collecting: () => boolean
  addMessage: typeof addMessage
  debug: typeof debug
  info: typeof info
  warn: typeof warn
  error: typeof error
  measure: typeof measure
  startMeasure: typeof startMeasure
  stopMeasure: typeof stopMeasure
  addMeasure: typeof addMeasure
  registerCollector: typeof registerCollector
}

export const debugbar: Debugbar = {
  enabled: () => debugbarEnabled(),
  collecting: () => currentCollection() !== undefined,
  addMessage,
  debug,
  info,
  warn,
  error,
  measure,
  startMeasure,
  stopMeasure,
  addMeasure,
  registerCollector,
}

export default debugbar

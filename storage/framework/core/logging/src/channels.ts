import type { LogContext, LogLevel, LogRecord, LogTransport } from '@stacksjs/types'
import type { LogChannelName } from './index'
import process from 'node:process'
import type { LogProcessor } from './scrub'
import { isScrubbingEnabled, runProcessors, scrubRecord, scrubValue } from './scrub'

export type ChannelLogFormat = 'json' | 'text'

export interface LogChannelConfig {
  /** Minimum log level for this channel (default: `'debug'`). */
  level?: LogLevel
  /** Single transport attached to this channel. */
  transport?: LogTransport
  /** Multiple transports attached to this channel. */
  transports?: readonly LogTransport[]
  /** Output format preference for this channel (`'json'` | `'text'`). */
  format?: ChannelLogFormat
  /** Channel-scoped record processors run after global processors. */
  processors?: readonly LogProcessor[]
  /** Override global sensitive-key scrubbing for this channel. */
  scrub?: boolean
}

export interface ChannelLogger {
  readonly name: string
  debug: (...args: unknown[]) => Promise<void>
  info: (...args: unknown[]) => Promise<void>
  success: (msg: string, context?: LogContext) => Promise<void>
  warn: (message: string, context?: unknown) => Promise<void>
  warning: (message: string, context?: unknown) => Promise<void>
  error: (message: string | Error | unknown, error?: unknown, context?: LogContext) => Promise<void>
  fatal: (message: string | Error | unknown, error?: unknown, context?: LogContext) => Promise<void>
  withContext: (ctx: LogContext) => ChannelLogger
  withoutContext: (keys?: string | readonly string[]) => ChannelLogger
  flush: () => Promise<void>
}

interface ContextScope {
  /** Context explicitly added via `withContext()`. */
  added: LogContext
  /** Specific keys suppressed via `withoutContext(keys)`. */
  suppressedKeys: Set<string>
  /** Whether all ambient/inherited context was suppressed via `withoutContext()`. */
  suppressAllAmbient: boolean
}

const CHANNEL_LEVEL_RANK: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  success: 1,
  warning: 2,
  error: 3,
}

const registeredChannels = new Map<string, LogChannelConfig>()
const sharedContextStore: Record<string, unknown> = {}
const brokenChannelTransports = new Set<string>()

let ambientContextResolver: () => LogContext | undefined = () => undefined

/**
 * Internal hook so `index.ts` can wire `getLogContext()` into channels without circular imports.
 */
export function setAmbientContextResolver(resolver: () => LogContext | undefined): void {
  ambientContextResolver = resolver
}

/**
 * Merge keys into the persistent process-wide shared log context.
 */
export function shareContext(ctx: LogContext): void {
  if (!ctx || typeof ctx !== 'object')
    return

  Object.assign(sharedContextStore, ctx)
}

/**
 * Clear all persistent shared log context keys.
 */
export function clearSharedContext(): void {
  for (const key of Object.keys(sharedContextStore)) {
    delete sharedContextStore[key]
  }
}

/**
 * Return a shallow copy of persistent shared log context (or `undefined` if empty).
 */
export function getSharedContext(): LogContext | undefined {
  if (Object.keys(sharedContextStore).length === 0)
    return undefined

  return { ...sharedContextStore }
}

/**
 * Register (or replace) a named logging channel.
 */
// eslint-disable-next-line ts/no-empty-object-type
export function registerChannel(name: LogChannelName | (string & {}), config: LogChannelConfig): void {
  if (!name || typeof name !== 'string')
    throw new Error('[logging] Channel name must be a non-empty string.')

  registeredChannels.set(name, { ...config })
}

/**
 * Check whether a named channel is registered.
 */
// eslint-disable-next-line ts/no-empty-object-type
export function hasChannel(name: LogChannelName | (string & {})): boolean {
  return registeredChannels.has(name)
}

/**
 * Get a registered channel's configuration.
 */
// eslint-disable-next-line ts/no-empty-object-type
export function getChannel(name: LogChannelName | (string & {})): LogChannelConfig | undefined {
  return registeredChannels.get(name)
}

/**
 * Remove a registered channel by name.
 */
// eslint-disable-next-line ts/no-empty-object-type
export function unregisterChannel(name: LogChannelName | (string & {})): boolean {
  return registeredChannels.delete(name)
}

/**
 * Remove all registered channels (primarily for tests).
 */
export function clearChannels(): void {
  registeredChannels.clear()
}

/**
 * List all registered channel names.
 */
export function listChannels(): string[] {
  return [...registeredChannels.keys()]
}

function emptyScope(): ContextScope {
  return {
    added: {},
    suppressedKeys: new Set<string>(),
    suppressAllAmbient: false,
  }
}

function deriveWithContext(scope: ContextScope, ctx: LogContext): ContextScope {
  const suppressed = new Set(scope.suppressedKeys)

  for (const key of Object.keys(ctx)) {
    suppressed.delete(key)
  }

  return {
    added: { ...scope.added, ...ctx },
    suppressedKeys: suppressed,
    suppressAllAmbient: scope.suppressAllAmbient,
  }
}

function deriveWithoutContext(scope: ContextScope, keys?: string | readonly string[]): ContextScope {
  if (keys === undefined) {
    return {
      added: {},
      suppressedKeys: new Set<string>(),
      suppressAllAmbient: true,
    }
  }

  const list = typeof keys === 'string' ? [keys] : [...keys]
  const suppressed = new Set(scope.suppressedKeys)
  const nextAdded: LogContext = { ...scope.added }

  for (const key of list) {
    suppressed.add(key)
    delete nextAdded[key]
  }

  return {
    added: nextAdded,
    suppressedKeys: suppressed,
    suppressAllAmbient: scope.suppressAllAmbient,
  }
}

function resolveScopedContext(scope: ContextScope, explicit?: LogContext): LogContext | undefined {
  const merged: Record<string, unknown> = {}

  if (!scope.suppressAllAmbient) {
    const ambient = ambientContextResolver()

    if (ambient) {
      for (const [k, v] of Object.entries(ambient)) {
        if (!scope.suppressedKeys.has(k))
          merged[k] = v
      }
    }
  }

  for (const [k, v] of Object.entries(scope.added)) {
    if (!scope.suppressedKeys.has(k))
      merged[k] = v
  }

  if (explicit) {
    for (const [k, v] of Object.entries(explicit)) {
      merged[k] = v
    }
  }

  return Object.keys(merged).length > 0 ? merged : undefined
}

function formatArgsToMessage(args: unknown[], shouldScrub: boolean): string {
  return args
    .filter(arg => arg !== undefined)
    .map((rawArg) => {
      const arg = shouldScrub ? scrubValue(rawArg) : rawArg
      if (arg instanceof Error)
        return arg.stack || `${arg.name}: ${arg.message}`

      if (typeof arg === 'object' && arg !== null) {
        try {
          return JSON.stringify(arg)
        }
        catch {
          return String(arg)
        }
      }

      return String(arg)
    })
    .join(' ')
}

function collectChannelTransports(config: LogChannelConfig): LogTransport[] {
  const list: LogTransport[] = []
  if (config.transport)
    list.push(config.transport)
  if (Array.isArray(config.transports))
    list.push(...config.transports)
  return list
}

function createChannelLoggerInstance(
  name: string,
  config: LogChannelConfig,
  scope: ContextScope,
): ChannelLogger {
  const minLevel: LogLevel = config.level ?? 'debug'
  const channelTransports = collectChannelTransports(config)

  const emitRecord = async (
    level: LogLevel,
    message: string,
    args: unknown[],
    explicitContext?: LogContext,
  ): Promise<void> => {
    if (CHANNEL_LEVEL_RANK[level] < CHANNEL_LEVEL_RANK[minLevel])
      return

    const shouldScrub = config.scrub ?? isScrubbingEnabled()
    const mergedContext = resolveScopedContext(scope, explicitContext)

    let record: LogRecord = {
      level,
      message,
      args,
      context: mergedContext,
      timestamp: new Date().toISOString(),
    }

    const processed = runProcessors(record, config.processors)
    if (!processed)
      return

    record = scrubRecord(processed, shouldScrub)

    for (const transport of channelTransports) {
      if (transport.level && CHANNEL_LEVEL_RANK[record.level] < CHANNEL_LEVEL_RANK[transport.level])
        continue

      try {
        transport.log(record)
      }
      catch (err) {
        const key = `${name}:${transport.name}`

        if (!brokenChannelTransports.has(key)) {
          brokenChannelTransports.add(key)
          const reason = err instanceof Error ? err.message : String(err)
          process.stderr.write(`[logging] Channel "${name}" transport "${transport.name}" threw: ${reason}.\n`)
        }
      }
    }
  }

  const loggerObj: ChannelLogger = {
    name,
    debug: async (...args: unknown[]) => {
      if (CHANNEL_LEVEL_RANK.debug < CHANNEL_LEVEL_RANK[minLevel])
        return

      const shouldScrub = config.scrub ?? isScrubbingEnabled()
      const msg = formatArgsToMessage(args, shouldScrub)
      await emitRecord('debug', msg, args)
    },
    info: async (...args: unknown[]) => {
      if (CHANNEL_LEVEL_RANK.info < CHANNEL_LEVEL_RANK[minLevel])
        return

      const shouldScrub = config.scrub ?? isScrubbingEnabled()
      const msg = formatArgsToMessage(args, shouldScrub)
      await emitRecord('info', msg, args)
    },
    success: async (msg: string, context?: LogContext) => {
      if (CHANNEL_LEVEL_RANK.success < CHANNEL_LEVEL_RANK[minLevel])
        return

      await emitRecord('success', msg, context ? [msg, context] : [msg], context)
    },
    warn: async (message: string, context?: unknown) => {
      if (CHANNEL_LEVEL_RANK.warning < CHANNEL_LEVEL_RANK[minLevel])
        return

      const ctx = context && typeof context === 'object' && !(context instanceof Error)
        ? context as LogContext
        : undefined
      const args = context === undefined ? [message] : [message, context]
      await emitRecord('warning', message, args, ctx)
    },
    warning: async (message: string, context?: unknown) => {
      await loggerObj.warn(message, context)
    },
    error: async (message: string | Error | unknown, error?: unknown, context?: LogContext) => {
      if (CHANNEL_LEVEL_RANK.error < CHANNEL_LEVEL_RANK[minLevel])
        return

      const shouldScrub = config.scrub ?? isScrubbingEnabled()
      const parts = [message, error].filter(a => a !== undefined)
      const msg = formatArgsToMessage(parts, shouldScrub)
      const args = [message, error, context].filter(a => a !== undefined)
      await emitRecord('error', msg, args, context)
    },
    fatal: async (message: string | Error | unknown, error?: unknown, context?: LogContext) => {
      if (CHANNEL_LEVEL_RANK.error < CHANNEL_LEVEL_RANK[minLevel])
        return

      const shouldScrub = config.scrub ?? isScrubbingEnabled()
      const parts = [message, error].filter(a => a !== undefined)
      const msg = formatArgsToMessage(parts, shouldScrub)
      const fatalCtx: LogContext = { ...(context ?? {}), fatal: true }
      const args = [message, error, fatalCtx].filter(a => a !== undefined)
      await emitRecord('error', msg, args, fatalCtx)
    },
    withContext(ctx: LogContext): ChannelLogger {
      return createChannelLoggerInstance(name, config, deriveWithContext(scope, ctx))
    },
    withoutContext(keys?: string | readonly string[]): ChannelLogger {
      return createChannelLoggerInstance(name, config, deriveWithoutContext(scope, keys))
    },
    flush: () => flushTransports(channelTransports),
  }

  return loggerObj
}

/**
 * Retrieve a channel-scoped logger writing exclusively to the named channel.
 */
export function channel(name: LogChannelName): ChannelLogger {
  const config = registeredChannels.get(name)
  if (!config) {
    throw new Error(`[logging] Unknown log channel "${name}". Register it first with log.registerChannel().`)
  }

  return createChannelLoggerInstance(name, config, emptyScope())
}

function createStackLoggerInstance(channels: readonly ChannelLogger[]): ChannelLogger {
  const stackName = `stack(${channels.map(c => c.name).join(',')})`
  return {
    name: stackName,
    debug: async (...args: unknown[]) => {
      await Promise.all(channels.map(c => c.debug(...args)))
    },
    info: async (...args: unknown[]) => {
      await Promise.all(channels.map(c => c.info(...args)))
    },
    success: async (msg: string, context?: LogContext) => {
      await Promise.all(channels.map(c => c.success(msg, context)))
    },
    warn: async (message: string, context?: unknown) => {
      await Promise.all(channels.map(c => c.warn(message, context)))
    },
    warning: async (message: string, context?: unknown) => {
      await Promise.all(channels.map(c => c.warning(message, context)))
    },
    error: async (message: string | Error | unknown, error?: unknown, context?: LogContext) => {
      await Promise.all(channels.map(c => c.error(message, error, context)))
    },
    fatal: async (message: string | Error | unknown, error?: unknown, context?: LogContext) => {
      await Promise.all(channels.map(c => c.fatal(message, error, context)))
    },
    withContext(ctx: LogContext): ChannelLogger {
      return createStackLoggerInstance(channels.map(c => c.withContext(ctx)))
    },
    withoutContext(keys?: string | readonly string[]): ChannelLogger {
      return createStackLoggerInstance(channels.map(c => c.withoutContext(keys)))
    },
    flush: async (): Promise<void> => {
      await Promise.all(channels.map(c => c.flush()))
    },
  }
}

/**
 * Create an ad-hoc composite logger that fans out every log call to all named channels.
 */
export function stack(channelNames: readonly LogChannelName[]): ChannelLogger {
  const resolved = channelNames.map(name => channel(name))
  return createStackLoggerInstance(resolved)
}

export interface DefaultLoggerBridge {
  emit: (level: LogLevel, message: string, args: unknown[], context?: LogContext) => Promise<void>
  flush: () => Promise<void>
}

/**
 * Create a scoped child logger backed by the default `log` pipeline (used by
 * `log.withContext(ctx)` and `log.withoutContext(keys?)`).
 */
export function createScopedDefaultLogger(
  bridge: DefaultLoggerBridge,
  initialScope?: ContextScope,
): ChannelLogger {
  const scope = initialScope ?? emptyScope()

  const buildChild = (nextScope: ContextScope): ChannelLogger => ({
    name: 'default',
    debug: async (...args: unknown[]) => {
      const msg = formatArgsToMessage(args, isScrubbingEnabled())
      await bridge.emit('debug', msg, args, resolveScopedContext(nextScope))
    },
    info: async (...args: unknown[]) => {
      const msg = formatArgsToMessage(args, isScrubbingEnabled())
      await bridge.emit('info', msg, args, resolveScopedContext(nextScope))
    },
    success: async (msg: string, context?: LogContext) => {
      await bridge.emit('success', msg, context ? [msg, context] : [msg], resolveScopedContext(nextScope, context))
    },
    warn: async (message: string, context?: unknown) => {
      const ctx = context && typeof context === 'object' && !(context instanceof Error)
        ? context as LogContext
        : undefined
      const args = context === undefined ? [message] : [message, context]
      await bridge.emit('warning', message, args, resolveScopedContext(nextScope, ctx))
    },
    warning: async (message: string, context?: unknown) => {
      const ctx = context && typeof context === 'object' && !(context instanceof Error)
        ? context as LogContext
        : undefined
      const args = context === undefined ? [message] : [message, context]
      await bridge.emit('warning', message, args, resolveScopedContext(nextScope, ctx))
    },
    error: async (message: string | Error | unknown, error?: unknown, context?: LogContext) => {
      const parts = [message, error].filter(a => a !== undefined)
      const msg = formatArgsToMessage(parts, isScrubbingEnabled())
      const args = [message, error, context].filter(a => a !== undefined)
      await bridge.emit('error', msg, args, resolveScopedContext(nextScope, context))
    },
    fatal: async (message: string | Error | unknown, error?: unknown, context?: LogContext) => {
      const parts = [message, error].filter(a => a !== undefined)
      const msg = formatArgsToMessage(parts, isScrubbingEnabled())
      const fatalCtx: LogContext = { ...(context ?? {}), fatal: true }
      const args = [message, error, fatalCtx].filter(a => a !== undefined)
      await bridge.emit('error', msg, args, resolveScopedContext(nextScope, fatalCtx))
    },
    withContext(ctx: LogContext): ChannelLogger {
      return buildChild(deriveWithContext(nextScope, ctx))
    },
    withoutContext(keys?: string | readonly string[]): ChannelLogger {
      return buildChild(deriveWithoutContext(nextScope, keys))
    },
    flush: () => bridge.flush(),
  })

  return buildChild(scope)
}

/** Isolate synchronous throws as well as rejections so every sink gets to drain. */
export async function flushTransports(targets: readonly LogTransport[]): Promise<void> {
  await Promise.allSettled(targets.map(async transport => transport.flush?.()))
}

export async function flushChannels(): Promise<void> {
  await flushTransports([...registeredChannels.values()].flatMap(collectChannelTransports))
}

export { deriveWithContext, deriveWithoutContext, emptyScope }

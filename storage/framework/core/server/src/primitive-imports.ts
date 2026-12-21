export type PrimitiveModule = readonly [module: string, names: readonly string[]]

/**
 * Runtime values Stacks makes available as server-side globals.
 *
 * This list is shared by runtime injection and the auto-import declaration
 * generator so globals such as `db` have the same behavior in Bun and in the
 * TypeScript language service.
 */
export const primitiveModules: readonly PrimitiveModule[] = [
  ['@stacksjs/path', ['path']],
  ['@stacksjs/error-handling', ['HttpError', 'handleError', 'Exceptions', 'rescue']],
  ['@stacksjs/logging', ['log']],
  ['@stacksjs/config', ['config']],
  ['@stacksjs/validation/runtime', ['schema']],
  ['@stacksjs/validation/db-rules', ['Rule']],
  ['@stacksjs/validation/password', ['Password']],
  ['@stacksjs/validation/form-request', ['FormRequest']],
  ['@stacksjs/router', ['response', 'request', 'route', 'Middleware', 'url']],
  ['@stacksjs/storage', ['storage', 'fs']],
  ['@stacksjs/orm', ['defineModel', 'toAttrs']],
  ['@stacksjs/database/runtime', ['db', 'sql']],
  ['@stacksjs/email', ['mail', 'template']],
  ['@stacksjs/queue', ['Bus']],
  ['@stacksjs/scheduler', ['schedule']],
  ['@stacksjs/actions/runtime', ['Action']],
  ['@stacksjs/auth', ['Auth', 'register', 'sessionCheck']],
  ['@stacksjs/events', ['dispatch', 'listen', 'emitter']],
  ['@stacksjs/feature-flags', ['Feature']],
  ['@stacksjs/security', ['makeHash', 'verifyHash', 'encrypt', 'decrypt', 'RateLimiter', 'Limit']],
  ['@stacksjs/collections', ['collect', 'LazyCollection']],
  ['@stacksjs/cli', ['quotes']],
  ['@stacksjs/notifications', ['notify', 'useNotification', 'useEmail', 'useSMS', 'useChat', 'useDatabase']],
  ['@stacksjs/realtime', ['emit', 'emitToUser', 'emitToUsers', 'createChannel', 'dispatchBroadcast']],
  ['@stacksjs/i18n', ['I18n', 't', 'tc', 'te', 'setLocale', 'getLocale']],
  ['@stacksjs/stx', ['state', 'derived', 'effect']],
  ['@stacksjs/browser', ['useDark', 'usePreferredDark', 'useToggle', 'useStorage']],
  ['@stacksjs/utils', ['Context', 'defer', 'once', 'Once', 'Sleep', 'Benchmark', 'Lottery', 'Num', 'Uri', 'Process', 'Concurrency', 'CircuitBreaker', 'throwIf', 'throwUnless']],
  ['@stacksjs/http', ['Http']],
  ['@stacksjs/cache', ['cache']],
  ['@stacksjs/health', ['Health']],
  ['@stacksjs/debugbar', ['Pulse']],
  ['@stacksjs/strings', ['Str']],
  ['@stacksjs/datetime', ['DateTime', 'now', 'CarbonPeriod', 'CarbonInterval']],
]

export function primitiveAutoImportEntries(): Array<{ from: string, name: string, as: string }> {
  return primitiveModules.flatMap(([from, names]) =>
    names.map(name => ({ from, name, as: name })),
  )
}

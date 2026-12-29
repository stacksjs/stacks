import type { LogChannelConfig, LogChannelName, LogFormat, LogLevel } from '../src'
import {
  channel,
  formatTraceparent,
  getChannel,
  hasChannel,
  log,
  parseLogFormat,
  parseLogLevel,
  registerChannel,
  resolveLogSettings,
  stack,
  struct,
  unregisterChannel,
} from '../src'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

declare module '../src' {
  interface LogChannels {
    audit: true
    payments: true
  }
}

const channelName: LogChannelName = 'audit'
const readonlyConfig: LogChannelConfig = {
  level: 'info',
  transports: [] as const,
  processors: [] as const,
}

registerChannel('audit', readonlyConfig)
registerChannel('dynamic-channel', readonlyConfig)
log.registerChannel('payments', readonlyConfig)
log.registerChannel('custom', readonlyConfig)

void hasChannel('audit')
void hasChannel('custom')
void getChannel('payments')
void unregisterChannel('custom')

void channel('audit')
void log.channel('payments')
void log.stack(['audit', 'payments'] as const)
void stack([channelName] as const)
struct.request('GET', '/api/health', 200, 12)
struct.request('PURGE', '/cache', 204, 4)

// log.struct is first-class on Log and log.dd returns Promise<never>
log.struct.request('POST', '/api/orders', 201, 8, { orderId: 1 } as const)
log.struct.job('SendEmailJob', 'succeeded')
log.struct.cache('hit', 'user:1')
type _DdReturn = Expect<Equal<ReturnType<typeof log.dd>, Promise<never>>>

// parseLogLevel / parseLogFormat narrow known literals
const lvlDebug = parseLogLevel('debug')
const lvlWarn = parseLogLevel('warn')
const lvlDyn = parseLogLevel(process.env.LOG_LEVEL)
const fmtJson = parseLogFormat('json')
const fmtDyn = parseLogFormat(process.env.LOG_FORMAT)
type _LvlDebug = Expect<Equal<typeof lvlDebug, 'debug'>>
type _LvlWarn = Expect<Equal<typeof lvlWarn, 'warning'>>
type _LvlDyn = Expect<Equal<typeof lvlDyn, LogLevel>>
type _FmtJson = Expect<Equal<typeof fmtJson, 'json'>>
type _FmtDyn = Expect<Equal<typeof fmtDyn, LogFormat>>

void resolveLogSettings({ cfgLevel: 'warning', cfgFormat: 'json' })

const tp = formatTraceparent({ traceId: '0123456789abcdef0123456789abcdef', spanId: '0123456789abcdef' })
type _Tp = Expect<Equal<typeof tp, `00-${string}-${string}-${string}`>>

const _checks: [_DdReturn, _LvlDebug, _LvlWarn, _LvlDyn, _FmtJson, _FmtDyn, _Tp] = [
  true,
  true,
  true,
  true,
  true,
  true,
  true,
]
void _checks

export function invalidChannelsFail(): void {
  // @ts-expect-error misspelled channel name is rejected when LogChannels is augmented
  void log.channel('audti')
  // @ts-expect-error misspelled channel name is rejected in log.stack too
  void log.stack(['audit', 'paymnts'])
}

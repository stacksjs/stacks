import type { LogChannelConfig, LogChannelName } from '../src'
import { channel, getChannel, hasChannel, log, registerChannel, stack, struct, unregisterChannel } from '../src'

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

export function invalidChannelsFail(): void {
  // @ts-expect-error misspelled channel name is rejected when LogChannels is augmented
  void log.channel('audti')
  // @ts-expect-error misspelled channel name is rejected in log.stack too
  void log.stack(['audit', 'paymnts'])
}

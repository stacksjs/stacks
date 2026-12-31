import type { Collector } from '../collectors'
import type { LogEntry } from '../types'
import { redact, redactString } from '../redact'

// eslint-disable-next-line no-control-regex
const ANSI = /\u001B\[[0-9;]*[A-Za-z]/g

export const logsCollector: Collector = {
  name: 'logs',
  label: 'Logs',
  async install({ current }) {
    const { registerTransport } = await import('@stacksjs/logging')
    return registerTransport({
      name: 'debugbar',
      log(record) {
        const collection = current()
        if (!collection)
          return

        collection.push<LogEntry>('logs', {
          level: record.level,
          message: redactString(String(record.message ?? '').replace(ANSI, '')).slice(0, 4000),
          at: collection.elapsed(),
          context: record.args.length > 1 ? redact(record.args.slice(1), { maxDepth: 4 }) : undefined,
        })
      },
    })
  },
  collect(collection) {
    const logs = collection.list<LogEntry>('logs')
    return logs.length > 0 ? logs : undefined
  },
}

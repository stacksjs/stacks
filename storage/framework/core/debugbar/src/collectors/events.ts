import type { Collector } from '../collectors'
import type { EventEntry } from '../types'
import { redact } from '../redact'

export const eventsCollector: Collector = {
  name: 'events',
  label: 'Events',
  async install({ current }) {
    const { listen, off } = await import('@stacksjs/events')
    const onEvent = (type: unknown, payload: unknown): void => {
      const collection = current()
      if (!collection)
        return

      collection.push<EventEntry>('events', {
        name: String(type),
        at: collection.elapsed(),
        payload: payload === undefined ? undefined : redact(payload, { maxDepth: 4, maxKeys: 30 }),
      })
    }
    ;(listen as (type: '*', handler: typeof onEvent) => void)('*', onEvent)
    return () => { (off as (type: '*', handler: typeof onEvent) => void)('*', onEvent) }
  },
  collect(collection) {
    const events = collection.list<EventEntry>('events')
    return events.length > 0 ? events : undefined
  },
}

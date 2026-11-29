import type { Collector } from '../collectors'
import type { MeasureEntry } from '../types'
import process from 'node:process'

/** `total;dur=12.3, mw_auth;dur=1.2` to its entries. */
export function parseServerTiming(header: string | null): Array<{ name: string, duration: number }> {
  if (!header)
    return []
  const entries: Array<{ name: string, duration: number }> = []
  for (const part of header.split(',')) {
    const [name, ...params] = part.trim().split(';')
    const dur = params.map(param => param.trim()).find(param => param.startsWith('dur='))
    const duration = dur ? Number(dur.slice(4)) : Number.NaN
    if (name && Number.isFinite(duration))
      entries.push({ name: name.trim(), duration })
  }
  return entries
}

export const timelineCollector: Collector = {
  name: 'timeline',
  label: 'Timeline',
  collect(collection, response) {
    const duration = collection.elapsed()
    const measures: MeasureEntry[] = []

    // The router reports how long each middleware took, not when it started.
    // They run in order ahead of the handler, so they are laid end to end and
    // the handler gets what is left of the router's own total.
    const timings = parseServerTiming(response.headers.get('server-timing'))
    const total = timings.find(entry => entry.name === 'total')
    let cursor = total ? Math.max(0, duration - total.duration) : 0
    for (const entry of timings) {
      if (!entry.name.startsWith('mw_'))
        continue
      measures.push({ label: entry.name.slice(3), start: cursor, duration: entry.duration, group: 'middleware' })
      cursor += entry.duration
    }
    if (total && measures.length > 0)
      measures.push({ label: 'handler', start: cursor, duration: Math.max(0, duration - cursor), group: 'handler' })

    if (collection.process === 'views')
      measures.push({ label: response.kind === 'fragment' ? 'render fragment' : 'render page', start: 0, duration, group: 'render' })

    measures.push(...collection.list<MeasureEntry>('measures'))
    measures.sort((a, b) => a.start - b.start)

    const memory = process.memoryUsage()
    return {
      duration,
      measures,
      memory: { rss: memory.rss, heapUsed: memory.heapUsed },
    }
  },
}

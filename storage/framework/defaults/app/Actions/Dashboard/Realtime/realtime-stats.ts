import { parseSqlDateTime } from '@stacksjs/database/runtime'

export interface WebsocketEventRow {
  id: string
  type: string
  socket: string
  details: string
  time: number
  createdAt: string
}

function timestamp(event: WebsocketEventRow): number {
  const raw = Number(event.time || 0)
  if (raw > 0 && raw <= 8_640_000_000_000_000)
    return raw < 10_000_000_000 ? raw * 1000 : raw

  return parseSqlDateTime(event.createdAt)?.getTime() ?? Number.NEGATIVE_INFINITY
}

export function buildRealtimeStats(rows: WebsocketEventRow[]) {
  const events = rows
    .map(event => ({ event, time: timestamp(event) }))
    .sort((left, right) => right.time - left.time)
    .map(({ event, time }) => ({
      ...event,
      occurredAt: Number.isFinite(time) ? new Date(time).toISOString() : '',
    }))

  const successes = events.filter(event => event.type === 'success').length
  const errors = events.filter(event => event.type === 'error').length
  const disconnections = events.filter(event => event.type === 'disconnection').length

  return {
    overview: {
      recordedEvents: events.length,
      uniqueSockets: new Set(events.map(event => event.socket).filter(Boolean)).size,
      successes,
      errors,
      disconnections,
      successRate: events.length > 0 ? Math.round((successes / events.length) * 1000) / 10 : 0,
    },
    events: events.slice(0, 100),
  }
}

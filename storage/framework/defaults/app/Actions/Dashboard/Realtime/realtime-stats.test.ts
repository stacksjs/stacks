import { describe, expect, test } from 'bun:test'
import { buildRealtimeStats } from './realtime-stats'

describe('realtime dashboard statistics', () => {
  test('aggregates recorded websocket events without invented metrics', () => {
    const result = buildRealtimeStats([
      { id: '1', type: 'success', socket: 'socket-a', details: 'Connected', time: 1_753_770_000_000, createdAt: '' },
      { id: '2', type: 'success', socket: 'socket-a', details: 'Message', time: 1_753_770_001_000, createdAt: '' },
      { id: '3', type: 'error', socket: 'socket-b', details: 'Closed', time: 1_753_770_002_000, createdAt: '' },
    ])

    expect(result.overview).toEqual({
      recordedEvents: 3,
      uniqueSockets: 2,
      successes: 2,
      errors: 1,
      disconnections: 0,
      successRate: 66.7,
    })
    expect(result.events[0]?.id).toBe('3')
  })

  test('normalizes timestamps stored in seconds', () => {
    const result = buildRealtimeStats([
      { id: '1', type: 'success', socket: 'socket-a', details: 'Connected', time: 1_753_770_000, createdAt: '' },
    ])

    expect(result.events[0]?.occurredAt).toBe('2025-07-29T06:20:00.000Z')
  })
})

test('falls back to creation time for out-of-range clocks and lists undated events last', () => {
  const event = { type: 'success', socket: 'a', details: 'Connected', time: 0, createdAt: '' }
  const result = buildRealtimeStats([
    { ...event, id: '1' },
    { ...event, id: '2', time: 9e15, createdAt: '2026-01-01T01:02:03.004Z' },
    { ...event, id: '3', time: 1_753_770_000 },
  ])
  expect(result.overview.recordedEvents).toBe(3)
  expect(result.events.map(row => row.occurredAt)).toEqual(['2026-01-01T01:02:03.004Z', '2025-07-29T06:20:00.000Z', ''])
})

test('uses UTC for stored event times when the websocket clock is absent', () => {
  const result = buildRealtimeStats([
    { id: '1', type: 'success', socket: 'a', details: 'Connected', time: 0, createdAt: '2025-07-29 06:20:00' },
  ])
  expect(result.events[0]?.occurredAt).toBe('2025-07-29T06:20:00.000Z')
})

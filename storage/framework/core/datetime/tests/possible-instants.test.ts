import { expect, test } from 'bun:test'
import { possibleInstants, zonedTimeToUtc } from '../src/zone'

test('wall times expose zero, one or both instants without changing compatible conversion', () => {
  const zone = 'America/Los_Angeles'
  expect(possibleInstants('2026-03-08T02:30', zone)).toEqual([])
  expect(possibleInstants('2026-03-08T03:30', zone)).toEqual([zonedTimeToUtc('2026-03-08T02:30', zone)])
  expect(possibleInstants('2026-11-01T01:30', zone).map(d => d.toISOString())).toEqual(['2026-11-01T08:30:00.000Z', '2026-11-01T09:30:00.000Z'])
  expect(possibleInstants('2026-11-02T01:30', zone)).toHaveLength(1)
})

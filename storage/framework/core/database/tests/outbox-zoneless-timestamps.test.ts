import { describe, expect, it } from 'bun:test'
import { join } from 'node:path'
import process from 'node:process'

/**
 * The outbox read a zoneless timestamp (the form sqlDateTime() writes) with
 * `new Date()`, which takes it as the server's local time. West of UTC a
 * message's availableAt landed hours late and a relay due to deliver it
 * claimed nothing. A process cannot change its own zone, so each zone runs
 * the fixture in its own process.
 */
describe('Outbox zoneless timestamps', () => {
  const fixture = join(import.meta.dir, 'fixtures', 'outbox-zoneless-timestamp.ts')

  for (const zone of ['UTC', 'America/Los_Angeles', 'Asia/Tokyo']) {
    it(`reads them as UTC in ${zone}`, () => {
      const result = Bun.spawnSync([process.execPath, fixture], { env: { ...process.env, TZ: zone }, stdout: 'pipe', stderr: 'pipe' })
      const line = result.stdout.toString().split('\n').find(candidate => candidate.startsWith('{'))
      expect(line, `${result.stdout}${result.stderr}`).toBeDefined()
      expect(JSON.parse(line!)).toEqual({ availableAt: '2026-12-20T12:00:00.000Z', claimed: 1 })
    }, 30_000)
  }
})

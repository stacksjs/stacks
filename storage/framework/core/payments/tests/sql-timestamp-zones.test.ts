import { describe, expect, it } from 'bun:test'
import { join } from 'node:path'
import process from 'node:process'

/**
 * Billing timestamps are stored as UTC `YYYY-MM-DD HH:MM:SS` with no zone, and
 * `new Date()` reads that as the server's local time: trials ended hours early
 * or late and hourly charges were off by the server's offset. Each zone runs
 * the fixture in its own process, since a process cannot change its zone.
 */
describe('payments read zoneless timestamps as UTC', () => {
  const fixture = join(import.meta.dir, 'fixtures', 'sql-timestamp-zones.ts')

  for (const zone of ['UTC', 'America/Los_Angeles', 'Asia/Tokyo']) {
    it(`in ${zone}`, () => {
      const result = Bun.spawnSync([process.execPath, fixture], { env: { ...process.env, TZ: zone }, stdout: 'pipe', stderr: 'pipe' })
      const line = result.stdout.toString().split('\n').find(candidate => candidate.startsWith('{'))
      expect(line, `${result.stdout}${result.stderr}`).toBeDefined()
      expect(JSON.parse(line!)).toEqual({
        trialEndsAt: '2026-12-25T10:00:00.000Z',
        periodHours: 10,
        invoiceDated25th: true,
      })
    }, 30_000)
  }
})

/**
 * Row leases on a Postgres database whose own zone is not UTC.
 *
 * The lease writes its heartbeat without a zone, which means UTC, and a
 * `timestamptz` column reads such a value in the session's zone. With the
 * session in Asia/Manila every heartbeat and every expiry threshold landed
 * 8 hours early, so a heartbeat written with an explicit zone compared hours
 * off against them: hq.training saw an expired lease held and a held lease
 * read as stale.
 *
 * The caller pins the database's zone. Prints `zoned row leases OK`.
 */
import assert from 'node:assert/strict'
import { overridesReady } from '@stacksjs/config'
import { claimRowLease } from '../../src/row-lease'
import { db, ensureDatabaseConfigLoaded } from '../../src/utils'

await overridesReady
await ensureDatabaseConfigLoaded()
const columns = { token: 'lease_token', heartbeat: 'heartbeat' }

/** Seconds between the database's clock and the stored heartbeat. */
async function heartbeatAge(): Promise<number> {
  const rows = await db.unsafe('SELECT extract(epoch FROM now() - heartbeat) AS age FROM zoned_leases WHERE id = 1').execute() as Array<{ age: unknown }>
  return Number(rows[0]!.age)
}

await db.unsafe('CREATE TABLE zoned_leases (id INTEGER PRIMARY KEY, lease_token TEXT, heartbeat TIMESTAMPTZ)').execute()
// Another worker's lease, its heartbeat written with an explicit zone two
// minutes ago: expired for a 60 second lease.
await db.unsafe('INSERT INTO zoned_leases (id, lease_token, heartbeat) VALUES (1, $1, $2)', ['stale', new Date(Date.now() - 120_000).toISOString()]).execute()

const lease = await claimRowLease('zoned_leases', { id: 1 }, columns, 60_000)
assert(lease, 'a heartbeat two minutes old is expired for a 60 second lease')
assert(Math.abs(await heartbeatAge()) < 30, `the claim must write the current instant, not one ${await heartbeatAge()}s away`)
assert.equal(await lease.renew(), true)
assert(Math.abs(await heartbeatAge()) < 30, `renew must write the current instant, not one ${await heartbeatAge()}s away`)
assert.equal(await claimRowLease('zoned_leases', { id: 1 }, columns, 60_000), null, 'a fresh heartbeat holds the lease')

console.log('zoned row leases OK')

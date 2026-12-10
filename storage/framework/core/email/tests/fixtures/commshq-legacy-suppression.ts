import { deepEqual, equal } from 'node:assert/strict'
import { Database } from 'bun:sqlite'
import { listen } from '@stacksjs/events'
import process from 'node:process'
import { mail } from '../../src/email'
import { getSuppressions, isSuppressed } from '../../src/suppression'

const db = new Database(process.env.DB_DATABASE_PATH!)
db.exec(`CREATE TABLE email_suppressions (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL,
  type TEXT NOT NULL,
  reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT,
  UNIQUE (email, type)
);`)
db.close()

const blocked = 'blocked@example.test'
const other = 'other@example.test'
const cc = 'cc@example.test'
const bcc = 'bcc@example.test'
const received: unknown[] = []
listen('mail:suppressed', async (event) => {
  await Promise.resolve()
  received.push(event)
})

let calls = 0
globalThis.fetch = (async () => {
  calls++
  const error = calls === 1
    ? 'The sender domain is unverified'
    : 'Every recipient in to is suppressed: they bounced, complained or unsubscribed'
  return Response.json({ error }, { status: 422 })
}) as typeof fetch

const commsHq = mail.use('commshq')
const message = {
  from: { address: 'app@example.test' },
  to: [{ name: 'First recipient', address: 'BLOCKED@example.test' }, { address: other }, { address: blocked }],
  cc,
  bcc,
  subject: 'Delivery fixture',
  text: 'Hello',
}
equal((await commsHq.send(message)).suppressed, undefined)
equal(await isSuppressed(blocked), false)
deepEqual(received, [])

const result = await commsHq.send(message)
equal(result.success, false)
deepEqual(result.suppressed, [{ address: blocked }, { address: other }])
deepEqual(received, [
  { address: blocked, type: 'manual', provider: 'commshq' },
  { address: other, type: 'manual', provider: 'commshq' },
])
equal(await isSuppressed(blocked, 'manual'), true)
equal((await getSuppressions(blocked))[0]?.reason, 'commshq')
equal(await isSuppressed(other, 'manual'), true)
equal(await isSuppressed(cc), false)
equal(await isSuppressed(bcc), false)

const retry = await commsHq.send({ ...message, to: blocked })
equal(retry.success, false)
equal(retry.provider, 'suppression')
equal(calls, 2)
console.log('CommsHQ legacy suppressions recorded')

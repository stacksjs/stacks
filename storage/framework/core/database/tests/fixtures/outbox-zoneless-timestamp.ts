/**
 * Records an outbox message whose availableAt is the zoneless UTC literal
 * sqlDateTime() writes, and relays half an hour after it. Run in a chosen TZ
 * by `outbox-zoneless-timestamps.test.ts`.
 */
import { Database } from 'bun:sqlite'
import { Outbox } from '../../src/outbox'
import { sqlDateTime } from '../../src/sql-helpers'

const database = new Database(':memory:')
await Outbox.ensureTable(database)
const message = await Outbox.record({ topic: 't', payload: {}, availableAt: sqlDateTime(new Date('2026-12-20T12:00:00.000Z')) }, database)
const relayed = await Outbox.relay({ db: database, now: '2026-12-20 12:30:00', handler: () => {} })
console.log(JSON.stringify({ availableAt: message.availableAt, claimed: relayed.claimed }))

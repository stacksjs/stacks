import { Database } from 'bun:sqlite'
import { describe, expect, it } from 'bun:test'
import { EntityQueryBuilder } from '../src/drivers/dynamodb'
import { Outbox } from '../src/outbox'

describe('database audit hardening', () => {
  it('Outbox.record() handles duplicate idempotencyKey via conflict-ignoring insert without throwing', async () => {
    const sqlite = new Database(':memory:')
    try {
      await Outbox.ensureTable(sqlite)
      const first = await Outbox.record({ topic: 'order.created', payload: { id: 1 }, idempotencyKey: 'ord-1' }, sqlite)
      const second = await Outbox.record({ topic: 'order.created', payload: { id: 2 }, idempotencyKey: 'ord-1' }, sqlite)

      expect(second.id).toBe(first.id)
      expect(second.payload).toEqual({ id: 1 })
      expect(await Outbox.pendingCount('order.created', sqlite)).toBe(1)
    }
    finally {
      sqlite.close()
    }
  })

  it('Outbox.relay() reclaims crashed processing messages past locked_until and dead-letters exhausted ones', async () => {
    const sqlite = new Database(':memory:')
    try {
      await Outbox.ensureTable(sqlite)
      const t0 = new Date('2026-06-01T00:00:00.000Z')
      const m1 = await Outbox.record({ topic: 'billing', payload: { n: 1 }, maxAttempts: 3, availableAt: t0 }, sqlite)
      const m2 = await Outbox.record({ topic: 'billing', payload: { n: 2 }, maxAttempts: 1, availableAt: t0 }, sqlite)

      // Simulate crashed worker leaving both rows stuck in 'processing' with expired locked_until
      const expired = new Date('2026-06-01T00:01:00.000Z').toISOString()
      sqlite.prepare(`UPDATE outbox_messages SET status = 'processing', attempts = 1, locked_until = ? WHERE id IN (?, ?)`).run(expired, m1.id, m2.id)

      const delivered: string[] = []
      const res = await Outbox.relay({
        db: sqlite,
        topic: 'billing',
        now: new Date('2026-06-01T00:10:00.000Z'),
        handler: async (msg) => {
          delivered.push(msg.id)
        },
      })

      // m1 had attempts=1 < max_attempts=3 so it was reclaimed and published
      expect(res.claimed).toBe(1)
      expect(res.published).toBe(1)
      expect(delivered).toEqual([m1.id])

      // m2 had attempts=1 >= max_attempts=1 so it was transitioned to 'failed'
      const row2 = sqlite.prepare(`SELECT status, last_error FROM outbox_messages WHERE id = ?`).get(m2.id) as { status: string, last_error: string }
      expect(row2.status).toBe('failed')
      expect(row2.last_error).toContain('expired')
    }
    finally {
      sqlite.close()
    }
  })

  it('DynamoDB EntityQueryBuilder.count() paginates LastEvaluatedKey and restores _startKey', async () => {
    let calls = 0
    const fakeClient = {
      scan: async (req: Record<string, unknown>) => {
        calls++
        if (calls === 1) {
          expect(req.ExclusiveStartKey).toBeUndefined()
          return { Count: 25, LastEvaluatedKey: { pk: { S: 'PAGE_1' } } }
        }
        expect(req.ExclusiveStartKey).toEqual({ pk: { S: 'PAGE_1' } })
        return { Count: 17 }
      },
      query: async () => ({ Count: 0 }),
    }

    const qb = new EntityQueryBuilder(fakeClient as any, 'orders', 'Order')
    expect(await qb.count()).toBe(42)
    expect(calls).toBe(2)

    // Calling count() a second time starts fresh because _startKey was restored in finally
    calls = 0
    expect(await qb.count()).toBe(42)
    expect(calls).toBe(2)
  })
})

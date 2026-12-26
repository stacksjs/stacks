import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

const DB_PATH = join(tmpdir(), `stacks-email-idempotency-${process.pid}.sqlite`)
process.env.DB_CONNECTION = 'sqlite'
process.env.DB_DATABASE_PATH = DB_PATH
process.env.APP_ENV = 'test'

const { acquireDbConfigLock, db, ensureDatabaseConfigLoaded, initializeDbConfig } = await import('@stacksjs/database')
const { log } = await import('@stacksjs/logging')
const { Mail } = await import('../src/email')
const { claimEmailIdempotency, CLAIM_LEASE_MS } = await import('../src/idempotency')

const message = { to: 'a@example.test', subject: 'Invoice', text: 'body', idempotencyKey: 'invoice-1' }
const row = () => db.selectFrom('email_idempotency').selectAll().executeTakeFirst() as { provider: string, success: number } | undefined

async function useTestDatabase(): Promise<void> {
  const release = await acquireDbConfigLock()
  try {
    await ensureDatabaseConfigLoaded()
    initializeDbConfig({ app: { env: 'test' }, database: { default: 'sqlite', connections: { sqlite: { database: DB_PATH, prefix: '' } } } } as never)
  }
  finally {
    release()
  }
}

beforeAll(async () => {
  await useTestDatabase()
  await db.unsafe('CREATE TABLE email_idempotency (id INTEGER PRIMARY KEY AUTOINCREMENT, idempotency_key TEXT NOT NULL UNIQUE, message_id TEXT, recipient TEXT, subject TEXT, provider TEXT, success INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT)').execute()
})
beforeEach(async () => {
  await useTestDatabase()
  await db.unsafe('DROP TRIGGER IF EXISTS refuse_completion').execute()
  await db.unsafe('DELETE FROM email_idempotency').execute()
})
afterAll(() => {
  for (const suffix of ['', '-wal', '-shm'])
    rmSync(`${DB_PATH}${suffix}`, { force: true })
})

function mailer(): { mail: InstanceType<typeof Mail>, sends: () => number } {
  let sends = 0
  const mail = new Mail({ defaultDriver: 'counting' })
  mail.registerDriver('counting', {
    name: 'counting',
    send: async () => ({ success: true, message: 'sent', provider: 'counting', messageId: `m-${++sends}` }),
  } as never)
  return { mail, sends: () => sends }
}

describe('email idempotency claims', () => {
  test('a claim left by a sender that died is taken over once its lease ran out', async () => {
    const { mail, sends } = mailer()
    expect(await claimEmailIdempotency(message.idempotencyKey, message as never)).toBe('claimed')

    expect(await mail.send(message as never)).toMatchObject({ success: false, provider: 'idempotency' })
    expect(sends()).toBe(0)

    const lapsed = new Date(Date.now() - CLAIM_LEASE_MS - 5000).toISOString().slice(0, 19).replace('T', ' ')
    await db.unsafe(`UPDATE email_idempotency SET created_at = '${lapsed}'`).execute()
    expect(await mail.send(message as never)).toMatchObject({ success: true, messageId: 'm-1' })
    expect(await mail.send(message as never)).toMatchObject({ success: true, messageId: 'm-1' })
    expect(sends()).toBe(1)
  })

  test('only one of several attempts takes a lapsed claim', async () => {
    await claimEmailIdempotency(message.idempotencyKey, message as never)
    await db.unsafe('UPDATE email_idempotency SET created_at = \'2020-01-01 00:00:00\'').execute()
    const claims = await Promise.all(Array.from({ length: 5 }, () => claimEmailIdempotency(message.idempotencyKey, message as never)))
    expect(claims.filter(claim => claim === 'claimed')).toHaveLength(1)
  })

  test('a delivered message whose key cannot be recorded is still delivered, and keeps its claim', async () => {
    await db.unsafe('CREATE TRIGGER refuse_completion BEFORE UPDATE ON email_idempotency BEGIN SELECT RAISE(ABORT, \'disk is full\'); END').execute()
    const errors = spyOn(log, 'error').mockImplementation((() => {}) as never)
    try {
      const { mail, sends } = mailer()
      expect(await mail.send(message as never)).toMatchObject({ success: true, messageId: 'm-1' })
      expect(row()).toMatchObject({ provider: '__pending__', success: 0 })
      expect(String(errors.mock.calls)).toContain('disk is full')

      expect((await mail.send(message as never)).success).toBe(false)
      expect(sends()).toBe(1)
    }
    finally {
      errors.mockRestore()
    }
  })
})
